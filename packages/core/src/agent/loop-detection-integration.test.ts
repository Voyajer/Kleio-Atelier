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
      expect(state.lastTextCheckLength).toBe(0);
      expect(state.lastReasoningCheckLength).toBe(0);
    });
  });

  describe('checkStreamingLoops', () => {
    it('returns ok for normal text', () => {
      const state = createStreamingLoopState();
      state.text = 'This is a normal sentence.';
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('detects a repeated unit in the text', () => {
      const state = createStreamingLoopState();
      // A 190-character paragraph repeated 6 times: the suffix check fires.
      const paragraph =
        'The quick brown fox jumps over the lazy dog 0123456789. ' +
        'Pack my box with five dozen liquor jugs. ' +
        'How vexingly quick daft zebras jump. ' +
        'Sphinx of black quartz, judge my vow — the end.';
      state.text = paragraph.repeat(6);
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('suffix-repeat');
      }
    });
    it('detects a repeated 3-line block after an introduction', () => {
      const state = createStreamingLoopState();
      // A 3-line block repeated after an introduction: the suffix check's
      // period spans the whole block, so one check catches it.
      const block =
        'The first line of the repeating block is here now.\n' +
        'The second line of the repeating block follows.\n' +
        'The third line completes the repeating block today.\n';
      state.text = `Introduction paragraph.\n\n${block.repeat(4)}`;
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('suffix-repeat');
      }
    });

    it('detects the reasoning cap', () => {
      const state = createStreamingLoopState();
      // Non-repeating filler over the cap: each block carries its own index,
      // so no suffix of >= 200 characters repeats and the suffix check
      // cannot fire — the hard cap is the verdict.
      let reasoning = '';
      let block = 0;
      while (reasoning.length <= 100_000) {
        reasoning += `block-${block}-`;
        block += 1;
      }
      expect(reasoning.length).toBeGreaterThan(100_000);
      state.reasoning = reasoning;
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('reasoning-cap');
      }
    });

    it('returns ok when disabled', () => {
      const state = createStreamingLoopState();
      const paragraph =
        'The quick brown fox jumps over the lazy dog 0123456789. ' +
        'Pack my box with five dozen liquor jugs. ' +
        'How vexingly quick daft zebras jump. ' +
        'Sphinx of black quartz, judge my vow — the end.';
      state.text = paragraph.repeat(6);
      const result = checkStreamingLoops(state, {
        ...DEFAULT_LOOP_DETECTION_CONFIG,
        enabled: false,
      });
      expect(result.ok).toBe(true);
    });

    it('does not flag a short reasoning repeat', () => {
      const state = createStreamingLoopState();
      // A repeated phrase below the 200-character floor: ok.
      state.reasoning = 'ha ha ha ha ha ha ha ha ha ha ha ha';
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('flags a long reasoning repeat', () => {
      const state = createStreamingLoopState();
      // A long unit repeated enough times: the same suffix check fires on the
      // reasoning stream.
      const paragraph =
        'The quick brown fox jumps over the lazy dog 0123456789. ' +
        'Pack my box with five dozen liquor jugs. ' +
        'How vexingly quick daft zebras jump. ' +
        'Sphinx of black quartz, judge my vow — the end.';
      state.reasoning = paragraph.repeat(6);
      const result = checkStreamingLoops(state, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('suffix-repeat');
      }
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

    it('detects the same tool call repeated 3 times with identical results', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'echo', arguments: '{"text":"hello"}', result: 'hello' },
        { name: 'echo', arguments: '{"text":"hello"}', result: 'hello' },
        { name: 'echo', arguments: '{"text":"hello"}', result: 'hello' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
      }
    });

    it('does not detect a repeat when the results differ (progress, not a loop)', () => {
      // A terminal read 3 times returning 10%, 50%, then a third read: the
      // same call, but the results differ, so no loop.
      const history: ToolCallHistoryEntry[] = [
        { name: 'read', arguments: '{"path":"log.txt"}', result: '10%' },
        { name: 'read', arguments: '{"path":"log.txt"}', result: '50%' },
        { name: 'read', arguments: '{"path":"log.txt"}' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('detects an A-B-A-B cycle across steps with identical results', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'toolA', arguments: '{"arg":"a"}', result: 'ra' },
        { name: 'toolB', arguments: '{"arg":"b"}', result: 'rb' },
        { name: 'toolA', arguments: '{"arg":"a"}', result: 'ra' },
        { name: 'toolB', arguments: '{"arg":"b"}', result: 'rb' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
      }
    });

    it('does not detect a cycle whose repeated positions have different results', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'toolA', arguments: '{"arg":"a"}', result: 'first' },
        { name: 'toolB', arguments: '{"arg":"b"}', result: 'x' },
        { name: 'toolA', arguments: '{"arg":"a"}', result: 'second' },
        { name: 'toolB', arguments: '{"arg":"b"}', result: 'x' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(true);
    });

    it('normalises argument key order so tiny differences do not hide a loop', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'echo', arguments: '{"text":"hello","n":1}', result: 'hello' },
        { name: 'echo', arguments: '{"n":1,"text":"hello"}', result: 'hello' },
        { name: 'echo', arguments: '{"text":"hello","n":1}', result: 'hello' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      expect(result.ok).toBe(false);
    });

    it('handles malformed arguments without throwing', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'echo', arguments: '{not json', result: 'ok' },
        { name: 'echo', arguments: '{not json', result: 'ok' },
        { name: 'echo', arguments: '{not json', result: 'ok' },
      ];
      const result = checkToolCallLoops(history, DEFAULT_LOOP_DETECTION_CONFIG);
      // Malformed args compare on the raw text, so these are identical.
      expect(result.ok).toBe(false);
    });

    it('returns ok when disabled', () => {
      const history: ToolCallHistoryEntry[] = [
        { name: 'echo', arguments: '{"text":"hello"}', result: 'hello' },
        { name: 'echo', arguments: '{"text":"hello"}', result: 'hello' },
        { name: 'echo', arguments: '{"text":"hello"}', result: 'hello' },
      ];
      const result = checkToolCallLoops(history, {
        ...DEFAULT_LOOP_DETECTION_CONFIG,
        enabled: false,
      });
      expect(result.ok).toBe(true);
    });
  });
});
