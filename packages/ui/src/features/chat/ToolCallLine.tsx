import { useState } from 'react';

import type { PendingApprovalUi, ToolCallUi } from '../../state/chat-store.js';
import { ApprovalBanner } from './ApprovalBanner.js';

/**
 * Stage 2b item 5: one tool call as ONE collapsed line — tool name, short
 * summary, status — expandable on click to reveal the full input and output.
 *
 * The UI is a DISPLAY. The status is the core's: `pending` is derived from
 * the started event arriving before the finished one, and every finished
 * status is the registry's own (`ok`, `error`, `invalid-arguments`,
 * `not-run`, `denied`, `deferred`, `stopped`). There is no approval logic
 * here beyond what 2a already built: nothing on this component can approve,
 * deny or defer anything.
 *
 * The untrusted-data framing stays honest: the expanded input and output are
 * rendered as PLAIN TEXT inside `<pre>` elements — the same rendering the
 * message bubbles use — never as HTML. Tool output is data, not markup, and
 * React's text children guarantee it cannot become either.
 *
 * Stage 2e item 6: the note rides the COLLAPSED line too — truncated to one
 * line while collapsed (the full text is in the title), shown in full when
 * expanded — and is styled like the user's own message (a note is the user's
 * decision made visible: an approval note, a denial note, a dismissal, or a
 * Never-rule refusal). The four kinds are told apart by the store's
 * `noteKind`, never by guessing at the note's content.
 */

/** The label shown for each status, so the line reads as a sentence. */
const STATUS_LABELS: Record<ToolCallUi['status'], string> = {
  pending: 'pending',
  ok: 'ok',
  error: 'error',
  'invalid-arguments': 'invalid arguments',
  'not-run': 'not run',
  denied: 'denied',
  deferred: 'deferred',
  stopped: 'stopped',
};

/**
 * The note's prefix on the collapsed line, per kind — the note reads as the
 * user's own words, so each kind says whose decision it was. The prefix is
 * part of the line's text (not a separate element) so a screen reader reads
 * the whole note as one sentence.
 */
const NOTE_PREFIXES: Record<ToolCallUi['noteKind'], string> = {
  none: '',
  user: 'You: ',
  deny: 'You denied: ',
  dismissed: 'You dismissed: ',
  blocked: 'Blocked: ',
};

/** Truncate a note to one line on the collapsed line; the title keeps the full text. */
function truncateNote(note: string, max = 80): string {
  return note.length > max ? `${note.slice(0, max)}…` : note;
}

export interface ToolCallLineProps {
  call: ToolCallUi;
  /**
   * Stage 2g item 3: the pill above the composer scrolls to the FIRST waiting
   * approval. This ref lands on the inline approval card's wrapper when this
   * line is that first card, so the pill's scrollIntoView has a target.
   * Optional: lines that are not the pill's target simply pass nothing.
   */
  approvalCardRef?: React.Ref<HTMLDivElement>;
  /**
   * Stage 2g item 5: if this tool call has a pending approval, render the
   * approval card INLINE at this position instead of the collapsed line.
   * When the approval resolves, the card collapses back to a normal tool line
   * with the note.
   */
  approval?: PendingApprovalUi;
  onAnswerApproval?: (
    requestId: string,
    decision: 'approve' | 'deny' | 'defer' | 'dismiss',
    note?: string,
  ) => void;
  onUpdateApprovalNote?: (requestId: string, note: string) => void;
  onPauseApprovalTimer?: (requestId: string) => void;
  onResumeApprovalTimer?: (requestId: string) => void;
  onAlwaysRule?: (input: { words: string[]; decision: 'always' | 'never'; tool: string }) => void;
  /**
   * Stage 2g item 1: save one rule per selected segment. Called once per row
   * the user marked Always or Never. Absent when the connection cannot save
   * rules — the banner then shows no "Always" button even with segments.
   */
  onAlwaysSegment?: (input: {
    words: string[];
    decision: 'always' | 'never';
    tool: string;
  }) => void;
}

export function ToolCallLine({
  call,
  approval,
  approvalCardRef,
  onAnswerApproval,
  onUpdateApprovalNote,
  onPauseApprovalTimer,
  onResumeApprovalTimer,
  onAlwaysRule,
  onAlwaysSegment,
}: ToolCallLineProps): React.ReactNode {
  const [open, setOpen] = useState(false);
  const label = STATUS_LABELS[call.status];
  const note = call.note;
  const hasNote = note !== undefined && note.length > 0;
  const prefix = NOTE_PREFIXES[call.noteKind];

  // Stage 2g item 5: if this tool call has a pending approval, render the
  // approval card INLINE at this position. The card shows the exact action,
  // the agent's claim, a note field, the countdown, and Approve/Deny/Defer/Always
  // buttons. When the approval resolves, the card collapses back to a normal
  // tool line with the note.
  if (
    approval &&
    onAnswerApproval &&
    onUpdateApprovalNote &&
    onPauseApprovalTimer &&
    onResumeApprovalTimer
  ) {
    return (
      <div
        className={`tool-call tool-call-${call.status} tool-call-with-approval`}
        data-testid="tool-call-line"
        ref={approvalCardRef}
      >
        <ApprovalBanner
          approval={approval}
          onAnswer={(decision) => onAnswerApproval(approval.requestId, decision, approval.note)}
          onNoteChange={(note) => onUpdateApprovalNote(approval.requestId, note)}
          onPause={() => onPauseApprovalTimer(approval.requestId)}
          onResume={() => onResumeApprovalTimer(approval.requestId)}
          onAlways={onAlwaysRule}
          onAlwaysSegment={onAlwaysSegment}
        />
      </div>
    );
  }

  return (
    <div
      className={`tool-call tool-call-${call.status}`}
      data-testid="tool-call-line"
      data-status={call.status}
    >
      {/* The whole line is the toggle: click anywhere on it to expand. */}
      <button
        type="button"
        className="tool-call-toggle"
        aria-expanded={open}
        aria-label={`Tool call ${call.tool}, ${label}${call.summary.length > 0 ? `, ${call.summary}` : ''}`}
        onClick={() => setOpen((previous) => !previous)}
      >
        <span className="tool-call-name">{call.tool}</span>
        {call.summary.length > 0 && <span className="tool-call-summary">{call.summary}</span>}
        {/* Stage 2e item 6: the note sits on the COLLAPSED line, styled like
            the user's own message. Collapsed it is truncated to one line (the
            full text rides the title); expanded it is shown in full. */}
        {hasNote && (
          <span
            className={`tool-call-note tool-call-note-${call.noteKind}`}
            data-testid="tool-call-note"
            data-note-kind={call.noteKind}
            title={note}
          >
            {open ? `${prefix}${note}` : truncateNote(`${prefix}${note}`)}
          </span>
        )}
        <span className="tool-call-status">{label}</span>
      </button>
      {open && (
        <div className="tool-call-detail">
          {/* Plain text only, never HTML: the input is what the model sent and
              the output is untrusted tool data. Both are text children of a
              <pre>, the same honest framing the message rendering uses. */}
          <div className="tool-call-section">
            <span className="tool-call-section-label">Input</span>
            <pre className="tool-call-text">{call.arguments}</pre>
          </div>
          {call.status !== 'pending' && (
            <div className="tool-call-section">
              <span className="tool-call-section-label">Output</span>
              <pre className="tool-call-text">{call.output}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
