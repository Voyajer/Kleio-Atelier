/**
 * The output coalescer for the `terminal-output` event (stage 2c item 1,
 * decision 013).
 *
 * "Coalesce by time (~30 ms) and by size, cap each batch, keep a BOUNDED RING
 * BUFFER per terminal so a tab opened later can catch up from a cursor, and
 * never let this stream delay chat events or the emergency stop."
 *
 * The pty delivers bytes in arbitrary chunks; a chatty shell (a build log, a
 * `yes`) would emit one event per chunk and drown the chat events. The
 * coalescer buffers incoming chunks and flushes a BATCH when either bound is
 * hit:
 *
 * - TIME: ~30 ms since the last flush (the addendum's number). The manager
 *   supplies the timer through the injected scheduler (the same shape as
 *   `ApprovalsOptions.scheduleTimer`), so the core never names `setTimeout`.
 * - SIZE: a batch is capped at COALESCE_MAX_BATCH_BYTES; once reached it is
 *   flushed immediately, so one huge write never waits for the timer and no
 *   batch ever grows without bound.
 *
 * A flush produces ONE `terminal-output` event payload (the manager stamps
 * the cursor and emits through the chat's sink). Empty buffers flush to
 * nothing — an empty batch never travels (the protocol requires a non-empty
 * chunk).
 *
 * The coalescer is PURE with respect to timers: it is fed chunks, it asks the
 * injected scheduler for the time bound, and `flush()` is called by the
 * scheduler's callback or by the size bound. Tests inject fake timers.
 */

/** The time bound between flushes, in milliseconds (decision 013: ~30 ms). */
export const COALESCE_INTERVAL_MS = 30;

/** The size cap for one batch, in bytes. A batch never grows past this. */
export const COALESCE_MAX_BATCH_BYTES = 64 * 1024;

/** Opaque handle for a scheduled flush, so the manager can cancel it. */
export type CoalesceTimer = unknown;

export interface CoalesceOptions {
  /** Arm the time-bound flush. REQUIRED — the core cannot name setTimeout. */
  scheduleTimer: (delayMs: number, callback: () => void) => CoalesceTimer;
  /** Disarm a scheduled flush. REQUIRED. */
  cancelTimer: (handle: CoalesceTimer) => void;
  /**
   * What the time bound does when it fires: the manager's flush (stamps the
   * cursor, emits the event through the chat's sink). The coalescer itself
   * never emits — it only buffers — so the emit path stays in one place.
   */
  onFlush: () => void;
  /** Time bound in ms. Defaults to COALESCE_INTERVAL_MS. */
  intervalMs?: number;
  /** Size cap in bytes. Defaults to COALESCE_MAX_BATCH_BYTES. */
  maxBatchBytes?: number;
  /** Byte length of a string. Defaults to the ring's utf8 count. */
  byteLength?: (text: string) => number;
}

export interface Coalescer {
  /**
   * Feed one raw chunk. Returns true when the chunk immediately completed a
   * batch (the size bound was hit) so the caller can flush now; false means
   * the chunk is buffered and the time bound will flush it.
   */
  feed(chunk: string): boolean;
  /** Flush the buffered bytes now (the time bound fired, or the caller is done). */
  flush(): string;
  /** Drop everything buffered without emitting (a terminal was killed). */
  reset(): void;
  /** True when bytes are buffered. */
  pending(): boolean;
}

/** Default utf8 byte count, shared with the ring buffer's logic. */
function defaultByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function createCoalescer(options: CoalesceOptions): Coalescer {
  const intervalMs = options.intervalMs ?? COALESCE_INTERVAL_MS;
  const maxBatchBytes = options.maxBatchBytes ?? COALESCE_MAX_BATCH_BYTES;
  const byteLength = options.byteLength ?? defaultByteLength;

  let buffered = '';
  let bufferedBytes = 0;
  let timer: CoalesceTimer | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      options.cancelTimer(timer);
      timer = null;
    }
  };

  const armTimer = (): void => {
    if (timer === null) {
      timer = options.scheduleTimer(intervalMs, () => {
        timer = null;
        // The time bound fired: hand the buffered bytes to the manager's
        // flush, which stamps the cursor and emits. The coalescer never emits
        // by itself, so the emit path stays in exactly one place.
        options.onFlush();
      });
    }
  };

  return {
    feed(chunk: string): boolean {
      if (chunk.length === 0) return false;
      buffered += chunk;
      bufferedBytes += byteLength(chunk);
      armTimer();
      if (bufferedBytes >= maxBatchBytes) {
        // Size bound hit: the caller flushes now (the return value tells it).
        return true;
      }
      return false;
    },
    flush(): string {
      clearTimer();
      const out = buffered;
      buffered = '';
      bufferedBytes = 0;
      return out;
    },
    reset(): void {
      clearTimer();
      buffered = '';
      bufferedBytes = 0;
    },
    pending(): boolean {
      return buffered.length > 0;
    },
  };
}
