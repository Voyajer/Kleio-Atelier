/**
 * Tool-call repeat detector for Kleio's loop detection system.
 *
 * A loop is decided by the CALLS AND THEIR RESULTS together: a new call is a
 * loop only when the two calls immediately before it have the SAME name and
 * DEEP-EQUAL arguments AND IDENTICAL results — a call that gets a different
 * result (a file that grew, a terminal read that returned more) is progress,
 * never a loop. A cycle is a loop only when it sits at the END of the history,
 * the new call continues it, and every repeated position had identical
 * results. Arguments are normalised (sorted keys, collapsed whitespace) so
 * tiny differences do not hide a loop; results participate in the decision,
 * not just the evidence.
 */

/** Result of running the tool-call repeat detector on tool calls. */
export type ToolRepeatVerdict =
  | { ok: true }
  | {
      ok: false;
      kind: 'tool-repeat';
      evidence: string;
      callCount: number;
      pattern: 'same' | 'cycle';
    };

/** A normalized tool call with its arguments and result. */
export interface ToolCallEntry {
  name: string;
  normalizedArgs: string;
  arguments: Record<string, unknown>;
  result?: string;
}

/** Configuration for the tool-call repeat detector. */
export interface ToolRepeatConfig {
  /** Minimum consecutive identical calls to flag (default 3). */
  minConsecutiveCalls: number;
  /** Minimum cycle length for A-B-A-B patterns (default 2). */
  minCycleLength: number;
  /** Maximum cycle length for A-B-A-B patterns (default 5). */
  maxCycleLength: number;
}

/** The defaults: the loop rule exactly as the spec states it. */
export const DEFAULT_TOOL_REPEAT_CONFIG: ToolRepeatConfig = {
  minConsecutiveCalls: 3,
  minCycleLength: 2,
  maxCycleLength: 5,
};

/**
 * Deep normalize tool arguments: recursively sort keys, collapse whitespace
 * in string values. Nested keys are compared deeply (nested keys count).
 */
function normalizeArguments(args: Record<string, unknown>): string {
  function deepNormalize(obj: unknown): unknown {
    if (obj === null || obj === undefined) {
      return obj;
    }
    if (Array.isArray(obj)) {
      return obj.map(deepNormalize);
    }
    if (typeof obj === 'object') {
      const sorted: Record<string, unknown> = {};
      const keys = Object.keys(obj as Record<string, unknown>).sort();
      for (const key of keys) {
        sorted[key] = deepNormalize((obj as Record<string, unknown>)[key]);
      }
      return sorted;
    }
    if (typeof obj === 'string') {
      return obj.replace(/\s+/g, ' ').trim();
    }
    return obj;
  }

  const normalized = JSON.stringify(deepNormalize(args));
  return normalized.replace(/\s+/g, ' ').trim();
}

/**
 * Two entries are the same call when their names and normalised (deep)
 * arguments are equal.
 */
function sameCall(a: ToolCallEntry, b: ToolCallEntry): boolean {
  return a.name === b.name && a.normalizedArgs === b.normalizedArgs;
}

/**
 * Two entries have identical results. An entry with NO result is a call that
 * has not run yet (the pre-phase candidate check in run-turn.ts): its result
 * is "not yet known", which never contradicts a ran entry's result — the
 * earlier positions' real results decide the verdict. Two entries that BOTH
 * ran must match exactly: different results mean progress, not a loop.
 */
function sameResult(a: ToolCallEntry, b: ToolCallEntry): boolean {
  if (a.result === undefined || b.result === undefined) {
    return true;
  }
  return a.result === b.result;
}

/**
 * Detect a repeated consecutive call: the LAST entry repeats the entry
 * before it, which repeats the one before that — same name, deep-equal
 * arguments AND identical results across all three.
 */
function detectConsecutiveRepeat(
  calls: ToolCallEntry[],
  config: ToolRepeatConfig,
): ToolRepeatVerdict {
  if (calls.length < config.minConsecutiveCalls) {
    return { ok: true };
  }
  const last = calls[calls.length - 1];
  const prev = calls[calls.length - 2];
  const prevPrev = calls[calls.length - 3];
  if (last === undefined || prev === undefined || prevPrev === undefined) {
    return { ok: true };
  }

  const repeats = sameCall(last, prev) && sameCall(prev, prevPrev);
  const identicalResults = sameResult(last, prev) && sameResult(prev, prevPrev);
  if (!repeats || !identicalResults) {
    return { ok: true };
  }

  // Count the whole run at the end so the evidence names its size.
  let run = 1;
  for (let i = calls.length - 2; i >= 0; i -= 1) {
    const current = calls[i];
    const before = calls[i + 1];
    if (current === undefined || before === undefined) break;
    if (sameCall(current, before) && sameResult(current, before)) {
      run += 1;
    } else {
      break;
    }
  }

  return {
    ok: false,
    kind: 'tool-repeat',
    evidence: `${last.name}(${last.normalizedArgs}) (identical results)`,
    callCount: run,
    pattern: 'same',
  };
}

/**
 * Do two adjacent blocks of `cycleLength` entries ending at `end` (exclusive)
 * match position by position — same name, deep-equal arguments AND identical
 * results? A missing entry (an out-of-range index) never matches.
 */
function blocksMatch(calls: ToolCallEntry[], end: number, cycleLength: number): boolean {
  for (let offset = 0; offset < cycleLength; offset += 1) {
    const entry = calls[end - cycleLength + offset];
    const reference = calls[end - 2 * cycleLength + offset];
    if (entry === undefined || reference === undefined) {
      return false;
    }
    if (!sameCall(entry, reference) || !sameResult(entry, reference)) {
      return false;
    }
  }
  return true;
}

/**
 * How many times does the `cycleLength`-entry cycle repeat at the END of the
 * history? The first block is the reference; every later block must match it
 * position by position (results included). At least 1 (the tail itself).
 */
function countCycleRepeats(calls: ToolCallEntry[], cycleLength: number): number {
  let cycleCount = 1;
  while (calls.length >= (cycleCount + 1) * cycleLength) {
    if (!blocksMatch(calls, calls.length - cycleCount * cycleLength, cycleLength)) {
      break;
    }
    cycleCount += 1;
  }
  return cycleCount;
}

/**
 * Detect a cycle at the END of the history: the last `cycleLength` entries
 * repeat the `cycleLength` entries before them, position by position, with
 * identical results at every repeated position. The cycle must sit at the END
 * of the history — a pattern that stopped repeating is not a loop.
 */
function detectCycleRepeat(calls: ToolCallEntry[], config: ToolRepeatConfig): ToolRepeatVerdict {
  for (
    let cycleLength = config.minCycleLength;
    cycleLength <= config.maxCycleLength;
    cycleLength += 1
  ) {
    // The cycle plus its repeat must fit in the history, and the tail must
    // match the cycle before it (name + arguments AND results).
    if (calls.length < cycleLength * 2) break;
    if (!blocksMatch(calls, calls.length, cycleLength)) continue;

    const cycleCount = countCycleRepeats(calls, cycleLength);
    const cycleStart = calls.length - cycleCount * cycleLength;
    const evidence = calls
      .slice(cycleStart, cycleStart + cycleLength)
      .map((entry) => `${entry.name}(${entry.normalizedArgs})`)
      .join(' → ');
    return {
      ok: false,
      kind: 'tool-repeat',
      evidence: `${evidence} (identical results)`,
      callCount: cycleCount * cycleLength,
      pattern: 'cycle',
    };
  }

  return { ok: true };
}

/**
 * Detect the tool-call repeat on a sequence of tool calls.
 *
 * The detector judges the END of the history only: the newest call is a loop
 * when it continues a repeated pattern whose every position had identical
 * results. Different results anywhere in the run means no loop.
 *
 * @param calls - The tool calls to analyze (oldest first)
 * @param config - Configuration for the detector
 * @returns ok when the end of the history is not a loop, or the verdict
 */
export function detectToolRepeat(
  calls: ToolCallEntry[],
  config: ToolRepeatConfig = DEFAULT_TOOL_REPEAT_CONFIG,
): ToolRepeatVerdict {
  if (calls.length === 0) {
    return { ok: true };
  }

  const consecutive = detectConsecutiveRepeat(calls, config);
  if (!consecutive.ok) {
    return consecutive;
  }

  return detectCycleRepeat(calls, config);
}

/**
 * Normalize a tool call for comparison.
 *
 * @param name - The tool name
 * @param args - The tool arguments
 * @param result - Optional result string
 * @returns Normalized tool call entry
 */
export function normalizeToolCall(
  name: string,
  args: Record<string, unknown>,
  result?: string,
): ToolCallEntry {
  const normalizedArgs = normalizeArguments(args);
  const entry: ToolCallEntry = {
    name,
    normalizedArgs,
    arguments: args,
  };

  entry.result = result;

  return entry;
}

/**
 * Check if a sequence of tool calls ends in a repeat pattern.
 *
 * @param calls - The tool calls to check
 * @param config - Configuration for the detector
 * @returns true when the end of the history is a loop
 */
export function hasToolRepeat(
  calls: ToolCallEntry[],
  config: ToolRepeatConfig = DEFAULT_TOOL_REPEAT_CONFIG,
): boolean {
  const result = detectToolRepeat(calls, config);
  return !result.ok;
}
