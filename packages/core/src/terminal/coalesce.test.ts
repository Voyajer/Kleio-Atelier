/**
 * Unit tests for the output coalescer (stage 2c item 1, decision 013).
 *
 * The coalescer buffers chunks and flushes on the TIME bound (~30 ms, via the
 * injected scheduler) or the SIZE bound (a batch never grows past the cap).
 * These tests pin:
 *
 * - chunks are buffered, not emitted, until a bound fires;
 * - the size bound returns true immediately (the caller flushes now);
 * - the time bound fires through the injected timer (fake timers);
 * - flush() returns the buffered bytes and empties the buffer;
 * - reset() drops everything without emitting;
 * - an empty feed never arms a timer.
 */

import { describe, expect, it } from 'vitest';

import {
  COALESCE_INTERVAL_MS,
  COALESCE_MAX_BATCH_BYTES,
  createCoalescer,
  type CoalesceTimer,
} from './coalesce.js';

/** A fake scheduler: records the armed callbacks, fires them on demand. */
function fakeScheduler(): {
  scheduleTimer: (delayMs: number, callback: () => void) => CoalesceTimer;
  cancelTimer: (handle: CoalesceTimer) => void;
  fire: () => void;
  armed: () => number;
} {
  let armedCount = 0;
  let callback: (() => void) | null = null;
  return {
    scheduleTimer: (_delayMs, cb) => {
      armedCount += 1;
      callback = cb;
      return cb;
    },
    cancelTimer: () => {
      callback = null;
    },
    fire: () => {
      const cb = callback;
      callback = null;
      cb?.();
    },
    armed: () => armedCount,
  };
}

describe('coalescer (stage 2c item 1)', () => {
  it('the defaults are the documented numbers', () => {
    expect(COALESCE_INTERVAL_MS).toBe(30);
    expect(COALESCE_MAX_BATCH_BYTES).toBe(64 * 1024);
  });

  it('buffers a small chunk and arms the time bound', () => {
    const scheduler = fakeScheduler();
    let flushes = 0;
    const coalescer = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => {
        flushes += 1;
      },
    });
    expect(coalescer.feed('hello')).toBe(false);
    expect(coalescer.pending()).toBe(true);
    expect(scheduler.armed()).toBe(1);
    expect(flushes).toBe(0);
  });

  it('the time bound fires through the injected timer', () => {
    const scheduler = fakeScheduler();
    let flushes = 0;
    const coalescer = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => {
        flushes += 1;
      },
    });
    coalescer.feed('hello');
    scheduler.fire();
    expect(flushes).toBe(1);
  });

  it('the size bound returns true immediately', () => {
    const scheduler = fakeScheduler();
    const coalescer = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => undefined,
      maxBatchBytes: 10,
    });
    // The size bound hits: feed returns true (the caller flushes now) and the
    // bytes stay buffered until the caller's flush.
    expect(coalescer.feed('0123456789')).toBe(true);
    expect(coalescer.pending()).toBe(true);
    expect(coalescer.flush()).toBe('0123456789');
    // A later chunk below the cap is buffered, not flushed.
    expect(coalescer.feed('abc')).toBe(false);
    expect(coalescer.pending()).toBe(true);
  });

  it('flush() returns the buffered bytes and empties the buffer', () => {
    const scheduler = fakeScheduler();
    const coalescer = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => undefined,
    });
    coalescer.feed('hello ');
    coalescer.feed('world');
    expect(coalescer.flush()).toBe('hello world');
    expect(coalescer.pending()).toBe(false);
    expect(coalescer.flush()).toBe('');
  });

  it('flush() cancels a pending time-bound timer', () => {
    const scheduler = fakeScheduler();
    const coalescer = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => undefined,
    });
    coalescer.feed('hello');
    coalescer.flush();
    // After the flush the timer is disarmed: firing it must NOT emit.
    let flushes = 0;
    const second = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => {
        flushes += 1;
      },
    });
    second.feed('x');
    second.flush();
    scheduler.fire();
    expect(flushes).toBe(0);
  });

  it('reset() drops everything without emitting', () => {
    const scheduler = fakeScheduler();
    let flushes = 0;
    const coalescer = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => {
        flushes += 1;
      },
    });
    coalescer.feed('hello');
    coalescer.reset();
    expect(coalescer.pending()).toBe(false);
    scheduler.fire();
    expect(flushes).toBe(0);
  });

  it('an empty feed never arms a timer and returns false', () => {
    const scheduler = fakeScheduler();
    const coalescer = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => undefined,
    });
    expect(coalescer.feed('')).toBe(false);
    expect(scheduler.armed()).toBe(0);
    expect(coalescer.pending()).toBe(false);
  });

  it('a timer is armed at most once while bytes are buffered', () => {
    const scheduler = fakeScheduler();
    const coalescer = createCoalescer({
      scheduleTimer: scheduler.scheduleTimer,
      cancelTimer: scheduler.cancelTimer,
      onFlush: () => undefined,
    });
    coalescer.feed('a');
    coalescer.feed('b');
    coalescer.feed('c');
    expect(scheduler.armed()).toBe(1);
  });
});
