import './zod-env.js';

import { z } from 'zod';

import { settingsLoadProblemSchema } from './connection.js';
import { agentIdSchema, chatIdSchema, messageIdSchema } from './ids.js';
import { roleSchema } from './messages.js';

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
});

/** A chunk of assistant reasoning, shown collapsed in the UI. */
export const reasoningDeltaEventSchema = eventBaseSchema.extend({
  type: z.literal('reasoning-delta'),
  messageId: messageIdSchema,
  text: z.string(),
});

/** Emitted once when a reply finishes, normally or because it was stopped. */
export const turnFinishedEventSchema = eventBaseSchema.extend({
  type: z.literal('turn-finished'),
  messageId: messageIdSchema,
  /** How the turn ended. `stopped` means the user pressed stop. */
  reason: z.enum(['done', 'stopped', 'error', 'step-limit']),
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

/** A completed assistant message, appended to history. */
export const messageCompletedEventSchema = eventBaseSchema.extend({
  type: z.literal('message-completed'),
  message: z.object({
    id: messageIdSchema,
    role: roleSchema,
    content: z.string(),
    reasoning: z.string().optional(),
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

export const coreEventSchema = z.discriminatedUnion('type', [
  textDeltaEventSchema,
  reasoningDeltaEventSchema,
  turnFinishedEventSchema,
  errorEventSchema,
  statusEventSchema,
  messageCompletedEventSchema,
  settingsLoadFailedEventSchema,
  approvalRequestedEventSchema,
  approvalExpiredEventSchema,
  approvalCancelledEventSchema,
]);

export type CoreEvent = z.infer<typeof coreEventSchema>;
export type TextDeltaEvent = z.infer<typeof textDeltaEventSchema>;
export type ReasoningDeltaEvent = z.infer<typeof reasoningDeltaEventSchema>;
export type TurnFinishedEvent = z.infer<typeof turnFinishedEventSchema>;
export type ErrorEvent = z.infer<typeof errorEventSchema>;
export type StatusEvent = z.infer<typeof statusEventSchema>;
export type MessageCompletedEvent = z.infer<typeof messageCompletedEventSchema>;
export type SettingsLoadFailedEvent = z.infer<typeof settingsLoadFailedEventSchema>;
export type ApprovalRequestedEvent = z.infer<typeof approvalRequestedEventSchema>;
export type ApprovalExpiredEvent = z.infer<typeof approvalExpiredEventSchema>;
export type ApprovalCancelledEvent = z.infer<typeof approvalCancelledEventSchema>;
