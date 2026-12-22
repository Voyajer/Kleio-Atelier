import './zod-env.js';

import { z } from 'zod';

import {
  connectionConfigSchema,
  persistedConfigSchema,
  settingsLoadProblemSchema,
} from './connection.js';
import { agentIdSchema, chatIdSchema } from './ids.js';
import { chatMessageSchema } from './messages.js';

/**
 * Commands sent from the UI to the core. Every command carries the chat and agent
 * it belongs to, so the core stays stateless about "the current chat".
 */
export const commandBaseSchema = z.object({
  agentId: agentIdSchema,
  chatId: chatIdSchema,
});

export const sendMessageCommandSchema = commandBaseSchema.extend({
  type: z.literal('send-message'),
  text: z.string().min(1, 'Message must not be empty'),
});

export const stopCommandSchema = commandBaseSchema.extend({
  type: z.literal('stop'),
});

/**
 * Emergency stop (STAGE-2.md item 2): abort every running turn in EVERY chat
 * and cancel every pending approval. Sent by the main process when the
 * control socket receives `stop` (from `kleio --stop` or the stop script).
 *
 * Unlike `stop`, which addresses one chat, this command carries the same
 * base ids as any command (the protocol requires them) but the core's handler
 * ignores the specific chat: it iterates its own chat map and aborts every
 * controller, then cancels the whole approval registry.
 *
 * It must work while the UI is frozen, so the main process delivers it
 * directly over the core's utility-process port — never through the renderer.
 */
export const stopAllCommandSchema = commandBaseSchema.extend({
  type: z.literal('stop-all'),
});

export const getSettingsCommandSchema = commandBaseSchema.extend({
  type: z.literal('get-connection'),
});

export const saveSettingsCommandSchema = commandBaseSchema.extend({
  type: z.literal('set-connection'),
  config: connectionConfigSchema,
});

export const listModelsCommandSchema = commandBaseSchema.extend({
  type: z.literal('list-models'),
});

export const getStateCommandSchema = commandBaseSchema.extend({
  type: z.literal('get-state'),
});

/**
 * Draft connection settings the user has typed into the settings form.
 *
 * Deliberately the SAME shape as `connectionConfigSchema` so a draft is a config
 * and can be threaded through everything a config is threaded through
 * (`createClient`, the probe, later items' base-URL resolution). It carries what
 * the form holds today — base URL, model, temperature, idle timeout and the
 * context-size fields. No API key: decision 001 forbids the key riding the
 * command channel, so a typed key travels out-of-band on `set-api-key`
 * (see docs/decisions/004-probe-credential.md).
 */
export const draftConfigSchema = connectionConfigSchema;
export type DraftConnectionConfig = z.infer<typeof draftConfigSchema>;

/**
 * Test the connection WITHOUT sending a message.
 *
 * `config` is the DRAFT the form currently holds, not the saved settings. The
 * core probes exactly these values and does NOT apply them: nothing is persisted
 * and the config used for chat is untouched until the user presses Save
 * (stage 1.6 item 1 — the button used to carry no config, so the probe described
 * settings the user had not typed). Optional so a caller that means "test what
 * is saved" can still say so; the settings form always sends a draft.
 */
export const testConnectionCommandSchema = commandBaseSchema.extend({
  type: z.literal('test-connection'),
  config: draftConfigSchema.optional(),
});

/** Replace the in-memory history, e.g. when the user clears the chat. */
export const resetHistoryCommandSchema = commandBaseSchema.extend({
  type: z.literal('reset-history'),
  history: z.array(chatMessageSchema),
});

/**
 * Apply the persisted settings the main process read from the settings file at
 * startup. The core has no file access (DESIGN.md section 3 import boundaries),
 * so the main process owns the file and hands the result over exactly once,
 * before any UI command can act on the config:
 *
 * - `{settings: config}` — a valid file was read; use it as the connection config.
 * - `{settingsProblem: …}` — the file was corrupt or unreadable; keep the
 *   defaults and surface a notice (the core emits a `settings-load-failed`
 *   event so the UI banner can show it).
 *
 * It is NOT part of the command-result union: it is a core-to-main instruction,
 * not a query, so its result is always the plain `{ok: true}`.
 */
export const applySettingsCommandSchema = commandBaseSchema.extend({
  type: z.literal('apply-settings'),
  result: z.union([
    z.object({ settings: persistedConfigSchema }),
    z.object({ settingsProblem: settingsLoadProblemSchema }),
  ]),
});

/**
 * Stage 2d item 2: one stored rule, as the wire carries it. The words are a
 * list (compared word-wise, never a string prefix — DESIGN.md §7). Lives here
 * (not rpc.ts) because `apply-rules` below carries it and rpc.ts imports this
 * module — importing back would be a cycle.
 */
export const ruleSchema = z.object({
  id: z.string().min(1),
  words: z.array(z.string().min(1)).min(1),
  decision: z.enum(['always', 'never']),
  tool: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
});

export type RuleWire = z.infer<typeof ruleSchema>;

/**
 * Stage 2d item 2: deliver the persisted Always/Never rules to the core at
 * startup. The main process owns the rules file (the core has no file access,
 * DESIGN.md section 3), so it reads the file and hands the rules over exactly
 * once, before any UI command can act on them. The core's rule store is the
 * ONLY holder of rules in memory; the main process persists every change it
 * reports back (the `rules-changed` instruction from the core host).
 *
 * A corrupt or unreadable file sends `{rulesProblem: …}` instead — the core
 * starts with no rules and emits a notice, the same shape as the settings
 * load problem. A missing file sends nothing at all.
 */
export const applyRulesCommandSchema = commandBaseSchema.extend({
  type: z.literal('apply-rules'),
  result: z.union([
    z.object({ rules: z.array(ruleSchema) }),
    z.object({ rulesProblem: settingsLoadProblemSchema }),
  ]),
});

/**
 * Out-of-band delivery of an API key to the core. The key never travels in a
 * command result, an event or the persisted config (DESIGN.md section 4; stage
 * 1.5 item 2; decision 001). Two kinds:
 *
 * - `purpose: 'credential'` (default) — the key from the system keyring. The
 *   core stores it and uses it for chat and for probes until it changes.
 * - `purpose: 'probe'` — a key the user typed in the settings form, used ONLY
 *   for the connection probe of the form's draft and discarded immediately
 *   afterwards. It is never stored, never persisted and never used for chat
 *   (stage 1.6 item 1; docs/decisions/004-probe-credential.md). This is how
 *   "test the settings I just typed" authenticates without the key riding the
 *   `test-connection` command channel, which decision 001 forbids.
 *
 * The main process reads the credential key from the system keyring and posts
 * this instruction at startup, whenever the key changes, and after a core
 * restart. An empty value clears it.
 *
 * It is NOT part of the command-result union: it is a core-to-main
 * instruction, not a query, so its result is always the plain `{ok: true}`.
 */
export const setApiKeyCommandSchema = commandBaseSchema.extend({
  type: z.literal('set-api-key'),
  /** The key value, or empty string to clear it. Never persisted or emitted. */
  value: z.string(),
  /**
   * Which key this is (stage 1.6 item 1). `'credential'` is the stored keyring
   * key; `'probe'` is a transient key for one draft probe, discarded after use.
   * Defaults to `'credential'` so an existing sender keeps its meaning.
   */
  purpose: z.enum(['credential', 'probe']).default('credential'),
});

/**
 * Stage 2a: the user's answer to a pending approval request (STAGE-2.md item 4).
 *
 * - `approve` — the action runs exactly as shown in `exactAction`.
 * - `deny` — the action is refused; an optional `note` goes back with the refusal.
 * - `defer` — the request stays pending (expiry also defers, never denies);
 *   an optional `note` can carry a reason.
 * - `dismiss` (stage 2b fix 3) — the request has already been DEFERRED (the user
 *   clicked Defer, or the core's timer expired and deferred it). A deferred
 *   request is shown with a Dismiss button ONLY: no Approve, no Deny, no Defer.
 *   Dismiss makes the CORE drop the pending request — resolve/forget it so the
 *   caller gets a result — because a late approval is meaningless: the tool call
 *   has already returned to the model (or is about to), so a zombie pending
 *   request is worse than dropping it. See decision 009.
 *
 * The note is the optional response text delivered with the decision. It is
 * NEVER read by permission rules (DESIGN.md section 7).
 */
export const answerApprovalCommandSchema = commandBaseSchema.extend({
  type: z.literal('answer-approval'),
  /** The `requestId` from the `approval-requested` event this answers. */
  requestId: z.string().min(1),
  decision: z.enum(['approve', 'deny', 'defer', 'dismiss']),
  /** Optional response note from whoever decides; rules never read it. */
  note: z.string().optional(),
});

/**
 * Stage 2a gap fix: pause the approval countdown for a pending request.
 *
 * The UI detects focus/hover and sends this; the CORE owns the deadline, the
 * pause state and the actual timer, so the UI never drives timer arithmetic.
 * Pausing pushes the deadline forward by the remaining budget and disarms the
 * expiry timer — a paused request does not expire while paused.
 *
 * An unknown or already-resolved `requestId` is a returned error result, never
 * a crash and never a throw across the wire (same rule as `answer-approval`).
 */
export const pauseApprovalTimerCommandSchema = commandBaseSchema.extend({
  type: z.literal('pause-approval-timer'),
  /** The `requestId` from the `approval-requested` event this pauses. */
  requestId: z.string().min(1),
});

/**
 * Stage 2a gap fix: resume a paused approval countdown. The core restores the
 * deadline to the remaining budget captured at pause and re-arms the expiry
 * timer from that budget.
 *
 * An unknown or already-resolved `requestId` is a returned error result, never
 * a crash and never a throw across the wire (same rule as `answer-approval`).
 */
export const resumeApprovalTimerCommandSchema = commandBaseSchema.extend({
  type: z.literal('resume-approval-timer'),
  /** The `requestId` from the `approval-requested` event this resumes. */
  requestId: z.string().min(1),
});

/**
 * Stage 2c item 1: text the USER typed into a terminal tab (decision 013).
 *
 * Typed input travels as a SEPARATE command and NEVER as an event: the
 * `terminal-output` event is the tab's view of what the SHELL printed, while
 * this command is what the user sends INTO the shell. The distinction is a
 * safety boundary, not a style choice: during a sudo password prompt the
 * password is typed in the tab only, and it must never be logged, put in an
 * event or stored in history. The core writes this text straight to the
 * terminal and records nothing about it — no log line, no event, no history
 * entry — so a password typed here cannot leak through any of those paths.
 * (The sentinel test that proves the no-leak property arrives with item 3;
 * the shape is built now so it holds: the text exists only in this command
 * and in the pty write, nowhere else.)
 *
 * An unknown or exited `terminalId` is an error result, never a crash — the
 * same rule as `answer-approval`. The result is the plain `{ok: true}`:
 * there is nothing to read back, because reading output is the tab's job via
 * the `terminal-output` event stream.
 */
export const terminalInputCommandSchema = commandBaseSchema.extend({
  type: z.literal('terminal-input'),
  /** The terminal this input is for (from the manager's `list`). */
  terminalId: z.string().min(1),
  /** The typed text, written to the terminal verbatim. Never logged or stored. */
  text: z.string().min(1),
});

/**
 * Stage 2c item 4 (decision 016): list this chat's terminals, so the tab
 * strip can catch up when a client joins late (a window opened after the
 * agent already opened terminals) and reconcile after a missed event.
 *
 * Live discovery is the `terminal-created` / `terminal-closed` EVENTS; this
 * command is the catch-up path. It returns the manager's `TerminalInfo`
 * entries verbatim — id, cwd, running, lastExitCode, cursor,
 * sudoPromptPending, inputLocked. None of those fields is typed input or
 * output text: the command never carries bytes the user typed (decision
 * 013 keeps that on the `terminal-input` command alone).
 *
 * An unknown chat is NOT an error: a chat with no terminals answers with an
 * empty list, the same way `list-models` answers with an empty list.
 */
export const terminalListCommandSchema = commandBaseSchema.extend({
  type: z.literal('terminal-list'),
});

/**
 * Stage 2c item 4 (decision 016): read a terminal's output since a cursor —
 * the tab's catch-up path (decision 013: "a tab that opens later can ask
 * for everything after N"). Returns the raw bytes (the tab's view, colours
 * and all), the current cursor, and `truncated` when the ring buffer dropped
 * bytes older than the requested cursor (the client must re-render from
 * scratch, never pretend it has everything).
 *
 * This is the READ path, not the event path: the live stream travels as
 * `terminal-output` events; this command is for a terminal whose tab was
 * opened after the stream started. It carries no typed input and never
 * records anything about what it returns.
 *
 * An unknown or closed terminal is an error result, never a crash — the same
 * rule as `terminal-input`.
 */
export const terminalReadCommandSchema = commandBaseSchema.extend({
  type: z.literal('terminal-read'),
  /** The terminal to read (from the `terminal-list` result). */
  terminalId: z.string().min(1),
  /** The cursor the client last saw. Everything after it comes back. */
  cursor: z.number().int().nonnegative(),
});

/**
 * Stage 2c item 4 (decision 016): resize a terminal's pty to the tab's new
 * dimensions (the user resized the window or the tab strip). The core owns
 * the pty, so the resize is written there; the UI never touches a pty.
 *
 * A size the manager refuses (unknown or closed terminal) is an error
 * result, never a crash. Dimensions are clamped by the manager's pty host;
 * the UI sends what the terminal reports.
 */
export const terminalResizeCommandSchema = commandBaseSchema.extend({
  type: z.literal('terminal-resize'),
  /** The terminal to resize (from the `terminal-list` result). */
  terminalId: z.string().min(1),
  /** The new width in columns. */
  cols: z.number().int().positive(),
  /** The new height in rows. */
  rows: z.number().int().positive(),
});

/**
 * Stage 2c item 6 (decision 018): set the chat's WORKING FOLDER — the folder
 * new terminals start in and file tools resolve relative paths against.
 *
 * USER-ONLY, structurally: this is a COMMAND dispatched from the UI's path
 * (`handle`), never a tool action. The model's tool calls travel through
 * `tools.run(call, signal)` — a different channel with no path to commands —
 * and no tool definition carries a working-folder field, so the agent has no
 * action that can change it. A `cd` inside a terminal changes THAT SHELL's
 * directory, not the chat's working folder (the manager never observes a
 * shell's cwd; the folder is the chat's property).
 *
 * The core VALIDATES `path` before accepting it: it must exist and IS A
 * DIRECTORY (checked through the injected FsHost — decision 017(c), so core's
 * fs access is not widened). A non-existent path or a file is refused with a
 * readable `{ok: false}` result, never applied.
 *
 * Changing the folder affects NEW terminals ONLY: existing terminals keep the
 * cwd they were created with (the manager's `Terminal.cwd` is set once at
 * `create()` and never re-read). The UI says so.
 *
 * Persistence is DEFERRED to stage 3 (decision 018(g)): for 2c the folder is
 * CORE-MEMORY per chat only — the DB is stage 3 and the global settings.json
 * is not per-chat. On success the core announces the new folder through the
 * `working-folder-changed` event; the result is the plain `{ok: true}`.
 */
export const setWorkingFolderCommandSchema = commandBaseSchema.extend({
  type: z.literal('set-working-folder'),
  /** The folder the chat's working folder becomes. Must exist and be a directory. */
  path: z.string().min(1, 'path must not be empty'),
});

/**
 * Stage 2d fix item 2: the words that, as the FIRST word of a rule, would hand
 * the agent a shell or an interpreter — i.e. arbitrary code (DESIGN.md §7:
 * "Warn on broad prefixes (`sudo`, `bash`, `python`)").
 *
 * ONE source, exported from the protocol: `ui` may import only `@kleio/protocol`
 * (DESIGN.md §3), so before this the list was duplicated in ApprovalBanner and
 * the new Rules section would have duplicated it again. The core's parser keeps
 * its own copy (core imports protocol, never the reverse), and the parser's
 * test asserts the two lists are EQUAL — that assertion is the sync guarantee,
 * not a convention.
 *
 * A plain `as const` tuple, not a Set: the protocol carries shapes and data,
 * not behaviour, and a tuple is what a test can compare element-wise. Callers
 * that want membership build their own Set (the parser and the banner do).
 */
export const BROAD_PREFIXES = [
  'sudo',
  'doas',
  'bash',
  'sh',
  'zsh',
  'fish',
  'dash',
  'python',
  'python2',
  'python3',
  'perl',
  'ruby',
  'node',
  'env',
  'nice',
  'ionice',
  'xargs',
  'nohup',
  'time',
] as const;

/**
 * Whether a rule's FIRST word is broad enough to warn about. Pure and tiny, so
 * the protocol stays a data module: the check is one comparison, not a policy.
 */
export function isBroadPrefixRule(words: readonly string[]): boolean {
  const first = words[0];
  return first !== undefined && (BROAD_PREFIXES as readonly string[]).includes(first);
}

/**
 * Stage 2d item 2: the rule the UI offers when the user clicks "Always" on a
 * terminal approval. The rule is a WORD LIST (compared word-wise, never a
 * string prefix — DESIGN.md §7) plus the decision it carries.
 *
 * USER-ONLY, structurally (the same argument as `set-working-folder` above):
 * this is a COMMAND dispatched from the UI, never a tool action. The model's
 * tool calls travel through `tools.run(call, signal)` — a different channel
 * with no path to commands — and no tool definition carries a rule field, so
 * the agent has no action that can create, edit or approve a rule. The core's
 * handler for these commands is the ONLY caller of the rule store's `create`,
 * `edit` and `remove`.
 *
 * `words` must be non-empty: an empty rule would match everything. The core
 * validates that before accepting.
 */
export const createRuleCommandSchema = commandBaseSchema.extend({
  type: z.literal('create-rule'),
  /** The command words the rule covers. Non-empty. */
  words: z.array(z.string().min(1)).min(1, 'a rule needs at least one word'),
  /** What happens when a command matches. */
  decision: z.enum(['always', 'never']),
  /** The tool this rule applies to (rules are per tool). */
  tool: z.string().min(1),
});

/**
 * Stage 2d item 2: edit an existing rule's words and/or decision. The user
 * edits the rule BEFORE saving it (DESIGN.md §7: "Show and allow editing the
 * rule before saving"), so this carries the same fields as creation.
 */
export const editRuleCommandSchema = commandBaseSchema.extend({
  type: z.literal('edit-rule'),
  /** The rule id (from `list-rules`). */
  id: z.string().min(1),
  /** New words, or undefined to leave them unchanged. */
  words: z.array(z.string().min(1)).min(1).optional(),
  /** New decision, or undefined to leave it unchanged. */
  decision: z.enum(['always', 'never']).optional(),
});

/**
 * Stage 2d item 2: delete a rule. The UI's "Remove" button on the rules list.
 */
export const deleteRuleCommandSchema = commandBaseSchema.extend({
  type: z.literal('delete-rule'),
  /** The rule id (from `list-rules`). */
  id: z.string().min(1),
});

/**
 * Stage 2d item 2: list the stored rules, for the UI's rules panel. The result
 * is the rule list (see `listRulesResultSchema` in rpc.ts).
 */
export const listRulesCommandSchema = commandBaseSchema.extend({
  type: z.literal('list-rules'),
  /** Filter to one tool, or omit for all tools. */
  tool: z.string().min(1).optional(),
});

export const commandSchema = z.discriminatedUnion('type', [
  sendMessageCommandSchema,
  stopCommandSchema,
  stopAllCommandSchema,
  getSettingsCommandSchema,
  saveSettingsCommandSchema,
  listModelsCommandSchema,
  getStateCommandSchema,
  testConnectionCommandSchema,
  resetHistoryCommandSchema,
  applySettingsCommandSchema,
  applyRulesCommandSchema,
  setApiKeyCommandSchema,
  answerApprovalCommandSchema,
  pauseApprovalTimerCommandSchema,
  resumeApprovalTimerCommandSchema,
  terminalInputCommandSchema,
  terminalListCommandSchema,
  terminalReadCommandSchema,
  terminalResizeCommandSchema,
  setWorkingFolderCommandSchema,
  createRuleCommandSchema,
  editRuleCommandSchema,
  deleteRuleCommandSchema,
  listRulesCommandSchema,
]);

export type Command = z.infer<typeof commandSchema>;
export type SendMessageCommand = z.infer<typeof sendMessageCommandSchema>;
export type StopCommand = z.infer<typeof stopCommandSchema>;
export type StopAllCommand = z.infer<typeof stopAllCommandSchema>;
export type GetSettingsCommand = z.infer<typeof getSettingsCommandSchema>;
export type SaveSettingsCommand = z.infer<typeof saveSettingsCommandSchema>;
export type ListModelsCommand = z.infer<typeof listModelsCommandSchema>;
export type GetStateCommand = z.infer<typeof getStateCommandSchema>;
export type TestConnectionCommand = z.infer<typeof testConnectionCommandSchema>;
export type ResetHistoryCommand = z.infer<typeof resetHistoryCommandSchema>;
export type ApplySettingsCommand = z.infer<typeof applySettingsCommandSchema>;
export type ApplyRulesCommand = z.infer<typeof applyRulesCommandSchema>;
export type SetApiKeyCommand = z.infer<typeof setApiKeyCommandSchema>;
export type AnswerApprovalCommand = z.infer<typeof answerApprovalCommandSchema>;
export type PauseApprovalTimerCommand = z.infer<typeof pauseApprovalTimerCommandSchema>;
export type ResumeApprovalTimerCommand = z.infer<typeof resumeApprovalTimerCommandSchema>;
export type TerminalInputCommand = z.infer<typeof terminalInputCommandSchema>;
export type TerminalListCommand = z.infer<typeof terminalListCommandSchema>;
export type TerminalReadCommand = z.infer<typeof terminalReadCommandSchema>;
export type TerminalResizeCommand = z.infer<typeof terminalResizeCommandSchema>;
export type SetWorkingFolderCommand = z.infer<typeof setWorkingFolderCommandSchema>;
export type CreateRuleCommand = z.infer<typeof createRuleCommandSchema>;
export type EditRuleCommand = z.infer<typeof editRuleCommandSchema>;
export type DeleteRuleCommand = z.infer<typeof deleteRuleCommandSchema>;
export type ListRulesCommand = z.infer<typeof listRulesCommandSchema>;
