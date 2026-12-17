import type { ChatMessage, CoreEvent } from '@kleio/protocol';

import type { ModelClient } from '../model/client.js';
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

/**
 * Minimal turn runner shaped like the future `runTurn` (DESIGN.md section 5):
 * it emits events, honours one AbortSignal for everything, and returns how it ended.
 * Tools and multi-step behaviour arrive in stage 2; the signature stays the same.
 */
export async function runTurn(options: RunTurnOptions): Promise<TurnResult> {
  const { client, history, emit, signal, agentId, chatId, messageId } = options;
  let seq = 0;
  const nextSeq = (): number => seq++;

  const messages: ChatMessage[] = history.snapshot();
  if (options.instructions !== undefined && options.instructions.length > 0) {
    messages.unshift({ role: 'system', content: options.instructions });
  }

  emit({
    type: 'status',
    agentId,
    chatId,
    seq: nextSeq(),
    status: 'streaming',
  });

  let text = '';
  let reasoning = '';
  let result: TurnResult = 'done';
  let usage: { inputTokens?: number; outputTokens?: number } | undefined;

  try {
    const stream = client.stream(
      { messages, model: options.model, temperature: options.temperature },
      signal,
    );

    for (;;) {
      const step = await stream.next();
      if (step.done) {
        usage = step.value;
        break;
      }
      const chunk = step.value;
      if (chunk.kind === 'text') {
        text += chunk.text;
        emit({
          type: 'text-delta',
          agentId,
          chatId,
          seq: nextSeq(),
          messageId,
          text: chunk.text,
        });
      } else {
        reasoning += chunk.text;
        emit({
          type: 'reasoning-delta',
          agentId,
          chatId,
          seq: nextSeq(),
          messageId,
          text: chunk.text,
        });
      }
    }
  } catch (error) {
    if (isAbortError(error) || signal.aborted) {
      result = 'stopped';
      emit({
        type: 'status',
        agentId,
        chatId,
        seq: nextSeq(),
        status: 'stopped',
      });
    } else {
      result = 'error';
      const kind = error instanceof ModelError ? error.kind : 'unknown';
      const message = error instanceof Error ? error.message : String(error);
      emit({
        type: 'error',
        agentId,
        chatId,
        seq: nextSeq(),
        code: kind,
        message,
        retryable: error instanceof ModelError ? error.retryable : false,
      });
    }
  }

  if (text.length > 0 || reasoning.length > 0) {
    history.append({ role: 'assistant', content: text });
    emit({
      type: 'message-completed',
      agentId,
      chatId,
      seq: nextSeq(),
      message: {
        id: messageId,
        role: 'assistant',
        content: text,
        ...(reasoning.length > 0 ? { reasoning } : {}),
      },
    });
  }

  emit({
    type: 'turn-finished',
    agentId,
    chatId,
    seq: nextSeq(),
    messageId,
    reason: result,
    ...(usage ? { usage } : {}),
  });

  if (result !== 'error') {
    emit({
      type: 'status',
      agentId,
      chatId,
      seq: nextSeq(),
      status: result === 'stopped' ? 'stopped' : 'idle',
    });
  }

  return result;
}
