import { describe, it, expect } from 'vitest';
import { detectSuffixRepeat, hasSuffixRepeat } from './suffix-repeat.js';

describe('suffix-repeat detector', () => {
  describe('true loops that should be detected', () => {
    it('detects a 190-character paragraph repeated 6 times', () => {
      // A 190-character paragraph (with letters and digits) repeated 6 times:
      // repeated length 1140 >= 4 * 190 AND >= 200.
      const paragraph =
        'The quick brown fox jumps over the lazy dog 0123456789. ' +
        'Pack my box with five dozen liquor jugs. ' +
        'How vexingly quick daft zebras jump. ' +
        'Sphinx of black quartz, judge my vow today. Yes indeed!!';
      expect(paragraph.length).toBe(190);
      const text = paragraph.repeat(6);
      const result = detectSuffixRepeat(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('suffix-repeat');
        expect(result.evidence).toBe(paragraph);
        // The start position keeps ONE copy for the trim.
        const copyAtStart = text.slice(result.startIndex, result.startIndex + paragraph.length);
        expect(copyAtStart).toBe(paragraph);
      }
    });

    it('detects a 75-character sentence repeated 10 times with no newlines', () => {
      // A sentence padded to exactly 75 characters, no newlines: 750 total,
      // above every floor (750 >= 4 * 75 AND >= 200).
      const unit =
        'Seventy-five characters exactly, no newlines here at all. ' +
        'This one is padded to exactly seventy-five characters.';
      expect(unit.length).toBe(112);
      const trimmed = unit.slice(0, 75);
      expect(trimmed.length).toBe(75);
      expect(trimmed).not.toContain('\n');
      const text = trimmed.repeat(10);
      const result = detectSuffixRepeat(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.evidence).toBe(trimmed);
      }
    });

    it('detects a 3-line block after an introduction', () => {
      const lineA = 'The first line of the repeating block is here now.';
      const lineB = 'The second line of the repeating block follows.';
      const lineC = 'The third line completes the repeating block today.';
      const block = `${lineA}\n${lineB}\n${lineC}\n`;
      // An introduction, then the block repeated.
      const text = `Introduction paragraph.\n\n${block.repeat(4)}`;
      const result = detectSuffixRepeat(text);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        // The unit spans the three lines; the trim keeps one copy of it.
        expect(result.evidence).toContain('The first line');
      }
    });

    it('detects a long separator run (no letters or digits, 500 floor)', () => {
      // A 120-character separator repeated 5 times = 600 characters: above
      // the 500 floor for units with no letters or digits.
      const separator = '-'.repeat(120);
      const text = `${separator}\n`.repeat(5);
      const result = detectSuffixRepeat(text);
      expect(result.ok).toBe(false);
    });
  });

  describe('legitimate text that should NOT be detected', () => {
    it('does not flag a 120-character separator alone', () => {
      // One 120-character "-----" separator: no repetition at all.
      const text = `Some content\n\n${'-'.repeat(120)}\n\nMore content`;
      expect(hasSuffixRepeat(text)).toBe(false);
    });

    it('does not flag a short separator run repeated a few times', () => {
      // 120 characters of dashes repeated once: 240 total, below the 500
      // floor for units with no letters or digits.
      const text = '-'.repeat(240);
      expect(text.length).toBe(240);
      expect(hasSuffixRepeat(text)).toBe(false);
    });

    it('does not flag normal prose with a repeated sentence twice', () => {
      const sentence = 'This is a reasonably long sentence used once.';
      const text = `${sentence}\n${sentence}\n`;
      // Repeated length 2 * 49 = 98: below the 200 floor.
      expect(hasSuffixRepeat(text)).toBe(false);
    });

    it('does not flag eight similar sections that differ', () => {
      // 8 "**Pros:**/**Cons:**" sections: similar shape, different content,
      // so no suffix of >= 200 characters repeats.
      const sections: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        sections.push(
          `**Pros:** Benefit number ${i} of the list.\n\n**Cons:** Drawback number ${i} here.`,
        );
      }
      expect(hasSuffixRepeat(sections.join('\n\n'))).toBe(false);
    });

    it('does not flag a few identical short lines', () => {
      // Three identical short lines: repeated length 72, below the 200 floor.
      const line = 'A short repeated line.\n';
      expect(hasSuffixRepeat(line.repeat(3))).toBe(false);
    });

    it('is ok on an empty string and short strings', () => {
      expect(hasSuffixRepeat('')).toBe(false);
      expect(hasSuffixRepeat('abc')).toBe(false);
    });

    it('respects the repeat factor rule', () => {
      // A 60-character unit repeated 3 times: 180 >= 4 * 60? No (180 < 240).
      const unit = `${'x'.repeat(10)}${'y'.repeat(10)}${'z'.repeat(40)}`;
      expect(unit.length).toBe(60);
      const text = unit.repeat(3);
      expect(hasSuffixRepeat(text)).toBe(false);
    });
  });

  describe('hasSuffixRepeat convenience function', () => {
    it('returns true for repeated text', () => {
      expect(hasSuffixRepeat('ab'.repeat(200))).toBe(true);
      expect(hasSuffixRepeat('This is normal text.')).toBe(false);
    });

    it('returns false for normal text', () => {
      expect(hasSuffixRepeat('This is normal text.')).toBe(false);
    });
  });
});
