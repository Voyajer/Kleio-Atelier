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
  };
}
