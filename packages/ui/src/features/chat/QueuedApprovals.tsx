import { useState } from 'react';

import type { QueuedApproval } from '@kleio/protocol';

import type { RuleDialogSegment } from './RuleDialog.js';
import { RuleDialog } from './RuleDialog.js';

export interface QueuedApprovalsProps {
  queued: QueuedApproval[];
  /**
   * Stage 3e item 5: drop one queued entry. The core is the single holder
   * (the stored row goes), so this sends `dismiss-queued-approval` and the
   * list shrinks when the core confirms. Absent on a connection that cannot
   * dismiss (tests, a headless host) — the list then renders read-only.
   */
  onDismiss?: (requestId: string) => void;
  /**
   * Stage 3e item 5: save an Always/Never rule from the entry. Same path as
   * the live approval banner: the words the user EDITED in the dialog, the
   * decision and the tool. Absent when the connection cannot save rules.
   */
  onAlways?: (input: { words: string[]; decision: 'always' | 'never'; tool: string }) => void;
  /**
   * Stage 2g item 1: save one rule per selected segment. Absent when the
   * connection cannot save rules.
   */
  onAlwaysSegment?: (input: {
    words: string[];
    decision: 'always' | 'never';
    tool: string;
  }) => void;
}

/**
 * Stage 3e item 5: the away queue in the chat view.
 *
 * A call that would have asked for approval while the user was away is
 * STORED (the core's approvals table, status `queued`) instead of waiting.
 * The user returns and sees "N waiting while you were away" with the exact
 * action, the agent's claim (labelled as such) and the Always/Never dialog.
 *
 * There is deliberately NO Approve button: the request is dead — the turn
 * that asked is gone, and approving resumes nothing. The user dismisses the
 * entry or creates an Always rule from it and tells the agent to try again
 * (a fresh request).
 */
export function QueuedApprovals({
  queued,
  onDismiss,
  onAlways,
  onAlwaysSegment,
}: QueuedApprovalsProps): React.ReactNode {
  // Which entry's Always/Never dialog is open. Local display state only:
  // every save goes through `onAlways` / `onAlwaysSegment` (a create-rule
  // command, like every other rule in the app).
  const [dialogOpenFor, setDialogOpenFor] = useState<string | undefined>(undefined);
  if (queued.length === 0) return null;

  return (
    <div className="queued-approvals" data-testid="queued-approvals">
      <div className="queued-approvals-header" data-testid="queued-approvals-header">
        {queued.length === 1
          ? '1 waiting while you were away'
          : `${String(queued.length)} waiting while you were away`}
      </div>
      {queued.map((entry) => (
        <fieldset
          key={entry.requestId}
          className="queued-approval"
          data-testid="queued-approval"
          aria-label={`Queued approval for ${entry.tool}`}
        >
          <div className="queued-approval-header">
            <span className="queued-approval-tool">{entry.tool}</span>
            <span className="queued-approval-summary">{entry.summary}</span>
          </div>
          <div className="queued-approval-action">
            <strong>Exact action:</strong>
            <pre className="queued-approval-action-text">{entry.exactAction}</pre>
          </div>
          {entry.justification !== undefined && (
            <div className="queued-approval-justification">
              <strong>The agent said:</strong> {entry.justification}
            </div>
          )}
          <div className="queued-approval-actions">
            {entry.segments !== undefined && entry.segments.length > 0 && (
              <button
                type="button"
                className="queued-approval-always"
                data-testid="queued-approval-dialog"
                onClick={() => setDialogOpenFor(entry.requestId)}
              >
                Always / Never
              </button>
            )}
            {entry.segments === undefined &&
              entry.ruleSuggestion !== undefined &&
              onAlways !== undefined && (
                <button
                  type="button"
                  className="queued-approval-always"
                  data-testid="queued-approval-always"
                  onClick={() =>
                    onAlways({
                      words: entry.ruleSuggestion?.words ?? [],
                      decision: 'always',
                      tool: entry.ruleSuggestion?.tool ?? entry.tool,
                    })
                  }
                >
                  Always
                </button>
              )}
            {/* The Dismiss button is ALWAYS shown: dropping a queued entry is
                the core's operation and the queue's only exit besides a rule.
                A connection without a dismiss path (tests, a headless host)
                simply gets a no-op click — the button is never hidden, so the
                queue's shape is honest everywhere. */}
            <button
              type="button"
              className="queued-approval-dismiss"
              data-testid="queued-approval-dismiss"
              onClick={() => onDismiss?.(entry.requestId)}
            >
              Dismiss
            </button>
          </div>
          {dialogOpenFor === entry.requestId &&
            entry.segments !== undefined &&
            (onAlwaysSegment ?? onAlways) !== undefined && (
              <RuleDialog
                segments={entry.segments as RuleDialogSegment[]}
                onSave={(selected) => {
                  setDialogOpenFor(undefined);
                  const save = onAlwaysSegment ?? onAlways;
                  if (save === undefined) return;
                  for (const { segment, decision } of selected) {
                    // A row marked Always/Never always carries parseable
                    // words (an unparseable segment offers no rule at all).
                    save({
                      words: segment.words ?? [],
                      decision,
                      tool: entry.ruleSuggestion?.tool ?? entry.tool,
                    });
                  }
                }}
                onCancel={() => setDialogOpenFor(undefined)}
              />
            )}
        </fieldset>
      ))}
    </div>
  );
}
