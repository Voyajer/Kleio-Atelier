import './zod-env.js';

import { z } from 'zod';

import { chatInfoSchema, queuedApprovalSchema, type ChatInfo } from './commands.js';
import { connectionStateSchema, settingsLoadProblemSchema } from './connection.js';
import { agentIdSchema, chatIdSchema, messageIdSchema } from './ids.js';
import { attachmentRefSchema, roleSchema } from './messages.js';

/**
 * Events emitted by the core. Plain data only, so they can cross an IPC boundary
 * or a WebSocket without transformation. Every event carries `agentId`
 * (DESIGN.md section 5).
 */
export const eventBaseSchema = z.object({
  agentId: agentIdSchema,
  chatId: chatIdSchema,
  /** Monotonic per-chat sequence number, used to drop duplicates and reorder. */
  seq: z.number().int().nonnegative(),
});

/** A chunk of assistant text. */
export const textDeltaEventSchema = eventBaseSchema.extend({
  type: z.literal('text-delta'),
  messageId: messageIdSchema,
  text: z.string(),
  /**
   * Item 2 (fix pass): the model STEP this chunk belongs to. A turn streams
   * every step's text under the turn's ONE message id, so without the step
   * the UI cannot tell text written BEFORE a tool call from text written
   * AFTER it. OPTIONAL: an event from an older core carries no step and the
   * UI keeps its previous placement — absent stays absent, never a guess.
   */
  step: z.number().optional(),
});

/** A chunk of assistant reasoning, shown collapsed in the UI. */
export const reasoningDeltaEventSchema = eventBaseSchema.extend({
  type: z.literal('reasoning-delta'),
  messageId: messageIdSchema,
  text: z.string(),
  /** Item 2 (fix pass): the model step this chunk belongs to, like text-delta. */
  step: z.number().optional(),
});

/** Emitted once when a reply finishes, normally or because it was stopped. */
export const turnFinishedEventSchema = eventBaseSchema.extend({
  type: z.literal('turn-finished'),
  messageId: messageIdSchema,
  /** How the turn ended. `stopped` means the user pressed stop. */
  reason: z.enum([
    'done',
    'stopped',
    'error',
    'step-limit',
    'invalid-arguments-brake',
    'tool-loop',
    'loop-detected',
  ]),
  /**
   * Stage 2e item 3: a short visible explanation when the turn ended for a
   * reason the user must understand (the invalid-arguments brake). Absent for
   * every ordinary ending. Plain text, rendered like a status notice.
   */
  notice: z.string().optional(),
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative().optional(),
      outputTokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

/** Machine-readable error codes the UI can special-case. */
export const errorCodeSchema = z.enum([
  'server-unreachable',
  'server-slow',
  'model-loading',
  'model-not-found',
  'unauthorized',
  'bad-request',
  'aborted',
  'unknown',
]);

export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** A problem the user must see: server down, model loading, bad request. */
export const errorEventSchema = eventBaseSchema.extend({
  type: z.literal('error'),
  /** Stable machine-readable code, so the UI can special-case it. */
  code: errorCodeSchema,
  message: z.string(),
  /** True when the core will retry or the user can simply try again. */
  retryable: z.boolean(),
});

/**
 * Status change worth showing: connecting, streaming, idle.
 *
 * Note (stage 1.5 item 4): the "unreachable vs still processing" distinction is
 * carried by the ERROR code (`server-slow` vs `server-unreachable`) and the
 * event message, not by a new status value — the status enum describes the turn
 * lifecycle, and a timeout is a failure of the current turn, not a new phase.
 */
export const statusEventSchema = eventBaseSchema.extend({
  type: z.literal('status'),
  status: z.enum(['connecting', 'streaming', 'idle', 'stopped']),
  detail: z.string().optional(),
});

/**
 * A completed assistant message, appended to history.
 *
 * Stage 2g item 11: `step` is the model step this message belongs to (0-based,
 * one assistant message per step). It is a DISPLAY field — the UI uses it to
 * group a step's reasoning/text/tool lines together — and it never changes what
 * is stored or sent back to the model. Absent on events from older cores.
 *
 * Decision 043 (fix pass item 1): `rowId` is the STORED database row id
 * (`messages.id`) of the message this event introduces. Every live event that
 * carries a message carries the row id with it, so a message that arrives
 * mid-session is addressable (edit / delete / regenerate / branch / swipe /
 * markdown toggle) the moment it appears, without a reload. ABSENT when the
 * message has no row yet — an optimistic or echoed local message — which is
 * exactly how the UI knows the message is not yet addressable and must
 * disable those operations rather than invent a position.
 */
export const messageCompletedEventSchema = eventBaseSchema.extend({
  type: z.literal('message-completed'),
  message: z.object({
    id: messageIdSchema,
    role: roleSchema,
    content: z.string(),
    reasoning: z.string().optional(),
    step: z.number().int().min(0).optional(),
    /**
     * Decision 043: the stored row id (`messages.id`) of this message, so the
     * UI can address it immediately. Absent when the message has no row yet.
     */
    rowId: z.string().min(1).optional(),
    /**
     * Stage 3c item 2: the attachment references this message carries (a user
     * message sent with images). OPTIONAL and additive — absent on a
     * text-only message, the exact shape today. The UI renders the inline
     * thumbnail from it; the core strips it before a model request (the real
     * `image_url` parts are built at request time, stage 3c item 4).
     */
    attachments: z.array(attachmentRefSchema).optional(),
    /**
     * Fix item 5: this message is a COMPACTION note — the human-facing record
     * of a summary. The UI renders it as ONE collapsed line ("Summarised the
     * earlier conversation") with the summary expandable, instead of a full
     * note bubble. OPTIONAL and additive: absent on every other message.
     */
    compaction: z.boolean().optional(),
  }),
});

/**
 * Emitted once at startup when the persisted settings file could not be read
 * (missing, corrupt or failing validation). The core keeps running on the
 * defaults; this is how the user learns the saved settings were ignored.
 * Delivered as an event rather than a field on a command result so the
 * command-result union keeps its most-specific-first ordering untouched.
 */
export const settingsLoadFailedEventSchema = eventBaseSchema.extend({
  type: z.literal('settings-load-failed'),
  problem: settingsLoadProblemSchema,
});

/**
 * Stage 2d item 2: emitted once at startup when the persisted rules file
 * could not be read (missing is silent; corrupt or failing validation emits
 * this). The core starts with no rules — every command asks, as designed —
 * and this is how the user learns the saved rules were ignored. Delivered as
 * an event for the same reason as the settings load problem: the command
 * result union keeps its most-specific-first ordering untouched.
 */
export const rulesLoadFailedEventSchema = eventBaseSchema.extend({
  type: z.literal('rules-load-failed'),
  problem: settingsLoadProblemSchema,
});

/**
 * Stage 2a: the core asks the user to approve a tool action (STAGE-2.md item 4).
 *
 * `exactAction` is the literal text that will run if approved; the UI shows it
 * first and prominently. `justification` is the agent's claim, shown below and
 * clearly labelled as a claim — permission rules never read it. `expiresAt` is
 * an epoch-milliseconds deadline or null for "no expiry" (the requesting agent
 * may set longer, shorter or indefinite; the floor 30 s is the core's rule,
 * enforced when the request is registered, not here).
 */
export const approvalRequestedEventSchema = eventBaseSchema.extend({
  type: z.literal('approval-requested'),
  /** Opaque id the `answer-approval` command refers to. Unique per request. */
  requestId: z.string().min(1),
  /** The tool asking for approval, e.g. `'echo'`. */
  tool: z.string().min(1),
  /** Short human-readable description of what the tool wants to do. */
  summary: z.string(),
  /** The literal text that will run if approved. Shown first, prominently. */
  exactAction: z.string(),
  /** The agent's claim, labelled as such in the UI. Never read by rules. */
  justification: z.string().optional(),
  /**
   * Stage 2g item 3: the call id of the tool call this approval belongs to.
   * The loop emits `tool-call-started` BEFORE it runs the call, so when the
   * registry registers the approval request the started event is already on
   * its way; the UI matches the request to the started event by this id and
   * renders the approval card INLINE at the tool line's transcript position
   * (and the "N approvals waiting" pill scrolls to the first such card).
   * Absent means the approval is not tied to a tool call (the dev scenario,
   * or a sender that predates the field) and the card falls back to the
   * banner area above the composer. Pure display data: it never decides
   * anything.
   */
  callId: z.string().optional(),
  /** Expiry as epoch milliseconds, or null when the request never expires. */
  expiresAt: z.number().nullable(),
  /**
   * Stage 2a gap fix: whether the core has paused this request's countdown.
   * The core owns pause/resume and RE-EMITS this event when the state changes,
   * so the UI can render the pause state without driving any timer itself.
   * Absent (or false) means running; the field is optional so an existing
   * sender that does not set it keeps its meaning.
   */
  timerPaused: z.boolean().optional(),
  /**
   * Stage 2a defect 2: whether the user has DEFERRED this request since it was
   * registered. `defer` neither approves nor denies — the core keeps the request
   * PENDING (DESIGN.md §7: "Expiry defers, never denies", and the defer path in
   * `answer()` does the same) — so the banner must stay and stay re-answerable.
   *
   * The flag exists because the core RE-EMITS this event when the deferral
   * happens, and a re-emit alone cannot tell a client "you deferred this": the
   * payload would be identical to the registration one. Without it the UI has
   * no way to say the deferral landed, which is what made a deferred approval
   * look exactly like one still being considered.
   *
   * Absent means false. It is a DISPLAY fact about a request the core still
   * holds; it never grants anything and never resolves a request.
   */
  deferred: z.boolean().optional(),
  /**
   * Stage 2d item 2 (DESIGN.md §7): the rule the UI offers when the user
   * clicks "Always" on this request — the tool's suggestion (the first
   * command's words, never the raw text). The UI shows it in an editable
   * field BEFORE saving; absent means no rule is offered (an unparseable
   * command, or an action rules do not cover). It never decides anything.
   *
   * DEPRECATED in stage 2g item 4: replaced by `segments`. Kept for backwards
   * compatibility; new code should use `segments` instead.
   */
  ruleSuggestion: z
    .object({
      tool: z.string().min(1),
      words: z.array(z.string().min(1)).min(1),
    })
    .optional(),
  /**
   * Stage 2g item 4: the command split into segments with the real parser.
   * Each segment is sent to the UI so the user can set Always/Never rules
   * per segment, not just for the whole command. This replaces `ruleSuggestion`
   * for terminal commands.
   *
   * Each segment carries:
   * - The segment's raw text (for display)
   * - The segment's words (for rule creation), or undefined if unparseable
   * - The default rule prefix length (how many words from the start)
   * - The covering rule (id + words) if a stored rule already covers this segment
   * - Whether the segment's first word is a broad prefix (sudo, bash, python, …)
   * - The unparseable reason if the segment cannot be parsed ($(), backticks, etc.)
   *
   * The UI shows one row per segment with a Skip/Always/Never selector, word
   * chips clickable to set the rule prefix, per-row broad warnings, and a live
   * line "This whole command will run without asking next time: yes/no" using
   * the SAME all-segments-covered logic as the parser.
   */
  segments: z
    .array(
      z.object({
        /** The segment's raw text, trimmed. Shown in the dialog. */
        text: z.string(),
        /** The segment's words, whitespace-split and quote-stripped. Undefined if unparseable. */
        words: z.array(z.string().min(1)).optional(),
        /** The default rule prefix length: how many words from the start. Undefined if unparseable. */
        defaultRulePrefixLength: z.number().int().min(1).optional(),
        /** The covering rule (id + words) if a stored rule already covers this segment. */
        coveringRule: z
          .object({
            id: z.string().min(1),
            words: z.array(z.string().min(1)).min(1),
          })
          .optional(),
        /** Whether the segment's first word is a broad prefix (sudo, bash, python, …). */
        isBroadPrefix: z.boolean(),
        /** The unparseable reason if the segment cannot be parsed. */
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

/**
 * Stage 2a defect 1 fix: a pending approval request was CANCELLED by an
 * emergency stop, so the core resolved it as a deny marked
 * `cancelled: emergency stop` and no longer holds it.
 *
 * This exists because `cancelAll()` used to emit NOTHING: the core behaved
 * correctly (the waiting caller resolved as denied) but the UI had no way to
 * learn the request was gone, so the banner lingered on screen — a zombie that
 * a later scenario rendered next to the new request, and whose Approve button
 * answered "already resolved". `approval-expired` cannot cover this case: it
 * means "the core DEFERRED it", which is the opposite of what an emergency
 * stop does (an emergency stop cancels; it never defers, and a deferral never
 * cancels).
 *
 * The event is emitted on the SAME channel as every other state change, so no
 * client can hold a banner across an emergency stop: the request leaves the
 * core's pending list at the same instant this fires, and a client that drops
 * the banner on it stays consistent with the core by construction, not by
 * luck. Like every approval event it carries no `seq` of its own — the chat's
 * sink stamps that downstream.
 */
export const approvalCancelledEventSchema = eventBaseSchema.extend({
  type: z.literal('approval-cancelled'),
  /** The `requestId` of the request the emergency stop cancelled. */
  requestId: z.string().min(1),
  /** The tool that was asking for approval. */
  tool: z.string().min(1),
  /** Short human-readable description of what the tool wanted to do. */
  summary: z.string(),
  /** The literal text that would have run, kept for the record. */
  exactAction: z.string(),
  /** The agent's claim, labelled as such in the UI. Never read by rules. */
  justification: z.string().optional(),
});

/**
 * Stage 2a gap fix: a pending approval request's deadline passed, and the CORE
 * deferred it (STAGE-2.md item 6; DESIGN.md §7: expiry defers, never denies).
 *
 * The core owns the deadline and the timer, so this event is how the deferral
 * becomes visible to clients — the same way every other state change travels.
 * It is emitted WITHOUT any renderer being alive: a window may be hidden,
 * unfocused or closed and the core still defers on its own schedule. The
 * waiting tool path resolves with a `defer` decision; nothing is ever denied.
 *
 * The request leaves the pending list when this fires, so a client that drops
 * the banner on `approval-expired` stays consistent with the core.
 */
export const approvalExpiredEventSchema = eventBaseSchema.extend({
  type: z.literal('approval-expired'),
  /** The `requestId` of the request that was pending when it expired. */
  requestId: z.string().min(1),
  /** The tool that asked for approval, so the banner can say what was held. */
  tool: z.string().min(1),
  /** Short human-readable description of what the tool wanted to do. */
  summary: z.string(),
  /** The literal text that would have run, kept for the record. */
  exactAction: z.string(),
  /** The agent's claim, labelled as such in the UI. Never read by rules. */
  justification: z.string().optional(),
});

/**
 * Stage 3e item 5: a request was QUEUED because the user is away — the call
 * that would ask for approval did not wait: it returned "Not run: needs
 * approval and the user is away; queued." and the request is stored for the
 * chat's queue. The UI shows the queue ("N waiting while you were away") and
 * can dismiss an entry or create an Always rule from it. There is deliberately
 * no approve path: the request is dead (the turn is gone) and approving
 * resumes nothing.
 *
 * Like every approval event it carries no `seq` of its own — the chat's sink
 * stamps that downstream.
 */
export const approvalQueuedEventSchema = eventBaseSchema.extend({
  type: z.literal('approval-queued'),
  /** The stored request's id (the queue's entry id). */
  requestId: z.string().min(1),
  /** The tool that would have asked for approval. */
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
  /** The rule suggestion for the Always/Never dialog (stage 2d shape). */
  ruleSuggestion: z
    .object({
      tool: z.string().min(1),
      words: z.array(z.string().min(1)).min(1),
    })
    .optional(),
  /** The command split into segments (stage 2g shape), when the tool offered one. */
  segments: queuedApprovalSchema.shape.segments,
});

/**
 * Stage 2b item 5: a tool call the model asked for, starting now.
 *
 * The loop emits this BEFORE it runs the call, so the UI can show the call
 * as pending/running while it happens. Carries the call's own id (the
 * server's, so a client can match the finished event to it), the tool name,
 * and a SHORT SUMMARY of the input — a key-value digest, not the full
 * arguments. The full arguments text travels on both events for the
 * expandable detail, where the UI keeps the untrusted-data framing honest:
 * tool input and output are rendered as plain text only, never as HTML.
 */
export const toolCallStartedEventSchema = eventBaseSchema.extend({
  type: z.literal('tool-call-started'),
  /** The server's call id. Empty when the server sent none. */
  callId: z.string(),
  /** The tool name the model asked for. */
  tool: z.string().min(1),
  /** One-line digest of the key input (e.g. `text="hi"`). May be empty. */
  summary: z.string(),
  /** The raw arguments text the model sent. Display only, plain text. */
  arguments: z.string(),
  /**
   * Item 2 (fix pass): the model STEP this call belongs to. A turn runs the
   * model in steps; every step's text deltas ride the turn's ONE message id,
   * so the UI cannot tell "text before a call" from "text after it" without
   * the step. The tool line carries this so the transcript can place it
   * against the step's bubble instead of the message list length.
   *
   * OPTIONAL on purpose: an event from an older core carries no step, and the
   * UI then falls back to its previous placement — absent stays absent, never
   * a guess.
   */
  step: z.number().optional(),
});

/**
 * Stage 2b item 5: how one tool call ended.
 *
 * `status` is the `ToolCallResult` status the registry reported
 * (`ok | error | invalid-arguments | not-run | denied | deferred | stopped`);
 * the UI derives `pending`/`running` from the started event before this one
 * arrives. The finished event carries the FULL input and output text for the
 * expandable detail. The output is untrusted data: the UI renders it as
 * plain text only, never as HTML, consistent with message rendering.
 */
export const toolCallFinishedEventSchema = eventBaseSchema.extend({
  type: z.literal('tool-call-finished'),
  /** The same call id the started event carried. */
  callId: z.string(),
  /** The tool name that was asked for (even when no tool was found). */
  tool: z.string().min(1),
  /** How the call ended. Mirrors the registry's ToolCallResult status. */
  status: z.enum(['ok', 'error', 'invalid-arguments', 'not-run', 'denied', 'deferred', 'stopped']),
  /** The raw arguments text the model sent (full input, for the detail). */
  arguments: z.string(),
  /** The text that went back to the model (full output, for the detail). */
  output: z.string(),
  /**
   * Stage 2d fix item 4: the result's NOTE when it carries one — the user's
   * approval note, or a rule-covered run's visible "ran under rule X" line.
   * The note is what makes the "ran under rule" claim observable in the chat
   * (stage 2d scenario c): before this field the note only reached the
   * HISTORY (the marked user-role message), never the UI, so the chat showed
   * nothing for a covered run. Plain text, rendered like everything else.
   */
  note: z.string().optional(),
});

/**
 * Stage 2c item 1: one COALESCED batch of raw terminal output for a terminal
 * tab (decision 013).
 *
 * Why this is a NORMAL protocol event and not an Electron-only side channel:
 * a WebSocket client must be able to use the terminal stream later (a phone
 * watching a terminal), so it travels the same channel every other event
 * travels. The cost of that choice is discipline: the stream is coalesced by
 * the core (time ~30 ms AND size, one batch capped) so a chatty shell cannot
 * drown the chat events, and it is NEVER on the path of a chat event or the
 * emergency stop — those are emitted first, independently.
 *
 * `cursor` is the terminal's own byte-sequence number at the END of this
 * batch: every byte in `chunk` sits in `(cursor - chunk.length, cursor]`.
 * The core keeps a BOUNDED RING BUFFER per terminal, so a tab that opens
 * later can ask for its missing bytes with `terminal-read` and catch up from
 * the cursor it last saw. When the ring dropped bytes the client cannot
 * replay, `truncated` is true and the cursor jumps — the UI must re-render
 * from scratch instead of pretending it has everything.
 *
 * Raw bytes are the TAB's view (DESIGN.md addendum: keep colours in the tab).
 * The model never sees this stream: what the model gets is the stripped text
 * the terminal tool returns. Typed INPUT is a separate command
 * (`terminal-input`), never an event: a password typed in the tab during a
 * sudo prompt must never be logged, put in an event or stored in history
 * (decision 013; the sentinel test arrives with item 3, but the shape is
 * built so it holds — the input command carries text, the events never do).
 */
export const terminalOutputEventSchema = eventBaseSchema.extend({
  type: z.literal('terminal-output'),
  /** The terminal this batch belongs to. */
  terminalId: z.string().min(1),
  /** Byte-sequence number at the END of this batch (see the comment above). */
  cursor: z.number().int().nonnegative(),
  /** The raw coalesced chunk. Empty never travels: the core emits batches only. */
  chunk: z.string().min(1),
  /** True when the ring buffer dropped bytes before this batch — re-render from scratch. */
  truncated: z.boolean(),
});

/**
 * Stage 2c item 4 (decision 016): a terminal was opened for this chat.
 *
 * The tab strip discovers terminals through EVENTS, not by polling: the core
 * emits this the moment a terminal exists (the terminal tool's `open` action,
 * or any future creator), so every client sees new tabs appear without asking.
 * A client that joins LATE still gets the full picture by listing (the
 * `terminal-list` command) — the event is for live discovery, the list is for
 * catch-up. Both paths are pinned by tests.
 *
 * `cwd` is shown as the tab's title context; `cursor` is the ring's byte
 * count at creation (0 for a fresh terminal). It carries no typed input and
 * no output — those travel on their own channels (decision 013).
 */
export const terminalCreatedEventSchema = eventBaseSchema.extend({
  type: z.literal('terminal-created'),
  /** The new terminal's id (the manager's `TerminalInfo.id`). */
  terminalId: z.string().min(1),
  /** The working folder the terminal was opened in. */
  cwd: z.string().min(1),
  /** The ring's byte count at creation. 0 for a fresh terminal. */
  cursor: z.number().int().nonnegative(),
});

/**
 * Stage 2c item 4 (decision 016): a terminal was closed (killed, or its shell
 * exited and the manager dropped it). The tab strip removes the tab on this
 * event; a client that missed it reconciles through `terminal-list`.
 *
 * Like `approval-cancelled`, the request for a closed terminal leaves the
 * core's live set at the same instant this fires, so a client that drops the
 * tab on it stays consistent with the core by construction.
 */
export const terminalClosedEventSchema = eventBaseSchema.extend({
  type: z.literal('terminal-closed'),
  /** The closed terminal's id. */
  terminalId: z.string().min(1),
});

/**
 * Stage 2c item 9 (bug D fix): the sudo password-prompt state of a terminal
 * changed. The manager sets `sudoPromptPending`/`inputLocked` the instant the
 * prompt detector fires on a chunk and clears them when the OSC 133 end marker
 * releases both — the tab strip must show the 🔒 marker while the prompt waits
 * and hide it when the prompt ends. Before this event the flag existed in the
 * core and in `terminal-list` only, so a live tab could NEVER show the lock:
 * the store had no path to refresh the flag mid-run.
 *
 * Like the lifecycle events, this travels the chat's ONE sink (decision 016:
 * live discovery through events, catch-up through commands) and carries NO
 * typed input and NO output text — only the terminal id and the two flags
 * (decision 013 keeps bytes on their own channels).
 */
export const terminalSudoPromptEventSchema = eventBaseSchema.extend({
  type: z.literal('terminal-sudo-prompt'),
  /** The terminal whose prompt state changed. */
  terminalId: z.string().min(1),
  /** True while a sudo password prompt is pending. */
  pending: z.boolean(),
  /** True while agent input is blocked (input lock). */
  inputLocked: z.boolean(),
});

/**
 * Stage 2c item 6 (decision 018): the chat's WORKING FOLDER changed — the
 * folder new terminals start in and file tools resolve relative paths
 * against.
 *
 * Emitted through the chat's ONE sink on every SUCCESSFUL `set-working-folder`
 * (the command validates the path first: exists + is a directory; a refusal
 * emits nothing and changes nothing). It is an event rather than a field on a
 * chat-state event because there is no chat-state event today and the folder
 * changes asynchronously — the user sets it at any time — so the change
 * travels the same channel every other state change travels (decision 016's
 * pattern: live discovery through events, catch-up through commands).
 *
 * The folder is CORE-MEMORY per chat in 2c; persistence is deferred to stage
 * 3 (decision 018(g): the DB is stage 3 and the global settings.json is not
 * per-chat). The event carries no typed input and no output (decision 013).
 */
export const workingFolderChangedEventSchema = eventBaseSchema.extend({
  type: z.literal('working-folder-changed'),
  /** The chat's new working folder (absolute; validated at set time). */
  workingFolder: z.string().min(1),
});

/**
 * Stage 3a item 5 (decision 034): the chat LIST changed — a chat was created
 * (lazily, on its first stored write), renamed, pinned, archived, unarchived,
 * trashed, restored, deleted forever, or a chat's badges (running / waiting /
 * unread) or last-activity time changed.
 *
 * It carries the FULL flat list after the change, not a diff: the panel is
 * small and one authoritative list is simpler and race-free (a diff would need
 * per-item reconciliation). The base `chatId` is the chat the change is ABOUT
 * (the event is emitted on that chat's sink, so its `seq` counter stays the
 * one owner — event-seq.ts); for a list-wide change (a new chat's first write)
 * the base is the new chat itself. The UI re-reads nothing: it swaps in the
 * list it is handed.
 */
export const chatsChangedEventSchema = eventBaseSchema.extend({
  type: z.literal('chats-changed'),
  /** The full chat list after the change (the panel groups by parentId). */
  chats: z.array(chatInfoSchema),
  /** The chat the list change is about (may be absent for a pure metadata change). */
  changedChatId: z.string().min(1).optional(),
  /** What changed, so the UI can react (a badge flash, a section move). */
  reason: z.enum([
    'created',
    'renamed',
    'pinned',
    'archived',
    'unarchived',
    'trashed',
    'restored',
    'deleted',
    'badges',
    'activity',
    'opened',
    // Stage 3e item 1: the chat's state (attendance / read-only / careful /
    // memory-off) changed. The event carries the full list, so the header chip
    // updates from it without a second read.
    'state',
  ]),
});

/**
 * Stage 4 follow-up item 3: the CONNECTION STATE changed without a command
 * result carrying it — the background probe of the saved config (at startup and
 * after a model change) finished, or a chat's probe was superseded. The core
 * publishes this on the chat's sink so the open window learns the model's
 * abilities (vision / audio detection, reachability) WITHOUT the UI having to
 * poll or re-open settings.
 *
 * The payload is the full connection state (the same shape `get-connection` and
 * the settings result carry), so the store swaps it in wholesale — one
 * authoritative value, no diffing. A background probe that FAILED raises no
 * error event and no banner: an unreachable server must never break startup
 * (the item's rule), so the state's own `error` field is the only trace.
 */
export const connectionChangedEventSchema = eventBaseSchema.extend({
  type: z.literal('connection-changed'),
  state: connectionStateSchema,
});

export const coreEventSchema = z.discriminatedUnion('type', [
  textDeltaEventSchema,
  reasoningDeltaEventSchema,
  turnFinishedEventSchema,
  errorEventSchema,
  statusEventSchema,
  messageCompletedEventSchema,
  settingsLoadFailedEventSchema,
  rulesLoadFailedEventSchema,
  approvalRequestedEventSchema,
  approvalExpiredEventSchema,
  approvalCancelledEventSchema,
  // Stage 3e item 5: the away queue.
  approvalQueuedEventSchema,
  toolCallStartedEventSchema,
  toolCallFinishedEventSchema,
  terminalOutputEventSchema,
  terminalCreatedEventSchema,
  terminalClosedEventSchema,
  terminalSudoPromptEventSchema,
  workingFolderChangedEventSchema,
  chatsChangedEventSchema,
  connectionChangedEventSchema,
]);

export type CoreEvent = z.infer<typeof coreEventSchema>;
export type TextDeltaEvent = z.infer<typeof textDeltaEventSchema>;
export type ReasoningDeltaEvent = z.infer<typeof reasoningDeltaEventSchema>;
export type TurnFinishedEvent = z.infer<typeof turnFinishedEventSchema>;
export type ErrorEvent = z.infer<typeof errorEventSchema>;
export type StatusEvent = z.infer<typeof statusEventSchema>;
export type MessageCompletedEvent = z.infer<typeof messageCompletedEventSchema>;
export type SettingsLoadFailedEvent = z.infer<typeof settingsLoadFailedEventSchema>;
export type RulesLoadFailedEvent = z.infer<typeof rulesLoadFailedEventSchema>;
export type ApprovalRequestedEvent = z.infer<typeof approvalRequestedEventSchema>;
export type ApprovalExpiredEvent = z.infer<typeof approvalExpiredEventSchema>;
export type ApprovalCancelledEvent = z.infer<typeof approvalCancelledEventSchema>;
export type ApprovalQueuedEvent = z.infer<typeof approvalQueuedEventSchema>;
export type ToolCallStartedEvent = z.infer<typeof toolCallStartedEventSchema>;
export type ToolCallFinishedEvent = z.infer<typeof toolCallFinishedEventSchema>;
export type TerminalOutputEvent = z.infer<typeof terminalOutputEventSchema>;
export type TerminalCreatedEvent = z.infer<typeof terminalCreatedEventSchema>;
export type TerminalClosedEvent = z.infer<typeof terminalClosedEventSchema>;
export type TerminalSudoPromptEvent = z.infer<typeof terminalSudoPromptEventSchema>;
export type WorkingFolderChangedEvent = z.infer<typeof workingFolderChangedEventSchema>;
export type ChatsChangedEvent = z.infer<typeof chatsChangedEventSchema>;
export type ConnectionChangedEvent = z.infer<typeof connectionChangedEventSchema>;
export type ChatInfoEvent = ChatInfo;
