import { describe, expect, it } from 'vitest';

import { createInMemoryHistory } from '../history/in-memory-history.js';
import type { ChatMessage } from '@kleio/protocol';

import {
  createPartialWriter,
  DEFAULT_PARTIAL_INTERVAL_MS,
  DEFAULT_PARTIAL_MIN_BYTES,
} from './partial-writer.js';

/**
 * Stage 3a item 3 (decision 032): the streaming partial writer. The throttle
 * is the whole point — the first feed always writes, after that only the
 * 2 s interval or the 2 KB byte gate does, and NEVER per delta. The clock
 * and both thresholds are injected, so these tests drive the gates with a
 * fake clock instead of sleeping.
 */

/**
 * A history that records every upsertPartial / clearPartial call. The two
 * optional methods are declared explicitly (the real DB history implements
 * them; the in-memory one does not), so the writer's guard sees them and
 * the recording is faithful to the production shape.
 */
function recordingHistory(): {
  upserts: Array<{ message: ChatMessage; meta: Record<string, unknown> }>;
  clears: Array<Record<string, unknown>>;
  history: ReturnType<typeof createInMemoryHistory> & {
    upsertPartial(
      message: ChatMessage,
      meta: import('../history/in-memory-history.js').HistoryAppendMeta,
    ): void;
    clearPartial(
      meta: Pick<import('../history/in-memory-history.js').HistoryAppendMeta, 'turnId' | 'step'>,
    ): void;
  };
} {
  const upserts: Array<{ message: ChatMessage; meta: Record<string, unknown> }> = [];
  const clears: Array<Record<string, unknown>> = [];
  const history = createInMemoryHistory();
  return {
    upserts,
    clears,
    history: Object.assign(history, {
      upsertPartial(
        message: ChatMessage,
        meta: import('../history/in-memory-history.js').HistoryAppendMeta,
      ): void {
        upserts.push({ message, meta: meta as Record<string, unknown> });
      },
      clearPartial(
        meta: Pick<import('../history/in-memory-history.js').HistoryAppendMeta, 'turnId' | 'step'>,
      ): void {
        clears.push(meta as Record<string, unknown>);
      },
    }),
  };
}

/** A clock the test moves by hand. */
function fakeClock(start = 0): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe('createPartialWriter throttle (stage 3a item 3, decision 032)', () => {
  it('the first feed always writes, whatever the clock says', () => {
    const clock = fakeClock(10_000);
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('Hello', '', 0);
    expect(rec.upserts).toHaveLength(1);
    expect(rec.upserts[0]?.message.content).toBe('Hello');
    expect(rec.upserts[0]?.meta.status).toBe('incomplete');
    expect(rec.upserts[0]?.meta.step).toBe(0);
  });

  it('never writes per delta: the second feed inside the window writes nothing', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('Hello', '', 0);
    expect(rec.upserts).toHaveLength(1);
    // 100 ms later, well inside the 2 s window and far under 2 KB: no write.
    clock.advance(100);
    writer.feed('Hello world', '', 0);
    expect(rec.upserts).toHaveLength(1);
    clock.advance(100);
    writer.feed('Hello world again', '', 0);
    expect(rec.upserts).toHaveLength(1);
  });

  it('the interval gate writes once the window has passed', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('Hello', '', 0);
    expect(rec.upserts).toHaveLength(1);
    clock.advance(DEFAULT_PARTIAL_INTERVAL_MS);
    writer.feed('Hello world', '', 0);
    expect(rec.upserts).toHaveLength(2);
    expect(rec.upserts[1]?.message.content).toBe('Hello world');
  });

  it('the byte gate writes once 2 KB has accumulated since the last write', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('x'.repeat(100), '', 0);
    expect(rec.upserts).toHaveLength(1);
    // Still inside the window, but under the byte gate: no write.
    clock.advance(500);
    writer.feed('x'.repeat(100), '', 0);
    expect(rec.upserts).toHaveLength(1);
    // Past 2 KB total since the last write: the byte gate fires.
    clock.advance(500);
    writer.feed('x'.repeat(DEFAULT_PARTIAL_MIN_BYTES), '', 0);
    expect(rec.upserts).toHaveLength(2);
  });

  it('the reasoning rides the meta, not the wire message', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('Hello', 'thinking hard', 0);
    expect(rec.upserts[0]?.message).toEqual({ role: 'assistant', content: 'Hello' });
    expect(rec.upserts[0]?.meta.reasoning).toBe('thinking hard');
  });

  it('a step boundary restarts the accumulation and the throttle', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('step zero', '', 0);
    expect(rec.upserts).toHaveLength(1);
    // A new step: the first feed of it always writes, with the new step.
    writer.feed('step one', '', 1);
    expect(rec.upserts).toHaveLength(2);
    expect(rec.upserts[1]?.meta.step).toBe(1);
    expect(rec.upserts[1]?.message.content).toBe('step one');
  });

  it('wrote() reports whether a partial row exists', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    expect(writer.wrote()).toBe(false);
    writer.feed('Hello', '', 0);
    expect(writer.wrote()).toBe(true);
  });
});

describe('createPartialWriter adopt / finalise (stage 3a item 3, decision 032)', () => {
  it('adopt writes the tool_calls message immediately, incomplete', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    const message: ChatMessage = {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call-0-0', type: 'function', function: { name: 'echo', arguments: '{}' } },
      ],
    };
    writer.adopt(message, 0, 'turn-1');
    expect(rec.upserts).toHaveLength(1);
    expect(rec.upserts[0]?.message).toEqual(message);
    expect(rec.upserts[0]?.meta.status).toBe('incomplete');
    expect(rec.upserts[0]?.meta.turnId).toBe('turn-1');
    expect(rec.upserts[0]?.meta.step).toBe(0);
  });

  it('finalise on an error clears the partial row', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('partial', '', 0);
    writer.finalise('error', 'turn-1', 0);
    expect(rec.clears).toHaveLength(1);
    expect(rec.clears[0]).toEqual({ turnId: 'turn-1', step: 0 });
  });

  it('finalise on any other result leaves the row for the final append', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('partial', '', 0);
    for (const result of ['done', 'stopped', 'step-limit', 'invalid-arguments-brake'] as const) {
      writer.finalise(result, 'turn-1', 0);
    }
    expect(rec.clears).toHaveLength(0);
  });

  it('a stopped finalise marks the cause for the promote (item 4)', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('partial', '', 0);
    writer.finalise('stopped', 'turn-1', 0);
    // The next write after a stop finalise carries the cause, so the final
    // append promotes the row with `stopped` — the honest user-stop reason.
    clock.advance(DEFAULT_PARTIAL_INTERVAL_MS);
    writer.feed('partial grew', '', 0);
    expect(rec.upserts[1]?.meta.incompleteCause).toBe('stopped');
  });

  it('a loop finalise marks the loop cause (item 4)', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('partial', '', 0);
    writer.finalise('tool-loop', 'turn-1', 0);
    clock.advance(DEFAULT_PARTIAL_INTERVAL_MS);
    writer.feed('partial grew', '', 0);
    expect(rec.upserts[1]?.meta.incompleteCause).toBe('loop');
  });

  it('a done finalise carries NO cause (item 4)', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.feed('partial', '', 0);
    writer.finalise('done', 'turn-1', 0);
    clock.advance(DEFAULT_PARTIAL_INTERVAL_MS);
    writer.feed('partial grew', '', 0);
    expect(rec.upserts[1]?.meta.incompleteCause).toBeUndefined();
  });

  it('a second finalise resets a stale cause (item 4)', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    writer.finalise('stopped', 'turn-1', 0);
    writer.finalise('done', 'turn-1', 1);
    clock.advance(DEFAULT_PARTIAL_INTERVAL_MS);
    writer.feed('fresh', '', 1);
    expect(rec.upserts[0]?.meta.incompleteCause).toBeUndefined();
  });

  it('finalise is safe when nothing was ever written', () => {
    const clock = fakeClock();
    const rec = recordingHistory();
    const writer = createPartialWriter({ history: rec.history, now: clock.now });
    expect(() => writer.finalise('error', 'turn-1', 0)).not.toThrow();
    expect(rec.clears).toHaveLength(1);
  });

  it('an in-memory history (no optional methods) is a clean no-op', () => {
    const clock = fakeClock();
    const history = createInMemoryHistory();
    const writer = createPartialWriter({ history, now: clock.now });
    expect(() => {
      writer.feed('partial', '', 0);
      writer.finalise('error', 'turn-1', 0);
    }).not.toThrow();
    // Nothing was stored: the memory history has no partial rows.
    expect(history.snapshot()).toEqual([]);
  });
});
