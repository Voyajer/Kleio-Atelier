import type { ChatMessage, CoreEvent, ErrorCode } from '@kleio/protocol';

import type { ModelClient, StreamChunk, StreamUsage } from '../model/client.js';
import { isAbortError, ModelError } from '../model/client.js';
import type { History } from '../history/in-memory-history.js';

/** How a turn ended. Mirrors `turn-finished` in the protocol. */
export type TurnResult = 'done' | 'stopped' | 'error' | 'step-limit';

export interface RunTurnOptions {
  client: ModelClient;
  history: History;
  model: string;
  temperature?: number;
  /** System instructions prepended to the history for this request only. */
  instructions?: string;
  agentId: string;
  chatId: string;
  messageId: string;
  /** Emits protocol events. The loop never touches global state. */
  emit: (event: CoreEvent) => void;
  signal: AbortSignal;
  /** Stage 1 has no tools, so the limit exists only to prove the shape. */
  maxSteps?: number;
}

/** The assistant message reported by `message-completed`. */
interface CompletedMessage {
  id: string;
  role: 'assistant';
  content: string;
  /** Only present when the model actually reasoned; absent stays absent. */
  reasoning?: string;
}

/** What the model produced during one turn, plus what the server said about it. */
interface TurnOutput {
  text: string;
  reasoning: string;
  /** The stream's return value: `undefined` when the server reported no usage. */
  usage: StreamUsage | undefined;
}

/**
 * The events one turn can emit, one method per event shape.
 *
 * The `seq` counter is per turn and starts at 0, so it lives in this closure
 * rather than at module scope — DESIGN.md section 5: "The loop only emits
 * events. No global state." One method per event is also what keeps every
 * helper in this module down to a single responsibility.
 */
interface TurnEvents {
  /** The turn is about to talk to the model. */
  streaming(): void;
  /** The turn was stopped at the user's request. */
  stopped(): void;
  /** A failure the user must see, with the code the UI special-cases on. */
  failed(code: ErrorCode, message: string, retryable: boolean): void;
  textDelta(text: string): void;
  reasoningDelta(text: string): void;
  /** The assistant reply is complete and has been stored. */
  messageCompleted(message: CompletedMessage): void;
  /** How the turn ended, with the usage report when the server sent one. */
  finished(result: TurnResult, usage: StreamUsage | undefined): void;
  /** Ends the turn lifecycle: idle after a reply, stopped after a stop. */
  trailingStatus(result: TurnResult): void;
}

/**
 * Build this turn's emitters over a single shared `seq` counter.
 * Each method owns exactly one event, so no caller has to know how a `seq` is
 * produced or which fields an event shape carries.
 */
function createTurnEvents(options: RunTurnOptions): TurnEvents {
  const { agentId, chatId, messageId, emit } = options;
  let seq = 0;
  /** The identity every event carries, with this turn's sequence number. */
  const identity = (): { agentId: string; chatId: string; seq: number } => ({
    agentId,
    chatId,
    seq: seq++,
  });

  return {
    streaming(): void {
      emit({ type: 'status', ...identity(), status: 'streaming' });
    },
    stopped(): void {
      emit({ type: 'status', ...identity(), status: 'stopped' });
    },
    failed(code: ErrorCode, message: string, retryable: boolean): void {
      emit({ type: 'error', ...identity(), code, message, retryable });
    },
    textDelta(text: string): void {
      emit({ type: 'text-delta', ...identity(), messageId, text });
    },
    reasoningDelta(text: string): void {
      emit({ type: 'reasoning-delta', ...identity(), messageId, text });
    },
    messageCompleted(message: CompletedMessage): void {
      emit({ type: 'message-completed', ...identity(), message });
    },
    finished(result: TurnResult, usage: StreamUsage | undefined): void {
      emit({
        type: 'turn-finished',
        ...identity(),
        messageId,
        reason: result,
        // Absent stays absent, never zeros (DESIGN.md section 4).
        ...(usage ? { usage } : {}),
      });
    },
    trailingStatus(result: TurnResult): void {
      emit({ type: 'status', ...identity(), status: result === 'stopped' ? 'stopped' : 'idle' });
    },
  };
}

/**
 * The messages for this request: the history plus the per-request system
 * instruction when there is one. The history itself is never modified — the
 * instruction belongs to this request only.
 */
function initialMessages(history: History, instructions?: string): ChatMessage[] {
  const messages: ChatMessage[] = history.snapshot();
  if (instructions !== undefined && instructions.length > 0) {
    messages.unshift({ role: 'system', content: instructions });
  }
  return messages;
}

/**
 * Decide how a failed turn ended and emit what the user must see.
 *
 * An abort is a stop the user asked for, so it is not an error. The signal is
 * checked alongside the error type because a client may reject quietly when it
 * was aborted rather than with an `AbortError`.
 *
 * The result is also what decides history persistence (stage 1.6 item 6): a
 * stop keeps whatever the model had produced — the user asked for the stop, so
 * the partial text is real content — while an ERROR drops it. `runTurn` reads
 * the returned value and passes it to `recordReply`, which must not store a
 * partial assistant message for a failed turn: the model would otherwise see a
 * half reply next to the user message it is asked to answer again.
 */
function classifyFailure(error: unknown, signal: AbortSignal, events: TurnEvents): TurnResult {
  if (isAbortError(error) || signal.aborted) {
    events.stopped();
    return 'stopped';
  }
  // A `ModelError` carries a code and retryability the UI can act on. Anything
  // else is `unknown` and not retryable: we cannot promise a retry will help.
  const model = error instanceof ModelError;
  events.failed(
    model ? error.kind : 'unknown',
    error instanceof Error ? error.message : String(error),
    model ? error.retryable : false,
  );
  return 'error';
}

/**
 * Record one chunk and stream it on. Text and reasoning are accumulated
 * separately so the UI can paint while the model is still talking.
 */
function applyChunk(chunk: StreamChunk, output: TurnOutput, events: TurnEvents): void {
  if (chunk.kind === 'text') {
    output.text += chunk.text;
    events.textDelta(chunk.text);
    return;
  }
  output.reasoning += chunk.text;
  events.reasoningDelta(chunk.text);
}

/**
 * Drain one stream to completion: a delta per chunk, then the stream's return
 * value, which is the usage report when the server sent one.
 */
async function drainStream(
  stream: AsyncGenerator<StreamChunk, StreamUsage | undefined>,
  output: TurnOutput,
  events: TurnEvents,
): Promise<void> {
  for (;;) {
    const step = await stream.next();
    if (step.done) {
      output.usage = step.value;
      return;
    }
    applyChunk(step.value, output, events);
  }
}

/**
 * Store the assistant reply — but only when the turn ended in a way that keeps
 * it, and only if there was one.
 *
 * Three cases, all deliberate (stage 1.6 item 6):
 * - A turn that produced nothing stores nothing: no empty assistant message.
 * - A FAILED turn (`result === 'error'`) stores nothing, even when the stream
 *   produced text before failing. A partial reply is not content the model
 *   should see next to a user message that is about to be answered again; the
 *   history keeps the user message exactly once and no assistant message.
 * - A STOPPED turn keeps whatever arrived: the user pressed stop, so the
 *   partial text is their own doing and is real content (the existing pinned
 *   behaviour, unchanged).
 *
 * The reasoning is kept on the completed message even when the content is
 * empty, so a reasoning-only turn is not lost.
 */
function recordReply(
  history: History,
  output: TurnOutput,
  events: TurnEvents,
  messageId: string,
  result: TurnResult,
): void {
  if (result === 'error') {
    return;
  }
  if (output.text.length === 0 && output.reasoning.length === 0) {
    return;
  }
  history.append({ role: 'assistant', content: output.text });
  events.messageCompleted({
    id: messageId,
    role: 'assistant',
    content: output.text,
    ...(output.reasoning.length > 0 ? { reasoning: output.reasoning } : {}),
  });
}

/**
 * Emit the two closing events: `turn-finished`, then the status that ends the
 * turn lifecycle. An error has already spoken for itself through the error
 * event, so it gets no trailing status.
 */
function closeTurn(result: TurnResult, output: TurnOutput, events: TurnEvents): void {
  events.finished(result, output.usage);
  if (result !== 'error') {
    events.trailingStatus(result);
  }
}

/**
 * Minimal turn runner shaped like the future `runTurn` (DESIGN.md section 5):
 * it emits events, honours one AbortSignal for everything, and returns how it ended.
 * Tools and multi-step behaviour arrive in stage 2; the signature stays the same.
 *
 * Every step of the turn is a helper with one job — build the request, drain
 * the stream, classify a failure, store the reply, close the turn — so this
 * function reads as the sequence of those steps and nothing else.
 */
export async function runTurn(options: RunTurnOptions): Promise<TurnResult> {
  const { client, history, signal, messageId } = options;
  const events = createTurnEvents(options);

  // Same order as before the extraction: the request is built first, so a
  // failure while snapshotting the history cannot emit a streaming status.
  const messages = initialMessages(history, options.instructions);
  events.streaming();
  const output: TurnOutput = { text: '', reasoning: '', usage: undefined };
  let result: TurnResult = 'done';

  try {
    const stream = client.stream(
      { messages, model: options.model, temperature: options.temperature },
      signal,
    );
    await drainStream(stream, output, events);
  } catch (error) {
    result = classifyFailure(error, signal, events);
  }

  recordReply(history, output, events, messageId, result);
  closeTurn(result, output, events);
  return result;
}
