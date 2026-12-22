/**
 * The terminal manager (stage 2c item 1, DESIGN.md addendum "Terminal").
 *
 * One persistent bash per chat, shown in a Terminal tab; the agent may open
 * more terminals (cap 4) as extra tabs. The manager owns the lifecycle:
 *
 * - create (cap 4 per chat — the 5th is refused), write, resize, list,
 *   interrupt (Ctrl-C to the foreground job, the shell stays open), kill,
 *   and read output since a cursor (the ring buffer's catch-up).
 * - The raw bytes go to the tab through the `terminal-output` event stream
 *   (decision 013): coalesced by time (~30 ms) and size, capped per batch,
 *   stamped with a per-terminal byte cursor so a tab opened later can catch
 *   up from the bounded ring buffer.
 * - The MODEL's view is the stripped text (strip.ts): no ANSI, no OSC 133
 *   markers, no prompt text. The raw bytes are kept for the tab; the stripped
 *   text is what the terminal tool (item 2) will return.
 * - Typed input from the user travels as the `terminal-input` COMMAND
 *   (decision 013), never as an event: it is written straight to the pty and
 *   recorded NOWHERE — no log, no event, no history. A password typed during
 *   a sudo prompt rides this path and cannot leak (the sentinel test is item
 *   3; the shape is built so it holds).
 * - The sudo-prompt seam (sudo.ts) is called on every chunk; item 3 completes
 *   the behaviour (block agent input, tell the agent, pause timers).
 *
 * The PTY itself is INJECTED (pty-host.ts, decision 011): the real node-pty
 * binding lives in the desktop host (Electron's ABI, rebuilt by
 * `pnpm run rebuild:native`); tests inject a fake host that emits scripted
 * bytes. The manager never imports node-pty, Electron or Node — it is pure
 * logic behind the injected interface, the same shape as
 * `ApprovalsOptions.scheduleTimer`.
 *
 * Timers (the coalescer's time bound) are injected the same way. The rcfile
 * (rcfile.ts) is generated HERE as a string; the real host writes it and
 * points bash at it.
 */

import type { EventSeqSink } from '../agent/event-seq.js';
import { createCoalescer, type CoalesceTimer, type Coalescer } from './coalesce.js';
import { createOsc133Parser, type Osc133Marker, type Osc133Parser } from './osc133.js';
import { createOutputRing, type OutputRing } from './output-ring.js';
import type { PtyHandle, PtyHost, PtySubscription } from './pty-host.js';
import { bashArgv, generateRcfile, rcfilePath } from './rcfile.js';
import { noteSudoPrompt } from './sudo.js';
import { stripForModel } from './strip.js';

/** The cap of terminals per chat (STAGE-2.md 2c item 1). */
export const TERMINALS_PER_CHAT_CAP = 4;

/** Default terminal size. Documented constant; DESIGN.md gives no number. */
export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;

/** The shell the manager starts. Bash only for now (DESIGN.md addendum). */
export const SHELL = '/bin/bash';

/**
 * The poll interval `waitForCommandEnd` uses to check for a command end
 * marker. Documented constant: the marker parser sets `lastExitCode` the
 * moment the `B` marker arrives, so polling only decides how soon the wait
 * notices — 20 ms is well under one coalescing interval and keeps the wait
 * responsive without busy-looping.
 */
export const COMMAND_END_POLL_INTERVAL_MS = 20;

/** One terminal's state, as the manager holds it. */
export interface Terminal {
  /** Unique id within the manager. */
  id: string;
  /** The chat this terminal belongs to. */
  chatId: string;
  /** The working folder (item 7 will default this per chat; item 1 takes it). */
  cwd: string;
  /** The pty handle, or null before spawn / after kill. */
  handle: PtyHandle | null;
  /** The ring buffer of raw bytes for catch-up. */
  ring: OutputRing;
  /** The OSC 133 parser for this terminal's stream. */
  parser: Osc133Parser;
  /** The coalescer for the output event stream. */
  coalescer: Coalescer;
  /** The last exit code seen from the shell (null while running). */
  lastExitCode: number | null;
  /** True while a sudo password prompt is pending (item 3 acts on it). */
  sudoPromptPending: boolean;
  /**
   * The input lock (DESIGN.md addendum "Terminal": "block agent input to
   * that terminal"). `set` holds the lock, `write` refuses while it is held
   * and records that a write was blocked, `clear` releases it. Item 3 (the
   * sudo behaviour) is the first caller; the shape exists so the seam holds.
   */
  inputLocked: boolean;
  /**
   * True once the terminal is gone: killed, or its shell exited (stage 2g
   * item 6 — an exited terminal is dropped with the same construction as a
   * killed one, so a tab can never outlive its terminal).
   */
  killed: boolean;
  /** The pty's onData subscription, for disposal on kill. */
  dataSubscription: PtySubscription | null;
  /** The pty's onExit subscription, for disposal on kill. */
  exitSubscription: PtySubscription | null;
}

export interface TerminalManagerOptions {
  /** The PTY host (decision 011). REQUIRED — the core cannot import node-pty. */
  pty: PtyHost;
  /** The kleio data dir for the rcfile and history (`~/.local/share/kleio`). */
  dataDir: string;
  /**
   * Emit one terminal-output event payload through the chat's sink. The
   * manager builds the payload's own fields (terminalId, cursor, chunk,
   * truncated); the sink stamps agentId/chatId/seq and validates it.
   */
  emit: (chatId: string, event: TerminalOutputPayload) => void;
  /**
   * Stage 2c item 4 (decision 016): announce terminal lifecycle to clients.
   * The manager emits `terminal-created` / `terminal-closed` through the
   * chat's sink at the exact moments a terminal appears or goes away, so a
   * tab strip discovers tabs through EVENTS (live) and reconciles through
   * the `terminal-list` command (catch-up). OPTIONAL so item 1's tests keep
   * their shape; the production path always supplies it (agent-service.ts).
   *
   * These events carry NO typed input and NO output text — only the id, the
   * cwd and the ring's byte count (decision 013 keeps bytes on their own
   * channels).
   */
  onLifecycle?: (chatId: string, event: TerminalLifecyclePayload) => void;
  /** Arm the coalescer's time bound. REQUIRED (the core cannot name setTimeout). */
  scheduleTimer: (delayMs: number, callback: () => void) => CoalesceTimer;
  /** Disarm a coalescer timer. REQUIRED. */
  cancelTimer: (handle: CoalesceTimer) => void;
  /** The chat's event sink, used to stamp the output events. */
  sinkFor: (chatId: string) => EventSeqSink;
  /**
   * The approval-timer seam for a sudo password prompt (stage 2c item 3,
   * decision 014): called the moment the sudo detector fires on a chunk —
   * the same instant the manager sets the pending flag and locks agent
   * input — and again when the OSC 133 end marker releases both. The host
   * (agent-service.ts) wires this to the approvals registry: pause the
   * chat's pending terminal approvals while the prompt waits, resume them
   * when the prompt ends. OPTIONAL so item 1's tests keep their shape; the
   * production path always supplies it (see agent-service.ts).
   *
   * The callback receives the chat id of the terminal the prompt arrived
   * on. It is called at DETECTION time — not when the tool next runs —
   * because the prompt is observed here, in the capture path, and the
   * approval request is still pending at that moment (the tool's run body
   * only starts after the user has answered, by which point the request is
   * already resolved and there is no countdown left to pause).
   */
  onSudoPrompt?: (chatId: string, pending: boolean) => void;
}

/** The event payload the manager emits (the sink stamps identity + seq). */
export interface TerminalOutputPayload {
  type: 'terminal-output';
  terminalId: string;
  cursor: number;
  chunk: string;
  truncated: boolean;
}

/**
 * Stage 2c item 4 (decision 016): the terminal lifecycle event payloads.
 * The manager emits them through the chat's sink at the exact moments a
 * terminal appears (`create`) or goes away (`kill`), so a tab strip
 * discovers tabs through events and reconciles through `terminal-list`.
 * Neither carries typed input or output text (decision 013).
 */
export interface TerminalCreatedPayload {
  type: 'terminal-created';
  terminalId: string;
  cwd: string;
  cursor: number;
}

export interface TerminalClosedPayload {
  type: 'terminal-closed';
  terminalId: string;
}

/**
 * Stage 2g item 6: `terminal-closed` now travels on TWO paths — `kill()`
 * (the user or the agent closed it) and the pty's exit (the shell ended:
 * it exited, crashed, or never really started). Both drop the terminal at
 * the same instant the event fires, so a tab can never outlive its
 * terminal (decision 016's zombie rule) and a dead terminal never lingers
 * as one.
 */

/**
 * Stage 2c item 9 (bug D fix): the sudo password-prompt state changed. The
 * manager emits it at the two moments the flag flips — the instant the
 * detector fires on a chunk (pending = true, inputLocked = true) and when the
 * OSC 133 end marker releases both (pending = false, inputLocked = false) —
 * so a live tab strip can show and hide the 🔒 marker. Like the lifecycle
 * events it carries NO typed input and NO output text (decision 013).
 */
export interface TerminalSudoPromptPayload {
  type: 'terminal-sudo-prompt';
  terminalId: string;
  /** True while a sudo password prompt is pending. */
  pending: boolean;
  /** True while agent input is blocked (input lock). */
  inputLocked: boolean;
}

export type TerminalLifecyclePayload =
  TerminalCreatedPayload | TerminalClosedPayload | TerminalSudoPromptPayload;

/** What `list()` returns: one entry per live terminal. */
export interface TerminalInfo {
  id: string;
  chatId: string;
  cwd: string;
  /** True while the shell is running (not killed, not exited). */
  running: boolean;
  /** The last exit code, when the shell ended. */
  lastExitCode: number | null;
  /** The current cursor (bytes produced so far). */
  cursor: number;
  /** True while a sudo password prompt is pending (item 3). */
  sudoPromptPending: boolean;
  /** True while agent input is blocked (input lock, DESIGN.md "Terminal"). */
  inputLocked: boolean;
}

export interface TerminalManager {
  /**
   * Create a terminal for a chat. Refused (an error result) when the chat
   * already holds TERMINALS_PER_CHAT_CAP terminals. The rcfile is generated
   * and handed to the host through the spawn options; the host writes it.
   */
  create(
    chatId: string,
    cwd: string,
  ): { ok: true; value: TerminalInfo } | { ok: false; message: string };
  /**
   * A terminal's current state, or undefined when the id is unknown or the
   * terminal was killed. The terminal tool's actions resolve their target
   * through this (stage 2c item 2) instead of poking at the manager's
   * internals.
   */
  info(terminalId: string): TerminalInfo | undefined;
  /** Write text to a terminal (a command, or user input). Never logged. */
  write(terminalId: string, text: string): { ok: true } | { ok: false; message: string };
  /**
   * Write text from the USER's tab (stage 2c item 3: the user types the password).
   * Unlike `write`, this bypasses the input lock: the lock blocks AGENT input
   * while a sudo prompt is pending, but the user's tab is never blocked. The
   * bytes still ride the same pty path and are recorded nowhere (decision 013).
   */
  writeUser(terminalId: string, text: string): { ok: true } | { ok: false; message: string };
  /** Resize a terminal's pty. */
  resize(
    terminalId: string,
    cols: number,
    rows: number,
  ): { ok: true } | { ok: false; message: string };
  /** List the chat's terminals. */
  list(chatId: string): TerminalInfo[];
  /** Interrupt the foreground job (Ctrl-C). The shell stays open. */
  interrupt(terminalId: string): { ok: true } | { ok: false; message: string };
  /**
   * Interrupt EVERY live terminal's foreground job (Ctrl-C), across every
   * chat (stage 2c item 4, decision 015: the emergency stop's terminal leg
   * lives here, in core, because the manager owns the terminals). The shells
   * are NOT killed — DESIGN.md: "send Ctrl-C to foreground jobs, leave shells
   * open". Used by the emergency stop (`emergencyStopImpl`); it never touches
   * the renderer, so it works while the UI is frozen.
   */
  interruptAll(): void;
  /** Kill a terminal (close it). */
  kill(terminalId: string): { ok: true } | { ok: false; message: string };
  /**
   * Block agent input to a terminal (the input lock, DESIGN.md addendum
   * "Terminal"). While held, `write` refuses; the user's tab input is NOT
   * blocked (only agent input is). Item 3 sets this when a sudo password
   * prompt is detected.
   */
  lockInput(terminalId: string): { ok: true } | { ok: false; message: string };
  /** Release a terminal's input lock. */
  unlockInput(terminalId: string): { ok: true } | { ok: false; message: string };
  /**
   * Read output since a cursor (the tab's catch-up). Returns the bytes and
   * whether the ring dropped anything older.
   */
  readSince(
    terminalId: string,
    cursor: number,
  ):
    | { ok: true; value: { data: string; cursor: number; truncated: boolean } }
    | { ok: false; message: string };
  /** The model's view of a terminal's output since a cursor (stripped text). */
  readForModel(
    terminalId: string,
    cursor: number,
  ):
    | { ok: true; value: { text: string; cursor: number; truncated: boolean } }
    | { ok: false; message: string };
  /**
   * Wait until the terminal reports a command END (the OSC 133 `B` marker
   * the rcfile's hook prints after each command), or until `timeoutMs`
   * passes — whichever comes first. This is the terminal tool's `run`
   * waiting (stage 2c item 2): it resolves `{ ended: true, exitCode }` when
   * the marker arrives and `{ ended: false }` on timeout, so the caller can
   * report "still running" with the terminal id.
   *
   * The wait is POLL-based on the manager's own state (`lastExitCode`, set
   * by the marker parser and the pty's exit), so it needs no new state on
   * the terminal and cannot miss a marker that arrived mid-chunk. The
   * scheduler is INJECTED (decision 008's rule: the core never names
   * `setTimeout`) — the same shape as the coalescer's timer and
   * `ApprovalsOptions.scheduleTimer`.
   */
  waitForCommandEnd(
    terminalId: string,
    timeoutMs: number,
    schedule: (delayMs: number, callback: () => void) => { cancel(): void },
  ): Promise<{ ended: boolean; exitCode: number | null }>;
  /** The rcfile content for a terminal (the host writes it). */
  rcfileFor(terminalId: string): string | undefined;
  /** Dispose everything (used on shutdown; kills every pty). */
  dispose(): void;
}

/** The outcome of a manager operation: ok, or a readable refusal. */
type Outcome<T> = { ok: true; value: T } | { ok: false; message: string };

/** Build the error outcome. */
function refuse(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

/**
 * Create the terminal manager. One manager serves every chat; the cap is
 * enforced per chat.
 */
export function createTerminalManager(options: TerminalManagerOptions): TerminalManager {
  const terminals = new Map<string, Terminal>();
  let nextId = 1;

  /** The chat's live terminals, oldest first. */
  const liveFor = (chatId: string): Terminal[] =>
    [...terminals.values()].filter((terminal) => terminal.chatId === chatId && !terminal.killed);

  const find = (terminalId: string): Terminal | undefined => terminals.get(terminalId);

  /** The terminal for an id, or the refusal for an unknown/killed one. */
  const live = (terminalId: string): Outcome<Terminal> => {
    const terminal = find(terminalId);
    if (terminal === undefined) return refuse(`unknown terminal: ${terminalId}`);
    if (terminal.killed) return refuse(`terminal ${terminalId} is closed`);
    return { ok: true, value: terminal };
  };

  /**
   * The current cursor: the MONOTONIC byte count the ring reports. The ring
   * owns this number (output-ring.ts): `written()` never decreases, so a tab
   * that holds it can always ask for "everything after this".
   */
  const cursorOf = (terminal: Terminal): number => terminal.ring.written();

  /**
   * Flush one terminal's coalescer into a terminal-output event. The bytes
   * are ALREADY in the ring (onData appended them); the flush only decides
   * what to emit: the coalesced batch, the cursor at its end, and whether
   * the ring dropped anything older than this batch.
   */
  const flushTerminal = (terminal: Terminal): void => {
    const chunk = terminal.coalescer.flush();
    if (chunk.length === 0) return;
    const read = terminal.ring.read(0);
    options.emit(terminal.chatId, {
      type: 'terminal-output',
      terminalId: terminal.id,
      cursor: cursorOf(terminal),
      chunk,
      truncated: read.truncated,
    });
  };

  /**
   * Handle one raw chunk from the pty: the sudo seam FIRST, then the parser
   * (always), then the ring (so the cursor is exact) and the coalescer. The
   * ring append and the coalescer feed see the SAME chunk, so the cursor the
   * event carries is the position at the end of the bytes the ring holds.
   *
   * The sudo prompt SUPPRESSION (stage 2c item 3, decision 014): while a
   * password prompt is pending, the bytes the user types are ECHOED by the
   * pty's line discipline and would otherwise ride the ring and the
   * coalescer — every model-visible path (the ring feeds `readSince`/
   * `readForModel`, the coalescer feeds the terminal-output event). Such
   * bytes are dropped from the CAPTURE layer BEFORE they are stored, so the
   * password appears nowhere: not in an event, not in the model's view, not
   * in history, not in a replay. The TAB keeps working because the pty
   * itself still carries the bytes to the program that reads them (the
   * desktop host writes them straight through); only the capture layer is
   * suppressed. The chunk that DETECTED the prompt is never dropped — the
   * prompt itself is always captured and shown.
   *
   * The parser ALWAYS sees every chunk, even a suppressed one: the OSC 133
   * end marker is what releases the lock (decision 014's release rule), and
   * a marker can arrive inside a suppressed chunk. The suppression decision
   * is made from the flag state AT ARRIVAL (before the parser), so a chunk
   * carrying both password bytes and an end marker is suppressed (the
   * password is never stored) while the marker still releases the lock.
   * Fail-closed: a little legitimate output in the window between the
   * password and the end marker may be suppressed from the model's view;
   * a leaked password never is.
   */
  const onData = (terminal: Terminal, chunk: string): void => {
    // Item 3: the sudo detector sees the chunk BEFORE anything stores it;
    // the manager records the flag and locks agent input. The chunk is
    // never stored by the detector (no-leak seam).
    const promptSeen = noteSudoPrompt(chunk);
    if (promptSeen) {
      terminal.sudoPromptPending = true;
      // The prompt is up: agent input is blocked from this instant (the
      // lock is what makes `write` refuse), and the approval timer's
      // countdown pauses through the injected seam (decision 014).
      terminal.inputLocked = true;
      options.onSudoPrompt?.(terminal.chatId, true);
      // Stage 2c item 9 (bug D): tell the clients — a live tab strip must
      // show the 🔒 marker while the prompt waits (decision 014's release
      // rule clears it on the end marker, below).
      options.onLifecycle?.(terminal.chatId, {
        type: 'terminal-sudo-prompt',
        terminalId: terminal.id,
        pending: true,
        inputLocked: true,
      });
    }
    // The suppression decision, from the flag state AT ARRIVAL: the prompt
    // is pending and this chunk is NOT itself a prompt — it is the user's
    // typing (or the program's echo of it). Such a chunk is dropped from
    // BOTH capture paths (ring + coalescer) before storing.
    const suppressed = terminal.sudoPromptPending && !promptSeen;
    // The parser ALWAYS sees the chunk: an end marker inside a suppressed
    // chunk is what releases the lock and clears the pending flag.
    const markers = terminal.parser.feed(chunk);
    for (const marker of markers) {
      applyMarker(terminal, marker);
    }
    if (suppressed) return;
    // The raw bytes go to the ring (catch-up) — this is what makes the
    // cursor exact and the replay possible.
    terminal.ring.append(chunk);
    const sizeHit = terminal.coalescer.feed(chunk);
    if (sizeHit) {
      flushTerminal(terminal);
    }
  };

  /** Apply one parsed OSC 133 marker to the terminal's state. */
  const applyMarker = (terminal: Terminal, marker: Osc133Marker): void => {
    if (marker.kind === 'end') {
      terminal.lastExitCode = marker.exitCode ?? 0;
      // The documented release rule (decision 014): a command ended, so a
      // sudo prompt that was pending is over — the user typed the password
      // (or the command finished). Clear the pending flag AND release the
      // input lock through the same seam, and tell the approval-timer seam
      // to resume any countdown the pause held.
      const wasPending = terminal.sudoPromptPending;
      terminal.sudoPromptPending = false;
      terminal.inputLocked = false;
      if (wasPending) {
        options.onSudoPrompt?.(terminal.chatId, false);
        // Stage 2c item 9 (bug D): the prompt is over — tell the clients so
        // the tab strip hides the 🔒 marker.
        options.onLifecycle?.(terminal.chatId, {
          type: 'terminal-sudo-prompt',
          terminalId: terminal.id,
          pending: false,
          inputLocked: false,
        });
      }
    }
  };

  const spawn = (terminal: Terminal): void => {
    const rcfile = rcfilePath({ dataDir: options.dataDir, terminalId: terminal.id });
    const env: Record<string, string> = {
      TERM: 'xterm-256color',
      KLEIO_AGENT: '1',
      KLEIO_TERMINAL_ID: terminal.id,
      KLEIO_RCFILE: rcfile,
    };
    terminal.handle = options.pty.spawn({
      file: SHELL,
      args: bashArgv({ dataDir: options.dataDir, terminalId: terminal.id }),
      cols: DEFAULT_COLS,
      rows: DEFAULT_ROWS,
      cwd: terminal.cwd,
      env,
    });
    terminal.dataSubscription = options.pty.onData(terminal.handle, (chunk) => {
      onData(terminal, chunk);
    });
    terminal.exitSubscription = options.pty.onExit(terminal.handle, (exitCode) => {
      terminal.lastExitCode = exitCode;
      // The shell ended: flush whatever is buffered so the tab sees the end.
      flushTerminal(terminal);
      // Stage 2g item 6: a pty exit means the SHELL is gone — it exited,
      // crashed, or never really started. The terminal is over, so it is
      // dropped with the same construction as `kill()`: `terminal-closed`
      // goes out at the same instant the core drops it, so a tab can never
      // outlive its terminal (decision 016's zombie rule) and a dead
      // terminal never lingers as a zombie. The flush above ran FIRST, so
      // whatever the shell printed before dying (its error, e.g.) has
      // already reached the tab. `kill()` sets `killed` BEFORE killing the
      // pty, so a killed terminal never announces twice.
      if (terminal.killed) return;
      disposeSubscriptions(terminal);
      terminal.handle = null;
      terminal.killed = true;
      options.onLifecycle?.(terminal.chatId, {
        type: 'terminal-closed',
        terminalId: terminal.id,
      });
    });
  };

  const disposeSubscriptions = (terminal: Terminal): void => {
    if (terminal.dataSubscription !== null) {
      options.pty.dispose(terminal.dataSubscription);
      terminal.dataSubscription = null;
    }
    if (terminal.exitSubscription !== null) {
      options.pty.dispose(terminal.exitSubscription);
      terminal.exitSubscription = null;
    }
  };

  const toInfo = (terminal: Terminal): TerminalInfo => ({
    id: terminal.id,
    chatId: terminal.chatId,
    cwd: terminal.cwd,
    running: !terminal.killed && terminal.lastExitCode === null,
    lastExitCode: terminal.lastExitCode,
    cursor: cursorOf(terminal),
    sudoPromptPending: terminal.sudoPromptPending,
    inputLocked: terminal.inputLocked,
  });

  /** The terminal for an id, or undefined (unknown or killed). */
  const infoFor = (terminalId: string): TerminalInfo | undefined => {
    const terminal = find(terminalId);
    if (terminal === undefined || terminal.killed) return undefined;
    return toInfo(terminal);
  };

  return {
    create(chatId: string, cwd: string) {
      const liveCount = liveFor(chatId).length;
      if (liveCount >= TERMINALS_PER_CHAT_CAP) {
        return refuse(
          `chat ${chatId} already has ${String(TERMINALS_PER_CHAT_CAP)} terminals (the cap)`,
        );
      }
      const id = `term-${String(nextId)}`;
      nextId += 1;
      const terminal: Terminal = {
        id,
        chatId,
        cwd,
        handle: null,
        ring: createOutputRing(),
        parser: createOsc133Parser(),
        coalescer: createCoalescer({
          scheduleTimer: options.scheduleTimer,
          cancelTimer: options.cancelTimer,
          onFlush: () => flushTerminal(terminal),
        }),
        lastExitCode: null,
        sudoPromptPending: false,
        inputLocked: false,
        killed: false,
        dataSubscription: null,
        exitSubscription: null,
      };
      terminals.set(id, terminal);
      // Stage 2g item 6: a failed start is a REFUSAL, not a zombie. The
      // host's spawn can throw (a bad cwd, a missing shell, an unwritable
      // rcfile); when it does, the terminal never existed for clients:
      // drop the entry (it must not count against the cap — a dead entry
      // silently blocking future opens is exactly the dishonesty this
      // item removes), announce NOTHING, and refuse with the host's reason.
      try {
        spawn(terminal);
      } catch (error) {
        terminals.delete(id);
        disposeSubscriptions(terminal);
        terminal.handle = null;
        terminal.coalescer.reset();
        const reason = error instanceof Error ? error.message : String(error);
        return refuse(`terminal failed to start: ${reason}`);
      }
      // Stage 2c item 4 (decision 016): announce the new terminal through
      // the chat's sink so tab strips discover it live. The cursor is the
      // ring's byte count at creation (0 for a fresh terminal).
      options.onLifecycle?.(chatId, {
        type: 'terminal-created',
        terminalId: id,
        cwd,
        cursor: cursorOf(terminal),
      });
      return { ok: true, value: toInfo(terminal) };
    },

    write(terminalId: string, text: string) {
      const found = live(terminalId);
      if (!found.ok) return found;
      const terminal = found.value;
      if (terminal.inputLocked) {
        return refuse(`terminal ${terminalId} input is locked (waiting for the user)`);
      }
      if (terminal.handle === null) return refuse(`terminal ${terminalId} has no pty`);
      // Typed input is written straight to the pty and recorded NOWHERE
      // (decision 013): no log, no event, no history. A password typed during
      // a sudo prompt rides this path and cannot leak.
      options.pty.write(terminal.handle, text);
      // A write is the start of a command: clear the PREVIOUS command's exit
      // code so `waitForCommandEnd` waits for a NEW end marker instead of
      // resolving immediately on the stale one (stage 2c item 9, bug fix —
      // a second `run` on the same terminal). This also keeps the field's
      // documented meaning ("null while running") and `toInfo.running` honest.
      terminal.lastExitCode = null;
      return { ok: true };
    },

    writeUser(terminalId: string, text: string) {
      const found = live(terminalId);
      if (!found.ok) return found;
      const terminal = found.value;
      // The input lock blocks AGENT input (stage 2c item 3, DESIGN.md
      // addendum "Terminal"), NOT the user's tab: the user types the password
      // into the tab while the lock is held. The bytes ride the same pty path
      // and are recorded nowhere (decision 013); the capture layer's
      // suppression still keeps them out of the ring and the event stream.
      if (terminal.handle === null) return refuse(`terminal ${terminalId} has no pty`);
      options.pty.write(terminal.handle, text);
      return { ok: true };
    },

    resize(terminalId: string, cols: number, rows: number) {
      const found = live(terminalId);
      if (!found.ok) return found;
      const terminal = found.value;
      if (terminal.handle === null) return refuse(`terminal ${terminalId} has no pty`);
      options.pty.resize(terminal.handle, cols, rows);
      return { ok: true };
    },

    list(chatId: string): TerminalInfo[] {
      return liveFor(chatId).map(toInfo);
    },

    info(terminalId: string): TerminalInfo | undefined {
      return infoFor(terminalId);
    },

    interrupt(terminalId: string) {
      const found = live(terminalId);
      if (!found.ok) return found;
      const terminal = found.value;
      if (terminal.handle === null) return refuse(`terminal ${terminalId} has no pty`);
      // Ctrl-C to the foreground job; the shell stays open (DESIGN.md
      // addendum: the emergency stop sends Ctrl-C and leaves shells open).
      options.pty.interrupt(terminal.handle);
      return { ok: true };
    },

    interruptAll() {
      // The emergency stop's terminal leg (stage 2c item 4, decision 015):
      // EVERY live terminal across EVERY chat gets Ctrl-C to its foreground
      // job. The manager owns the per-chat grouping, so it iterates its own
      // map — the service never has to enumerate chats to find terminals.
      // The shell is NOT killed: DESIGN.md's "leave shells open" is the
      // contract, and `interrupt` is exactly that operation (decision 011).
      // Terminals without a pty (never spawned / already dead) are skipped,
      // not refused: the stop is best-effort by design.
      for (const terminal of terminals.values()) {
        if (terminal.killed || terminal.handle === null) continue;
        options.pty.interrupt(terminal.handle);
      }
    },

    kill(terminalId: string) {
      const found = live(terminalId);
      if (!found.ok) return found;
      const terminal = found.value;
      terminal.killed = true;
      if (terminal.handle !== null) {
        options.pty.kill(terminal.handle);
      }
      disposeSubscriptions(terminal);
      terminal.handle = null;
      terminal.coalescer.reset();
      // Stage 2c item 4 (decision 016): announce the closed terminal
      // through the chat's sink so tab strips drop the tab at the same
      // instant the core drops it (the same construction as
      // `approval-cancelled` — the client cannot hold a zombie tab).
      options.onLifecycle?.(terminal.chatId, {
        type: 'terminal-closed',
        terminalId: terminal.id,
      });
      return { ok: true };
    },

    lockInput(terminalId: string) {
      const found = live(terminalId);
      if (!found.ok) return found;
      found.value.inputLocked = true;
      return { ok: true };
    },

    unlockInput(terminalId: string) {
      const found = live(terminalId);
      if (!found.ok) return found;
      found.value.inputLocked = false;
      return { ok: true };
    },

    readSince(terminalId: string, cursor: number) {
      const terminal = find(terminalId);
      if (terminal === undefined) return refuse(`unknown terminal: ${terminalId}`);
      const read = terminal.ring.read(cursor);
      return {
        ok: true,
        value: { data: read.data, cursor: cursorOf(terminal), truncated: read.truncated },
      };
    },
    readForModel(terminalId: string, cursor: number) {
      const terminal = find(terminalId);
      if (terminal === undefined) return refuse(`unknown terminal: ${terminalId}`);
      const read = terminal.ring.read(cursor);
      return {
        ok: true,
        value: {
          text: stripForModel(read.data),
          cursor: cursorOf(terminal),
          truncated: read.truncated,
        },
      };
    },

    waitForCommandEnd(terminalId, timeoutMs, schedule) {
      const terminal = find(terminalId);
      if (terminal === undefined) {
        return Promise.resolve({ ended: false, exitCode: null });
      }
      return new Promise((resolve) => {
        // The deadline is owned by the injected scheduler: when it fires the
        // command either ended (the marker beat the timeout) or did not.
        // `ended: false` means "no end marker seen within the bound", which
        // is exactly what the tool reports as "still running".
        let done = false;
        const finish = (outcome: { ended: boolean; exitCode: number | null }): void => {
          if (done) return;
          done = true;
          deadline.cancel();
          resolve(outcome);
        };
        const deadline = schedule(timeoutMs, () => {
          finish({ ended: false, exitCode: null });
        });
        // Each tick either sees the end marker (resolve) or re-arms. The
        // deadline resolves the promise either way, so a late tick after the
        // deadline is a no-op (finish guards it); the re-arm is a plain
        // recursion, so at most one poll is ever outstanding.
        const tick = (): void => {
          schedule(COMMAND_END_POLL_INTERVAL_MS, () => {
            if (terminal.lastExitCode !== null) {
              finish({ ended: true, exitCode: terminal.lastExitCode });
              return;
            }
            tick();
          });
        };
        tick();
      });
    },

    rcfileFor(terminalId: string): string | undefined {
      const terminal = find(terminalId);
      if (terminal === undefined) return undefined;
      return generateRcfile({ dataDir: options.dataDir, terminalId: terminal.id });
    },

    dispose(): void {
      for (const terminal of terminals.values()) {
        if (!terminal.killed && terminal.handle !== null) {
          options.pty.kill(terminal.handle);
        }
        disposeSubscriptions(terminal);
        terminal.killed = true;
        terminal.coalescer.reset();
      }
      terminals.clear();
    },
  };
}

/**
 * The ring owns the cursor (output-ring.ts `written()`), so the manager never
 * recomputes byte counts — one owner for the number, no drift.
 */
