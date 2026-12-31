import type { ChatMessage } from '@kleio/protocol';

import type { History, HistoryAppendMeta } from '../history/in-memory-history.js';

/**
 * The streaming partial writer (stage 3a item 3, decision 032).
 *
 * A turn's reply is written to the history only when it ENDS. A SIGKILL
 * between the model call and the turn end loses everything the model had
 * said. This writer accumulates the stream and writes the in-progress
 * assistant message as an `incomplete` row THROTTLED: the first feed always
 * writes, after that a write happens only when at least `intervalMs`
 * (default 2000) elapsed since the last write OR at least `minBytes`
 * (default 2048) accumulated since it. It never writes per delta — the
 * check runs per chunk, the write is gated.
 *
 * The clock and the thresholds are injected; tests drive them with a fake
 * clock. The writer holds no timers of its own: `feed` is called from the
 * stream loop, and the throttle decides whether that call writes.
 *
 * Lifecycle (run-turn.ts):
 * - `feed(text, reasoning, step)` — after every chunk of a model step.
 * - `adopt(message, step)` — when the step asks for tool calls: the
 *   assistant tool_calls message becomes the in-progress row, so a kill
 *   mid-tool leaves the calls in the database for recovery to pair.
 * - `finalise(result, turnId, step)` — at the turn's end: an `error`
 *   result CLEARS the partial (the pinned "an error stores nothing" rule);
 *   any other result hands the row over — the final append promotes it in
 *   place (see chat-history.ts `promoteIfPartial`).
 * - `wrote()` — whether anything was written since the last feed, so the
 *   caller knows a partial row exists to recover.
 *
 * Stage 4 follow-up item 4: when the turn ends `stopped` or on a loop, the
 * final promote carries the cause on the row (`incomplete_cause`), so the
 * stored row says WHY it is incomplete — not just that it is. A row the
 * process never got to promote (a kill) keeps a NULL cause: the honest
 * "unknown, probably the restart", which is what it is.
 */

/** Options for {@link createPartialWriter}. */
export interface PartialWriterOptions {
  /** The history the partial rows are written through. */
  history: History;
  /** Clock for the interval throttle. Injected in tests; defaults to Date.now. */
  now?: () => number;
  /** Minimum milliseconds between two writes (default 2000). */
  intervalMs?: number;
  /** Minimum bytes accumulated since the last write (default 2048). */
  minBytes?: number;
}

export interface PartialWriter {
  /**
   * Record one streamed chunk. Writes the in-progress row when the throttle
   * says so (first feed always; then the interval or the byte gate). A feed
   * with nothing accumulated is a no-op.
   */
  feed(text: string, reasoning: string, step: number): void;
  /**
   * Adopt a message as the in-progress row (the tool phase's assistant
   * tool_calls message). Writes it immediately as `incomplete` — the calls
   * must be in the database BEFORE the first tool runs, so a kill mid-tool
   * leaves recovery something to pair.
   */
  adopt(message: ChatMessage, step: number, turnId: string | undefined): void;
  /**
   * End the writer's ownership of the row. An `error` result clears the
   * partial row; any other result leaves it for the final append to
   * promote. Safe to call when nothing was written.
   */
  finalise(
    result:
      | 'done'
      | 'stopped'
      | 'error'
      | 'step-limit'
      | 'invalid-arguments-brake'
      | 'tool-loop'
      | 'loop-detected',
    turnId: string | undefined,
    step: number,
  ): void;
  /** Whether a partial row exists for the current step (or was ever written). */
  wrote(): boolean;
}

/** The default throttle window (STAGE-3.md item 3: at least every 2 s). */
export const DEFAULT_PARTIAL_INTERVAL_MS = 2000;
/** The default byte gate (STAGE-3.md item 3: or 2 KB). */
export const DEFAULT_PARTIAL_MIN_BYTES = 2048;

/**
 * The message shape the writer stores for a partial: the assistant reply so
 * far, with the reasoning the model has streamed. The wire `ChatMessage`
 * carries text only; the reasoning rides the meta (the DB history stores it
 * as a reasoning part, decision 031).
 *
 * An adopted message (the tool phase's assistant tool_calls message) keeps
 * its `tool_calls` array — the calls ARE the row's content from the moment
 * the phase adopts it, so a kill mid-tool leaves them in the database for
 * recovery to pair (decision 032).
 */
function partialMessage(text: string, toolCalls: ChatMessage['tool_calls']): ChatMessage {
  const message: ChatMessage = { role: 'assistant', content: text };
  if (toolCalls !== undefined && toolCalls.length > 0) message.tool_calls = toolCalls;
  return message;
}

export function createPartialWriter(options: PartialWriterOptions): PartialWriter {
  const { history } = options;
  const now = options.now ?? (() => Date.now());
  const intervalMs = options.intervalMs ?? DEFAULT_PARTIAL_INTERVAL_MS;
  const minBytes = options.minBytes ?? DEFAULT_PARTIAL_MIN_BYTES;

  /** The step the writer currently owns; -1 before the first feed. */
  let step = -1;
  let turnId: string | undefined;
  let text = '';
  let reasoning = '';
  /** When the last write happened. Only meaningful once `hasWritten`. */
  let lastWriteAt = 0;
  /** How much has been written since the last write (the byte gate). */
  let bytesSinceWrite = 0;
  let hasWritten = false;
  /**
   * Whether the first feed of the current step has written yet. The first
   * feed ALWAYS writes (the stage spec: the reply is saved from the first
   * chunk), which the `lastWriteAt` arithmetic cannot express when the
   * injected clock starts at 0 — so the guarantee is an explicit flag, not
   * an accident of the clock's origin.
   */
  let firstFeedPending = true;
  /**
   * Stage 4 follow-up item 4: the cause the final `finalise` recorded, so
   * `causeFor()` can hand it to the final append. Undefined until a stop or
   * a loop is finalised — a `done` promote carries no cause.
   */
  let finalCause: 'stopped' | 'loop' | undefined;

  const metaFor = (): HistoryAppendMeta => ({
    ...(turnId !== undefined ? { turnId } : {}),
    step,
    status: 'incomplete',
    ...(reasoning.length > 0 ? { reasoning } : {}),
    ...(finalCause !== undefined ? { incompleteCause: finalCause } : {}),
  });

  /** The tool_calls an adopted message carries, if any (decision 032). */
  let adoptedToolCalls: ChatMessage['tool_calls'];

  const write = (): void => {
    if (step < 0 || history.upsertPartial === undefined) return;
    history.upsertPartial(partialMessage(text, adoptedToolCalls), metaFor());
    lastWriteAt = now();
    bytesSinceWrite = 0;
    hasWritten = true;
    firstFeedPending = false;
  };

  return {
    feed(nextText, nextReasoning, nextStep): void {
      // A step boundary: the new step owns a fresh row, so the accumulated
      // text and the throttle restart. (run-turn calls feed once per chunk
      // of the CURRENT step; a new step means the previous step ended.)
      if (nextStep !== step) {
        step = nextStep;
        text = '';
        reasoning = '';
        lastWriteAt = 0;
        bytesSinceWrite = 0;
        firstFeedPending = true;
      }
      text = nextText;
      reasoning = nextReasoning;
      bytesSinceWrite += nextText.length;
      // The first feed always writes; after that the interval or the byte
      // gate decides. Never per delta: the gate is the only writer.
      const elapsed = now() - lastWriteAt;
      if (firstFeedPending || elapsed >= intervalMs || bytesSinceWrite >= minBytes) {
        write();
      }
    },

    adopt(message, nextStep, nextTurnId): void {
      step = nextStep;
      turnId = nextTurnId;
      text = message.content;
      reasoning = '';
      adoptedToolCalls = message.tool_calls;
      bytesSinceWrite = 0;
      lastWriteAt = now();
      write();
    },

    finalise(result, nextTurnId, nextStep): void {
      turnId = nextTurnId;
      step = nextStep;
      // A new turn's finalise starts from a clean cause: the writer is
      // reused across turns, and a stale cause would be stamped on the
      // next turn's row.
      finalCause = undefined;
      if (result === 'error') {
        // The pinned "an error stores nothing" rule: a partial must not
        // survive an error turn. clearPartial is a no-op on an in-memory
        // history (the method is optional), which is correct — memory dies
        // with the process either way.
        history.clearPartial?.({
          ...(turnId !== undefined ? { turnId } : {}),
          step,
        });
        return;
      }
      // Stage 4 follow-up item 4: remember WHY this partial ends incomplete
      // so the final promote (recordReply's append) can stamp the cause on
      // the row. `loop` covers both loop verdicts; `stopped` is the user's
      // own stop. A `done` / `step-limit` / brake partial is promoted to
      // `complete` anyway, so its cause is not carried.
      if (result === 'stopped') {
        finalCause = 'stopped';
      } else if (result === 'tool-loop' || result === 'loop-detected') {
        finalCause = 'loop';
      }
      // done / stopped / step-limit / brake: the row stays `incomplete`
      // until the final append promotes it (chat-history.ts
      // `promoteIfPartial`). A stopped turn's partial is real content the
      // user saw; an incomplete row is how storage says "this was cut
      // short" (stage 3a item 2's status column, now earned).
    },

    wrote(): boolean {
      return hasWritten;
    },
  };
}
