import { useState } from 'react';

import {
  type SegmentCoverage,
  createSegmentCoverageFromProtocol,
  describeRuleDialogOutcome,
  isBroadPrefixRule,
  isCommandFullyCovered,
} from '@kleio/protocol';

export interface RuleDialogProps {
  /** The segments from the approval request. */
  segments: Array<{
    text: string;
    words: string[] | undefined;
    coveringRule: { id: string; words: string[] } | undefined;
    isBroadPrefix: boolean;
    unparseableReason: string | undefined;
  }>;
  /** Called when the user saves the rules. */
  onSave: (selected: Array<{ segment: SegmentCoverage; decision: 'always' | 'never' }>) => void;
  /** Called when the user cancels. */
  onCancel: () => void;
}

/**
 * Stage 2g item 1: per-segment rule dialog.
 *
 * Shows one row per segment with:
 * - Skip / Always / Never selector
 * - Clickable word chips to set the prefix length
 * - Per-row broad-prefix warning
 * - Per-row "already covered by rule ..."
 * - The unparseable reason
 * - A plain sentence of what will be saved
 * - A live line "This whole command will run without asking next time: yes/no"
 *
 * The yes/no logic is the shared function from @kleio/protocol (the UI cannot
 * import core), and core uses the same function.
 */
export function RuleDialog({ segments, onSave, onCancel }: RuleDialogProps): React.ReactNode {
  // Initialize segment coverage state from the protocol segments.
  const [coverage] = useState<SegmentCoverage[]>(() =>
    createSegmentCoverageFromProtocol(segments),
  );

  // Track which segments the user selected and what decision they made.
  const [selected, setSelected] = useState<Map<number, 'always' | 'never'>>(new Map());

  // Track the prefix length (how many words) for each segment.
  const [prefixLengths, setPrefixLengths] = useState<Map<number, number>>(new Map());

  const handleSegmentSelection = (index: number, decision: 'always' | 'never'): void => {
    setSelected((prev) => new Map(prev).set(index, decision));
  };

  const handleWordChipClick = (index: number, wordCount: number): void => {
    setPrefixLengths((prev) => new Map(prev).set(index, wordCount));
  };

  const handleSave = (): void => {
    const selections: Array<{ segment: SegmentCoverage; decision: 'always' | 'never' }> = [];

    for (const [index, decision] of selected.entries()) {
      const segment = coverage[index];
      if (segment === undefined) continue;

      // Apply the prefix length if set.
      const prefixLength = prefixLengths.get(index);
      const adjustedSegment =
        prefixLength !== undefined && segment.words !== undefined
          ? { ...segment, words: segment.words.slice(0, prefixLength) }
          : segment;

      selections.push({ segment: adjustedSegment, decision });
    }

    onSave(selections);
  };

  // Compute the current coverage state for the live line.
  const currentCoverage: SegmentCoverage[] = coverage.map((seg, index) => {
    const decision = selected.get(index);
    const prefixLength = prefixLengths.get(index);
    const adjustedSeg =
      prefixLength !== undefined && seg.words !== undefined
        ? { ...seg, words: seg.words.slice(0, prefixLength) }
        : seg;

    return {
      ...adjustedSeg,
      alwaysSelected: decision === 'always',
    };
  });

  const outcomeText = describeRuleDialogOutcome(currentCoverage);
  const isFullyCovered = isCommandFullyCovered(currentCoverage);

  return (
    <div className="rule-dialog" data-testid="rule-dialog">
      <h3>Configure rules for this command</h3>

      <div className="rule-dialog-segments">
        {segments.map((segment, index) => {
          const segCoverage = coverage[index];
          if (segCoverage === undefined) return null;

          const isSelected = selected.has(index);
          const decision = selected.get(index);
          const prefixLength = prefixLengths.get(index) ?? segment.words?.length ?? 0;

          return (
            <div
              key={index}
              className={`rule-dialog-segment${isSelected ? ' rule-dialog-segment-selected' : ''}`}
              data-testid={`rule-dialog-segment-${index}`}
            >
              <div className="rule-dialog-segment-text">{segment.text}</div>

              {/* Show covering rule if it exists */}
              {segment.coveringRule && (
                <div
                  className="rule-dialog-covering-rule"
                  data-testid={`rule-dialog-covering-${index}`}
                >
                  Already covered by rule: {segment.coveringRule.words.join(' ')}
                </div>
              )}

              {/* Show unparseable reason if unparseable */}
              {segment.unparseableReason && (
                <div
                  className="rule-dialog-unparseable"
                  data-testid={`rule-dialog-unparseable-${index}`}
                >
                  Cannot create rule: {segment.unparseableReason}
                </div>
              )}

              {/* Show word chips if parseable */}
              {segment.words && (
                <div className="rule-dialog-word-chips" data-testid={`rule-dialog-chips-${index}`}>
                  {segment.words.map((word, wordIndex) => (
                    <button
                      key={wordIndex}
                      type="button"
                      className={`rule-dialog-chip${wordIndex < prefixLength ? ' rule-dialog-chip-selected' : ''}`}
                      onClick={() => handleWordChipClick(index, wordIndex + 1)}
                      aria-label={`Include word ${wordIndex + 1}: ${word}`}
                    >
                      {word}
                    </button>
                  ))}
                </div>
              )}

              {/* Show broad prefix warning */}
              {segment.words && isBroadPrefixRule(segment.words.slice(0, prefixLength)) && (
                <div
                  className="rule-dialog-warning"
                  data-testid={`rule-dialog-warning-${index}`}
                >
                  ⚠️ This rule covers a broad command (sudo, bash, sh, python, env and friends) — it
                  will allow many commands.
                </div>
              )}

              {/* Skip / Always / Never selector */}
              {!segment.unparseableReason && (
                <div className="rule-dialog-selector" data-testid={`rule-dialog-selector-${index}`}>
                  <label>
                    <input
                      type="radio"
                      name={`segment-decision-${index}`}
                      checked={decision === undefined}
                      onChange={() => handleSegmentSelection(index, 'always')}
                      disabled={segment.words === undefined}
                    />
                    Skip (ask every time)
                  </label>
                  <label>
                    <input
                      type="radio"
                      name={`segment-decision-${index}`}
                      checked={decision === 'always'}
                      onChange={() => handleSegmentSelection(index, 'always')}
                      disabled={segment.words === undefined}
                    />
                    Always (run without asking)
                  </label>
                  <label>
                    <input
                      type="radio"
                      name={`segment-decision-${index}`}
                      checked={decision === 'never'}
                      onChange={() => handleSegmentSelection(index, 'never')}
                      disabled={segment.words === undefined}
                    />
                    Never (block this command)
                  </label>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Plain sentence of what will be saved */}
      <div className="rule-dialog-outcome" data-testid="rule-dialog-outcome">
        {outcomeText}
      </div>

      {/* Live line: "This whole command will run without asking next time: yes/no" */}
      <div className="rule-dialog-coverage" data-testid="rule-dialog-coverage">
        <strong>This whole command will run without asking next time:</strong>{' '}
        {isFullyCovered ? 'yes' : 'no'}
      </div>

      <div className="rule-dialog-buttons">
        <button
          type="button"
          className="rule-dialog-save"
          onClick={handleSave}
          disabled={selected.size === 0}
        >
          Save rules
        </button>
        <button type="button" className="rule-dialog-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}