import { useEffect, useRef, useState } from 'react';

import type { PendingApprovalUi } from '../../state/chat-store.js';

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
}: ApprovalBannerProps): React.ReactNode {
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const bannerRef = useRef<HTMLFieldSetElement | null>(null);
  // A display-only clock so the derived countdown refreshes each second. It
  // never decides anything: expiry, pause and resume are the core's.
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Focus the note field when the banner mounts, so the user can type immediately.
  useEffect(() => {
    noteRef.current?.focus();
  }, []);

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
          <strong>Agent's claim:</strong> {approval.justification}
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
          </>
        )}
      </div>
    </fieldset>
  );
}
