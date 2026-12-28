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

import { detectShortRepeat } from './loop-detect/short-repeat.js';
import { detectBlockRepeat } from './loop-detect/block-repeat.js';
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
export type LoopVerdictKind = 'short-repeat' | 'block-repeat' | 'tool-repeat' | 'reasoning-cap';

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
   * The text length the block detector last ran at. The block detector is
   * checked "every few hundred characters, not per token" (stage 3d item 1),
   * so this gate keeps it off the per-chunk path.
   */
  lastBlockCheckLength: number;
}

/** Create a fresh per-step streaming state. */
export function createStreamingLoopState(): StreamingLoopState {
  return { text: '', reasoning: '', lastBlockCheckLength: 0 };
}

/** How much text must accumulate before the block detector runs again. */
const BLOCK_CHECK_INTERVAL = 300;

/**
 * A "looser" reasoning check only flags a repeat unit of at least this many
 * characters: reasoning legitimately re-reads and re-states short phrases,
 * so the tiny-unit detector would false-positive on it (stage 3d item 2).
 */
const REASONING_MIN_UNIT = 12;

/**
 * Run the streaming detectors over what has accumulated so far.
 *
 * Order matters: the short-repeat detector is the cheap per-chunk check,
 * the block detector runs on the interval gate, and the reasoning checks use
 * looser thresholds. Returns the FIRST verdict found; `ok` when nothing fired.
 */
export function checkStreamingLoops(
  state: StreamingLoopState,
  config: LoopDetectionConfig,
): LoopDetectionResult {
  if (!config.enabled) {
    return { ok: true };
  }

  // 1. Short repeats in the text stream — cheap, every chunk.
  const textResult = detectShortRepeat(state.text);
  if (!textResult.ok) {
    return { ok: false, kind: 'short-repeat', evidence: textResult.evidence };
  }

  // 2. Block repeats in the text stream — every few hundred characters.
  if (state.text.length - state.lastBlockCheckLength >= BLOCK_CHECK_INTERVAL) {
    const blockResult = detectBlockRepeat(state.text);
    state.lastBlockCheckLength = state.text.length;
    if (!blockResult.ok) {
      return { ok: false, kind: 'block-repeat', evidence: blockResult.evidence };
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

  // 4. Looser repeats in the reasoning stream.
  if (config.looserReasoningThresholds && state.reasoning.length > 0) {
    const reasoningResult = detectShortRepeat(state.reasoning);
    if (!reasoningResult.ok && reasoningResult.evidence.length >= REASONING_MIN_UNIT) {
      return { ok: false, kind: 'short-repeat', evidence: reasoningResult.evidence };
    }
  }

  return { ok: true };
}

/**
 * Run the tool-call detector over a turn's tool-call history (stage 3d item 3).
 *
 * The history is the whole turn so far: earlier steps' calls first, the
 * current step's calls last. Arguments are normalised (sorted keys, collapsed
 * whitespace) so tiny differences do not hide a loop; results participate so
 * identical results strengthen the verdict.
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
