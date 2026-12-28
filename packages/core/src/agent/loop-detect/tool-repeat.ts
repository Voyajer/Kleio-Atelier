/**
 * Tool-call repeat detector for Kleio's loop detection system (STAGE-3.md item 1).
 *
 * Detects the same tool with the same normalized arguments 3 times in a row,
 * and A-B-A-B alternation; stronger when results were identical. Normalize
 * whitespace and key order so tiny differences do not hide a loop.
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

/** A normalized tool call with its arguments. */
interface ToolCallEntry {
  name: string;
  normalizedArgs: string;
  arguments: Record<string, unknown>;
  result?: string;
  resultHash?: string;
}

/** Configuration for the tool-call repeat detector. */
export interface ToolRepeatConfig {
  /** Minimum consecutive identical calls to flag (default 3). */
  minConsecutiveCalls: number;
  /** Minimum cycle length for A-B-A-B patterns (default 2). */
  minCycleLength: number;
  /** Maximum cycle length for A-B-A-B patterns (default 5). */
  maxCycleLength: number;
  /** Whether to consider results when detecting loops (default true). */
  considerResults: boolean;
}

/** Default configuration with sensible defaults from STAGE-3.md. */
export const DEFAULT_TOOL_REPEAT_CONFIG: ToolRepeatConfig = {
  minConsecutiveCalls: 3,
  minCycleLength: 2,
  maxCycleLength: 5,
  considerResults: true,
};

/**
 * Deep normalize tool arguments: recursively sort keys, collapse whitespace in string values.
 * This ensures nested keys are compared deeply (nested keys count).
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
 * Simple string hash for comparing results.
 */
function hashString(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return hash.toString(36);
}

/**
 * Detect if the same tool call is repeated consecutively.
 */
function detectConsecutiveRepeats(
  calls: ToolCallEntry[],
  config: ToolRepeatConfig,
): {
  ok: false;
  kind: 'tool-repeat';
  evidence: string;
  callCount: number;
  pattern: 'same' | 'cycle';
} | null {
  if (calls.length < config.minConsecutiveCalls) {
    return null;
  }

  // Check for consecutive identical calls
  let currentRun = 1;
  let maxRun = 1;
  let maxRunIndex = 0;

  for (let i = 1; i < calls.length; i++) {
    const prev = calls[i - 1];
    const current = calls[i];

    if (!prev || !current) continue;

    const sameCall = prev.name === current.name && prev.normalizedArgs === current.normalizedArgs;

    if (sameCall) {
      currentRun++;
      if (currentRun > maxRun) {
        maxRun = currentRun;
        maxRunIndex = i - currentRun + 1;
      }
    } else {
      currentRun = 1;
    }
  }

  if (maxRun >= config.minConsecutiveCalls) {
    const call = calls[maxRunIndex];
    if (!call) return null;

    // Check if results were identical (stronger signal)
    let resultEvidence = '';
    if (config.considerResults && call.result !== undefined) {
      const results = calls
        .slice(maxRunIndex, maxRunIndex + maxRun)
        .map((c) => c.result)
        .filter((r): r is string => r !== undefined);

      if (results.length > 0) {
        const uniqueResults = new Set(results.map(hashString));
        if (uniqueResults.size === 1) {
          resultEvidence = ' (identical results)';
        }
      }
    }

    const evidence = `${call.name}(${call.normalizedArgs})${resultEvidence}`;
    return {
      ok: false,
      kind: 'tool-repeat',
      evidence,
      callCount: maxRun,
      pattern: 'same',
    };
  }

  return null;
}

/**
 * Detect A-B-A-B cycle patterns.
 * Cycles must extend to the END of the history.
 */
function detectCyclePattern(
  calls: ToolCallEntry[],
  config: ToolRepeatConfig,
): {
  ok: false;
  kind: 'tool-repeat';
  evidence: string;
  callCount: number;
  pattern: 'same' | 'cycle';
} | null {
  if (calls.length < config.minCycleLength * 2) {
    return null;
  }

  // Try different cycle lengths
  for (
    let cycleLength = config.minCycleLength;
    cycleLength <= config.maxCycleLength;
    cycleLength++
  ) {
    if (calls.length < cycleLength * 2) break;

    // Check if the first cycleLength calls repeat
    const firstCycle = calls.slice(0, cycleLength);
    let cycleCount = 1;
    let currentIndex = cycleLength;

    while (currentIndex + cycleLength <= calls.length) {
      const nextCycle = calls.slice(currentIndex, currentIndex + cycleLength);

      // Check if this cycle matches the first
      let matches = true;
      for (let i = 0; i < cycleLength; i++) {
        const firstCall = firstCycle[i];
        const nextCall = nextCycle[i];

        if (!firstCall || !nextCall) {
          matches = false;
          break;
        }

        const sameCall =
          firstCall.name === nextCall.name && firstCall.normalizedArgs === nextCall.normalizedArgs;

        if (!sameCall) {
          matches = false;
          break;
        }
      }

      if (matches) {
        cycleCount++;
        currentIndex += cycleLength;
      } else {
        break;
      }
    }

    if (cycleCount >= 2) {
      // Check if the cycle extends to the end of the history
      const lastCycleEnd = currentIndex;
      if (lastCycleEnd === calls.length) {
        // Found a repeating cycle that extends to the end
        const evidence = firstCycle.map((c) => `${c.name}(${c.normalizedArgs})`).join(' → ');
        return {
          ok: false,
          kind: 'tool-repeat',
          evidence,
          callCount: cycleCount * cycleLength,
          pattern: 'cycle',
        };
      }
    }
  }

  return null;
}

/**
 * Detect the tool-call repeat detector on a sequence of tool calls.
 *
 * @param calls - The tool calls to analyze
 * @param config - Configuration for the detector
 * @returns 'ok' if no tool repeat detected, or verdict with kind, evidence, and callCount
 */
export function detectToolRepeat(
  calls: ToolCallEntry[],
  config: ToolRepeatConfig = DEFAULT_TOOL_REPEAT_CONFIG,
): ToolRepeatVerdict {
  if (calls.length === 0) {
    return { ok: true };
  }

  // Check for consecutive repeats first
  const consecutiveResult = detectConsecutiveRepeats(calls, config);
  if (consecutiveResult !== null) {
    return consecutiveResult;
  }

  // Check for cycle patterns
  const cycleResult = detectCyclePattern(calls, config);
  if (cycleResult !== null) {
    return cycleResult;
  }

  return { ok: true };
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

  if (result !== undefined) {
    entry.result = result;
    entry.resultHash = hashString(result);
  }

  return entry;
}

/**
 * Check if a sequence of tool calls contains a repeat pattern.
 * This is a convenience function that returns just the boolean result.
 *
 * @param calls - The tool calls to check
 * @param config - Configuration for the detector
 * @returns true if tool repeat detected, false otherwise
 */
export function hasToolRepeat(
  calls: ToolCallEntry[],
  config: ToolRepeatConfig = DEFAULT_TOOL_REPEAT_CONFIG,
): boolean {
  const result = detectToolRepeat(calls, config);
  return !result.ok;
}
