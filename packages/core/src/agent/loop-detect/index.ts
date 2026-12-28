/**
 * Loop detection system for Kleio.
 *
 * This module provides two detectors:
 * - Suffix repeat: ONE check for text and reasoning — a unit of up to 4000
 *   characters repeated at the end of the last 16000 characters
 * - Tool-call repeat: detects repeated tool calls and A-B-A-B patterns
 *
 * All detectors are pure functions with no I/O, returning 'ok' or a verdict
 * with kind, evidence, and where the loop starts.
 */

export {
  detectSuffixRepeat,
  hasSuffixRepeat,
  DEFAULT_SUFFIX_REPEAT_CONFIG,
  type SuffixRepeatVerdict,
  type SuffixRepeatConfig,
} from './suffix-repeat.js';

export {
  detectToolRepeat,
  hasToolRepeat,
  normalizeToolCall,
  DEFAULT_TOOL_REPEAT_CONFIG,
  type ToolRepeatVerdict,
  type ToolRepeatConfig,
  type ToolCallEntry,
} from './tool-repeat.js';
