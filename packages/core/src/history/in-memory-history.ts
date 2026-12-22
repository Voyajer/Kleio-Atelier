import type { ChatMessage } from '@kleio/protocol';

/**
 * Per-append metadata a history implementation may use (stage 3a item 2).
 *
 * The wire `ChatMessage` carries only what the model conversation contains;
 * turn identity, step, status and usage are NOT on the wire. The DB history
 * needs them for its rows, so `append` takes them as OPTIONAL metadata that
 * only a persistence layer reads. The in-memory implementation ignores them
 * entirely — which is why every existing caller (fewer arguments) is still
 * assignable and unchanged.
 */
export interface HistoryAppendMeta {
  /**
   * The model's thinking, when the message being appended carries one
   * (an assistant reply). NOT on the wire message — the loop hands it over
   * through this meta so the DB history can store it as a `reasoning` part.
   */
  reasoning?: string;
  /** The turn this message belongs to. */
  turnId?: string;
  /** The model step this message belongs to (0-based). */
  step?: number;
  /**
   * Whether the message is complete. A message written mid-turn (before a
   * stop landed) may be recorded `incomplete`; the default in storage is
   * `complete`.
   */
  status?: 'complete' | 'incomplete';
  /** The usage report of the step that produced an assistant message. */
  usage?: { inputTokens?: number; outputTokens?: number };
}

/**
 * Conversation history for one chat. Stage 1 keeps it in memory; stage 3a
 * item 2 adds the DB-backed implementation, which satisfies the SAME
 * interface — `append`'s second parameter is optional, so every existing
 * caller and every fake is unaffected.
 */
export interface History {
  /** Messages so far, oldest first. A copy, so callers cannot mutate it. */
  snapshot(): ChatMessage[];
  /**
   * Append one message. `meta` carries the turn/step/status/usage a
   * persistence layer records alongside the wire message; an in-memory
   * history ignores it.
   */
  append(message: ChatMessage, meta?: HistoryAppendMeta): void;
  replaceAll(messages: ChatMessage[]): void;
  clear(): void;
  get length(): number;
  /**
   * Drop exactly the trailing message, but only when it is the assistant reply
   * of a turn that is being rolled back (stage 1.6 item 6: a failed turn must
   * leave the model seeing the user message once and no partial reply).
   *
   * The identity mechanism is POSITIONAL and deliberately minimal: the
   * caller knows it just appended the reply, so `popLastAssistant()` checks
   * the role before removing anything and removes at most one message. No
   * ids, no timestamps, no turn graph — the smallest thing that works.
   *
   * Returns false (and removes nothing) when the last message is not an
   * assistant reply, so a mistaken rollback can never eat the user's message.
   */
  popLastAssistant(): boolean;
}

export function createInMemoryHistory(initial: ChatMessage[] = []): History {
  let messages: ChatMessage[] = [...initial];

  return {
    snapshot(): ChatMessage[] {
      return messages.map((message) => ({ ...message }));
    },
    append(message: ChatMessage): void {
      messages = [...messages, { ...message }];
    },
    replaceAll(next: ChatMessage[]): void {
      messages = next.map((message) => ({ ...message }));
    },
    clear(): void {
      messages = [];
    },
    get length(): number {
      return messages.length;
    },
    popLastAssistant(): boolean {
      const last = messages[messages.length - 1];
      if (last?.role !== 'assistant') return false;
      messages = messages.slice(0, -1);
      return true;
    },
  };
}
