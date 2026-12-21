/**
 * The bounded ring buffer for one terminal's raw output (stage 2c item 1).
 *
 * A tab that opens later must be able to CATCH UP from a cursor (decision
 * 013), so the manager keeps the raw bytes each terminal produced — bounded,
 * because a chatty shell must not grow the core's memory without limit. When
 * the ring overflows it drops the OLDEST bytes and reports that a gap exists,
 * so a client whose cursor fell behind the dropped region is told honestly
 * (`truncated: true`) instead of being handed a silent, incomplete replay.
 *
 * The buffer counts BYTES (utf8 length of the chunk), not characters: the
 * cursor the protocol carries (`terminal-output.cursor`) is a byte-sequence
 * number, and the ring must be able to answer "give me everything after byte
 * N" exactly.
 *
 * This module is pure logic — no Node, no Electron, no timers — so it is
 * unit-testable in isolation and stays inside core's import boundary
 * (DESIGN.md §3).
 */

/** One stored chunk: the bytes themselves and the cursor at their end. */
interface RingChunk {
  /** The raw text chunk as the pty produced it. */
  data: string;
  /** The byte-sequence number at the END of this chunk. */
  endCursor: number;
}

/** What a `read` returned: the bytes, and whether the ring dropped anything. */
export interface RingRead {
  /** The concatenated chunks with `endCursor > since`, in order. */
  data: string;
  /** True when bytes older than `since` were already dropped from the ring. */
  truncated: boolean;
}

export interface OutputRingOptions {
  /** Maximum bytes the ring keeps. Defaults to OUTPUT_RING_MAX_BYTES. */
  maxBytes?: number;
}

/**
 * The ring tracks TWO numbers, and the difference matters:
 *
 * - `written` — the total bytes ever appended. MONOTONIC: it never decreases,
 *   even when the ring trims. This is the cursor the protocol carries
 *   (`terminal-output.cursor`) and the cursor a tab passes to `read`: it is
 *   the position at the END of the newest byte, a stable identity for "how
 *   far has this terminal got".
 * - the held region — the bytes still in the ring, from `oldestCursor` to
 *   `written`. When the ring trims, `oldestCursor` moves forward; `written`
 *   does not.
 *
 * A `read(since)` with `since < oldestCursor` is therefore honest about the
 * gap (`truncated: true`) instead of silently returning a partial replay.
 */

/** Default bound: 256 KiB of raw output per terminal. Documented constant. */
export const OUTPUT_RING_MAX_BYTES = 256 * 1024;

/** Byte length of a string, matching how the cursor is computed (utf8). */
function byteLength(text: string): number {
  // The host decodes utf8; counting code units over-counts for astral
  // characters. The cursor only needs to be a stable per-terminal sequence
  // number, so a conservative utf8 length is used and the same function is
  // used everywhere (append, read, oldestCursor) — consistency is what makes
  // the cursor exact, not the specific count.
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      // Surrogate pair: one astral code point, four utf8 bytes.
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Create a bounded ring buffer. `append` stores one chunk and returns the
 * cursor at its end; `read(since)` returns everything after `since` plus
 * whether older bytes were dropped; `reset` clears it (a terminal that was
 * killed and re-created starts fresh, and a UI re-render after `truncated`
 * discards its own view).
 */
export interface OutputRing {
  /** Store one chunk; returns the MONOTONIC cursor at the chunk's end. */
  append(data: string): number;
  /** Everything after `since`, in order, plus whether a gap exists. */
  read(since: number): RingRead;
  /** The cursor of the oldest byte still held (0 when empty). */
  oldestCursor(): number;
  /** The total bytes ever appended — the monotonic "how far" cursor. */
  written(): number;
  /** True when the ring has dropped bytes at some point. */
  hasDropped(): boolean;
  /** Clear everything. */
  reset(): void;
}

export function createOutputRing(options: OutputRingOptions = {}): OutputRing {
  const maxBytes = options.maxBytes ?? OUTPUT_RING_MAX_BYTES;
  const chunks: RingChunk[] = [];
  let heldBytes = 0;
  let writtenBytes = 0;
  let dropped = false;

  const trim = (): void => {
    // The NEWEST chunk is never dropped: a chunk larger than the whole bound
    // (a single huge write) stays held intact rather than being discarded
    // while the ring reports an empty, un-truncated read — an honest over-cap
    // hold beats a silent lie. Older chunks are dropped to make room.
    while (heldBytes > maxBytes && chunks.length > 1) {
      const first = chunks[0];
      if (first === undefined) break;
      chunks.shift();
      heldBytes -= byteLength(first.data);
      dropped = true;
    }
  };

  return {
    append(data: string): number {
      const length = byteLength(data);
      // The chunk's end cursor is its position in the MONOTONIC stream, not
      // the held region: a trimmed ring still reports where the chunk ended.
      const endCursor = writtenBytes + length;
      chunks.push({ data, endCursor });
      heldBytes += length;
      writtenBytes = endCursor;
      trim();
      return endCursor;
    },
    read(since: number): RingRead {
      // The oldest held byte starts at oldestCursor. If the caller asks for a
      // cursor older than that, bytes were dropped before what we hold.
      const truncated = chunks.length > 0 ? since < oldestCursorImpl() : false;
      const parts: string[] = [];
      for (const chunk of chunks) {
        if (chunk.endCursor > since) parts.push(chunk.data);
      }
      return { data: parts.join(''), truncated };
    },
    oldestCursor(): number {
      return oldestCursorImpl();
    },
    written(): number {
      return writtenBytes;
    },
    hasDropped(): boolean {
      return dropped;
    },
    reset(): void {
      chunks.length = 0;
      heldBytes = 0;
      writtenBytes = 0;
      dropped = false;
    },
  };

  /** Cursor of the oldest held byte: everything before it is gone. */
  function oldestCursorImpl(): number {
    const first = chunks[0];
    if (first === undefined) return 0;
    return first.endCursor - byteLength(first.data);
  }
}
