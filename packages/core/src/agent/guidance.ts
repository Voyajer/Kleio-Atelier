import type { ChatMessage } from '@kleio/protocol';

/**
 * The guidance hook of the agent loop (STAGE-2.md 2b item 2, DESIGN.md §5:
 * "A per-chat controller handles guide / queue / interrupt").
 *
 * Between model steps the loop asks this for whatever the user queued while
 * the turn was running — a new instruction, a correction, "actually, do this
 * instead". The hook is handed IN per chat; the core keeps no global queue
 * (DESIGN.md §5: "The loop only emits events. No global state.").
 *
 * `takeGuidance` DRAINS: each queued message is delivered exactly once. The
 * stage-2b implementation is the in-memory queue the chat's own `runChat`
 * path feeds through `queueGuidance`; a UI with a real input box can replace
 * it later without the loop changing.
 */
export interface Guidance {
  /** Take the queued guidance messages for this chat, oldest first. Drains. */
  takeGuidance(): ChatMessage[];
  /** Queue one guidance message for the next step boundary of this chat. */
  queueGuidance(message: ChatMessage): void;
}

/**
 * The in-memory guidance queue: one per chat, created by the service. No
 * timers, no persistence — a message queued while no turn is running simply
 * waits in the queue until the next turn's first step boundary drains it.
 */
export function createGuidance(): Guidance {
  const queue: ChatMessage[] = [];
  return {
    takeGuidance(): ChatMessage[] {
      const taken = [...queue];
      queue.length = 0;
      return taken;
    },
    queueGuidance(message: ChatMessage): void {
      queue.push(message);
    },
  };
}
