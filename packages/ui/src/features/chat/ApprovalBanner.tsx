import { useEffect, useRef } from 'react';

import type { PendingApprovalUi } from '../../state/chat-store.js';

export interface ApprovalBannerProps {
  approval: PendingApprovalUi;
  onAnswer: (decision: 'approve' | 'deny' | 'defer') => void;
  onNoteChange: (note: string) => void;
  onTimerPause: (paused: boolean) => void;
}

/**
 * Format remaining milliseconds as mm:ss or "no expiry".
 */
function formatRemaining(remainingMs: number | null): string {
  if (remainingMs === null) return 'no expiry';
  if (remainingMs <= 0) return 'expired';
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * Stage 2a: inline approval banner shown in the chat view.
 *
 * Shows the exact action first and prominently, then the agent's justification
 * (labelled as its claim), and offers Approve / Deny / Defer buttons with an
 * optional response-note field. The countdown timer pauses while the note field
 * is focused or the mouse is over the banner.
 */
export function ApprovalBanner({
  approval,
  onAnswer,
  onNoteChange,
  onTimerPause,
}: ApprovalBannerProps): React.ReactNode {
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const bannerRef = useRef<HTMLFieldSetElement | null>(null);

  // Focus the note field when the banner mounts, so the user can type immediately.
  useEffect(() => {
    noteRef.current?.focus();
  }, []);

  const handleNoteFocus = (): void => {
    onTimerPause(true);
  };

  const handleNoteBlur = (): void => {
    onTimerPause(false);
  };

  const handleMouseEnter = (): void => {
    // Only pause if the note field is not focused (focus takes precedence).
    if (document.activeElement !== noteRef.current) {
      onTimerPause(true);
    }
  };

  const handleMouseLeave = (): void => {
    // Only resume if the note field is not focused.
    if (document.activeElement !== noteRef.current) {
      onTimerPause(false);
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

  return (
    <fieldset
      className="approval-banner"
      ref={bannerRef}
      aria-label={`Approval request for ${approval.tool}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      data-request-id={approval.requestId}
      data-timer-paused={approval.timerPaused ? 'true' : 'false'}
    >
      <div className="approval-header">
        <span className="approval-tool">{approval.tool}</span>
        <span className="approval-timer" data-testid="approval-timer">
          {formatRemaining(approval.remainingMs)}
        </span>
      </div>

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

      <div className="approval-buttons">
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
      </div>
    </fieldset>
  );
}
