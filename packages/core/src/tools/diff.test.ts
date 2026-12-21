/**
 * Tests for the hand-rolled unified diff (stage 2c item 5, decision 017(e)).
 *
 * The diff is what file_edit's approval box shows (decision 012(b)): plain
 * text, capped with ONE honest "diff truncated" line, refused when too large
 * to show. These tests pin the diff's shape and the cap/refuse behaviour
 * directly, so the tool tests can rely on it.
 */

import { describe, expect, it } from 'vitest';

import { FILE_DIFF_MAX_LINES, buildUnifiedDiff, renderDiff, splitLines } from './diff.js';

describe('splitLines', () => {
  it('a trailing newline does not produce a final empty line', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('a\nb')).toEqual(['a', 'b']);
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a')).toEqual(['a']);
  });
});

describe('buildUnifiedDiff', () => {
  it('marks changed regions with -/+ and keeps context lines around them', () => {
    // A change at line 10 of 20: the context (3 lines) around it is kept,
    // but the far-away lines are trimmed.
    const lines = Array.from({ length: 20 }, (_, i) => `line-${String(i + 1)}`);
    const before = `${lines.join('\n')}\n`;
    const mutated = [...lines];
    mutated[9] = 'CHANGED';
    const after = `${mutated.join('\n')}\n`;
    const outcome = buildUnifiedDiff(before, after);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const rendered = renderDiff(outcome.lines);
    expect(rendered).toContain('-line-10');
    expect(rendered).toContain('+CHANGED');
    // Context lines around the change are kept (3 on each side).
    expect(rendered).toContain(' line-9');
    expect(rendered).toContain(' line-11');
    // Far-away unchanged lines are trimmed (context is 3 lines, not the
    // file). Assert on lines that cannot collide with the kept ones as
    // substrings: line-5 (not in the kept set) and line-19.
    expect(rendered).not.toContain(' line-5');
    expect(rendered).not.toContain(' line-19');
  });

  it('a pure addition shows only + lines', () => {
    const outcome = buildUnifiedDiff('a\n', 'a\nb\n');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const rendered = renderDiff(outcome.lines);
    expect(rendered).toContain('+b');
    expect(rendered).not.toContain('-');
  });

  it('a pure removal shows only - lines', () => {
    const outcome = buildUnifiedDiff('a\nb\n', 'a\n');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const rendered = renderDiff(outcome.lines);
    expect(rendered).toContain('-b');
    expect(rendered).not.toContain('+');
  });

  it('identical inputs produce no lines', () => {
    const outcome = buildUnifiedDiff('same\n', 'same\n');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.lines).toHaveLength(0);
  });

  it('a diff over the cap is refused, not truncated blindly (decision 012(b)(5))', () => {
    // A diff longer than FILE_DIFF_MAX_LINES is refused: the user cannot
    // approve what they cannot see. The line count is reported.
    const many = Array.from({ length: FILE_DIFF_MAX_LINES + 50 }, (_, i) => `line-${String(i)}`);
    const before = `${many.join('\n')}\n`;
    const after = `${many.slice(0, -1).join('\n')}\nCHANGED\n`;
    const outcome = buildUnifiedDiff(before, after);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('too-large');
    expect(outcome.lineCount).toBeGreaterThan(FILE_DIFF_MAX_LINES);
  });

  it('the cap constant is positive and documented', () => {
    expect(FILE_DIFF_MAX_LINES).toBeGreaterThan(0);
  });
});

describe('renderDiff', () => {
  it('renders plain text with the unified-diff markers (never HTML)', () => {
    const rendered = renderDiff([
      { kind: 'context', text: 'same' },
      { kind: 'removed', text: 'old' },
      { kind: 'added', text: 'new' },
    ]);
    expect(rendered).toBe(' same\n-old\n+new');
    // Plain text only: no markup, no rich rendering (decision 012(b)(3)).
    expect(rendered).not.toContain('<');
    expect(rendered).not.toContain('>');
  });
});
