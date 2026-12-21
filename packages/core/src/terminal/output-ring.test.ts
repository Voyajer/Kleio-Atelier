/**
 * Unit tests for the bounded ring buffer (stage 2c item 1).
 *
 * The ring owns the MONOTONIC cursor (decision 013): the protocol carries a
 * byte-sequence number, and a tab that opens later must be able to catch up
 * from a cursor. These tests pin:
 *
 * - the cursor is monotonic and never decreases, even after trimming;
 * - `read(since)` returns exactly the bytes after `since`;
 * - a `read` with a cursor older than the held region is honest
 *   (`truncated: true`), not a silent partial replay;
 * - the ring drops the OLDEST bytes when it overflows;
 * - `reset` clears everything (a killed terminal starts fresh).
 */

import { describe, expect, it } from 'vitest';

import { OUTPUT_RING_MAX_BYTES, createOutputRing } from './output-ring.js';

describe('output ring (stage 2c item 1)', () => {
  it('starts empty: written 0, oldest 0, read returns nothing', () => {
    const ring = createOutputRing();
    expect(ring.written()).toBe(0);
    expect(ring.oldestCursor()).toBe(0);
    expect(ring.read(0)).toEqual({ data: '', truncated: false });
    expect(ring.hasDropped()).toBe(false);
  });

  it('append returns the MONOTONIC cursor at the chunk end', () => {
    const ring = createOutputRing();
    expect(ring.append('abc')).toBe(3);
    expect(ring.append('de')).toBe(5);
    expect(ring.written()).toBe(5);
    expect(ring.oldestCursor()).toBe(0);
  });

  it('read(since) returns exactly the bytes after since', () => {
    const ring = createOutputRing();
    ring.append('hello ');
    ring.append('world');
    expect(ring.read(0).data).toBe('hello world');
    expect(ring.read(6).data).toBe('world');
    expect(ring.read(11).data).toBe('');
    expect(ring.read(11).truncated).toBe(false);
  });

  it('counts BYTES not characters (utf8)', () => {
    const ring = createOutputRing();
    // 'é' is 2 utf8 bytes, '€' is 3, an astral char is 4.
    expect(ring.append('é€')).toBe(5);
    expect(ring.append('\u{1f600}')).toBe(9); // grinning face, 4 bytes
  });

  it('drops the OLDEST bytes when it overflows, and reports the gap', () => {
    const ring = createOutputRing({ maxBytes: 10 });
    ring.append('01234'); // cursor 5
    ring.append('56789'); // cursor 10
    ring.append('abcde'); // cursor 15 — trims the first chunk (held 5 > 10)
    expect(ring.written()).toBe(15);
    expect(ring.oldestCursor()).toBe(5);
    expect(ring.hasDropped()).toBe(true);
    // The held bytes are the last two chunks.
    expect(ring.read(5).data).toBe('56789abcde');
    // A cursor older than the held region is honest about the gap.
    const read = ring.read(0);
    expect(read.truncated).toBe(true);
    expect(read.data).toBe('56789abcde');
  });

  it('a read with since === oldestCursor is NOT truncated', () => {
    const ring = createOutputRing({ maxBytes: 10 });
    ring.append('01234');
    ring.append('56789');
    ring.append('abcde'); // trims the first chunk
    expect(ring.read(ring.oldestCursor()).truncated).toBe(false);
  });

  it('reset clears everything', () => {
    const ring = createOutputRing();
    ring.append('some bytes');
    ring.reset();
    expect(ring.written()).toBe(0);
    expect(ring.oldestCursor()).toBe(0);
    expect(ring.hasDropped()).toBe(false);
    expect(ring.read(0)).toEqual({ data: '', truncated: false });
  });

  it('the default bound is OUTPUT_RING_MAX_BYTES (256 KiB)', () => {
    expect(OUTPUT_RING_MAX_BYTES).toBe(256 * 1024);
    const ring = createOutputRing();
    // A chunk larger than the whole bound is kept INTACT (the newest chunk is
    // never dropped): an honest over-cap hold, not a silent empty read.
    const big = 'x'.repeat(OUTPUT_RING_MAX_BYTES + 100);
    const cursor = ring.append(big);
    expect(cursor).toBe(OUTPUT_RING_MAX_BYTES + 100);
    expect(ring.hasDropped()).toBe(false);
    expect(ring.read(0).data).toBe(big);
  });
});
