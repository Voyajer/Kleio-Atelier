/**
 * Loop detection integration for Kleio's agent loop (STAGE-3.md item 2).
 *
 * This module integrates the loop detection detectors into the streaming
 * pipeline. It runs the detectors on text and reasoning streams, and on
 * tool calls, returning a verdict the turn loop acts on (abort the stream,
 * keep the partial as incomplete, end the turn with a notice).
 *
 * Pure functions only — no I/O (decision 008).
 */

import { detectSuffixRepeat } from './loop-detect/suffix-repeat.js';
import { detectToolRepeat, normalizeToolCall } from './loop-detect/tool-repeat.js';

/** One tool call as the tool-loop detector sees it: the call plus its result. */
export interface ToolCallHistoryEntry {
  /** The tool name. */
  name: string;
  /** The raw arguments text (possibly not valid JSON — handled gracefully). */
  arguments: string;
  /** The result text, when the call ran or was skipped with a result. */
  result?: string;
}

/** The verdict kinds the detectors can return, as the integration reports them. */
export type LoopVerdictKind = 'suffix-repeat' | 'tool-repeat' | 'reasoning-cap';

/** Result of running loop detection. `ok` means no loop was found. */
export type LoopDetectionResult =
  | { ok: true }
  | {
      ok: false;
      kind: LoopVerdictKind;
      /** The repeating unit, for the notice and the trim. */
      evidence: string;
      /** Where the loop starts, when the detector knows. */
      startIndex?: number;
    };

/** Configuration for the loop detection integration (stage 3d item 5). */
export interface LoopDetectionConfig {
  /** Master on/off. Off means every check returns ok. */
  enabled: boolean;
  /** Hard cap on accumulated reasoning characters before the step aborts. */
  maxReasoningLength: number;
  /** Whether the reasoning stream is checked with looser thresholds. */
  looserReasoningThresholds: boolean;
}

/**
 * The default configuration. These numbers are recorded (with reasons) in
 * docs/decisions/047-loop-detection.md.
 */
export const DEFAULT_LOOP_DETECTION_CONFIG: LoopDetectionConfig = {
  enabled: true,
  maxReasoningLength: 100_000, // 100000 characters, 0 means no cap
  looserReasoningThresholds: true,
};

/**
 * State accumulated across one step's stream, handed to {@link checkStreamingLoops}
 * after every chunk. One instance per model step — a step that ends normally
 * takes its state with it.
 */
export interface StreamingLoopState {
  /** The text accumulated so far this step. */
  text: string;
  /** The reasoning accumulated so far this step. */
  reasoning: string;
  /**
   * The character counts the suffix detector last ran at, for the text and
   * the reasoning stream. The suffix check runs "every 200 new characters"
   * (not per chunk), so these gates keep it off the per-chunk path.
   */
  lastTextCheckLength: number;
  lastReasoningCheckLength: number;
}

/** Create a fresh per-step streaming state. */
export function createStreamingLoopState(): StreamingLoopState {
  return { text: '', reasoning: '', lastTextCheckLength: 0, lastReasoningCheckLength: 0 };
}

/** How much text must accumulate before the suffix check runs again. */
const SUFFIX_CHECK_INTERVAL = 200;

/**
 * Run the streaming detectors over what has accumulated so far.
 *
 * The suffix check is the ONE repeat detector, used for both streams, and it
 * runs on the 200-character gate. The reasoning cap is a hard length bound,
 * not a repeat check. Returns the FIRST verdict found; `ok` when nothing
 * fired.
 */
export function checkStreamingLoops(
  state: StreamingLoopState,
  config: LoopDetectionConfig,
): LoopDetectionResult {
  if (!config.enabled) {
    return { ok: true };
  }

  // 1. The suffix repeat check on the text stream — every 200 new characters.
  if (state.text.length - state.lastTextCheckLength >= SUFFIX_CHECK_INTERVAL) {
    state.lastTextCheckLength = state.text.length;
    const textResult = detectSuffixRepeat(state.text);
    if (!textResult.ok) {
      return {
        ok: false,
        kind: 'suffix-repeat',
        evidence: textResult.evidence,
        startIndex: textResult.startIndex,
      };
    }
  }

  // 2. The suffix repeat check on the reasoning stream — same rule, same gate.
  if (state.reasoning.length - state.lastReasoningCheckLength >= SUFFIX_CHECK_INTERVAL) {
    state.lastReasoningCheckLength = state.reasoning.length;
    const reasoningResult = detectSuffixRepeat(state.reasoning);
    if (!reasoningResult.ok) {
      return {
        ok: false,
        kind: 'suffix-repeat',
        evidence: reasoningResult.evidence,
        startIndex: reasoningResult.startIndex,
      };
    }
  }

  // 3. The reasoning cap — a hard length bound, not a repeat check.
  // 0 means no cap.
  if (config.maxReasoningLength > 0 && state.reasoning.length > config.maxReasoningLength) {
    return {
      ok: false,
      kind: 'reasoning-cap',
      evidence: `reasoning exceeds ${config.maxReasoningLength} characters`,
    };
  }

  return { ok: true };
}

/**
 * Run the tool-call detector over a turn's tool-call history (stage 3d item 3).
 *
 * The history is the whole turn so far: earlier steps' calls first, the
 * current step's calls last. Arguments are normalised (sorted keys, collapsed
 * whitespace) so tiny differences do not hide a loop; RESULTS DECIDE the
 * verdict: the newest call is a loop only when the two calls before it have
 * the same name and deep-equal arguments AND identical results, and a cycle
 * only when every repeated position had identical results. Different results
 * mean the model is making progress — no loop.
 */
export function checkToolCallLoops(
  history: ToolCallHistoryEntry[] | undefined,
  config: LoopDetectionConfig,
): LoopDetectionResult {
  if (!config.enabled || history === undefined || history.length === 0) {
    return { ok: true };
  }

  const entries = history.map((call) => {
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(call.arguments);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      // Malformed arguments: compare on the raw text instead of throwing.
      args = { __raw: call.arguments };
    }
    return normalizeToolCall(call.name, args, call.result);
  });

  const result = detectToolRepeat(entries);
  if (!result.ok) {
    return { ok: false, kind: 'tool-repeat', evidence: result.evidence };
  }
  return { ok: true };
}
