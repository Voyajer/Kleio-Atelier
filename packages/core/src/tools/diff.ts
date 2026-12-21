/**
 * The hand-rolled unified diff for file_edit's approval box (stage 2c item 5,
 * decision 017(e); decision 012(b) fixes the rules the diff must honour).
 *
 * The model transmits the EDIT (oldText/newText); core renders the diff from
 * the file's current bytes — the model never computes or transmits the diff
 * it wants applied (decision 012(b)(1)). The diff is PLAIN TEXT (012(b)(3)),
 * CAPPED with ONE honest "diff truncated" line (012(b)(4)), and when it is
 * too large to show the edit is REFUSED, not shown blindly (012(b)(5)): the
 * cap is ONE constant (`FILE_DIFF_MAX_LINES`), so the truncate threshold and
 * the refuse threshold cannot drift apart.
 *
 * No dependency was added: a diff library would be a new runtime dependency
 * for one tool, and the LCS-based builder below is ~80 lines of pure
 * TypeScript, fully testable against the repo's rules (decision 017(e)).
 */

/**
 * How many diff lines the approval box shows before the excess is cut with
 * ONE "diff truncated" line. This is BOTH the truncate threshold and the
 * refuse threshold (decision 012(b)(4)+(5)): a diff longer than this is
 * never shown — the edit is refused instead, because a user cannot approve
 * what they cannot see.
 */
export const FILE_DIFF_MAX_LINES = 400;

/** Context lines kept around each changed region (the unified-diff standard). */
const DIFF_CONTEXT_LINES = 3;

/** One line of the produced diff, tagged with what it is. */
export type DiffLineKind = 'context' | 'added' | 'removed';

/** One line of the produced diff: its kind and its text (no trailing newline). */
export interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

/** The outcome of building a diff: the lines, or why no diff could be shown. */
export type DiffOutcome =
  { ok: true; lines: DiffLine[] } | { ok: false; reason: 'too-large'; lineCount: number };

/**
 * Split text into lines. A trailing newline does NOT produce a final empty
 * line (the common "text ends with \n" case reads as the lines the user
 * sees); an empty string is zero lines.
 */
export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Read dp[i][j] with the noUncheckedIndexedAccess rule honoured: every row
 * and cell is guaranteed to exist (the table is fully allocated below), but
 * TypeScript cannot prove it, so the read goes through a guarded local
 * instead of a non-null assertion (biome's noNonNullAssertion: no `!` in
 * this file — the repo adds no new warnings).
 */
function dpAt(dp: number[][], i: number, j: number): number {
  const row = dp[i];
  if (row === undefined) return 0;
  const cell = row[j];
  return cell ?? 0;
}

/**
 * The longest common subsequence of two line arrays, as index pairs
 * (a: i, b: j). Classic O(n*m) DP; the files this tool edits are capped by
 * the read/edit size cap, so the input is bounded and the quadratic cost is
 * acceptable for a hand-rolled builder (decision 017(e): no dependency).
 */
function lcsPairs(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  // dp[i][j] = LCS length of a[i..] and b[j..].
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const ai = a[i];
      const bj = b[j];
      if (ai === undefined || bj === undefined) continue;
      const row = dp[i];
      if (row === undefined) continue;
      row[j] =
        ai === bj ? dpAt(dp, i + 1, j + 1) + 1 : Math.max(dpAt(dp, i + 1, j), dpAt(dp, i, j + 1));
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const ai = a[i];
    const bj = b[j];
    if (ai === undefined || bj === undefined) break;
    if (ai === bj) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dpAt(dp, i + 1, j) >= dpAt(dp, i, j + 1)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/**
 * Build the unified diff of `before` → `after` as tagged lines: context,
 * removed (`-`) and added (`+`), with `DIFF_CONTEXT_LINES` of context around
 * each changed region. Returns `'too-large'` (with the line count) when the
 * diff exceeds `FILE_DIFF_MAX_LINES` — the caller refuses the edit rather
 * than showing an unshowable diff (decision 012(b)(5)).
 */
export function buildUnifiedDiff(before: string, after: string): DiffOutcome {
  const a = splitLines(before);
  const b = splitLines(after);
  const pairs = lcsPairs(a, b);

  // Walk the LCS, emitting changed regions with context. `i`/`j` advance
  // through a/b; a pair [ai, bj] is a common line. Everything between two
  // common lines is removed (a) then added (b).
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  for (const [ai, bj] of pairs) {
    // Removed lines: a[i..ai), added lines: b[j..bj).
    for (let k = i; k < ai; k += 1) {
      const text = a[k];
      if (text !== undefined) lines.push({ kind: 'removed', text });
    }
    for (let k = j; k < bj; k += 1) {
      const text = b[k];
      if (text !== undefined) lines.push({ kind: 'added', text });
    }
    const common = a[ai];
    if (common !== undefined) lines.push({ kind: 'context', text: common });
    i = ai + 1;
    j = bj + 1;
  }
  // Trailing changed region after the last common line.
  for (let k = i; k < a.length; k += 1) {
    const text = a[k];
    if (text !== undefined) lines.push({ kind: 'removed', text });
  }
  for (let k = j; k < b.length; k += 1) {
    const text = b[k];
    if (text !== undefined) lines.push({ kind: 'added', text });
  }

  if (lines.length > FILE_DIFF_MAX_LINES) {
    return { ok: false, reason: 'too-large', lineCount: lines.length };
  }
  return { ok: true, lines: trimContext(lines) };
}

/**
 * Drop context lines that are not adjacent to a changed line, keeping at
 * most `DIFF_CONTEXT_LINES` on each side of every changed region (the
 * unified-diff standard). A diff with no changed lines (identical inputs)
 * collapses to no lines.
 */
function trimContext(lines: DiffLine[]): DiffLine[] {
  const changed: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line !== undefined && line.kind !== 'context') changed.push(index);
  }
  if (changed.length === 0) return [];

  const keep = new Set<number>();
  for (const index of changed) {
    for (
      let k = Math.max(0, index - DIFF_CONTEXT_LINES);
      k <= Math.min(lines.length - 1, index + DIFF_CONTEXT_LINES);
      k += 1
    ) {
      keep.add(k);
    }
  }
  const result: DiffLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line !== undefined && keep.has(index)) result.push(line);
  }
  return result;
}

/**
 * Render diff lines as the PLAIN-TEXT diff the approval box shows
 * (decision 012(b)(3): plain text, never HTML — no markup, no rich
 * rendering, no colour that could carry instructions). Each line is tagged
 * `+`/`-`/` ` (the unified-diff convention) and joined with newlines.
 */
export function renderDiff(lines: DiffLine[]): string {
  return lines
    .map((line) => {
      const marker = line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' ';
      return `${marker}${line.text}`;
    })
    .join('\n');
}
