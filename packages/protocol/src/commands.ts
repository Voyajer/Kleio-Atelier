import './zod-env.js';

import { z } from 'zod';

import {
  connectionConfigSchema,
  persistedConfigSchema,
  settingsLoadProblemSchema,
} from './connection.js';
import { agentIdSchema, chatIdSchema, messageIdSchema } from './ids.js';
import { attachmentRefSchema, chatMessageSchema, contextPinSchema } from './messages.js';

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
  /**
   * The message text. Relaxed from `min(1)` for stage 3c item 2: an
   * image-only send carries no text. The core refuses an EMPTY text when
   * there are no attachments either (`runChat`), so nothing blank can ever
   * be stored or sent.
   */
  text: z.string(),
  /**
   * Stage 3c item 2: attachment references the main process already stored.
   * Absent (or empty) on a text-only message — the exact shape today.
   */
  attachments: z.array(attachmentRefSchema).optional(),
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
 * Stage 3a item 5 (decision 034): one chat, as the chats panel sees it.
 *
 * A flat entry — the panel builds the hierarchy itself from `parentId`
 * (DESIGN.md §11 / STAGE-3.md item 5: "hierarchical by parent_id … it renders
 * and tests nested chats"). `section` says where the chat lives: the active
 * list, the archived section or the trash. `running` / `waiting` / `unread`
 * are the three badges (DESIGN.md §11); the core computes them at list time
 * and again in the `chats-changed` event.
 *
 * Lives here (not rpc.ts) because the result schemas in rpc.ts import this
 * module — importing back would be a cycle (the ruleSchema precedent).
 */
/**
 * Stage 3e item 1: the per-chat state. Every field TIGHTENS what the agent
 * may do; none grants anything beyond the user's rules and the character's
 * own permissions (STAGE-3.md part 3e intro). `attendance` is `present` or
 * `away`; the three booleans are independent toggles (read-only and careful
 * can both be on). `memoryOff` is stored now and takes effect when memory
 * arrives in stage 4 — no toggle in the UI yet.
 */
export const chatStateSchema = z.object({
  /** Whether the user is present in the chat (away queues approvals). */
  attendance: z.enum(['present', 'away']),
  /** True when the chat refuses every mutating tool call. */
  readOnly: z.boolean(),
  /** True when every tool call asks for approval. */
  careful: z.boolean(),
  /** True when the chat keeps no memory (stage 4; stored now, no toggle yet). */
  memoryOff: z.boolean(),
});

export type ChatStateWire = z.infer<typeof chatStateSchema>;

export const chatInfoSchema = z.object({
  /** The chat's id (the `chatId` every command carries). */
  id: z.string().min(1),
  /** The parent chat's id, or undefined for a top-level chat. */
  parentId: z.string().min(1).optional(),
  /** The chat's title (empty until item 6's title flow fills it). */
  title: z.string(),
  /** Whether the title was typed by the user (never overwritten — item 6). */
  titleSource: z.enum(['auto', 'user']),
  /** Where the chat lives. The panel renders one section per value. */
  section: z.enum(['active', 'archived', 'trash']),
  /** True while the chat is pinned (pinned first in its section). */
  pinned: z.boolean(),
  /** True while a turn is running in this chat (badge). */
  running: z.boolean(),
  /** True while an approval waits for the user in this chat (badge). */
  waiting: z.boolean(),
  /** Unread assistant replies since the chat was last opened (badge). */
  unread: z.number().int().nonnegative(),
  /** The last stored message time (ms), or undefined when the chat is empty. */
  lastMessageAt: z.number().int().nonnegative().optional(),
  /** When the chat row was created (ms). */
  createdAt: z.number().int().nonnegative(),
  /** When the chat row was last updated (ms). */
  updatedAt: z.number().int().nonnegative(),
  /** Stage 3e item 1: the chat's state (attendance, read-only, careful, memory-off). */
  state: chatStateSchema,
  /**
   * Stage 3e item 7: true while the chat is TEMPORARY (in-memory only, never
   * in the database). The panel and header show a clear "Temporary" label.
   * A promoted chat ("Keep this chat") is no longer temporary. Absent means
   * a normal, stored chat.
   */
  temporary: z.boolean().optional(),
});

export type ChatInfoWire = z.infer<typeof chatInfoSchema>;

/**
 * Stage 3a item 5: list every chat the core knows. The result carries the
 * flat list (see `chatListResultSchema` in rpc.ts); the panel groups by
 * `parentId`. `section` filters to one section, absent means all.
 */
export const listChatsCommandSchema = commandBaseSchema.extend({
  type: z.literal('list-chats'),
  /** Filter to one section (active / archived / trash); absent lists all. */
  section: z.enum(['active', 'archived', 'trash']).optional(),
});

/**
 * Stage 3a item 5: create a chat. LAZY BY DESIGN (STAGE-3.md item 5: "a new
 * chat is created lazily (no empty chats saved)"): this does NOT write a row.
 * It allocates an id and returns it; the `chats` row appears on the first
 * stored write (the DB history's `ensureChat`, stage 3a item 2). A chat the
 * user creates but never sends anything in therefore costs nothing and shows
 * up nowhere until it has content. `title` is an optional starting title
 * (item 6's typed-title path); `parentId` nests the chat under an existing one.
 */
export const createChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('create-chat'),
  /**
   * The NEW chat's id (UUIDv7, allocated by the caller and echoed back by the
   * core). Distinct from the base `chatId` (the chat the command belongs to)
   * so the two ids never collide: creating a chat from within a chat is the
   * normal case. The core writes NO row (lazy creation) — it validates the id
   * and returns it.
   */
  newChatId: z.string().min(1),
  /** Nest the new chat under this chat (hierarchical panel). */
  parentId: z.string().min(1).optional(),
  /** An optional starting title. */
  title: z.string().min(1).optional(),
  /**
   * Stage 3e item 7: create a TEMPORARY chat. A temporary chat never touches
   * the database: its history is an in-memory store behind the same store
   * interface, its attachments go to a temp folder wiped when the chat closes
   * or Kleio exits, and it is excluded from search, backups, titles, the
   * recent list and the approvals audit (in memory only). `memory_off` is
   * implied. Rules created from it are saved normally (they belong to the
   * user). It disappears when closed (with a confirmation) and on restart or
   * crash by design; "Keep this chat" promotes it into the database.
   */
  temporary: z.boolean().optional(),
});

/**
 * Stage 3e item 7: promote a temporary chat into the database ("Keep this
 * chat"). The base `chatId` IS the temporary chat. The command copies its
 * history into the database as a normal chat (then it is no longer
 * temporary) and returns the stored chat id. A chat that is not temporary is
 * refused (bad-request), so the promotion is never a silent no-op.
 */
export const keepChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('keep-chat'),
});

/**
 * Stage 3a item 5: open a chat. The result is the full `get-state` shape
 * (history, running, config, state, incomplete, recovery, workingFolder) for
 * the chat being opened — opening a chat IS loading it. The base `chatId` IS
 * the chat to open (the protocol's one id per command). Also records the chat
 * as the LAST OPEN CHAT (persisted in `app_meta`, decision 034) so the next
 * start reopens it, and clears the chat's unread badge (item 5: the user is
 * now looking at it).
 */
export const openChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('open-chat'),
});

/**
 * Stage 3a item 5: rename a chat. The base `chatId` IS the chat to rename.
 * A non-empty title sets `title_source` to `'user'` (a typed title is never
 * overwritten — item 6, DESIGN.md §11). An empty title is refused
 * (invalid-command), not stored.
 */
export const renameChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('rename-chat'),
  /** The new title. Must be non-empty after trimming. */
  title: z.string().min(1),
});

/**
 * Stage 3a item 5: pin / unpin a chat. The base `chatId` IS the chat. Pinned
 * chats come first in their section (STAGE-3.md item 5).
 */
export const pinChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('pin-chat'),
  /** True pins, false unpins. */
  pinned: z.boolean(),
});

/**
 * Stage 3a item 5: archive / unarchive a chat. The base `chatId` IS the
 * chat. Archiving moves it out of the active list into the archived section
 * (a chat is restorable while archived; the purge is item 8's). Unarchiving
 * brings it back.
 */
export const archiveChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('archive-chat'),
  /** True archives, false unarchives. */
  archived: z.boolean(),
});

/**
 * Stage 3a item 5: trash / restore a chat. The base `chatId` IS the chat.
 * Trashing is RESTORABLE (the chat and its messages stay in the database;
 * the 30-day purge is item 8). Restoring brings the chat back from the trash
 * section.
 */
export const trashChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('trash-chat'),
  /** True trashes, false restores. */
  trashed: z.boolean(),
});

/**
 * Stage 3a item 5: delete a chat FOREVER. The base `chatId` IS the chat.
 * This is the only destructive chat command: the chat row goes, and with it
 * (FK cascade) its messages and its approval rows. There is no undo — the UI
 * confirms first (the stage's own safety rule: never delete without a
 * verified backup; item 8 adds the daily backup that makes "forever"
 * survivable in practice).
 */
export const deleteChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('delete-chat'),
});

/**
 * Stage 4 follow-up item 6: empty the WHOLE trash — every chat with a
 * trashed_at, regardless of age. The base `chatId` is the chat the command
 * was SENT from (the trash section); the command itself names no chat: the
 * core deletes exactly the trashed rows and never a non-trashed one. There
 * is no undo — the UI confirms first, with the count (the same safety rule
 * as delete-chat).
 */
export const emptyTrashCommandSchema = commandBaseSchema.extend({
  type: z.literal('empty-trash'),
});

/**
 * Stage 3e item 1: set the chat's state (attendance, read-only, careful,
 * memory-off). The base `chatId` IS the chat. The state only ever TIGHTENS:
 * the values are validated like every command (an unknown attendance value or
 * a non-boolean is an invalid-command, never stored). The result carries the
 * state as stored, so the caller can show it without a second read.
 */
export const setChatStateCommandSchema = commandBaseSchema.extend({
  type: z.literal('set-chat-state'),
  /** The state to store (all four fields; the caller sends the whole state). */
  state: chatStateSchema,
});

/**
 * Stage 3e item 1: read the chat's state. The base `chatId` IS the chat. The
 * result carries the stored state; a chat with no row reads as the default
 * (nothing on).
 */
export const getChatStateCommandSchema = commandBaseSchema.extend({
  type: z.literal('get-chat-state'),
});

/**
 * Stage 3a item 6: regenerate the title ON DEMAND (DESIGN.md §11: "regenerate
 * on demand"). The base `chatId` IS the chat. A typed title (`title_source =
 * 'user'`) is never overwritten — the command refuses with a readable message
 * instead. Otherwise the title flow runs again: the utility model (or the
 * chat's own model when none is set) answers with a short title or NONE, and
 * NONE after three tries leaves the start of the first message standing.
 */
export const regenerateTitleCommandSchema = commandBaseSchema.extend({
  type: z.literal('regenerate-title'),
});

/**
 * Stage 3a item 7: search the stored history. The query runs over the FTS5
 * index (chat titles + message text parts; tool output excluded by default,
 * reasoning never). The result carries the hits (see `searchResultSchema` in
 * rpc.ts): chat id + message id to jump to, and a snippet to show.
 *
 * The toggles are the stage's own: `includeToolOutput` adds tool output back
 * (off by default), `includeArchived` widens the search to archived and
 * trashed chats (off by default — the active list is what the user means).
 */
export const searchCommandSchema = commandBaseSchema.extend({
  type: z.literal('search'),
  /** The search text. Empty means "nothing to search for" (no hits). */
  query: z.string(),
  /** Include tool output in the message search (default: off). */
  includeToolOutput: z.boolean().optional(),
  /** Include archived and trashed chats (default: off). */
  includeArchived: z.boolean().optional(),
  /** How many hits at most (the core caps it; default 50). */
  limit: z.number().int().positive().max(200).optional(),
});

/**
 * One search hit (stage 3a item 7): where to jump and what to show. `kind`
 * says whether the hit is a chat title or a message; `messageId` is present
 * only for a message hit (the jump target for "jump to the message").
 */
export const searchHitSchema = z.object({
  /** The chat the hit lives in (the jump target). */
  chatId: z.string().min(1),
  /** The message row id, for a message hit; absent for a title hit. */
  messageId: z.string().min(1).optional(),
  /** The chat's title at hit time. */
  chatTitle: z.string(),
  /** The snippet: the matched text with the query wrapped in markers. */
  snippet: z.string(),
  /** Where the hit came from: the chat title, or a message. */
  kind: z.enum(['title', 'message']),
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
 * Stage 3e item 5: one request the away queue holds for a chat — a call that
 * would ask for approval while the user was away. The user returns, the queue
 * shows ("N waiting while you were away") with the exact action, the segments
 * and the Always/Never dialog. There is deliberately NO approve button: the
 * request is dead (the turn is gone) — approving resumes nothing. The user
 * dismisses the entry or creates an Always rule from it and tells the agent
 * to try again (a fresh request).
 */
export const queuedApprovalSchema = z.object({
  /** The queued request's id (the stored approvals row id). */
  requestId: z.string().min(1),
  /** The tool that asked. */
  tool: z.string().min(1),
  /** Short human-readable description of what the tool wanted to do. */
  summary: z.string(),
  /** The literal text that would have run. Shown first, prominently. */
  exactAction: z.string(),
  /** The agent's claim, labelled as such in the UI. Never read by rules. */
  justification: z.string().optional(),
  /** The tool call's id, when the queued call had one. */
  callId: z.string().optional(),
  /** When the request was queued (epoch ms). */
  queuedAt: z.number().int().nonnegative(),
  /** The rule suggestion for an Always/Never dialog (stage 2d shape). */
  ruleSuggestion: z
    .object({
      tool: z.string().min(1),
      words: z.array(z.string().min(1)).min(1),
    })
    .optional(),
  /** The command split into segments (stage 2g shape), when the tool offered one. */
  segments: z
    .array(
      z.object({
        text: z.string(),
        words: z.array(z.string().min(1)).optional(),
        defaultRulePrefixLength: z.number().int().min(1).optional(),
        coveringRule: z
          .object({
            id: z.string().min(1),
            words: z.array(z.string().min(1)).min(1),
          })
          .optional(),
        isBroadPrefix: z.boolean(),
        unparseableReason: z
          .enum([
            'command-substitution',
            'writing-redirect',
            'unsupported-operator',
            'assignment-prefix',
            'empty',
            'wrapper-argument-unparseable',
          ])
          .optional(),
      }),
    )
    .optional(),
});

export type QueuedApproval = z.infer<typeof queuedApprovalSchema>;

/**
 * Stage 3e item 5: list the chat's away queue. The answer is the full list —
 * an empty one is the honest "nothing is waiting".
 */
export const listQueuedApprovalsCommandSchema = commandBaseSchema.extend({
  type: z.literal('list-queued-approvals'),
});

/**
 * Stage 3e item 5: dismiss one queued request. The row goes; the queue list
 * shrinks. An unknown id is a returned error result, never a crash (same rule
 * as `answer-approval`). There is NO approve path: a queued request resumes
 * nothing — the user creates a rule and asks the agent to try again instead.
 */
export const dismissQueuedApprovalCommandSchema = commandBaseSchema.extend({
  type: z.literal('dismiss-queued-approval'),
  /** The `requestId` of the queued request to drop. */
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

/**
 * Decision 043 (fix pass item 1): ADDRESSING IS BY THE STORED ROW ID.
 *
 * Every message operation below is addressed by `messageId`, which carries the
 * STORED database row id (`messages.id`, a UUIDv7) — the durable identity the
 * UI learns from `get-state`/`open-chat` and from every live event that
 * introduces a message. Position addressing (decision 039's `ROW_NUMBER()`
 * over `ORDER BY seq`) is REMOVED, not merely supplemented: three
 * position-counting schemes disagreed over which rows to count, so an
 * operation could resolve to the WRONG row and delete destroyed more than
 * asked.
 *
 * An id that does not resolve to a row IN THIS CHAT is an error: the command
 * fails with a readable message, the transaction rolls back, NO rows change,
 * and the UI does not mutate its optimistic state.
 *
 * A message with no row yet (optimistic/echoed local) has no id to send, so it
 * is not addressable — the UI disables the operation rather than inventing one.
 */

/**
 * Stage 3b item 6: Edit a user message in place.
 * The core replaces the message content and any subsequent messages are discarded.
 */
export const editMessageCommandSchema = commandBaseSchema.extend({
  type: z.literal('edit-message'),
  /**
   * Decision 043: the STORED row id (`messages.id`) of the message to edit —
   * never a position. Unknown id: the command fails and nothing changes.
   */
  messageId: z.string().min(1),
  /** The new content for the message. */
  content: z.string().min(1, 'Message content must not be empty'),
});

/**
 * Decision 044 (Part A item A1): Delete ONE message.
 *
 * The core removes the addressed message and NOTHING ELSE — every message
 * before and after it stays. Two expansions keep the transcript consistent:
 * when the message is part of a tool step, the whole step goes (no call or
 * result is orphaned); when it is a swipe candidate, all of its candidates
 * go. Deleting does not undo anything on the computer.
 *
 * (`delete-message` used to remove the message and everything after it; that
 * behaviour moved to `delete-from-here` below.)
 */
export const deleteMessageCommandSchema = commandBaseSchema.extend({
  type: z.literal('delete-message'),
  /**
   * Decision 043: the STORED row id (`messages.id`) of the message to delete —
   * never a position. Unknown id: the command fails and nothing changes.
   */
  messageId: z.string().min(1),
});

/**
 * Decision 044 (Part A item A2): "Delete from here" — a SEPARATE action with
 * its own confirmation. Removes the addressed message AND every message after
 * it (what `delete-message` did before decision 044), expanded forward over
 * tool groups so no call or result is orphaned. Edit and regenerate keep
 * their current behaviour.
 */
export const deleteFromHereCommandSchema = commandBaseSchema.extend({
  type: z.literal('delete-from-here'),
  /**
   * Decision 043: the STORED row id (`messages.id`) to delete from — never a
   * position. Unknown id: the command fails and nothing changes.
   */
  messageId: z.string().min(1),
});

/**
 * Stage 3b item 6: Regenerate from a specific message.
 * Discards all messages after the specified message and regenerates the assistant response.
 */
export const regenerateFromCommandSchema = commandBaseSchema.extend({
  type: z.literal('regenerate-from'),
  /**
   * Decision 043: the STORED row id (`messages.id`) to regenerate from — never
   * a position. All messages after this are discarded. Unknown id: the command
   * fails and nothing changes.
   */
  messageId: z.string().min(1),
});

/**
 * Stage 3b item 7: Branch from a specific message.
 * Creates a new chat with the messages up to and including the specified message.
 */
export const branchFromCommandSchema = commandBaseSchema.extend({
  type: z.literal('branch-from'),
  /**
   * Decision 043: the STORED row id (`messages.id`) to branch from — never a
   * position. Messages up to and including this are copied. Unknown id: the
   * command fails and nothing changes.
   */
  messageId: z.string().min(1),
  /** The new chat id to create. */
  newChatId: z.string().min(1),
});

/**
 * Stage 3b item 8: Export chat history.
 * Exports the chat history in a specified format (markdown or JSON).
 */
export const exportChatCommandSchema = commandBaseSchema.extend({
  type: z.literal('export-chat'),
  /** The format to export: 'markdown' or 'json'. */
  format: z.enum(['markdown', 'json']),
  /** Optional: export only messages up to this message id. */
  upToMessageId: z.string().min(1).optional(),
});

/**
 * Stage 3b fix pass (decision 042): swipe candidates for assistant replies.
 *
 * A swipe is a set of sibling assistant replies for the same user turn. Only
 * the LATEST reply of a turn that ran NO tools can be swiped; a reply whose
 * turn ran tool calls keeps the existing "regenerate from here" flow. The
 * model sees only the ACTIVE candidate; when the user sends the next message
 * the other candidates are discarded.
 *
 * Addressing is BY ROW ID (decision 043): `messageId` carries the STORED
 * `messages.id` of the reply, the same durable identity the
 * edit/delete/regenerate/branch commands use. The positional field is gone.
 */

/**
 * One candidate of a swipe group, as the UI shows it. `id` is the candidate's
 * STORED row id (`messages.id`) — decision 043 makes it the address the UI
 * sends back for `swipe-switch`; `isActive` marks the one the model sees;
 * `content` is the candidate's text.
 */
export const swipeCandidateSchema = z.object({
  id: z.string().min(1),
  isActive: z.boolean(),
  content: z.string(),
});

export type SwipeCandidate = z.infer<typeof swipeCandidateSchema>;

/**
 * Regenerate the latest assistant reply as a NEW swipe candidate. The existing
 * reply becomes candidate 1 of the group (is_active = 0); the new reply is
 * inserted active (is_active = 1). The model is re-run for the same user
 * message. Refused when the addressed message is not the last assistant reply
 * of a no-tools turn (a tool turn keeps the regenerate-from flow).
 */
export const swipeRegenerateCommandSchema = commandBaseSchema.extend({
  type: z.literal('swipe-regenerate'),
  /**
   * Decision 043: the STORED row id (`messages.id`) of the assistant reply to
   * swipe — never a position. Unknown id: the command fails and nothing changes.
   */
  messageId: z.string().min(1),
});

/**
 * Switch the active candidate of a swipe group. `groupId` is the group the
 * candidates belong to (from `swipe-state`); `targetId` is the candidate's row
 * id (the core's own id — this command DOES carry row ids, because the group
 * is addressed by them and the UI learns them from `swipe-state`).
 */
export const swipeSwitchCommandSchema = commandBaseSchema.extend({
  type: z.literal('swipe-switch'),
  /** The swipe group to switch within. */
  groupId: z.string().min(1),
  /** The candidate row id to make active. */
  targetId: z.string().min(1),
});

/**
 * The stored history's swipe groups, as the UI renders them. A group exists
 * only after a swipe was created (regenerate on a no-tools reply); the
 * `swipeGroups` field on `get-state` / `open-chat` carries the ones that
 * exist. An empty list is the honest "nothing swiped yet".
 *
 * Decision 043: a group is matched to a rendered reply by the ACTIVE
 * candidate's row id (`activeId`), NOT by a position. The old `position`
 * field is REMOVED — it was the third competing count (decision 043) and the
 * UI can always find the reply by id.
 */
export const swipeGroupSchema = z.object({
  /** The group's id (the first candidate's parent_id). */
  groupId: z.string().min(1),
  /** The candidates, oldest first (seq order). */
  candidates: z.array(swipeCandidateSchema),
  /** The row id of the active candidate — the reply the UI renders. */
  activeId: z.string().min(1),
});

export type SwipeGroup = z.infer<typeof swipeGroupSchema>;

/**
 * Stage 3b fix pass (item 3): set the per-message "render as markdown / show
 * raw" preference, persisted in the database (the `markdown_toggle` column,
 * migration v5). The preference survives a profile reset, appears in the
 * backup, and rides the stored history like every other per-message field.
 *
 * Addressing is BY ROW ID (decision 043): `messageId` carries the STORED
 * `messages.id` of the message, the same durable identity the
 * edit/delete/regenerate/branch/swipe commands use. The positional field is
 * gone; an unknown id fails and changes nothing.
 */
export const setMarkdownToggleCommandSchema = commandBaseSchema.extend({
  type: z.literal('set-markdown-toggle'),
  /**
   * Decision 043: the STORED row id (`messages.id`) of the message whose
   * toggle to set — never a position. Unknown id: the command fails and
   * nothing changes.
   */
  messageId: z.string().min(1),
  /** true = show raw text, false = render as markdown. */
  showRaw: z.boolean(),
});

export type SetMarkdownToggleCommand = z.infer<typeof setMarkdownToggleCommandSchema>;

/**
 * Stage 4a item 5: the Memory page commands. The core is the single holder of
 * the memories (the `memories` table, migration 9); the UI lists, searches,
 * edits, deletes, marks core and promotes to global through these commands.
 * The wire shapes (`memorySchema`, `memorySearchOptionsSchema`) live in
 * `./memory.ts` and are imported by rpc.ts for the result envelopes.
 */
export const listMemoriesCommandSchema = commandBaseSchema.extend({
  type: z.literal('list-memories'),
});

export const searchMemoriesCommandSchema = commandBaseSchema.extend({
  type: z.literal('search-memories'),
  /** The search text. FTS5 MATCH over the memories index. */
  query: z.string().min(1),
  /** Filter by scope, or omit for both. */
  scope: z.enum(['global', 'agent']).optional(),
  /** When scope is 'agent', filter to this agent id. */
  agent_id: z.string().min(1).optional(),
  /** Core memories only. */
  core_only: z.boolean().optional(),
  /** At most this many hits. */
  limit: z.number().int().min(1).max(50).optional(),
});

export const saveMemoryCommandSchema = commandBaseSchema.extend({
  type: z.literal('save-memory'),
  /** What is remembered. */
  content: z.string().min(1),
  /** The label. */
  subject: z.string().min(1),
  /** 'global' or 'agent' (default 'agent'). */
  scope: z.enum(['global', 'agent']).optional(),
  /** The agent id when scope is 'agent'. */
  agent_id: z.string().min(1).optional(),
  /** True to mark the memory core. */
  core: z.boolean().optional(),
});

export const editMemoryCommandSchema = commandBaseSchema.extend({
  type: z.literal('edit-memory'),
  /** The memory id. */
  id: z.string().min(1),
  /** New content, or omit to leave unchanged. */
  content: z.string().optional(),
  /** New subject, or omit to leave unchanged. */
  subject: z.string().optional(),
  /** New scope, or omit to leave unchanged. */
  scope: z.enum(['global', 'agent']).optional(),
  /** New agent id (null clears it), or omit to leave unchanged. */
  agent_id: z.string().min(1).nullable().optional(),
  /** New core flag, or omit to leave unchanged. */
  core: z.boolean().optional(),
});

export const deleteMemoryCommandSchema = commandBaseSchema.extend({
  type: z.literal('delete-memory'),
  /** The memory id. */
  id: z.string().min(1),
});

export const makeMemoryGlobalCommandSchema = commandBaseSchema.extend({
  type: z.literal('make-memory-global'),
  /** The memory id. */
  id: z.string().min(1),
});

export type ListMemoriesCommand = z.infer<typeof listMemoriesCommandSchema>;
export type SearchMemoriesCommand = z.infer<typeof searchMemoriesCommandSchema>;
export type SaveMemoryCommand = z.infer<typeof saveMemoryCommandSchema>;
export type EditMemoryCommand = z.infer<typeof editMemoryCommandSchema>;
export type DeleteMemoryCommand = z.infer<typeof deleteMemoryCommandSchema>;
export type MakeMemoryGlobalCommand = z.infer<typeof makeMemoryGlobalCommandSchema>;

/**
 * Stage 4b item 5: replace the chat's context pins in one write. The context
 * panel pins and un-pins items; every change is the WHOLE new list (a pin
 * toggle re-sends the list with the entry added or removed), so the core is
 * the single holder of the pins and the UI is the display. An empty list
 * clears the column (the honest "no pins" state).
 */
export const setContextPinsCommandSchema = commandBaseSchema.extend({
  type: z.literal('set-context-pins'),
  /** The pins after this change — the whole list, not a delta. */
  pins: z.array(contextPinSchema),
});

/**
 * Stage 4b fix pass item 4: ask the core for the breakdown of what the NEXT
 * model request will REALLY contain. The core computes it with the SAME code
 * that builds the request (the system layers, the core facts, the summary,
 * the messages, the tool results, the attachments and the total), so the
 * context panel can never drift from the wire. No payload: the chat is the
 * one in the command base.
 */
export const getContextBreakdownCommandSchema = commandBaseSchema.extend({
  type: z.literal('get-context-breakdown'),
});

/**
 * Stage 4b fix pass item 4: remove ONE message from what the NEXT request
 * carries WITHOUT deleting it from the history (the context panel's
 * "remove from context"). The removal is a MARK, not a delete: the message
 * stays in the chat and the history, and a tool call is removed TOGETHER
 * with its result (never orphaned). The command is undoable — the panel
 * offers an Undo that re-rides the message.
 */
export const removeFromContextCommandSchema = commandBaseSchema.extend({
  type: z.literal('remove-from-context'),
  /** The stored row id of the message to remove from the context. */
  messageId: messageIdSchema,
  /**
   * Undo the removal: the message rides the next request again. Absent (or
   * false) means "remove"; true means "put it back".
   */
  undo: z.boolean().optional(),
});

export const commandSchema = z.discriminatedUnion('type', [
  sendMessageCommandSchema,
  listChatsCommandSchema,
  createChatCommandSchema,
  keepChatCommandSchema,
  openChatCommandSchema,
  renameChatCommandSchema,
  regenerateTitleCommandSchema,
  searchCommandSchema,
  pinChatCommandSchema,
  archiveChatCommandSchema,
  trashChatCommandSchema,
  deleteChatCommandSchema,
  emptyTrashCommandSchema,
  setChatStateCommandSchema,
  getChatStateCommandSchema,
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
  // Stage 3e item 5: the away queue (list + dismiss).
  listQueuedApprovalsCommandSchema,
  dismissQueuedApprovalCommandSchema,
  terminalInputCommandSchema,
  terminalListCommandSchema,
  terminalReadCommandSchema,
  terminalResizeCommandSchema,
  setWorkingFolderCommandSchema,
  createRuleCommandSchema,
  editRuleCommandSchema,
  deleteRuleCommandSchema,
  listRulesCommandSchema,
  // Stage 4a item 5: the Memory page commands.
  listMemoriesCommandSchema,
  searchMemoriesCommandSchema,
  saveMemoryCommandSchema,
  editMemoryCommandSchema,
  deleteMemoryCommandSchema,
  makeMemoryGlobalCommandSchema,
  editMessageCommandSchema,
  deleteMessageCommandSchema,
  deleteFromHereCommandSchema,
  regenerateFromCommandSchema,
  branchFromCommandSchema,
  exportChatCommandSchema,
  swipeRegenerateCommandSchema,
  swipeSwitchCommandSchema,
  setMarkdownToggleCommandSchema,
  // Stage 4b item 5: the context panel's pins.
  setContextPinsCommandSchema,
  // Stage 4b fix pass item 4: the core-computed next-request breakdown.
  getContextBreakdownCommandSchema,
  // Stage 4b fix pass item 4: remove one message from the context (undoable).
  removeFromContextCommandSchema,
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
export type ListQueuedApprovalsCommand = z.infer<typeof listQueuedApprovalsCommandSchema>;
export type DismissQueuedApprovalCommand = z.infer<typeof dismissQueuedApprovalCommandSchema>;
export type TerminalInputCommand = z.infer<typeof terminalInputCommandSchema>;
export type TerminalListCommand = z.infer<typeof terminalListCommandSchema>;
export type TerminalReadCommand = z.infer<typeof terminalReadCommandSchema>;
export type TerminalResizeCommand = z.infer<typeof terminalResizeCommandSchema>;
export type SetWorkingFolderCommand = z.infer<typeof setWorkingFolderCommandSchema>;
export type CreateRuleCommand = z.infer<typeof createRuleCommandSchema>;
export type EditRuleCommand = z.infer<typeof editRuleCommandSchema>;
export type DeleteRuleCommand = z.infer<typeof deleteRuleCommandSchema>;
export type ListRulesCommand = z.infer<typeof listRulesCommandSchema>;
export type EditMessageCommand = z.infer<typeof editMessageCommandSchema>;
export type DeleteMessageCommand = z.infer<typeof deleteMessageCommandSchema>;
export type DeleteFromHereCommand = z.infer<typeof deleteFromHereCommandSchema>;
export type RegenerateFromCommand = z.infer<typeof regenerateFromCommandSchema>;
export type BranchFromCommand = z.infer<typeof branchFromCommandSchema>;
export type ExportChatCommand = z.infer<typeof exportChatCommandSchema>;
export type SwipeRegenerateCommand = z.infer<typeof swipeRegenerateCommandSchema>;
export type SwipeSwitchCommand = z.infer<typeof swipeSwitchCommandSchema>;
export type SetContextPinsCommand = z.infer<typeof setContextPinsCommandSchema>;
export type GetContextBreakdownCommand = z.infer<typeof getContextBreakdownCommandSchema>;
export type RemoveFromContextCommand = z.infer<typeof removeFromContextCommandSchema>;
export type ChatInfo = z.infer<typeof chatInfoSchema>;
export type ListChatsCommand = z.infer<typeof listChatsCommandSchema>;
export type CreateChatCommand = z.infer<typeof createChatCommandSchema>;
export type OpenChatCommand = z.infer<typeof openChatCommandSchema>;
export type RenameChatCommand = z.infer<typeof renameChatCommandSchema>;
export type RegenerateTitleCommand = z.infer<typeof regenerateTitleCommandSchema>;
export type SearchCommand = z.infer<typeof searchCommandSchema>;
export type SearchHit = z.infer<typeof searchHitSchema>;
export type PinChatCommand = z.infer<typeof pinChatCommandSchema>;
export type ArchiveChatCommand = z.infer<typeof archiveChatCommandSchema>;
export type TrashChatCommand = z.infer<typeof trashChatCommandSchema>;
export type DeleteChatCommand = z.infer<typeof deleteChatCommandSchema>;
export type EmptyTrashCommand = z.infer<typeof emptyTrashCommandSchema>;
export type SetChatStateCommand = z.infer<typeof setChatStateCommandSchema>;
export type GetChatStateCommand = z.infer<typeof getChatStateCommandSchema>;
export type KeepChatCommand = z.infer<typeof keepChatCommandSchema>;
