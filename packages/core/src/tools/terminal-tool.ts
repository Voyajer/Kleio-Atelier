import { z } from 'zod';

import { ruleSuggestionFor, type RuleStore } from '../approvals/rules.js';
import { splitCommandForApproval } from '../approvals/command-parser.js';
import { stripNoteMarker } from './note-marker.js';
import type { ToolContext, ToolDefinition, ToolRunResult } from './tools.js';
import { defineTool } from './tools.js';
import type { TerminalManager } from '../terminal/manager.js';

/**
 * The terminal tool (stage 2c item 2; DESIGN.md addendum "Terminal").
 *
 * Seven actions over the chat's terminals: `open`, `run`, `read`,
 * `send_input`, `interrupt`, `close`, `list`. Everything is built on the
 * item-1 manager (decision 011): the tool never names a shell, never touches
 * a pty, and never bypasses the approval path — it goes through the REAL
 * registry like every 2b tool, and `approval: 'always'` is explicit here.
 *
 * The approval seam (decision 012): `approvalText` composes the box's text
 * per call. For `run` the `exactAction` is EXACTLY the command text — the
 * literal bytes that will be written to the shell, not a JSON wrapper around
 * them (DESIGN.md §7: "exact action first and prominent"). For the other
 * actions it is a clear literal description of the action and its target.
 *
 * `run` waits for the OSC 133 end marker through the manager's
 * `waitForCommandEnd`, bounded by `ctx.wait` so the stop signal is honoured
 * (ToolContext.wait: a bare await would ignore it). On timeout it returns
 * "still running" WITH the terminal id, so the agent can read more, send
 * input or interrupt. The output it returns is the manager's MODEL VIEW:
 * trimmed, ANSI-stripped, no prompt text (readForModel / strip.ts).
 *
 * Safety: NOTHING runs without a UI approval — the tool travels the real
 * registry/approvals path; the agent can never be its own decider; tool
 * output is enveloped as untrusted data by tools.run (a forged delimiter
 * inside terminal output is neutralised there, envelope.ts).
 */

/**
 * The Node-seam the cwd resolver needs (stage 4C fix item 3: the core keeps
 * NO Node types — decision 008's rule; the desktop host injects the real
 * `node:os`/`node:fs`/`node:path` behaviour, tests inject fakes). Every seam
 * is optional with a pure default so the tool still works in a plain test.
 */
export interface TerminalToolNodeSeam {
  /** The user's home directory (the `~` expansion target). */
  homedir?: () => string;
  /** The environment's HOME (the `$HOME` expansion target). */
  homeEnv?: () => string | undefined;
  /** Join path segments (defaults to `/`-joining). */
  join?: (...segments: string[]) => string;
  /** Is the path absolute? (defaults to a leading `/`). */
  isAbsolute?: (path: string) => boolean;
  /** What IS the path? `undefined` = missing or inaccessible. */
  statPath?: (path: string) => 'directory' | 'file' | undefined;
}

/** The pure default seam: `/`-join, leading-`/`-absolute, no fs, no home. */
const DEFAULT_SEAM: Required<TerminalToolNodeSeam> = {
  homedir: () => '',
  homeEnv: () => undefined,
  join: (...segments) => segments.filter((s) => s.length > 0).join('/'),
  isAbsolute: (p) => p.startsWith('/'),
  statPath: () => undefined,
};

/**
 * Stage 2h item 2: resolve and validate a cwd argument.
 *
 * Expands a leading `~` or `$HOME` to the user's home directory, resolves
 * relative paths against the working folder, and checks that the path exists
 * and is a directory before allowing a terminal to spawn there.
 *
 * Returns either the resolved absolute path or a clear refusal message
 * naming the path that failed validation.
 */
function resolveCwd(
  rawCwd: string | undefined,
  workingFolder: string,
  seam: TerminalToolNodeSeam,
): { ok: true; resolved: string } | { ok: false; message: string } {
  const s = { ...DEFAULT_SEAM, ...seam };
  // If no cwd provided, use the working folder (already validated elsewhere)
  if (rawCwd === undefined) {
    return { ok: true, resolved: workingFolder };
  }

  let expanded = rawCwd;

  // Expand ~ at the start to home directory
  if (expanded.startsWith('~')) {
    const home = s.homedir();
    expanded = s.join(home, expanded.slice(1));
  }

  // Expand $HOME at the start to home directory
  const homeEnv = s.homeEnv();
  if (homeEnv && expanded.startsWith('$HOME')) {
    expanded = s.join(homeEnv, expanded.slice('$HOME'.length));
  }

  // Resolve relative paths against the working folder
  const resolved = s.isAbsolute(expanded) ? expanded : s.join(workingFolder, expanded);

  // Check the path exists and is a directory. The seam reports three states:
  // a directory, a non-directory (a file), or a missing/inaccessible path —
  // the refusal names the path either way, exactly like the Node version.
  const state = s.statPath?.(resolved);
  if (state === 'file') {
    return { ok: false, message: `Path is not a directory: ${resolved}` };
  }
  if (state === undefined) {
    return {
      ok: false,
      message: `Path does not exist or is not accessible: ${resolved}`,
    };
  }

  return { ok: true, resolved };
}

/**
 * How long `run` waits for the end marker before reporting "still running".
 * Documented constant: DESIGN.md gives no number. 30 s covers the common
 * interactive command; anything longer is a command the agent should poll or
 * interrupt deliberately. Overridable per call through `timeoutMs` (the
 * agent may know a command is long), clamped to [1s, 10min] so a bogus value
 * cannot hang the tool phase or return instantly.
 */
export const TERMINAL_RUN_DEFAULT_TIMEOUT_MS = 30_000;

/** Clamp bounds for a per-call timeout override. */
const RUN_TIMEOUT_MIN_MS = 1_000;
const RUN_TIMEOUT_MAX_MS = 10 * 60_000;

/**
 * The advertised schema: one flat object schema so the model's tool grammar
 * (llama.cpp, OpenAI template) can see the parameter names. The validation
 * schema below is the discriminated union — the advertised one must be
 * flattenable to `type: object` / `properties` / `required` (decision 026),
 * which `z.toJSONSchema` cannot do for a discriminated union (it emits a
 * top-level `oneOf`), so the two are separate schemas by design.
 *
 * The descriptions match validation EXACTLY (decision 026(b)): which fields
 * each action requires, and what is optional. `cwd` is OPTIONAL for `open`
 * (it defaults to the chat's working folder) — the first version of this
 * schema claimed it was required for `open`, which contradicted validation.
 */
export const terminalAdvertisedSchema = z.object({
  action: z
    .enum(['open', 'run', 'read', 'send_input', 'interrupt', 'close', 'list'])
    .describe(
      'The action to perform. open: a new terminal. run: run a command and wait for it to finish. ' +
        'read: new terminal output since a cursor. send_input: write text to a terminal. ' +
        'interrupt: send Ctrl-C to the foreground job. close: close a terminal. list: list the chat terminals.',
    ),
  cwd: z
    .string()
    .optional()
    .describe(
      'Working folder for the new terminal. Optional: only used by "open", and when omitted the chat working folder is used.',
    ),
  terminalId: z
    .string()
    .optional()
    .describe(
      'Terminal id. OPTIONAL: when omitted the chat\u2019s single open terminal is used; ' +
        'for "run" with no open terminal a new one is opened in the working folder. ' +
        'Ambiguous (0 or 2+ terminals) refuses honestly. Not used by open or list.',
    ),
  command: z
    .string()
    .optional()
    .describe('The command text to run. REQUIRED for run. Exactly the bytes written to the shell.'),
  timeoutMs: z
    .number()
    .optional()
    .describe(
      'How long run waits in milliseconds (clamped 1000-600000, default 30000). Optional, run only.',
    ),
  cursor: z
    .number()
    .optional()
    .describe(
      'Read output produced after this cursor; 0 or omitted means everything held. Optional, read only.',
    ),
  text: z
    .string()
    .optional()
    .describe('The text to write to the terminal. REQUIRED for send_input.'),
  justification: z
    .string()
    .optional()
    .describe(
      'Optional: why the agent is making this call. Shown to the user as "Agent\'s reason" ' +
        'on the approval box; never read by permission rules.',
    ),
});

/** The input schema: one `action` field plus the fields that action needs. */
export const terminalInputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('open'),
    /**
     * The working folder. Item 7 wires the per-chat folder; until then this
     * is optional and defaults to the chat's first terminal's folder or the
     * data dir's parent (see defaultCwd below).
     */
    cwd: z.string().min(1, 'cwd must not be empty').optional(),
  }),
  z.object({
    action: z.literal('run'),
    /**
     * The terminal to run in. OPTIONAL (stage 2g item 7, DESIGN.md:348): when
     * omitted, the chat's single open terminal is used; when the chat has NO
     * open terminal, `run` opens one in the working folder first. Ambiguous
     * (2+ terminals) refuses honestly — never guesses.
     */
    terminalId: z.string().min(1, 'terminalId must not be empty').optional(),
    /** The command text — EXACTLY what gets written to the shell. */
    command: z.string().min(1, 'Nothing to run'),
    /** Optional per-call wait bound; clamped to [RUN_TIMEOUT_MIN_MS, RUN_TIMEOUT_MAX_MS]. */
    timeoutMs: z.number().int().positive().optional(),
    /**
     * The agent's reason (stage 2g item 8). Optional, shown as "Agent's
     * reason" on the approval box; never read by rules, never gates anything.
     */
    justification: z.string().min(1).max(2000).optional(),
  }),
  z.object({
    action: z.literal('read'),
    /** OPTIONAL (stage 2g item 7): the chat's single open terminal when omitted. */
    terminalId: z.string().min(1, 'terminalId must not be empty').optional(),
    /** Return output produced after this cursor (0 = everything still held). */
    cursor: z.number().int().min(0).optional(),
    /** The agent's reason (stage 2g item 8). Optional, display only. */
    justification: z.string().min(1).max(2000).optional(),
  }),
  z.object({
    action: z.literal('send_input'),
    /** OPTIONAL (stage 2g item 7): the chat's single open terminal when omitted. */
    terminalId: z.string().min(1, 'terminalId must not be empty').optional(),
    /** The text to write to the terminal (a command, or input to a prompt). */
    text: z.string().min(1, 'Nothing to send'),
    /** The agent's reason (stage 2g item 8). Optional, display only. */
    justification: z.string().min(1).max(2000).optional(),
  }),
  z.object({
    action: z.literal('interrupt'),
    /** OPTIONAL (stage 2g item 7): the chat's single open terminal when omitted. */
    terminalId: z.string().min(1, 'terminalId must not be empty').optional(),
    /** The agent's reason (stage 2g item 8). Optional, display only. */
    justification: z.string().min(1).max(2000).optional(),
  }),
  z.object({
    action: z.literal('close'),
    /** OPTIONAL (stage 2g item 7): the chat's single open terminal when omitted. */
    terminalId: z.string().min(1, 'terminalId must not be empty').optional(),
    /** The agent's reason (stage 2g item 8). Optional, display only. */
    justification: z.string().min(1).max(2000).optional(),
  }),
  z.object({
    action: z.literal('list'),
    /** The agent's reason (stage 2g item 8). Optional, display only. */
    justification: z.string().min(1).max(2000).optional(),
  }),
]);

/** The validated input type (zod's inferred shape of the union). */
export type TerminalInput = z.infer<typeof terminalInputSchema>;

export interface TerminalToolOptions {
  /** The manager the tool drives (decision 011: injected, never imported). */
  manager: TerminalManager;
  /**
   * The Node seam for cwd resolution (stage 4C fix item 3: the core keeps NO
   * Node types — decision 008's rule). The desktop host injects the real
   * `node:os`/`node:fs`/`node:path` behaviour; a plain test may omit it (the
   * pure default refuses every cwd, which is honest: without a host there is
   * no filesystem to validate against).
   */
  node?: TerminalToolNodeSeam;
  /**
   * The scheduler for the run wait's polling. REQUIRED (decision 008's rule:
   * the core never names `setTimeout`) — the host supplies the real one,
   * tests supply a fake.
   */
  schedule: (delayMs: number, callback: () => void) => { cancel(): void };
  /**
   * The default working folder for `open` when the call carries no cwd.
   * Item 7 wires the per-chat folder; until then the service hands the data
   * dir's parent (the user's home in production, a temp dir in tests).
   */
  defaultCwd: string;
  /**
   * The rule store (stage 2d item 2, DESIGN.md §7). A `run` whose EVERY
   * sub-command matches an Always rule runs WITHOUT a banner — but the result
   * carries a visible "ran under rule X" line, so the user sees what happened
   * and why. The tool only READS the store: rules are created, edited and
   * deleted exclusively through the rule commands (the agent has no path to
   * them). When absent, every run asks — the pre-2d behaviour, unchanged.
   */
  rules?: RuleStore;
}

/** The literal description the approval box shows for a non-run action. */
function describeAction(input: TerminalInput): string {
  // Stage 2g item 7: terminalId may be omitted — the approval box names what
  // the action will do to "this chat's terminal" when the target is implicit,
  // so the user is never asked to approve a description naming an id the
  // agent never sent.
  const target = (id: string | undefined): string =>
    id === undefined ? "this chat's terminal" : `terminal ${id}`;
  switch (input.action) {
    case 'open':
      return `Open a new terminal in ${input.cwd ?? 'the default working folder'}`;
    case 'read':
      return (
        `Read new terminal output from ${target(input.terminalId)}` +
        (input.cursor !== undefined ? ` (after cursor ${String(input.cursor)})` : '')
      );
    case 'send_input':
      return `Send input to ${target(input.terminalId)}: ${input.text}`;
    case 'interrupt':
      return `Interrupt the foreground job in ${target(input.terminalId)} (Ctrl-C)`;
    case 'close':
      return `Close ${target(input.terminalId)}`;
    case 'list':
      return "List this chat's terminals";
    case 'run':
      // Unreachable through approvalText (run has its own branch above);
      // kept so the switch stays exhaustive without a duplicate case.
      return `Run a command in ${target(input.terminalId)}`;
  }
}

/** Compose the approval box's text for one call (decision 012's seam). */
function approvalTextFor(input: TerminalInput): {
  summary: string;
  exactAction: string;
  justification?: string;
} {
  // Stage 2g item 8: the agent's reason rides on the request ONLY when the
  // model sent one. The registry no longer fabricates a placeholder; absent
  // stays absent and the UI shows nothing where there is no reason.
  const justification = 'justification' in input ? input.justification : undefined;
  if (input.action === 'run') {
    // Decision 012(a): the exactAction is EXACTLY the command text — the
    // literal bytes that will be written to the shell, byte for byte.
    return {
      summary: 'terminal run: run a command in a terminal',
      exactAction: input.command,
      ...(justification !== undefined ? { justification } : {}),
    };
  }
  return {
    summary: `terminal ${input.action}: ${describeAction(input)}`,
    exactAction: describeAction(input),
    ...(justification !== undefined ? { justification } : {}),
  };
}

/** The run wait's outcome, as the tool reports it. */
interface RunWaitOutcome {
  ended: boolean;
  exitCode: number | null;
}

/** The message the agent receives while a sudo password prompt waits (STAGE-2.md 2c item 3). */
const WAITING_FOR_PASSWORD_TEXT = 'waiting for the user to enter the password';

/** Clamp a per-call timeout override into the documented bounds. */
function clampTimeout(requested: number | undefined): number {
  if (requested === undefined) return TERMINAL_RUN_DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(requested, RUN_TIMEOUT_MIN_MS), RUN_TIMEOUT_MAX_MS);
}

/**
 * The manager's refusal, as a readable result. Every manager operation is
 * `{ok}` / `{ok:false, message}`; the tool turns a refusal into text the
 * model can act on (DESIGN.md §6: tool errors are returned as text).
 */
function refusalText(message: string): string {
  return `Not done: ${message}`;
}

/**
 * Stage 2g item 13: the tool's OWN results are plain readable text.
 *
 * The registry still wraps everything in the untrusted envelope (a tool's
 * output is data), but the TEXT inside is prose a model can read, not a JSON
 * object it has to parse: `run` says what finished and with what exit code,
 * `read` says what came out, `list` enumerates the terminals. Every field of
 * the old object shape survives as a labelled line — nothing is hidden from
 * the model, only the syntax changes.
 *
 * The marker line of the approval-note convention is stripped first, exactly
 * as the registry strips it before enveloping (note-marker.ts): a forged
 * marker inside command output must not survive as a user note on a path
 * that never reaches the registry's own stripping.
 */
function plainResult(text: string): string {
  return stripNoteMarker(text);
}

/** Trim the model's view of output: no leading/trailing whitespace. */
function trimModelView(text: string): string {
  return text.trim();
}

/**
 * Resolve which terminal an action targets (stage 2g item 7, DESIGN.md:348).
 *
 * `terminalId` is OPTIONAL: when omitted, the chat's SINGLE open terminal is
 * the target. When `run` has no terminal to target, one is OPENED first (in
 * the working folder) and used — the DESIGN.md default. When the state is
 * ambiguous (2+ terminals for a non-run action) or absent (0 terminals for a
 * non-run action), the call refuses HONESTLY — the tool never guesses which
 * terminal the agent meant, and never silently opens a second one for a
 * read/close/interrupt.
 *
 * The resolution is reported back so the result carries the RESOLVED id: the
 * agent can read more, send input or interrupt the SAME terminal on a later
 * call without having to name it again (the single-terminal invariant makes
 * the resolution stable).
 */
async function resolveTerminalId(
  manager: TerminalManager,
  ctx: ToolContext,
  input: Extract<TerminalInput, { action: 'run' | 'read' | 'send_input' | 'interrupt' | 'close' }>,
  options: { defaultCwd: string; node?: TerminalToolNodeSeam },
): Promise<{ ok: true; terminalId: string } | { ok: false; refusal: string }> {
  // An explicit id always wins; an unknown one is the manager's refusal to
  // surface (the action body re-checks with info() and refuses honestly).
  if (input.terminalId !== undefined) {
    return { ok: true, terminalId: input.terminalId };
  }
  const terminals = manager.list(ctx.chatId);
  if (terminals.length === 1) {
    // The single-terminal case: the one open terminal IS the target.
    const only = terminals[0];
    if (only === undefined) {
      return { ok: false, refusal: refusalText('no open terminal to resolve') };
    }
    return { ok: true, terminalId: only.id };
  }
  if (terminals.length === 0) {
    if (input.action === 'run') {
      // Stage 2h item 2: expand and validate the working folder before spawning
      // DESIGN.md:348 — "run with no terminal opens one in the working folder".
      const cwdResolution = resolveCwd(undefined, options.defaultCwd, options.node ?? {});
      if (!cwdResolution.ok) {
        return { ok: false, refusal: refusalText(cwdResolution.message) };
      }
      const created = manager.create(ctx.chatId, cwdResolution.resolved);
      if (!created.ok) {
        return { ok: false, refusal: refusalText(created.message) };
      }
      return { ok: true, terminalId: created.value.id };
    }
    return {
      ok: false,
      refusal: refusalText(
        'no open terminal in this chat — open one first, or use run which opens one',
      ),
    };
  }
  return {
    ok: false,
    refusal: refusalText(
      `ambiguous: this chat has ${String(terminals.length)} open terminals; name one with terminalId`,
    ),
  };
}

/**
 * Run the command and wait for the end marker. The wait goes through
 * `ctx.wait` so the stop signal is honoured (ToolContext.wait resolves the
 * cancellation on abort); the manager's own deadline is the run timeout.
 *
 * While a sudo password prompt waits (the manager's input lock), the run
 * returns "waiting for the user to enter the password" instead of the
 * command's output. The approval-timer PAUSE for the prompt happens in the
 * manager's detection seam (stage 2c item 3, decision 014): the manager
 * calls the injected `onSudoPrompt` the moment the prompt is detected —
 * while the approval request is still PENDING — and the host (agent-service
 * .ts) pauses the chat's pending terminal approvals there. A pause inside
 * this run body would be a structural no-op: the run body only starts
 * AFTER the user answers, and the registry resolves and removes the request
 * before it does (decision 014's evidence). The wait continues in the
 * background: when the prompt ends (the end marker releases the lock), the
 * command's result is returned normally.
 */
async function runCommand(
  manager: TerminalManager,
  input: Extract<TerminalInput, { action: 'run' }>,
  ctx: ToolContext,
  schedule: TerminalToolOptions['schedule'],
  options: { defaultCwd: string; node?: TerminalToolNodeSeam },
): Promise<ToolRunResult> {
  // Stage 2g item 7: the target may be implicit — resolve it first (an
  // explicit id wins; the single open terminal is the fallback; `run` with
  // no open terminal opens one in the working folder, DESIGN.md:348).
  const resolved = await resolveTerminalId(manager, ctx, input, options);
  if (!resolved.ok) return resolved.refusal;
  const terminalId = resolved.terminalId;
  const info = manager.info(terminalId);
  if (info === undefined) {
    return refusalText(`unknown or closed terminal: ${terminalId}`);
  }
  if (info.inputLocked) {
    // The input lock (DESIGN.md addendum "Terminal"): while a sudo password
    // prompt is pending, agent input is blocked. The tool reports the exact
    // text the addendum fixes. The approval timer's pause already happened
    // in the manager's detection seam (decision 014) — there is nothing
    // left to pause here (the request was resolved when the user answered).
    return WAITING_FOR_PASSWORD_TEXT;
  }
  const cursorBefore = info.cursor;
  const written = manager.write(terminalId, `${input.command}\n`);
  if (!written.ok) {
    return refusalText(written.message);
  }
  const timeoutMs = clampTimeout(input.timeoutMs);
  const outcome = await ctx.wait(manager.waitForCommandEnd(terminalId, timeoutMs, schedule), {
    ended: false,
    exitCode: null,
  } satisfies RunWaitOutcome);
  // The model's view: everything produced since the command was written,
  // stripped of ANSI/OSC/prompt text (decision 013: readForModel is the
  // model's separate read; the tab keeps the raw bytes).
  const view = manager.readForModel(terminalId, cursorBefore);
  const text = view.ok ? trimModelView(view.value.text) : '';
  const truncated = view.ok ? view.value.truncated : false;
  if (!outcome.ended) {
    return plainResult(
      [
        'The command is still running (it did not finish within the wait).',
        `Terminal: ${terminalId}`,
        `Waited: ${String(timeoutMs)} ms`,
        `Read cursor: ${view.ok ? view.value.cursor : cursorBefore}`,
        ...(truncated ? ['Note: some earlier output was lost (the ring buffer dropped it).'] : []),
        `To continue: read terminal ${terminalId} for more output, send input, or interrupt it.`,
      ].join('\n'),
    );
  }
  return plainResult(
    [
      `Command finished with exit code ${outcome.exitCode === null ? '(unknown)' : String(outcome.exitCode)}.`,
      `Terminal: ${terminalId}`,
      `Read cursor: ${view.ok ? view.value.cursor : cursorBefore}`,
      ...(truncated ? ['Note: some earlier output was lost (the ring buffer dropped it).'] : []),
      'Output:',
      text.length > 0 ? text : '(no output)',
    ].join('\n'),
  );
}
/** The `read` action: output since a cursor, the model's view. */
function readOutput(
  manager: TerminalManager,
  input: Extract<TerminalInput, { action: 'read' }>,
  ctx: ToolContext,
  options: { defaultCwd: string; node?: TerminalToolNodeSeam },
): Promise<ToolRunResult> {
  // Stage 2g item 7: resolve the target first (single-terminal fallback).
  // `read` never opens a terminal — resolveTerminalId refuses honestly.
  return resolveTerminalId(manager, ctx, input, options).then((resolved): ToolRunResult => {
    if (!resolved.ok) return resolved.refusal;
    const terminalId = resolved.terminalId;
    const info = manager.info(terminalId);
    if (info === undefined) {
      return refusalText(`unknown or closed terminal: ${terminalId}`);
    }
    if (info.inputLocked) {
      // While a sudo password prompt waits, the read reports the same text
      // the addendum fixes (STAGE-2.md 2c item 3: "return 'waiting for the
      // user to enter the password'"). The approval timer's pause already
      // happened in the manager's detection seam (decision 014). The bytes
      // behind the lock are suppressed at the capture layer anyway
      // (manager.ts onData), so no password can ride a read even if the lock
      // were somehow bypassed.
      return WAITING_FOR_PASSWORD_TEXT;
    }
    const view = manager.readForModel(terminalId, input.cursor ?? 0);
    if (!view.ok) return refusalText(view.message);
    const text = trimModelView(view.value.text);
    return plainResult(
      [
        `Terminal: ${terminalId}`,
        `Read cursor: ${view.value.cursor}`,
        ...(view.value.truncated
          ? ['Note: some earlier output was lost (the ring buffer dropped it).']
          : []),
        'Output since the cursor:',
        text.length > 0 ? text : '(no new output)',
      ].join('\n'),
    );
  });
}

/** The `list` action: the chat's terminals with their state, as plain text. */
function listTerminals(manager: TerminalManager, ctx: ToolContext): ToolRunResult {
  const terminals = manager.list(ctx.chatId);
  if (terminals.length === 0) {
    return plainResult('This chat has no open terminals.');
  }
  const lines = terminals.map((terminal) =>
    [
      `- Terminal: ${terminal.id} (cwd: ${terminal.cwd})`,
      `  running: ${terminal.running ? 'yes' : 'no'}`,
      `  last exit code: ${terminal.lastExitCode === null ? '(none)' : String(terminal.lastExitCode)}`,
      `  read cursor: ${terminal.cursor}`,
      `  input locked: ${terminal.inputLocked ? 'yes (a sudo password prompt is pending)' : 'no'}`,
      `  sudo prompt pending: ${terminal.sudoPromptPending ? 'yes' : 'no'}`,
    ].join('\n'),
  );
  return plainResult(['Open terminals in this chat:', ...lines].join('\n'));
}

/**
 * Build the terminal tool definition. One definition serves every chat: the
 * manager enforces the cap per chat and every action is scoped to the
 * calling chat's terminals (`ctx.chatId`).
 */
export function createTerminalTool(options: TerminalToolOptions): ToolDefinition {
  const { manager, schedule, rules, node } = options;
  return defineTool({
    name: 'terminal',
    description:
      'Run commands in a persistent bash terminal and manage it: open, run (waits for the command to finish and returns the exit code and output), read output, send input, interrupt, close, list. Every action asks for approval first; the approval shows the exact command that will run. A run whose every sub-command matches an Always rule runs without asking, and the result says which rule covered it.',
    input: terminalInputSchema,
    advertisedSchema: terminalAdvertisedSchema,
    // Decision 026(c): the per-action usage table the invalid-arguments
    // error lists. The required fields and examples MUST match
    // `terminalInputSchema` — pinned by a test in tools.test.ts that runs
    // every example through the validation schema.
    actionUsage: [
      {
        action: 'open',
        requiredFields: [],
        example: '{"action":"open"}',
      },
      {
        action: 'run',
        requiredFields: ['command'],
        example: '{"action":"run","command":"ls"}',
      },
      {
        action: 'read',
        requiredFields: [],
        example: '{"action":"read"}',
      },
      {
        action: 'send_input',
        requiredFields: ['text'],
        example: '{"action":"send_input","text":"y\\n"}',
      },
      {
        action: 'interrupt',
        requiredFields: [],
        example: '{"action":"interrupt"}',
      },
      {
        action: 'close',
        requiredFields: [],
        example: '{"action":"close"}',
      },
      {
        action: 'list',
        requiredFields: [],
        example: '{"action":"list"}',
      },
    ],
    // Stage default trust (DESIGN.md addendum "Default trust"): everything
    // asks at first. Explicit, because the registry default is 'always'.
    // Stage 2g item 9 narrows it PER ACTION: `list` and `read` are pure
    // observations — they change nothing on disk or in the shell — so they
    // run WITHOUT asking (approvalFor below). Everything else still asks.
    approval: 'always',
    // Stage 2g item 9 (per-action approval table): the actions that ask are
    // open, run, send_input, interrupt and close — every action that changes
    // state or writes to a shell. The actions that do NOT ask are list and
    // read: they observe the chat's terminals and return text; nothing runs,
    // nothing is written, nothing is killed. An observation that needs no
    // permission cannot be approved into doing harm — there is no action to
    // approve beyond the read itself.
    approvalFor(input: TerminalInput): boolean {
      return input.action !== 'list' && input.action !== 'read';
    },
    approvalText(input: TerminalInput) {
      return approvalTextFor(input);
    },
    // Stage 2d item 2 (DESIGN.md §7): the "Always" button's suggestion. The
    // rule the UI offers for a terminal `run` is the first command's words —
    // never the raw text — so what is stored is always a word list the parser
    // compares word-wise. Undefined for an unparseable line (no rule offered)
    // and for every other action (rules are for commands).
    //
    // Stage 2g item 1: `segments` is the per-segment replacement for this.
    // The suggestion stays for backwards compatibility (older clients, the
    // single-row "Always" flow) but new UIs should prefer `segments`.
    ruleSuggestion(input: TerminalInput) {
      if (input.action !== 'run') return undefined;
      const words = ruleSuggestionFor(input.command);
      if (words === undefined) return undefined;
      return { tool: 'terminal', words };
    },
    // Stage 2g item 1: split the command into segments with the real parser,
    // so the UI can show one row per segment with Skip/Always/Never selectors.
    // Pure data — never decides anything; the UI saves through the rule commands.
    segments(input: TerminalInput) {
      if (input.action !== 'run' || rules === undefined) return undefined;
      return splitCommandForApproval(input.command, rules.listFor('terminal'));
    },
    // Stage 2d item 2 (DESIGN.md §7): the rule check the registry consults
    // BEFORE the approval request. A `run` whose EVERY sub-command matches an
    // Always rule reports 'always' with the visible "ran under rule X" line;
    // a `run` ANY command of which matches a Never rule reports 'blocked'
    // (stage 2d fix item 1: NEVER means REFUSED — the registry refuses
    // without an approval banner, DESIGN.md §7 "Never rules beat everything");
    // every other action, and every other check outcome ('ask', including an
    // unparseable command), reports 'ask' (the registry then registers the
    // request as usual). The tool only READS the store here: creating,
    // editing and deleting rules travel through the rule commands, which no
    // tool can reach.
    ruleCheck(input: TerminalInput) {
      if (rules === undefined || input.action !== 'run') return undefined;
      // The WHOLE command line is checked, not just the first command: the
      // store's check() blocks the line when ANY of its commands matches a
      // Never rule (DESIGN.md §7: "Check every command in a compound line").
      const check = rules.check(input.command, 'terminal');
      if (check.outcome.kind === 'always') {
        const note = `ran under Always rule "${check.outcome.rule.words.join(' ')}" (id ${check.outcome.rule.id}) — no approval needed`;
        return { outcome: 'always', note };
      }
      if (check.outcome.kind === 'never-blocked') {
        return {
          outcome: 'blocked',
          note: `blocked by Never rule "${check.outcome.rule.words.join(' ')}" (id ${check.outcome.rule.id})`,
          words: check.outcome.rule.words,
        };
      }
      return { outcome: 'ask' };
    },
    async run(input: TerminalInput, ctx: ToolContext): Promise<ToolRunResult> {
      // Stage 2g item 7: `run`, `read`, `send_input`, `interrupt` and `close`
      // may omit terminalId — the chat's single open terminal is the target;
      // `run` with no open terminal opens one in the working folder
      // (DESIGN.md:348). Ambiguous states refuse honestly (resolveTerminalId).
      switch (input.action) {
        case 'open': {
          // Stage 2h item 2: expand and validate the cwd before spawning
          const cwdResolution = resolveCwd(input.cwd, options.defaultCwd, node ?? {});
          if (!cwdResolution.ok) return refusalText(cwdResolution.message);
          const created = manager.create(ctx.chatId, cwdResolution.resolved);
          if (!created.ok) return refusalText(created.message);
          return plainResult(`Terminal ${created.value.id} opened in ${created.value.cwd}.`);
        }
        case 'run':
          return runCommand(manager, input, ctx, schedule, options);
        case 'read':
          return readOutput(manager, input, ctx, options);
        case 'send_input': {
          const resolved = await resolveTerminalId(manager, ctx, input, options);
          if (!resolved.ok) return resolved.refusal;
          const written = manager.write(resolved.terminalId, input.text);
          if (!written.ok) return refusalText(written.message);
          return plainResult(`Input sent to terminal ${resolved.terminalId}.`);
        }
        case 'interrupt':
        case 'close': {
          const resolved = await resolveTerminalId(manager, ctx, input, options);
          if (!resolved.ok) return resolved.refusal;
          return interruptOrClose(manager, resolved.terminalId, input.action);
        }
        case 'list':
          return listTerminals(manager, ctx);
      }
    },
  });
}

/**
 * The `interrupt` and `close` actions share their shape: resolve the target
 * terminal, act on it, and report honestly. Extracted so `run` stays readable.
 */
function interruptOrClose(
  manager: TerminalManager,
  terminalId: string,
  action: 'interrupt' | 'close',
): ToolRunResult {
  const outcome = action === 'interrupt' ? manager.interrupt(terminalId) : manager.kill(terminalId);
  if (!outcome.ok) return refusalText(outcome.message);
  return action === 'interrupt'
    ? plainResult(`Ctrl-C sent to terminal ${terminalId}; the shell stays open.`)
    : plainResult(`Terminal ${terminalId} closed.`);
}
