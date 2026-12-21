/**
 * The terminal state the store applies (stage 2c item 4, decision 016).
 *
 * One entry per LIVE terminal of the chat, oldest first — the tab strip
 * renders one tab per entry. The UI is a DISPLAY here too: every field comes
 * from the core (the `terminal-list` result and the terminal lifecycle /
 * output events), and the UI owns no terminal state machine of its own.
 *
 * The two cursor fields are the ring-buffer catch-up (decision 013):
 *
 * - `cursor` is the last byte-sequence number the UI has RENDERED for this
 *   terminal. It is the position a late attach asks `terminal-read` for.
 * - `truncated` records that a `terminal-output` event (or a `terminal-read`
 *   result) reported the ring dropped bytes older than the client's cursor —
 *   the honest gap. The pane then re-renders from scratch instead of
 *   pretending it has everything.
 *
 * No field here ever carries typed input: typed text exists only on the
 * `terminal-input` command and in the pty write (decision 013). The store
 * has no path that records what the user typed — `sendTerminalInput` sends
 * the command and keeps nothing.
 */
import type { TerminalInfoResult } from '@kleio/protocol';

/** One terminal as the tab strip sees it. */
export interface TerminalTabUi {
  /** The terminal's id (the manager's `TerminalInfo.id`). */
  terminalId: string;
  /** The working folder, shown as the tab's title context. */
  cwd: string;
  /** True while the shell is running (not killed, not exited). */
  running: boolean;
  /** The last exit code, when the shell ended. Null while running. */
  lastExitCode: number | null;
  /** The last byte-sequence number the UI has rendered for this terminal. */
  cursor: number;
  /** True while a sudo password prompt is pending (decision 014). */
  sudoPromptPending: boolean;
  /** True while agent input is blocked (input lock). */
  inputLocked: boolean;
  /**
   * True when the ring buffer dropped bytes older than this tab's cursor —
   * the pane must re-render from scratch (decision 013's honest gap).
   */
  truncated: boolean;
}

/**
 * Fold a `terminal-list` result into the tab list: the core's list is the
 * authority, so the UI's list is REPLACED by it (a terminal the core no
 * longer holds is gone from the strip). The rendered cursor is preserved
 * per terminal where the id still exists — a re-list must not reset the
 * catch-up position of a tab that is already rendering.
 */
export function applyTerminalList(
  previous: TerminalTabUi[],
  terminals: TerminalInfoResult[],
): TerminalTabUi[] {
  const previousById = new Map(previous.map((tab) => [tab.terminalId, tab]));
  return terminals.map((terminal) => {
    const existing = previousById.get(terminal.id);
    // The core's list is the authority; the UI's rendered cursor is kept.
    return {
      terminalId: terminal.id,
      cwd: terminal.cwd,
      running: terminal.running,
      lastExitCode: terminal.lastExitCode,
      // The rendered cursor is the UI's own position; a re-list never moves
      // it backwards or forwards — the events and reads do.
      cursor: existing?.cursor ?? terminal.cursor,
      sudoPromptPending: terminal.sudoPromptPending,
      inputLocked: terminal.inputLocked,
      truncated: existing?.truncated ?? false,
    };
  });
}

/**
 * Fold one `terminal-output` event into the tab list. The event is the
 * tab's view of what the shell printed: the chunk is appended to the tab's
 * pending render queue (the pane drains it into xterm), the cursor moves to
 * the event's cursor, and `truncated` records the ring's honest gap.
 *
 * A `truncated: true` event means the ring dropped bytes the UI cannot
 * replay: the tab's rendered cursor jumps to the event's cursor and the
 * pane re-renders from scratch (the queue is cleared by the pane when it
 * sees `truncated`).
 *
 * Returns the new list plus the chunks the pane must render, so the store
 * can notify listeners once per event rather than twice.
 */
export function applyTerminalOutput(
  previous: TerminalTabUi[],
  event: {
    terminalId: string;
    cursor: number;
    chunk: string;
    truncated: boolean;
  },
): { tabs: TerminalTabUi[]; chunks: string[] } {
  const chunks: string[] = [];
  const tabs = previous.map((tab) => {
    if (tab.terminalId !== event.terminalId) return tab;
    if (event.truncated) {
      // The honest gap: the pane re-renders from scratch. The rendered
      // cursor jumps to the event's cursor; no chunk is queued (the bytes
      // before it are gone and pretending otherwise would be a lie).
      return { ...tab, cursor: event.cursor, truncated: true };
    }
    chunks.push(event.chunk);
    return { ...tab, cursor: event.cursor, truncated: false };
  });
  return { tabs, chunks };
}

/**
 * Fold a `terminal-created` event into the tab list: append a new tab.
 * Idempotent — a duplicate announcement (a re-list racing the event) does
 * not create a second tab for the same id.
 */
export function applyTerminalCreated(
  previous: TerminalTabUi[],
  event: { terminalId: string; cwd: string; cursor: number },
): TerminalTabUi[] {
  if (previous.some((tab) => tab.terminalId === event.terminalId)) return previous;
  return [
    ...previous,
    {
      terminalId: event.terminalId,
      cwd: event.cwd,
      running: true,
      lastExitCode: null,
      cursor: event.cursor,
      sudoPromptPending: false,
      inputLocked: false,
      truncated: false,
    },
  ];
}

/**
 * Fold a `terminal-closed` event into the tab list: drop the tab. The core
 * dropped the terminal at the same instant it emitted this (decision 016,
 * the same construction as `approval-cancelled`), so keeping the tab would
 * be a zombie the user can click.
 */
export function applyTerminalClosed(
  previous: TerminalTabUi[],
  event: { terminalId: string },
): TerminalTabUi[] {
  return previous.filter((tab) => tab.terminalId !== event.terminalId);
}

/**
 * Fold a `terminal-sudo-prompt` event into the tab list (stage 2c item 9,
 * bug D fix): update the prompt flags of one tab. The core emits this at the
 * two moments the flags flip — the detector fires (pending = true, locked =
 * true) and the end marker releases both (pending = false, locked = false) —
 * so the tab strip shows and hides the 🔒 marker live. An unknown terminal
 * id is a no-op (the tab may already be gone).
 */
export function applyTerminalSudoPrompt(
  previous: TerminalTabUi[],
  event: { terminalId: string; pending: boolean; inputLocked: boolean },
): TerminalTabUi[] {
  let changed = false;
  const next = previous.map((tab) => {
    if (tab.terminalId !== event.terminalId) return tab;
    changed = true;
    return {
      ...tab,
      sudoPromptPending: event.pending,
      inputLocked: event.inputLocked,
    };
  });
  return changed ? next : previous;
}
