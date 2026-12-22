import './zod-env.js';

/**
 * Stage 2g item 1: shared yes/no predicate for the rule dialog.
 *
 * The UI needs to show a live line "This whole command will run without asking
 * next time: yes/no" based on which segments the user selected (Skip / Always /
 * Never). The core also needs this same logic to determine if a command will be
 * covered by stored rules after the user saves.
 *
 * DESIGN.md §3: `ui` imports `@kleio/protocol` only, never `core`. So this logic
 * must live in the protocol package, not in core.
 *
 * The rule: a command is fully covered when EVERY segment has an Always rule.
 * If any segment is Skip or has no rule, the command will still ask.
 */

export interface SegmentCoverage {
  /** The segment's raw text (for display). */
  text: string;
  /** The segment's words (for rule creation), or undefined if unparseable. */
  words: string[] | undefined;
  /** Whether the user selected "Always" for this segment. */
  alwaysSelected: boolean;
  /** Whether the segment has a covering rule already. */
  hasCoveringRule: boolean;
}

/**
 * Determine if a whole command will run without asking next time.
 *
 * Returns true only when EVERY segment has an Always rule (or a covering rule
 * that already exists). If any segment is Skip, unparseable, or has no rule,
 * the command will still ask.
 *
 * This is the same logic the core uses in `rules.ts` `check()`: a compound line
 * is covered only when EVERY command matches an Always rule.
 */
export function isCommandFullyCovered(segments: SegmentCoverage[]): boolean {
  if (segments.length === 0) {
    // An empty command list means nothing to run, so nothing to ask.
    return true;
  }

  return segments.every((segment) => {
    // A segment is covered if it has an Always rule selected OR a covering rule.
    // An unparseable segment (words === undefined) can never be covered.
    if (segment.words === undefined) {
      return false;
    }
    return segment.alwaysSelected || segment.hasCoveringRule;
  });
}

/**
 * Build a plain sentence describing what will be saved when the user clicks
 * "Save" in the rule dialog.
 *
 * The sentence names the number of segments, how many will get Always rules,
 * and whether the whole command will run without asking next time.
 */
export function describeRuleDialogOutcome(segments: SegmentCoverage[]): string {
  const total = segments.length;
  const alwaysCount = segments.filter((s) => s.alwaysSelected && s.words !== undefined).length;
  const coveredCount = segments.filter(
    (s) => (s.alwaysSelected || s.hasCoveringRule) && s.words !== undefined,
  ).length;

  if (total === 0) {
    return 'No segments to configure.';
  }

  if (alwaysCount === 0) {
    return `No Always rules will be saved for this command (${total} segment${total === 1 ? '' : 's'}).`;
  }

  const coverageText = isCommandFullyCovered(segments)
    ? 'This whole command will run without asking next time: yes'
    : 'This whole command will run without asking next time: no';

  return `${alwaysCount} Always rule${alwaysCount === 1 ? '' : 's'} will be saved for ${coveredCount} of ${total} segment${total === 1 ? '' : 's'}. ${coverageText}.`;
}

/**
 * Create a SegmentCoverage array from the segments sent in the approval request,
 * with default values for the UI state fields.
 *
 * This is a helper for the UI to initialize its state from the protocol segments.
 */
export function createSegmentCoverageFromProtocol(
  segments: Array<{
    text: string;
    words: string[] | undefined;
    coveringRule: { id: string; words: string[] } | undefined;
    isBroadPrefix: boolean;
    unparseableReason: string | undefined;
  }>,
): SegmentCoverage[] {
  return segments.map((segment) => ({
    text: segment.text,
    words: segment.words,
    alwaysSelected: false, // UI state starts with nothing selected
    hasCoveringRule: segment.coveringRule !== undefined,
  }));
}
