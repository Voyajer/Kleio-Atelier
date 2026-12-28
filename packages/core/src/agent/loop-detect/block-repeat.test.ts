import { describe, it, expect } from 'vitest';
import { detectBlockRepeat, hasBlockRepeat, DEFAULT_BLOCK_REPEAT_CONFIG } from './block-repeat.js';

describe('block-repeat detector', () => {
  describe('true loops that should be detected', () => {
    it('detects repeated paragraph', () => {
      const text = `This is a paragraph.

This is a paragraph.

This is a paragraph.

This is a paragraph.`;
      const result = detectBlockRepeat(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('block-repeat');
      }
    });

    it('detects repeated lines', () => {
      const text = `Line one
Line two
Line one
Line two
Line one
Line two`;
      const result = detectBlockRepeat(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('block-repeat');
      }
    });

    it('detects A-B-A-B cycle pattern', () => {
      const text = `Block A
Block B
Block A
Block B
Block A
Block B`;
      const result = detectBlockRepeat(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('block-repeat');
      }
    });
  });

  describe('legitimate repetition that should NOT trigger', () => {
    it('does not trigger on normal code', () => {
      const text = `function test() {
  return true;
}

function test2() {
  return false;
}`;
      const result = detectBlockRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on tables', () => {
      const text = `| Name | Value |
|------|-------|
| A    | 1     |
| B    | 2     |
| C    | 3     |
| D    | 4     |`;
      const result = detectBlockRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on lists with similar items', () => {
      const text = `- Item 1
- Item 2
- Item 3
- Item 4
- Item 5`;
      const result = detectBlockRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on normal text', () => {
      const text = `This is the first paragraph.

This is the second paragraph, which is different.

This is the third paragraph, also different.`;
      const result = detectBlockRepeat(text);
      expect(result.ok).toBe(true);
    });

    it('does not trigger on fenced code blocks', () => {
      const text = `\`\`\`javascript
function test() {
  console.log("hello");
}
\`\`\`

\`\`\`javascript
function test2() {
  console.log("world");
}
\`\`\``;
      const result = detectBlockRepeat(text);
      expect(result.ok).toBe(true);
    });
  });

  describe('hasBlockRepeat convenience function', () => {
    it('returns true for repeated blocks', () => {
      const text = `Repeated line
Repeated line
Repeated line
Repeated line`;
      expect(hasBlockRepeat(text)).toBe(true);
    });

    it('returns false for normal text', () => {
      const text = 'This is normal text with no repetition.';
      expect(hasBlockRepeat(text)).toBe(false);
    });
  });

  describe('custom configuration', () => {
    it('respects custom minOccurrences', () => {
      const config = { ...DEFAULT_BLOCK_REPEAT_CONFIG, minOccurrences: 5 };
      const text = `Line
Line
Line
Line`; // Only 4 occurrences, below custom threshold
      const result = detectBlockRepeat(text, config);
      expect(result.ok).toBe(true);
    });

    it('respects special context threshold for code blocks', () => {
      const config = { ...DEFAULT_BLOCK_REPEAT_CONFIG, specialContextThreshold: 10 };
      const text = `\`\`\`
Repeated line
Repeated line
Repeated line
Repeated line
Repeated line
\`\`\``;
      const result = detectBlockRepeat(text, config);
      // In special context (code block), higher threshold applies
      expect(result.ok).toBe(true);
    });
  });
});
