import { describe, it, expect } from 'vitest';
import {
  detectToolRepeat,
  hasToolRepeat,
  normalizeToolCall,
  DEFAULT_TOOL_REPEAT_CONFIG,
} from './tool-repeat.js';

describe('tool-repeat detector', () => {
  describe('true loops that should be detected', () => {
    it('detects the same tool call repeated 3 times with identical results', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
        expect(result.pattern).toBe('same');
        expect(result.callCount).toBe(3);
      }
    });

    it('detects an A-B-A-B cycle with identical results at every position', () => {
      const calls = [
        normalizeToolCall('toolA', { arg: 'a' }, 'result-a'),
        normalizeToolCall('toolB', { arg: 'b' }, 'result-b'),
        normalizeToolCall('toolA', { arg: 'a' }, 'result-a'),
        normalizeToolCall('toolB', { arg: 'b' }, 'result-b'),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
        expect(result.pattern).toBe('cycle');
      }
    });

    it('detects a run of four identical calls with identical results', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'x' }, 'x'),
        normalizeToolCall('echo', { text: 'x' }, 'x'),
        normalizeToolCall('echo', { text: 'x' }, 'x'),
        normalizeToolCall('echo', { text: 'x' }, 'x'),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.callCount).toBe(4);
      }
    });
  });

  describe('legitimate repetition that should NOT trigger', () => {
    it('does not trigger when the results differ (a read that grew)', () => {
      // A terminal read 3 times returning 10%, 50%, then a third read: the
      // same call, but the results are DIFFERENT, so no loop.
      const calls = [
        normalizeToolCall('read', { path: 'log.txt' }, '10%'),
        normalizeToolCall('read', { path: 'log.txt' }, '50%'),
        normalizeToolCall('read', { path: 'log.txt' }, undefined),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on 14 similar calls with different arguments', () => {
      // 14 similar TypeScript functions: same tool, different arguments.
      const calls = [];
      for (let i = 0; i < 14; i += 1) {
        calls.push(
          normalizeToolCall('write', { file: `fn${i}.ts`, body: `export function f${i}() {}` }),
        );
      }
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on different tool calls', () => {
      const calls = [
        normalizeToolCall('toolA', { arg: 'a' }, 'r1'),
        normalizeToolCall('toolB', { arg: 'b' }, 'r2'),
        normalizeToolCall('toolC', { arg: 'c' }, 'r3'),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on same tool with different arguments', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
        normalizeToolCall('echo', { text: 'world' }, 'world'),
        normalizeToolCall('echo', { text: 'foo' }, 'foo'),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on two identical calls (below threshold)', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger when only two of three results are identical', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }, 'one'),
        normalizeToolCall('echo', { text: 'hello' }, 'one'),
        normalizeToolCall('echo', { text: 'hello' }, 'two'),
      ];
      const result = detectToolRepeat(calls);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on a cycle whose repeated positions have different results', () => {
      const calls = [
        normalizeToolCall('toolA', { arg: 'a' }, 'first'),
        normalizeToolCall('toolB', { arg: 'b' }, 'x'),
        normalizeToolCall('toolA', { arg: 'a' }, 'second'),
        normalizeToolCall('toolB', { arg: 'b' }, 'x'),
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
    it('returns true for repeated tool calls with identical results', () => {
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
      ];
      expect(hasToolRepeat(calls)).toBe(true);
    });

    it('returns false for different tool calls', () => {
      const calls = [
        normalizeToolCall('toolA', { arg: 'a' }, 'r1'),
        normalizeToolCall('toolB', { arg: 'b' }, 'r2'),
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

    it('compares nested arguments deeply', () => {
      const call1 = normalizeToolCall('test', { outer: { inner: { value: 1 } } });
      const call2 = normalizeToolCall('test', { outer: { inner: { value: 1 } } });
      const call3 = normalizeToolCall('test', { outer: { inner: { value: 2 } } });
      expect(call1.normalizedArgs).toBe(call2.normalizedArgs);
      expect(call1.normalizedArgs).not.toBe(call3.normalizedArgs);
    });
  });

  describe('custom configuration', () => {
    it('respects custom minConsecutiveCalls', () => {
      const config = { ...DEFAULT_TOOL_REPEAT_CONFIG, minConsecutiveCalls: 10 };
      const calls = [
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
        normalizeToolCall('echo', { text: 'hello' }, 'hello'),
      ]; // Only 3, below the custom threshold of 10
      const result = detectToolRepeat(calls, config);
      expect(result.ok).toBe(true);
    });
  });
});
