import { describe, it, expect } from 'vitest';
import {
  createStreamingLoopState,
  checkStreamingLoops,
  checkToolCallLoops,
  DEFAULT_LOOP_DETECTION_CONFIG,
  type ToolCallHistoryEntry,
} from './loop-detection-integration.js';

describe('loop-detection-integration', () => {
  describe('createStreamingLoopState', () => {
    it('creates an empty per-step state', () => {
      const state = createStreamingLoopState();
      expect(state.text).toBe('');
      expect(state.reasoning).toBe('');
      expect(state.lastBlockCheckLength).toBe(0);
    });
  });

  describe('checkStreamingLoops', () => {
    it('returns ok for normal text', () => {
      const state = createStreamingLoopState();
      state.text = 'This is a normal sentence.';
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('detects a short repeat in the text', () => {
      const state = createStreamingLoopState();
      // The short-repeat detector flags tiny units at a high repeat count.
      state.text = 'ab'.repeat(120);
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('short-repeat');
      }
    });
    it('detects a repeated block in the text', () => {
      const state = createStreamingLoopState();
      // Three distinct 40+ char lines, each appearing 3 times in the recent
      // window: above the short-repeat's unit cap (40), so only the block
      // detector's 3-occurrence count can flag it.
      const a = 'This is block line alpha with plenty of words.';
      const b = 'This is block line beta with plenty of words.';
      const c = 'This is block line gamma with plenty of words.';
      state.text = `${a}\n${b}\n${c}\n`.repeat(3);
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('block-repeat');
      }
    });

    it('detects the reasoning cap', () => {
      const state = createStreamingLoopState();
      state.reasoning = 'a'.repeat(100_001);
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('reasoning-cap');
      }
    });

    it('returns ok when disabled', () => {
      const state = createStreamingLoopState();
      state.text = 'ab'.repeat(30);
      const result = checkStreamingLoops(state, {
        ...DEFAULT_LOOP_DETECTION_CONFIG,
        enabled: false,
      });
      expect(result.ok).toBe(true);
    });

    it('does not flag a short reasoning repeat (looser thresholds)', () => {
      const state = createStreamingLoopState();
      // A 5-char unit repeat: below the reasoning minimum unit, so ok.
      state.reasoning = 'ha ha ha ha ha ha ha ha ha ha ha ha';
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('flags a long reasoning repeat (looser thresholds)', () => {
      const state = createStreamingLoopState();
      // A 14-char unit repeat: above the reasoning minimum unit, so flagged.
      state.reasoning = 'repeating phrase!'.repeat(20);
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
    });
  });

  describe('checkToolCallLoops', () => {
    it('returns ok for an empty history', () => {
      const result = checkToolCallLoops([], DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('returns ok for undefined history', () => {
      const result = checkToolCallLoops(undefined, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('returns ok for different tool calls', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'toolA', arguments: '{"arg":"a"}' },
        { name: 'toolB', arguments: '{"arg":"b"}' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('detects the same tool call repeated 3 times', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'echo', arguments: '{"text":"hello"}' },
        { name: 'echo', arguments: '{"text":"hello"}' },
        { name: 'echo', arguments: '{"text":"hello"}' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
      }
    });

    it('detects an A-B-A-B cycle across steps', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'toolA', arguments: '{"arg":"a"}' },
        { name: 'toolB', arguments: '{"arg":"b"}' },
        { name: 'toolA', arguments: '{"arg":"a"}' },
        { name: 'toolB', arguments: '{"arg":"b"}' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
      }
    });

    it('normalises argument key order so tiny differences do not hide a loop', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'echo', arguments: '{"text":"hello","n":1}' },
        { name: 'echo', arguments: '{"n":1,"text":"hello"}' },
        { name: 'echo', arguments: '{"text":"hello","n":1}' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
    });

    it('handles malformed arguments without throwing', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'echo', arguments: '{not json' },
        { name: 'echo', arguments: '{not json' },
        { name: 'echo', arguments: '{not json' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      // Malformed args compare on the raw text, so these are identical.
      expect(result.ok).toBe(false);
    });

    it('returns ok when disabled', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'echo', arguments: '{"text":"hello"}' },
        { name: 'echo', arguments: '{"text":"hello"}' },
        { name: 'echo', arguments: '{"text":"hello"}' },
      ];
      const result = checkToolCallLoops(history, {
        ...DEFAULT_LOOP_DETECTION_CONFIG,
        enabled: false,
      });
      expect(result.ok).toBe(true);
    });
  });
});
