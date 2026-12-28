import { describe, it, expect } from 'vitest';
import {
  detectToolRepeat,
  hasToolRepeat,
  normalizeToolCall,
  DEFAULT_TOOL_REPEAT_CONFIG,
} from './tool-repeat.js';

describe('tool-repeat detector', () => {
  describe('true loops that should be detected', () => {
    it('detects same tool call repeated 3 times', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }),
        normalizeToolCall('echo', { text: 'hello' }),
        normalizeToolCall('echo', { text: 'hello' }),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
        expect(result.pattern).toBe('same');
        expect(result.callCount).toBe(3);
      }
    });

    it('detects A-B-A-B cycle pattern', () => {
      const calls = [
        normalizeToolCall('toolA', { arg: 'a' }),
        normalizeToolCall('toolB', { arg: 'b' }),
        normalizeToolCall('toolA', { arg: 'a' }),
        normalizeToolCall('toolB', { arg: 'b' }),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
        expect(result.pattern).toBe('cycle');
      }
    });

    it('detects stronger signal when results are identical', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }, 'output1'),
        normalizeToolCall('echo', { text: 'hello' }, 'output1'),
        normalizeToolCall('echo', { text: 'hello' }, 'output1'),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.evidence).toContain('(identical results)');
      }
    });
  });

  describe('legitimate repetition that should NOT trigger', () => {
    it('does not trigger on different tool calls', () => {
      const calls = [
        normalizeToolCall('toolA', { arg: 'a' }),
        normalizeToolCall('toolB', { arg: 'b' }),
        normalizeToolCall('toolC', { arg: 'c' }),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on same tool with different arguments', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }),
        normalizeToolCall('echo', { text: 'world' }),
        normalizeToolCall('echo', { text: 'foo' }),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on two identical calls (below threshold)', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }),
        normalizeToolCall('echo', { text: 'hello' }),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on empty call list', () => {
      const result = detectToolRepeat([]);
      expect(result.ok).toBe(true);
    });
  });

  describe('hasToolRepeat convenience function', () => {
    it('returns true for repeated tool calls', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }),
        normalizeToolCall('echo', { text: 'hello' }),
        normalizeToolCall('echo', { text: 'hello' }),
      ];
      expect(hasToolRepeat(calls)).toBe(true);
    });

    it('returns false for different tool calls', () => {
      const calls = [
        normalizeToolCall('toolA', { arg: 'a' }),
        normalizeToolCall('toolB', { arg: 'b' }),
      ];
      expect(hasToolRepeat(calls)).toBe(false);
    });
  });

  describe('normalizeToolCall', () => {
    it('normalizes arguments with sorted keys', () => {
      const call1 = normalizeToolCall('test', { b: 2, a: 1 });
      const call2 = normalizeToolCall('test', { a: 1, b: 2 });
      expect(call1.normalizedArgs).toBe(call2.normalizedArgs);
    });

    it('collapses whitespace in string values', () => {
      const call1 = normalizeToolCall('test', { text: 'hello   world' });
      const call2 = normalizeToolCall('test', { text: 'hello world' });
      expect(call1.normalizedArgs).toBe(call2.normalizedArgs);
    });

    it('includes result hash when result is provided', () => {
      const call1 = normalizeToolCall('test', { arg: 'a' }, 'output');
      const call2 = normalizeToolCall('test', { arg: 'a' }, 'output');
      expect(call1.resultHash).toBe(call2.resultHash);
    });
  });

  describe('custom configuration', () => {
    it('respects custom minConsecutiveCalls', () => {
      const config = { ...DEFAULT_TOOL_REPEAT_CONFIG, minConsecutiveCalls: 10 };
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }),
        normalizeToolCall('echo', { text: 'hello' }),
        normalizeToolCall('echo', { text: 'hello' }),
      ]; // Only 3, below custom threshold of 10
      const result = detectToolRepeat(calls, config);
      // Should not trigger because we need 10 consecutive calls
      expect(result.ok).toBe(true);
    });

    it('respects considerResults option', () => {
      const config = { ...DEFAULT_TOOL_REPEAT_CONFIG, considerResults: false };
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }, 'output1'),
        normalizeToolCall('echo', { text: 'hello' }, 'output2'),
        normalizeToolCall('echo', { text: 'hello' }, 'output3'),
      ];
      const result = detectToolRepeat(calls, config);
      // Should still detect the loop, but not consider results
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.evidence).not.toContain('(identical results)');
      }
    });
  });
});
