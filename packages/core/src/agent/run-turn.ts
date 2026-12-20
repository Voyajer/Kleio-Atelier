import type { ChatMessage, ErrorCode } from '@kleio/protocol';

import type { ModelClient, StreamChunk, StreamUsage } from '../model/client.js';
import { isAbortError, ModelError } from '../model/client.js';
import type { History } from '../history/in-memory-history.js';
import type { EventSeqSink } from './event-seq.js';

/** How a turn ended. Mirrors `turn-finished` in the protocol. */
export type TurnResult = 'done' | 'stopped' | 'error' | 'step-limit';

export interface RunTurnOptions {
  client: ModelClient;
  history: History;
  model: string;
  temperature?: number;
  /** System instructions prepended to the history for this request only. */
  instructions?: string;
  messageId: string;
  /**
   * The ONE place that stamps this chat's identity and `seq` (stage 1.6 item 7,
   * DESIGN.md §5 "The loop only emits events. No global state."). The turn emits
   * payloads and never numbers them itself: an earlier version kept `let seq = 0`
   * in this module's closure, so a chat's stream interleaved two counters and
   * repeated `seq` values across turns. Passing the sink IN is what keeps the
   * counter per-chat and handed in rather than global.
   */
  sink: EventSeqSink;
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
  /**
   * Tool calls the model asked for, in completion order (decision 010: the
   * client emits each call once, fully concatenated). Stage 2b's tool phase
   * runs these through `tools.run`; until then they are collected here.
   */
  toolCalls: Extract<StreamChunk, { kind: 'tool-call' }>[];
  /** The stream's return value: `undefined` when the server reported no usage. */
  usage: StreamUsage | undefined;
}

/**
 * The events one turn can emit, one method per event shape.
 *
 * The `seq` is stamped by the SINK the turn was handed (stage 1.6 item 7), so
 * this layer cannot number its own events — which is exactly the bug the sink
 * closes. DESIGN.md section 5: "The loop only emits events. No global state."
 * One method per event is also what keeps every helper in this module down to
 * a single responsibility.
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
 * Build this turn's emitters over the chat's ONE sink.
 *
 * Each method owns exactly one event and carries no `seq` of its own: the sink
 * stamps the identity and the number, so every event on this chat — including
 * the ones from inside this turn — shares a single monotonic counter (stage
 * 1.6 item 7).
 */
function createTurnEvents(options: RunTurnOptions): TurnEvents {
  const { messageId, sink } = options;

  return {
    streaming(): void {
      sink.emit({ type: 'status', status: 'streaming' });
    },
    stopped(): void {
      sink.emit({ type: 'status', status: 'stopped' });
    },
    failed(code: ErrorCode, message: string, retryable: boolean): void {
      sink.emit({ type: 'error', code, message, retryable });
    },
    textDelta(text: string): void {
      sink.emit({ type: 'text-delta', messageId, text });
    },
    reasoningDelta(text: string): void {
      sink.emit({ type: 'reasoning-delta', messageId, text });
    },
    messageCompleted(message: CompletedMessage): void {
      sink.emit({ type: 'message-completed', message });
    },
    finished(result: TurnResult, usage: StreamUsage | undefined): void {
      sink.emit({
        type: 'turn-finished',
        messageId,
        reason: result,
        // Absent stays absent, never zeros (DESIGN.md section 4).
        ...(usage ? { usage } : {}),
      });
    },
    trailingStatus(result: TurnResult): void {
      sink.emit({ type: 'status', status: result === 'stopped' ? 'stopped' : 'idle' });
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
 * STAGE 1.6 ITEM 7 — the condition, stated precisely, and why:
 *
 *     `signal.aborted || isAbortError(error)`  →  STOPPED
 *     otherwise                                →  ERROR
 *
 * `signal.aborted` is the PRIMARY evidence and it wins. The abort signal is the
 * user's intent, recorded at the moment they pressed Stop; it does not depend on
 * how the client happened to reject. `isAbortError` is the SECONDARY evidence,
 * kept for a client that aborts its own request without the caller's controller
 * ever being aborted — a timeout, or a transport that rejects with an
 * `AbortError` of its own.
 *
 * THE RACE, and the decision: a GENUINE error that lands AFTER the user pressed
 * Stop is reported as `stopped`, because the user's intent wins. The abort is
 * already on record, so there is no way to tell "the abort caused this failure"
 * from "the failure coincided with the abort" — and the distinction does not
 * matter to the user, who asked for the turn to end. Reporting an error there
 * would show a failure banner and a Retry button for a turn the user chose to
 * abandon, and would drop the partial text they were allowed to keep.
 *
 * The result is also what decides history persistence (stage 1.6 item 6): a
 * STOP keeps whatever the model had produced — the user asked for the stop, so
 * the partial text is real content — while an ERROR drops it. Because a
 * post-Stop failure is now a stop, the partial is KEPT and no failure is
 * reported; `recordReply` hangs off the same value, so the two rules cannot
 * drift apart.
 */
function classifyFailure(error: unknown, signal: AbortSignal, events: TurnEvents): TurnResult {
  // Order matters for readability only: both operands are side-effect free.
  if (signal.aborted || isAbortError(error)) {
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
 *
 * Stage 2b: a `tool-call` chunk is NOT streamed to the UI and NOT accumulated
 * as text. The loop's tool phase owns completed calls (they arrive from the
 * client already concatenated, decision 010); accumulating one here would
 * either crash on the missing `text` field or leak raw JSON into the reply.
 * For now it is recorded on the output and ignored — the tool phase in the
 * next step collects them properly.
 */
function applyChunk(chunk: StreamChunk, output: TurnOutput, events: TurnEvents): void {
  if (chunk.kind === 'text') {
    output.text += chunk.text;
    events.textDelta(chunk.text);
    return;
  }
  if (chunk.kind === 'tool-call') {
    output.toolCalls.push(chunk);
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
 *
 * A stop gets its trailing `stopped` status from here and ONLY from here
 * (stage 1.6 item 7): `agent-service`'s `stop` command reports the stop to the
 * user immediately, so the loop must not add a second, later one for the same
 * stop.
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
  const output: TurnOutput = { text: '', reasoning: '', toolCalls: [], usage: undefined };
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
