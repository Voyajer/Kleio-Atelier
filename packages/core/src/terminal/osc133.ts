/**
 * The OSC 133 command marker parser (stage 2c item 1, DESIGN.md addendum).
 *
 * The Kleio rcfile installs an OSC 133-style hook in PROMPT_COMMAND that
 * prints, before each command: `ESC ] 133 ; A BEL` (command start) and, after
 * it, `ESC ] 133 ; B ; <exit> BEL` (command end with the exit code appended).
 * The parser turns the raw byte stream into marker events the manager can
 * act on — this is how the terminal tool will later know a command finished
 * and what its exit code was (item 2 owns the waiting; this module owns the
 * parsing).
 *
 * Parsing rules, stated so they can be tested:
 *
 * - A marker is `ESC ] 133 ; <payload> BEL` or `ESC ] 133 ; <payload> ESC \`
 *   (the canonical ST variants; the rcfile emits BEL, the parser accepts both
 *   so a differently-configured shell still works).
 * - The payload is split on `;`: `A` is a command start, `B;<code>` is a
 *   command end with exit code `<code>` (default 0 when the code is absent or
 *   not a number — a marker without a code still ENDS the command).
 * - Incomplete markers at the end of a chunk are held back, never emitted:
 *   the pty delivers bytes in arbitrary chunks, so a marker can straddle two
 *   of them. `feed` returns the markers completed so far and keeps the
 *   remainder for the next call.
 * - Unterminated garbage (an ESC that never completes a marker) is dropped,
 *   not accumulated forever: the parser keeps at most one partial marker and
 *   resets it when the stream moves past it.
 *
 * The parser is PURE: it owns no terminal state, only the byte stream it is
 * fed. The manager feeds it every raw chunk.
 */

/** One parsed marker. */
export interface Osc133Marker {
  /** `start` = a command began; `end` = a command finished. */
  kind: 'start' | 'end';
  /** The exit code, only on `end` markers (0 when the rcfile omitted it). */
  exitCode?: number;
}

/** An ESC that opens an OSC sequence. */
const ESC = '\x1b';
/** BEL terminates the OSC sequence in the rcfile's variant. */
const BEL = '\x07';
/** ST (string terminator) is the canonical alternative. */
const ST = `${ESC}\\`;

/**
 * Parse one payload (`A`, `B`, `B;0`, `B;3`, …) into a marker. Returns
 * undefined for an unknown payload letter — a shell emitting other OSC 133
 * letters (C, D, …) must not confuse the manager.
 */
function parsePayload(payload: string): Osc133Marker | undefined {
  const [letter, code] = payload.split(';');
  if (letter === 'A') return { kind: 'start' };
  if (letter === 'B') {
    const exitCode = code !== undefined && /^\d+$/.test(code) ? Number(code) : 0;
    return { kind: 'end', exitCode };
  }
  return undefined;
}

/** Where the first terminator (BEL or ST) sits after `from`, and how long it is. */
function findTerminator(buffer: string, from: number): { end: number; length: number } {
  const bel = buffer.indexOf(BEL, from);
  const st = buffer.indexOf(ST, from);
  if (bel !== -1 && (st === -1 || bel < st)) return { end: bel, length: 1 };
  if (st !== -1) return { end: st, length: 2 };
  return { end: -1, length: 0 };
}

export interface Osc133Parser {
  /**
   * Feed one raw chunk; returns every marker completed by it. Partial markers
   * at the chunk's end are held for the next call.
   */
  feed(chunk: string): Osc133Marker[];
  /** Drop any held partial marker (a terminal was reset or re-created). */
  reset(): void;
}

export function createOsc133Parser(): Osc133Parser {
  /** Held partial sequence, or null when no marker is in progress. */
  let partial: string | null = null;

  const feed = (chunk: string): Osc133Marker[] => {
    const markers: Osc133Marker[] = [];
    const buffer = partial === null ? chunk : partial + chunk;
    partial = null;

    let i = 0;
    while (i < buffer.length) {
      const esc = buffer.indexOf(ESC, i);
      if (esc === -1) {
        // No ESC left: everything from here on is plain text, drop it.
        break;
      }
      // Text before the ESC is not a marker; skip it.
      i = esc;
      // A lone ESC at the very end of the chunk may open a marker the next
      // chunk completes: hold it instead of dropping it.
      if (i === buffer.length - 1) {
        partial = ESC;
        break;
      }
      const osc = buffer.indexOf(']133;', i);
      if (osc !== i + 1) {
        // Not an OSC 133 at this ESC (or another ESC comes first): keep
        // scanning from the next ESC.
        i += 1;
        continue;
      }
      // `osc` here is exactly `i + 1` — the payload starts after `ESC]133;`.
      const payloadStart = osc + 5;
      const terminator = findTerminator(buffer, payloadStart);
      if (terminator.end === -1) {
        // Incomplete marker: hold from the ESC to the end for the next feed.
        partial = buffer.slice(i);
        return markers;
      }
      const marker = parsePayload(buffer.slice(payloadStart, terminator.end));
      if (marker !== undefined) markers.push(marker);
      i = terminator.end + terminator.length;
    }

    // Whatever follows the last complete marker is plain text; only a trailing
    // partial sequence is held (handled above by the early return).
    return markers;
  };

  return {
    feed,
    reset(): void {
      partial = null;
    },
  };
}
