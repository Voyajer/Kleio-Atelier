import type { ChatMessage } from '@kleio/protocol';

/**
 * In-memory conversation history for stage 1. Nothing is persisted yet (that is
 * stage 3); this only has to hold messages for the running chat and hand them to
 * the model client in order.
 */
export interface History {
  /** Messages so far, oldest first. A copy, so callers cannot mutate it. */
  snapshot(): ChatMessage[];
  append(message: ChatMessage): void;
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
