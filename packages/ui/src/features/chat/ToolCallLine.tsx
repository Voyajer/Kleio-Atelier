import { useState } from 'react';

import type { ToolCallUi } from '../../state/chat-store.js';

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

export function ToolCallLine({ call }: { call: ToolCallUi }): React.ReactNode {
  const [open, setOpen] = useState(false);
  const label = STATUS_LABELS[call.status];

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
        {/* Stage 2d fix item 4: the rule note — a rule-covered run's visible
            "ran under rule X" line — sits on the COLLAPSED line, so the
            claim is observable without expanding anything. Plain text, the
            same honest framing as the rest of the line. */}
        {call.note !== undefined && call.note.length > 0 && (
          <span className="tool-call-note" data-testid="tool-call-note">
            {call.note}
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
