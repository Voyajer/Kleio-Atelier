import { describe, it, expect } from 'vitest';
import { detectShortRepeat, hasShortRepeat, DEFAULT_SHORT_REPEAT_CONFIG } from './short-repeat.js';

describe('short-repeat detector', () => {
  describe('true loops that should be detected', () => {
    it('detects repeated medium-length string', () => {
      // Use a longer string that will definitely trigger the detector
      const text = 'this is a test. '.repeat(30); // 30 repetitions
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('short-repeat');
      }
    });

    it('detects repeated medium-length string', () => {
      const text = 'this is a test. '.repeat(25); // 25 repetitions
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('short-repeat');
      }
    });
  });

  describe('legitimate repetition that should NOT trigger', () => {
    it('does not trigger on code with repeated lines', () => {
      const text = `function test() {
  console.log("hello");
}

function test2() {
  console.log("hello");
}

function test3() {
  console.log("hello");
}`;
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on tables', () => {
      const text = `| Name | Value |
|------|-------|
| A    | 1     |
| B    | 2     |
| C    | 3     |
| D    | 4     |`;
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on lists with similar items', () => {
      const text = `- Item 1
- Item 2
- Item 3
- Item 4
- Item 5`;
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on poem refrain', () => {
      const text = `Roses are red,
Violets are blue,
Sugar is sweet,
And so are you.

Roses are red,
Violets are blue,
Sugar is sweet,
And so are you.`;
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on "ha ha ha" in short string below threshold', () => {
      const text = 'ha ha ha'; // Only 3 repetitions, below threshold
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on JSON arrays', () => {
      const text = '[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]';
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on normal text', () => {
      const text = 'This is a normal sentence that does not have repeated patterns.';
      const result = detectShortRepeat(text);
      expect(result.ok).toBe(true);
    });
  });

  describe('hasShortRepeat convenience function', () => {
    it('returns true for repeated text', () => {
      // Use a string that will trigger the detector
      const text = 'this is a test. '.repeat(30);
      expect(hasShortRepeat(text)).toBe(true);
    });

    it('returns false for normal text', () => {
      const text = 'This is normal text.';
      expect(hasShortRepeat(text)).toBe(false);
    });
  });

  describe('custom configuration', () => {
    it('respects custom minUnitLength', () => {
      const config = { ...DEFAULT_SHORT_REPEAT_CONFIG, minUnitLength: 10 };
      const text = 'abcabcabcabcabc'; // 3-char unit, below minUnitLength of 10
      const result = detectShortRepeat(text, config);
      expect(result.ok).toBe(true);
    });
  });
});
