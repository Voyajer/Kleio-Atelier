/**
 * Loop detection system for Kleio (STAGE-3.md item 1).
 *
 * This module provides three detectors:
 * - Short repeat: detects units of 1-40 characters repeated back to back
 * - Block repeat: detects repeated lines/paragraphs and A-B-A-B cycles
 * - Tool-call repeat: detects repeated tool calls and A-B-A-B patterns
 *
 * All detectors are pure functions with no I/O, returning 'ok' or a verdict
 * with kind, evidence, and where the loop starts.
 */

export {
  detectShortRepeat,
  hasShortRepeat,
  DEFAULT_SHORT_REPEAT_CONFIG,
  type ShortRepeatVerdict,
  type ShortRepeatConfig,
} from './short-repeat.js';

export {
  detectBlockRepeat,
  hasBlockRepeat,
  DEFAULT_BLOCK_REPEAT_CONFIG,
  type BlockRepeatVerdict,
  type BlockRepeatConfig,
} from './block-repeat.js';

export {
  detectToolRepeat,
  hasToolRepeat,
  normalizeToolCall,
  DEFAULT_TOOL_REPEAT_CONFIG,
  type ToolRepeatVerdict,
  type ToolRepeatConfig,
} from './tool-repeat.js';
