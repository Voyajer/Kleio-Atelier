import { useEffect, useRef, useState } from 'react';

import { isBroadPrefixRule } from '@kleio/protocol';

import type { PendingApprovalUi } from '../../state/chat-store.js';

import { RuleDialog } from './RuleDialog.js';

export interface ApprovalBannerProps {
  approval: PendingApprovalUi;
  onAnswer: (decision: 'approve' | 'deny' | 'defer' | 'dismiss') => void;
  onNoteChange: (note: string) => void;
  /**
   * Stage 2a gap fix: ask the CORE to pause the countdown (focus/hover detected).
   * The UI owns no timer; it sends the command and renders what the core reports.
   */
  onPause: () => void;
  /** Stage 2a gap fix: ask the CORE to resume a paused countdown. */
  onResume: () => void;
  /**
   * Stage 2d item 2: save an "Always" rule. Called with the words the user
   * EDITED in the dialog (DESIGN.md §7: "Show and allow editing the rule
   * before saving"), the decision, and the tool. Absent on a connection that
   * cannot save rules (tests, a headless host) — the banner then shows no
   * "Always" button even when a suggestion is present.
   */
  onAlways?: (input: { words: string[]; decision: 'always' | 'never'; tool: string }) => void;
  /**
   * Stage 2g item 1: save one rule per selected segment. Called once per row
   * the user marked Always or Never, with the (possibly chip-trimmed) words,
   * the decision, and the tool. Never wins over Always: a row marked both is
   * saved as Never. Absent when the connection cannot save rules.
   */
  onAlwaysSegment?: (input: {
    words: string[];
    decision: 'always' | 'never';
    tool: string;
  }) => void;
}

/**
 * Split the suggestion's words into the editable field's initial text: the
 * words joined by single spaces. The user edits this text BEFORE saving; the
 * banner re-splits it on whitespace when saving, so what is stored is always
 * a word list the core's parser compares word-wise (never a raw string).
 */
function suggestionToText(words: string[]): string {
  return words.join(' ');
}

/** Split the edited text back into words (whitespace-separated). */
function textToWords(text: string): string[] {
  return text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

/**
 * Format remaining milliseconds as mm:ss, or "no expiry" / "paused".
 *
 * Stage 2a gap fix: this is a DISPLAY helper only. The remaining time is derived
 * from the core-provided `expiresAt` and the core-provided pause state; the UI
 * computes no countdown arithmetic that drives behaviour and never defers on
 * expiry (the core does that on its own schedule).
 */
function formatRemaining(expiresAt: number | null, timerPaused: boolean, nowMs: number): string {
  if (expiresAt === null) return 'no expiry';
  if (timerPaused) return 'paused';
  const remainingMs = expiresAt - nowMs;
  if (remainingMs <= 0) return 'expired';
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * Stage 2a gap fix: inline approval banner shown in the chat view.
 *
 * Shows the exact action first and prominently, then the agent's justification
 * (labelled as its claim), and offers Approve / Deny / Defer buttons with an
 * optional response-note field.
 *
 * The UI is a DISPLAY, not a timer owner: the countdown is DERIVED from the
 * core-provided `expiresAt` plus the core-provided pause state, and focus/hover
 * only SEND pause/resume commands to the core. There is no UI-side countdown
 * arithmetic driving behaviour and no UI-initiated defer on expiry — the core
 * defers on its own schedule, so whether the window is hidden, unfocused or
 * closed changes nothing about what happens when expiry occurs.
 *
 * A one-second tick re-reads `Date.now()` purely so the DERIVED display number
 * refreshes; it drives nothing. The authoritative deadline, pause state and
 * expiry behaviour all live in the core.
 */
export function ApprovalBanner({
  approval,
  onAnswer,
  onNoteChange,
  onPause,
  onResume,
  onAlways,
  onAlwaysSegment,
}: ApprovalBannerProps): React.ReactNode {
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const bannerRef = useRef<HTMLFieldSetElement | null>(null);
  // A display-only clock so the derived countdown refreshes each second. It
  // never decides anything: expiry, pause and resume are the core's.
  const [nowMs, setNowMs] = useState(() => Date.now());
  // Stage 2d item 2: the "Always" dialog state. Opened by the "Always" button,
  // it shows the suggested words EDITABLE (DESIGN.md §7) and offers Always /
  // Never / Cancel. The words the user edits are what gets saved — never the
  // raw suggestion, untouched.
  const [ruleDialogOpen, setRuleDialogOpen] = useState(false);
  const [ruleWords, setRuleWords] = useState('');
  const [ruleDecision, setRuleDecision] = useState<'always' | 'never'>('always');
  // Stage 2g item 1: the per-segment rule dialog state. Opened by the "Always"
  // button when segments are present. Shows one row per segment with Skip/
  // Always/Never, word chips, warnings, and the live coverage line.
  const [segmentDialogOpen, setSegmentDialogOpen] = useState(false);

  // Stage 2g item 3 (no focus stealing): the banner does NOT take focus when it
  // appears. An approval is a question the USER must answer, and yanking focus
  // out of whatever they were doing (a message being typed, a terminal being
  // read) is exactly the disruption the inline placement is meant to avoid.
  // The note field is still reachable by clicking it, and focusing it sends the
  // pause command like any other focus. The hover pause is unchanged.

  // Re-read the clock once a second, ONLY to refresh the derived display. No
  // behaviour hangs off this: the core owns the deadline and defers on its own.
  useEffect(() => {
    if (approval.expiresAt === null) return;
    const interval = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [approval.expiresAt]);

  const handleNoteFocus = (): void => {
    onPause();
  };

  const handleNoteBlur = (): void => {
    onResume();
  };

  const handleMouseEnter = (): void => {
    // Only pause if the note field is not focused (focus takes precedence).
    if (document.activeElement !== noteRef.current) {
      onPause();
    }
  };

  const handleMouseLeave = (): void => {
    // Only resume if the note field is not focused.
    if (document.activeElement !== noteRef.current) {
      onResume();
    }
  };

  const handleApprove = (): void => {
    onAnswer('approve');
  };

  const handleDeny = (): void => {
    onAnswer('deny');
  };

  const handleDefer = (): void => {
    onAnswer('defer');
  };

  const handleDismiss = (): void => {
    onAnswer('dismiss');
  };

  // Stage 2d item 2: open the "Always" dialog with the suggestion's words
  // pre-filled but EDITABLE. The dialog is the "show and allow editing the
  // rule before saving" step (DESIGN.md §7).
  const handleAlwaysClick = (): void => {
    // Stage 2g item 1: if segments are present, open the per-segment dialog
    // instead of the old single-rule dialog.
    if (
      approval.segments !== undefined &&
      approval.segments.length > 0 &&
      onAlwaysSegment !== undefined
    ) {
      setSegmentDialogOpen(true);
      return;
    }
    setRuleWords(suggestionToText(approval.ruleSuggestion?.words ?? []));
    setRuleDecision('always');
    setRuleDialogOpen(true);
  };

  const handleRuleCancel = (): void => {
    setRuleDialogOpen(false);
  };

  const handleRuleSave = (): void => {
    const words = textToWords(ruleWords);
    // An empty rule would match everything: refuse to save it.
    if (words.length === 0) return;
    onAlways?.({
      words,
      decision: ruleDecision,
      tool: approval.ruleSuggestion?.tool ?? approval.tool,
    });
    setRuleDialogOpen(false);
  };

  // Stage 2g item 1: save one rule per selected segment through the existing
  // create-rule path. Never wins over Always: a row marked both is saved as Never.
  const handleSegmentSave = (
    selected: Array<{ segment: { words: string[] | undefined }; decision: 'always' | 'never' }>,
  ): void => {
    if (onAlwaysSegment === undefined) return;
    for (const { segment, decision } of selected) {
      if (segment.words === undefined || segment.words.length === 0) continue;
      onAlwaysSegment({
        words: segment.words,
        decision,
        tool: approval.tool,
      });
    }
    setSegmentDialogOpen(false);
  };

  const handleSegmentCancel = (): void => {
    setSegmentDialogOpen(false);
  };

  return (
    <fieldset
      className={`approval-banner${approval.deferred ? ' approval-deferred' : ''}`}
      ref={bannerRef}
      aria-label={`Approval request for ${approval.tool}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      data-request-id={approval.requestId}
      data-timer-paused={approval.timerPaused ? 'true' : 'false'}
      data-deferred={approval.deferred === true ? 'true' : 'false'}
    >
      <div className="approval-header">
        <span className="approval-tool">{approval.tool}</span>
        <span className="approval-timer" data-testid="approval-timer">
          {formatRemaining(approval.expiresAt, approval.timerPaused, nowMs)}
        </span>
      </div>

      {/* Stage 2b fix 3 (decision 009): once a request is DEFERRED — the user
          clicked Defer, or the core's timer expired and deferred it — the tool
          call has already returned to the model, so a late approval is
          meaningless. The banner therefore offers a Dismiss button ONLY and says
          what to do next. Dismissing makes the core drop the pending request, so
          no zombie permission survives. */}
      {approval.deferred && (
        <p className="approval-deferred-note" data-testid="approval-deferred-note">
          This request has been deferred. Ask the agent to try again if you still want this action.
        </p>
      )}

      <div className="approval-exact-action">
        <strong>Exact action:</strong>
        <pre className="approval-action-text">{approval.exactAction}</pre>
      </div>

      <div className="approval-summary">{approval.summary}</div>

      {approval.justification && (
        <div className="approval-justification">
          <strong>Agent's reason:</strong> {approval.justification}
        </div>
      )}

      {/* Stage 2b fix 3: a deferred request has no decision left to annotate —
          the only action is Dismiss — so the response-note field is hidden. */}
      {!approval.deferred && (
        <div className="approval-note-field">
          <label htmlFor={`note-${approval.requestId}`}>Response note (optional):</label>
          <textarea
            id={`note-${approval.requestId}`}
            ref={noteRef}
            value={approval.note}
            onChange={(event) => onNoteChange(event.target.value)}
            onFocus={handleNoteFocus}
            onBlur={handleNoteBlur}
            placeholder="Add a note to send with your decision…"
            rows={2}
          />
        </div>
      )}

      <div className="approval-buttons">
        {approval.deferred ? (
          <button
            type="button"
            className="approval-dismiss"
            onClick={handleDismiss}
            aria-label="Dismiss this deferred request"
          >
            Dismiss
          </button>
        ) : (
          <>
            <button
              type="button"
              className="approval-approve"
              onClick={handleApprove}
              aria-label="Approve this action"
            >
              Approve
            </button>
            <button
              type="button"
              className="approval-deny"
              onClick={handleDeny}
              aria-label="Deny this action"
            >
              Deny
            </button>
            <button
              type="button"
              className="approval-defer"
              onClick={handleDefer}
              aria-label="Defer this approval"
            >
              Defer
            </button>
            {/* Stage 2d item 2: the "Always" button, shown only when the core
                offered a rule suggestion AND the connection can save rules.
                It opens the editable dialog — it never saves the raw
                suggestion untouched (DESIGN.md §7).

                Stage 2g item 1: `segments` is an equally valid trigger — when
                the core split the command, the button opens the per-segment
                dialog instead. A request that carries segments but no
                suggestion (a line the single-rule path cannot describe) must
                still offer the button, so the condition is "either one". */}
            {(approval.ruleSuggestion !== undefined ||
              (approval.segments !== undefined && approval.segments.length > 0)) &&
              onAlways !== undefined && (
                <button
                  type="button"
                  className="approval-always"
                  onClick={handleAlwaysClick}
                  aria-label="Always allow this command"
                >
                  Always
                </button>
              )}
          </>
        )}
      </div>

      {/* Stage 2g item 1: the per-segment rule dialog. Shown when the user
          clicks "Always" and segments are present. Shows one row per segment
          with Skip/Always/Never, word chips, warnings, and the live coverage
          line. Saves one rule per selected row through the existing
          create-rule path. Never wins over Always. */}
      {segmentDialogOpen && approval.segments !== undefined && (
        <RuleDialog
          segments={approval.segments}
          onSave={handleSegmentSave}
          onCancel={handleSegmentCancel}
        />
      )}

      {/* Stage 2d item 2: the editable rule dialog. The suggested words are
          pre-filled but changeable; the user picks Always or Never and saves.
          A broad prefix (sudo, bash, ...) is warned about here, from the
          parser's own list — the warning is shown, the save still happens:
          the user chose it. */}
      {ruleDialogOpen && (
        <div className="approval-rule-dialog" data-testid="approval-rule-dialog">
          <label htmlFor={`rule-words-${approval.requestId}`}>Rule words:</label>
          <input
            id={`rule-words-${approval.requestId}`}
            value={ruleWords}
            onChange={(event) => setRuleWords(event.target.value)}
            placeholder="e.g. pacman -Syu"
          />
          <div className="approval-rule-decision">
            <label>
              <input
                type="radio"
                name={`rule-decision-${approval.requestId}`}
                checked={ruleDecision === 'always'}
                onChange={() => setRuleDecision('always')}
              />
              Always (run without asking)
            </label>
            <label>
              <input
                type="radio"
                name={`rule-decision-${approval.requestId}`}
                checked={ruleDecision === 'never'}
                onChange={() => setRuleDecision('never')}
              />
              Never (block this command)
            </label>
          </div>
          {isBroadPrefixRule(textToWords(ruleWords)) && (
            <p className="approval-rule-warning" data-testid="approval-rule-warning">
              This rule covers a broad command (sudo, bash, sh, python, env and friends) — it will
              allow many commands. Make sure you mean it.
            </p>
          )}
          <div className="approval-rule-buttons">
            <button type="button" className="approval-rule-save" onClick={handleRuleSave}>
              Save rule
            </button>
            <button type="button" className="approval-rule-cancel" onClick={handleRuleCancel}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </fieldset>
  );
}
