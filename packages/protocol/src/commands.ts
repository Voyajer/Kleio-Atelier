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
  setApiKeyCommandSchema,
  answerApprovalCommandSchema,
  pauseApprovalTimerCommandSchema,
  resumeApprovalTimerCommandSchema,
  terminalInputCommandSchema,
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
export type SetApiKeyCommand = z.infer<typeof setApiKeyCommandSchema>;
export type AnswerApprovalCommand = z.infer<typeof answerApprovalCommandSchema>;
export type PauseApprovalTimerCommand = z.infer<typeof pauseApprovalTimerCommandSchema>;
export type ResumeApprovalTimerCommand = z.infer<typeof resumeApprovalTimerCommandSchema>;
export type TerminalInputCommand = z.infer<typeof terminalInputCommandSchema>;
