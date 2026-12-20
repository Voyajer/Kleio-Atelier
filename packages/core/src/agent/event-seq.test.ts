import { describe, expect, it } from 'vitest';
import { coreEventSchema, type CoreEvent } from '@kleio/protocol';

import { createChatEventSink, createChatEventSinkRegistry } from './event-seq.js';

/**
 * Stage 2b item 4: the per-chat `seq` counter has ONE owner, and EVERY core
 * event is stamped through it — including the approval events, which used to be
 * built with a hardcoded `seq: 0` and bypassed the counter entirely.
 *
 * These tests pin the counter's contract directly (the first value, monotonic
 * uniqueness, no gaps) and the registry's one-sink-per-chat guarantee, so the
 * approvals routing is proved against the same code the app runs.
 */

/** A collected-events array that validates every event like production does. */
function collector(): { events: CoreEvent[] } {
  const events: CoreEvent[] = [];
  return { events };
}

describe('createChatEventSink', () => {
  it('stamps the first event with seq 0 — the existing convention is preserved', () => {
    // event-seq.ts starts its counter at -1 and increments before emitting, so
    // the FIRST event of a chat is seq 0. Stage 2b item 4 asks that the first
    // seq per chat stay consistent with that scheme; this pins it.
    const { events } = collector();
    const sink = createChatEventSink({
      agentId: 'main',
      chatId: 'chat-1',
      forward: (event) => events.push(coreEventSchema.parse(event)),
    });

    sink.emit({ type: 'status', status: 'connecting' });

    expect(events).toHaveLength(1);
    const first = events[0];
    expect(first?.type === 'status' ? first.seq : -1).toBe(0);
  });

  it('hands out 0, 1, 2, … with no repeats and no gaps for the life of the chat', () => {
    const { events } = collector();
    const sink = createChatEventSink({
      agentId: 'main',
      chatId: 'chat-1',
      forward: (event) => events.push(coreEventSchema.parse(event)),
    });

    for (let i = 0; i < 5; i += 1) {
      sink.emit({ type: 'status', status: 'streaming', detail: `d${String(i)}` });
    }

    const seqs = events.map((event) => event.seq);
    expect(seqs).toEqual([0, 1, 2, 3, 4]);
    // The invariant stated independently of the exact numbers.
    expect(new Set(seqs).size).toBe(seqs.length);
    for (const [index, seq] of seqs.entries()) {
      expect(seq).toBe(index);
    }
  });

  it('each sink counts independently — one chat does not disturb another', () => {
    const a: CoreEvent[] = [];
    const b: CoreEvent[] = [];
    const sinkA = createChatEventSink({
      agentId: 'main',
      chatId: 'chat-a',
      forward: (event) => a.push(coreEventSchema.parse(event)),
    });
    const sinkB = createChatEventSink({
      agentId: 'main',
      chatId: 'chat-b',
      forward: (event) => b.push(coreEventSchema.parse(event)),
    });

    sinkA.emit({ type: 'status', status: 'connecting' });
    sinkA.emit({ type: 'status', status: 'streaming' });
    sinkB.emit({ type: 'status', status: 'connecting' });

    expect(a.map((event) => event.seq)).toEqual([0, 1]);
    expect(b.map((event) => event.seq)).toEqual([0]);
  });
});

describe('createChatEventSinkRegistry (stage 2b item 4)', () => {
  it('hands out the SAME sink for one chat, so every event shares one counter', () => {
    const { events } = collector();
    const registry = createChatEventSinkRegistry({
      agentId: 'main',
      forward: (event) => events.push(coreEventSchema.parse(event)),
    });

    const first = registry.sinkFor('chat-1');
    const second = registry.sinkFor('chat-1');
    expect(second).toBe(first);

    first.emit({ type: 'status', status: 'connecting' });
    second.emit({ type: 'status', status: 'streaming' });

    expect(events.map((event) => event.seq)).toEqual([0, 1]);
  });

  it('keeps one counter per chat — two chats interleave on their own sequences', () => {
    const events: CoreEvent[] = [];
    const registry = createChatEventSinkRegistry({
      agentId: 'main',
      forward: (event) => events.push(coreEventSchema.parse(event)),
    });

    registry.sinkFor('chat-a').emit({ type: 'status', status: 'connecting' });
    registry.sinkFor('chat-b').emit({ type: 'status', status: 'connecting' });
    registry.sinkFor('chat-a').emit({ type: 'status', status: 'streaming' });

    const a = events.filter((event) => event.chatId === 'chat-a');
    const b = events.filter((event) => event.chatId === 'chat-b');
    expect(a.map((event) => event.seq)).toEqual([0, 1]);
    expect(b.map((event) => event.seq)).toEqual([0]);
  });

  it('creates a sink lazily for a chat that has no state yet', () => {
    // A request can precede any chat event; it must still get a numbered,
    // validated event rather than bypassing the scheme.
    const { events } = collector();
    const registry = createChatEventSinkRegistry({
      agentId: 'main',
      forward: (event) => events.push(coreEventSchema.parse(event)),
    });

    registry.sinkFor('fresh-chat').emit({ type: 'status', status: 'connecting' });

    expect(events).toHaveLength(1);
    expect(events[0]?.chatId).toBe('fresh-chat');
    expect(events[0]?.type === 'status' ? events[0].seq : -1).toBe(0);
  });

  it('stamps agentId, chatId and seq, and validates every event against the protocol', () => {
    // The forwarder parses with coreEventSchema, so an event that reached here
    // is guaranteed valid protocol data — the same guarantee production relies
    // on. A malformed payload would throw here instead of crossing IPC.
    const { events } = collector();
    const registry = createChatEventSinkRegistry({
      agentId: 'agent-7',
      forward: (event) => events.push(coreEventSchema.parse(event)),
    });

    registry.sinkFor('chat-9').emit({ type: 'status', status: 'idle' });

    expect(events[0]).toMatchObject({ agentId: 'agent-7', chatId: 'chat-9', seq: 0 });
  });
});
