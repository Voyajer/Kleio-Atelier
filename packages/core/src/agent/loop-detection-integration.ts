/**
 * Loop detection integration for Kleio's agent loop (STAGE-3.md item 2).
 *
 * This module integrates the loop detection detectors into the streaming
 * pipeline. It runs the detectors on text and reasoning streams, and on
 * tool calls, aborting the stream when a loop is detected.
 */

import { detectShortRepeat } from './loop-detect/short-repeat.js';
import { detectBlockRepeat } from './loop-detect/block-repeat.js';
import { detectToolRepeat, normalizeToolCall } from './loop-detect/tool-repeat.js';
import type { ToolCall } from '../tools/tools.js';
import type { PersistedConnectionConfig } from '@kleio/protocol';

/** Result of running loop detection on a stream. */
export type LoopDetectionResult =
  | { ok: true }
  | {
      ok: false;
      kind: 'short-repeat' | 'block-repeat' | 'tool-repeat';
      evidence: string;
      startIndex?: number;
      callCount?: number;
      pattern?: 'same' | 'cycle';
    };

/** Configuration for the loop detection integration. */
export interface LoopDetectionConfig {
  /** Whether loop detection is enabled (default true). */
  enabled: boolean;
  /** Maximum reasoning length before aborting (default 10000 characters). */
  maxReasoningLength: number;
  /** Maximum output tokens per step (default 4096). */
  maxOutputTokens: number;
  /** Whether to use looser thresholds for reasoning (default true). */
  looserReasoningThresholds: boolean;
}

/**
 * Create a LoopDetectionConfig from the persisted connection config.
 *
 * @param config - The persisted connection config
 * @returns LoopDetectionConfig with values from the config or defaults
 */
export function createLoopDetectionConfig(config: PersistedConnectionConfig): LoopDetectionConfig {
  return {
    enabled: config.loopDetectionEnabled ?? true,
    maxReasoningLength: config.maxReasoningLength ?? 10000,
    maxOutputTokens: config.maxOutputTokens ?? 4096,
    looserReasoningThresholds: config.looserReasoningThresholds ?? true,
  };
}

/** Default configuration with sensible defaults from STAGE-3.md. */
export const DEFAULT_LOOP_DETECTION_CONFIG: LoopDetectionConfig = {
  enabled: true,
  maxReasoningLength: 10000,
  maxOutputTokens: 4096,
  looserReasoningThresholds: true,
};

/** State for tracking streaming loop detection. */
export interface StreamingLoopState {
  /** Accumulated text so far. */
  text: string;
  /** Accumulated reasoning so far. */
  reasoning: string;
  /** Tool calls seen so far. */
  toolCalls: ToolCall[];
  /** Last check position for block repeat (to avoid checking every chunk). */
  lastBlockCheckPosition: number;
  /** Whether a loop has been detected. */
  loopDetected: boolean;
  /** The loop detection result if a loop was detected. */
  loopResult?: LoopDetectionResult;
}

/**
 * Create a new streaming loop state.
 */
export function createStreamingLoopState(): StreamingLoopState {
  return {
    text: '',
    reasoning: '',
    toolCalls: [],
    lastBlockCheckPosition: 0,
    loopDetected: false,
    loopResult: undefined,
  };
}

/**
 * Check for loops in the accumulated text and reasoning.
 *
 * @param state - The current streaming state
 * @param config - Loop detection configuration
 * @returns Loop detection result
 */
export function checkStreamingLoops(
  state: StreamingLoopState,
  config: LoopDetectionConfig = DEFAULT_LOOP_DETECTION_CONFIG,
): LoopDetectionResult {
  if (!config.enabled) {
    return { ok: true };
  }

  // Check text stream
  const textResult = detectShortRepeat(state.text);
  if (!textResult.ok) {
    state.loopDetected = true;
    state.loopResult = {
      ok: false,
      kind: 'short-repeat',
      evidence: textResult.evidence,
      startIndex: textResult.startIndex,
    };
    return state.loopResult;
  }

  // Check block repeats in text (every few hundred characters)
  if (state.text.length - state.lastBlockCheckPosition >= 300) {
    const blockResult = detectBlockRepeat(state.text);
    if (!blockResult.ok) {
      state.loopDetected = true;
      state.loopResult = {
        ok: false,
        kind: 'block-repeat',
        evidence: blockResult.evidence,
        startIndex: blockResult.startIndex,
      };
      return state.loopResult;
    }
    state.lastBlockCheckPosition = state.text.length;
  }

  // Check reasoning stream with looser thresholds if enabled
  if (config.looserReasoningThresholds && state.reasoning.length > 0) {
    // Use a simpler check for reasoning - just look for very obvious repeats
    const reasoningTextResult = detectShortRepeat(state.reasoning);
    if (!reasoningTextResult.ok && reasoningTextResult.evidence.length >= 10) {
      state.loopDetected = true;
      state.loopResult = {
        ok: false,
        kind: 'short-repeat',
        evidence: reasoningTextResult.evidence,
        startIndex: reasoningTextResult.startIndex,
      };
      return state.loopResult;
    }
  }

  // Check reasoning length cap
  if (state.reasoning.length > config.maxReasoningLength) {
    state.loopDetected = true;
    state.loopResult = {
      ok: false,
      kind: 'short-repeat',
      evidence: `Reasoning exceeds maximum length (${config.maxReasoningLength} characters)`,
      startIndex: state.reasoning.length - config.maxReasoningLength,
    };
    return state.loopResult;
  }

  return { ok: true };
}

/**
 * Check for tool call loops.
 *
 * @param toolCalls - The tool calls to check
 * @param config - Loop detection configuration
 * @returns Loop detection result
 */
export function checkToolCallLoops(
  toolCalls: ToolCall[],
  config: LoopDetectionConfig = DEFAULT_LOOP_DETECTION_CONFIG,
): LoopDetectionResult {
  if (!config.enabled || toolCalls.length === 0) {
    return { ok: true };
  }

  // Normalize tool calls for comparison
  // Handle malformed arguments gracefully - use empty object if parse fails
  const normalizedCalls = toolCalls.map((call) => {
    try {
      const args = JSON.parse(call.arguments) as Record<string, unknown>;
      return normalizeToolCall(call.name, args);
    } catch {
      // If arguments are malformed, use empty object
      return normalizeToolCall(call.name, {});
    }
  });

  const result = detectToolRepeat(normalizedCalls);

  if (!result.ok) {
    return {
      ok: false,
      kind: 'tool-repeat',
      evidence: result.evidence,
      callCount: result.callCount,
      pattern: result.pattern,
    };
  }

  return { ok: true };
}

/**
 * Update the streaming state with new text.
 *
 * @param state - The current streaming state
 * @param text - New text chunk
 */
export function updateStreamingText(state: StreamingLoopState, text: string): void {
  state.text += text;
}

/**
 * Update the streaming state with new reasoning.
 *
 * @param state - The current streaming state
 * @param reasoning - New reasoning chunk
 */
export function updateStreamingReasoning(state: StreamingLoopState, reasoning: string): void {
  state.reasoning += reasoning;
}

/**
 * Update the streaming state with a new tool call.
 *
 * @param state - The current streaming state
 * @param call - The tool call to add
 */
export function updateStreamingToolCall(state: StreamingLoopState, call: ToolCall): void {
  state.toolCalls.push(call);
}

/**
 * Get the loop detection result if a loop was detected.
 *
 * @param state - The current streaming state
 * @returns Loop detection result or undefined if no loop detected
 */
export function getLoopResult(state: StreamingLoopState): LoopDetectionResult | undefined {
  return state.loopResult;
}

/**
 * Check if a loop has been detected.
 *
 * @param state - The current streaming state
 * @returns true if a loop was detected, false otherwise
 */
export function hasLoopDetected(state: StreamingLoopState): boolean {
  return state.loopDetected;
}
