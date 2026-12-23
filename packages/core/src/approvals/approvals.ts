import type {
  ApprovalCancelledEvent,
  ApprovalExpiredEvent,
  ApprovalRequestedEvent,
} from '@kleio/protocol';

import type { DistributiveOmit } from '../agent/event-seq.js';
import type { ApprovalSegment } from '../tools/tools.js';

/**
 * Stage 2a gap fix: pending approval requests, held IN MEMORY (STAGE-2.md item 6),
 * with the CORE owning the deadline.
 *
 * Nothing is persisted yet — the database is stage 3 — so this module owns the
 * whole lifecycle of a request: registration, exactly-once resolution, the
 * expiry deadline, pause/resume of the countdown, expiry behaviour, and
 * cancellation.
 *
 * The invariants, stated the way stage 2 asks for them:
 *
 * - A decision resolves a request EXACTLY ONCE. The first `answer()` for a
 *   pending id resolves it; every later answer for the same id is an error,
 *   never a second resolution and never a crash.
 * - An answer for an unknown id is an error result, not an exception.
 * - The agent can never approve its own request: resolution requires a decider
 *   id that differs from the requesting agent's id, and the check happens in
 *   `answer()` where the ids are both visible.
 * - **The core owns the deadline.** `expiresAt` is computed and held here; the
 *   module owns the actual timer, the pause state and the resume arithmetic.
 *   The UI never drives timer state and never defers a request on expiry —
 *   that is this module's job, on its own schedule, independent of whether any
 *   renderer is alive (a window may be hidden, unfocused or closed).
 * - **Expiry defers, never denies** (DESIGN.md §7). When a finite deadline
 *   passes, the request is deferred by the core itself and an
 *   `approval-expired` event makes it visible to clients. The waiting caller
 *   resolves with `defer` (the agent continues with unrelated work), but the
 *   request STAYS in the pending list, marked deferred, so a client that still
 *   shows its banner can dismiss it: the core drops the request on dismiss
 *   (stage 2b fix 3, decision 009). A deferred request whose caller already
 *   resolved is a record to be dismissed, not a permission still to be given.
 * - **Cancellation is announced too** (stage 2a defect 1). `cancelAll()`
 *   resolves every waiting caller as denied AND emits one `approval-cancelled`
 *   event per request, so no client can keep a banner on screen for a request
 *   the core no longer holds. Without it the emergency stop left a zombie
 *   banner: the core was correct and the UI simply never heard.
 * - **Indefinite requests never expire.** `expiresAt: null` means no deadline,
 *   no timer is armed, and such a request is never treated as expired.
 */

/**
 * Opaque handle for a scheduled timer. `@kleio/core` compiles against
 * `"lib": ["ES2023"]` with no DOM, so `setTimeout`/`clearTimeout` are not part
 * of its type environment; the host (the agent service, running in Node) supplies
 * them via `ApprovalsOptions`, and tests inject fake timers the same way.
 */
export type TimerHandle = unknown;

/**
 * Stage 2b item 4: an approval event's own fields, with the two identity
 * fields the chat's sink stamps (`chatId` and `seq`) removed. The per-request
 * `agentId` is KEPT, because a request can belong to a different agent than the
 * service's default and the UI attributes the banner from it — the sink stamps
 * `chatId` and `seq` only. This is why the registry still builds a near-full
 * event rather than a bare payload: only the numbering moves out of it.
 */
export type ApprovalEventPayload = DistributiveOmit<
  ApprovalRequestedEvent | ApprovalExpiredEvent | ApprovalCancelledEvent,
  'chatId' | 'seq'
>;

/** A pending request, as registered by the module. */
export interface PendingApproval {
  requestId: string;
  agentId: string;
  chatId: string;
  tool: string;
  summary: string;
  exactAction: string;
  justification?: string;
  /**
   * Stage 2g item 3: the call id of the tool call this approval belongs to,
   * carried from `tools.run` (which knows the call id) onto the request and
   * emitted with it, so the UI can render the approval card INLINE at the
   * tool line's transcript position. Absent means the approval is not tied to
   * a tool call (the dev scenario, or a sender that predates the field) and
   * the card falls back to the banner area above the composer. Pure display
   * data: it never decides anything.
   */
  callId?: string;
  /**
   * Stage 2d item 2 (DESIGN.md §7): the rule the UI offers when the user
   * clicks "Always" on this request — the tool's suggestion, carried from
   * `tools.run` through the request. `undefined` means no rule is offered
   * (an unparseable command, or an action rules do not cover) and the UI
   * shows no "Always" button. The UI edits the words BEFORE saving; nothing
   * here decides anything.
   */
  ruleSuggestion?: { tool: string; words: string[] };
  /**
   * Stage 2g item 1 (DESIGN.md §7): the command split into segments with the
   * real parser, carried from the tool's `segments` seam onto the request and
   * emitted with it, so the UI can offer a per-segment Skip/Always/Never
   * dialog. Pure display data — it never decides anything, and the rules the
   * dialog saves travel through the rule commands. `undefined` means no
   * segment dialog (an unparseable line, or an action rules do not cover) and
   * the UI falls back to the single `ruleSuggestion` row when present.
   */
  segments?: ApprovalSegment[];
  /**
   * Epoch-ms deadline, or null for "no expiry". An ABSOLUTE instant: pausing
   * the countdown moves this value forward (see `pauseTimer`), resuming moves
   * it back to the remaining budget captured at pause.
   */
  expiresAt: number | null;
  /** Whether the countdown is currently paused. */
  timerPaused: boolean;
  /**
   * Stage 2a defect 2: whether the user has deferred this request since it was
   * registered. A deferral leaves the request PENDING (DESIGN.md §7), so this is
   * a fact about a request the core still holds — it never resolves anything and
   * grants nothing. It is what lets a client say "you deferred this, it is still
   * waiting" instead of showing a banner indistinguishable from one still being
   * considered.
   */
  deferred: boolean;
}

/** What the user (or emergency stop) decided about a request. */
export interface ApprovalDecision {
  requestId: string;
  /**
   * `dismiss` (stage 2b fix 3) is not a permission decision: the request was
   * already deferred, so dismissing drops it and resolves the caller with a
   * "not run" outcome rather than approving or denying anything.
   */
  decision: 'approve' | 'deny' | 'defer' | 'dismiss';
  /** Response note delivered with the decision. Rules never read it. */
  note?: string;
}

/** Everything an `answer()` call resolved to, for the caller to deliver. */
export interface Resolution {
  request: PendingApproval;
  decision: ApprovalDecision;
}

/** Outcome of an `answer()` call: success, or why it was refused. */
export type AnswerOutcome =
  | { ok: true; resolution: Resolution }
  | { ok: false; reason: 'unknown' | 'already-resolved' | 'not-allowed'; message: string };

/** Outcome of a `cancelAll()` call: whether anything was cancelled, and what. */
export interface CancelOutcome {
  /** True when at least one pending request was cancelled. */
  cancelled: boolean;
  /** The requests that were cancelled, in registration order. */
  requests: PendingApproval[];
}

export interface ApprovalsOptions {
  /**
   * Where an approval event goes, stamped through the chat's ONE `seq` sink
   * (stage 2b item 4). The registry builds the event's own fields — including
   * the PER-REQUEST `agentId`, which the UI reads to attribute the banner —
   * but never numbers it: the host hands each event to the chat's sink, which
   * stamps `agentId`, `chatId` and `seq` and validates it against the protocol.
   *
   * Before this the registry built a full event with a hardcoded `seq: 0` and
   * the service passed it straight to the raw `emit`, so approval events
   * bypassed the per-chat counter and did not interleave with turn events in
   * true emission order. The first argument is the chat the event belongs to,
   * so the host can pick the right sink even though one registry serves every
   * chat.
   */
  emit: (chatId: string, event: ApprovalEventPayload) => void;
  /** Chat identity used when emitting the request event. */
  agentId: string;
  /**
   * Suggested expiry in milliseconds when the caller does not set one. The
   * core-owned default is ONE HOUR (stage 2g item 10; DESIGN.md section 7 said
   * 5 minutes, reversed here). Values below the floor are raised to it; `null`
   * means the request never expires (the requesting agent may set indefinite;
   * the floor still applies to a finite duration).
   */
  defaultTimeoutMs?: number;
  /** Floor for a finite timeout (DESIGN.md section 7: suggested 30 s). */
  minTimeoutMs?: number;
  /**
   * The deadline a request gets when the CALLER sets none, in milliseconds
   * (stage 2a gap 4). Read at REGISTRATION time, so a setting changed after
   * the registry was built takes effect on the next request without rebuilding
   * anything. Omitted means `defaultTimeoutMs`, the core's own one-hour
   * default (stage 2g item 10).
   *
   * This is the only way a preference reaches the deadline. It never answers a
   * request: expiry still defers, and nothing here can approve anything.
   */
  deadlineMs?: () => number;
  /** Clock for expiry stamps. Injected in tests; defaults to Date.now. */
  now?: () => number;
  /**
   * Arm the expiry timer: call `callback` after `delayMs`. REQUIRED — the core
   * cannot assume a timer global (its tsconfig has no DOM lib), so the host
   * supplies the real one and tests supply fake timers.
   */
  scheduleTimer: (delayMs: number, callback: () => void) => TimerHandle;
  /** Disarm a timer previously armed by `scheduleTimer`. REQUIRED. */
  cancelTimer: (handle: TimerHandle) => void;
  /**
   * Stage 3a item 3 (decision 032): the audit hook. Called when a request is
   * registered (`kind: 'request'`) and when it reaches a final decision
   * (`kind: 'resolved'`, with the decision and the optional note). The
   * service uses it to persist the pending/decision state for crash recovery
   * (item 3) and the full audit record (item 4). OPTIONAL — a registry with
   * no hook behaves exactly as before; the in-memory tests are unaffected.
   *
   * The hook never decides anything: it is a record of what the registry
   * already did, and a throw inside it must not break the approval flow
   * (the service wraps it).
   */
  onAudit?: (event: ApprovalAuditEvent) => void;
}

/**
 * Stage 3a item 3 (decision 032): one audit event the registry reports
 * through `onAudit`. A `request` event carries the request as registered; a
 * `resolved` event carries the final decision (approve/deny/dismiss/defer)
 * and the user's note when they left one. `cancelAll` resolves every pending
 * request as a deny with the `cancelled: emergency stop` note, and that
 * resolution is reported here too — the audit record never misses a decision.
 */
export interface ApprovalAuditEvent {
  kind: 'request' | 'resolved';
  requestId: string;
  chatId: string;
  tool: string;
  summary: string;
  exactAction: string;
  justification?: string;
  /** The decider's id on a resolution. */
  decidedBy?: string;
  decision?: 'approve' | 'deny' | 'defer' | 'dismiss';
  note?: string;
}

export interface Approvals {
  /**
   * Register a request and emit its `approval-requested` event. The returned
   * object resolves when the request is answered, deferred away (including by
   * expiry), or cancelled — it never rejects. `expiresAt` (epoch ms) overrides
   * the default; `indefinite: true` registers a request with no expiry.
   */
  request(input: {
    /** Optional caller-supplied id. Generated (`approval-N`) when omitted. */
    requestId?: string;
    chatId: string;
    tool: string;
    summary: string;
    exactAction: string;
    justification?: string;
    /**
     * Stage 2g item 3: the call id of the tool call this approval belongs to,
     * so the UI can render the approval card INLINE at the tool line's
     * transcript position. Carried onto the request and emitted with it.
     */
    callId?: string;
    /**
     * Stage 2d item 2 (DESIGN.md §7): the rule the UI offers when the user
     * clicks "Always" on this request. Carried from the tool's suggestion
     * onto the request and emitted with it; absent means no "Always" button.
     */
    ruleSuggestion?: { tool: string; words: string[] };
    /**
     * Stage 2g item 1 (DESIGN.md §7): the command split into segments with the
     * real parser, carried from the tool's `segments` seam onto the request and
     * emitted with it, so the UI can offer a per-segment Skip/Always/Never
     * dialog. Pure display data — it never decides anything.
     */
    segments?: ApprovalSegment[];
    agentId?: string;
    expiresAt?: number | null;
    indefinite?: boolean;
  }): Promise<ApprovalDecision>;
  /**
   * Resolve a pending request. Returns an error outcome (never throws) when
   * the id is unknown, when it was already resolved, or when the decider is
   * the requesting agent itself — the agent can never approve its own request.
   * `defer` does NOT resolve: it leaves the request pending, per DESIGN.md
   * section 7 (expiry defers, never denies). `dismiss` (stage 2b fix 3) drops
   * an already-deferred request: it resolves the caller with a "not run"
   * outcome and forgets the request, so a late approval can never land.
   */
  answer(
    requestId: string,
    deciderId: string,
    decision: 'approve' | 'deny' | 'defer' | 'dismiss',
    note?: string,
  ): AnswerOutcome;
  /**
   * Pause the countdown for a pending request: the deadline is pushed forward
   * by the remaining budget, and the expiry timer is disarmed. A paused
   * request does NOT expire while paused — the deadline moved with the pause,
   * it did not stop. Returns an error outcome for an unknown or already-
   * resolved id, never a crash. Pausing an already-paused request, or one
   * with no expiry, changes nothing.
   */
  pauseTimer(requestId: string): TimerOutcome;
  /**
   * Resume a paused request: the deadline is set back to "remaining budget at
   * pause" from now, and a fresh expiry timer is armed for that budget.
   * Returns an error outcome for an unknown or already-resolved id, never a
   * crash. Resuming a request that is not paused, or one with no expiry,
   * changes nothing.
   */
  resumeTimer(requestId: string): TimerOutcome;
  /**
   * Cancel everything that is still pending (emergency stop: "marks pending
   * approvals cancelled"). Returns whether anything was cancelled and which
   * requests went with it. Waiting callers resolve with a `deny` decision
   * marked as a cancellation note. Every expiry timer is disarmed.
   */
  cancelAll(): CancelOutcome;
  /** Pending requests, oldest first. A copy; mutating it changes nothing. */
  pending(): PendingApproval[];
  /** Whether a request with this id is still pending. */
  isPending(requestId: string): boolean;
  /**
   * Shut the registry down: disarm every pending expiry timer. The core host
   * calls this when the service is torn down so nothing fires afterwards.
   */
  dispose(): void;
}

/**
 * Outcome of a `pauseTimer()` / `resumeTimer()` call: success, or why it was
 * refused. Mirrors `AnswerOutcome`'s error shape (unknown / already-resolved)
 * so a decision for a dead id is a returned result, never a crash and never
 * something thrown across the wire.
 */
export type TimerOutcome =
  { ok: true } | { ok: false; reason: 'unknown' | 'already-resolved'; message: string };

/**
 * Stage 2g item 10: the default deadline is ONE HOUR, and the floor stays at
 * 30 s. A five-minute default meant a legitimate approval (a slow user on a
 * phone, a long command review) expired into a silent deferral while the user
 * was still deciding; an hour is long enough to be deliberate without being
 * a stuck banner. The FLOOR is the safety-relevant half and does not move: a
 * finite timeout shorter than it is raised, never honoured as given.
 *
 * DESIGN.md section 7 said "Default 5 minutes"; that default is REVERSED here
 * (recorded in the stage 2g report). The value stays core-owned: it is the
 * fallback when the settings file carries no `approvalTimeoutSeconds`.
 */
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_MIN_TIMEOUT_MS = 30 * 1000;

/** Per-request bookkeeping the registry keeps alongside the visible request. */
interface PendingEntry {
  request: PendingApproval;
  resolve: (d: ApprovalDecision) => void;
  /** Armed expiry timer, while one is running (finite deadline, not paused). */
  timerHandle?: TimerHandle;
  /** Remaining budget captured at pause, so resume continues from it. */
  remainingWhenPaused?: number;
  /**
   * Stage 2b fix 3: whether the waiting caller has ALREADY been resolved —
   * only by expiry (`deferOnExpiry`), which resolves the caller with `defer`
   * and then keeps the request pending as a record. A caller-settled entry is
   * no longer a permission to be given: approve/deny/defer are refused on it
   * (the tool call already returned to the model), and only `dismiss` may act,
   * dropping the record. Never set for a user deferral, which leaves the caller
   * waiting and the request answerable.
   */
  callerSettled?: boolean;
}

/**
 * Create the in-memory approval registry with core-owned deadlines. One per
 * service instance. The module arms a real expiry timer per finite-deadline
 * request (through the injected `scheduleTimer`/`cancelTimer`, so tests use
 * fake timers) and DEFERS the request itself when the deadline passes — it
 * never denies, and it never needs a renderer to be alive.
 */
export function createApprovals(options: ApprovalsOptions): Approvals {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const minTimeoutMs = options.minTimeoutMs ?? DEFAULT_MIN_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const { scheduleTimer, cancelTimer } = options;
  /**
   * The deadline for a request whose caller set none (stage 2a gap 4). A thunk,
   * not a number, so the agent service can hand over the live setting and have
   * it read per request instead of frozen at construction.
   */
  const deadlineFor = options.deadlineMs ?? (() => defaultTimeoutMs);

  /** id -> pending entry. Insertion order is registration order. */
  const pending = new Map<string, PendingEntry>();
  /** Ids that were resolved once, kept so a second answer is "already" not "unknown". */
  const resolvedIds = new Set<string>();
  let nextId = 0;

  const emitRequest = (entry: PendingEntry): void => {
    const request = entry.request;
    // Stage 2b item 4: the event's own fields only. `chatId` and `seq` are NOT
    // set here — the host hands this to the chat's ONE sink, which stamps the
    // real per-chat `seq` (and validates it). The per-request `agentId` IS set,
    // because a request can belong to a different agent than the service default
    // and the UI attributes the banner from it.
    const event: ApprovalEventPayload = {
      type: 'approval-requested',
      agentId: request.agentId,
      requestId: request.requestId,
      tool: request.tool,
      summary: request.summary,
      exactAction: request.exactAction,
      ...(request.justification !== undefined ? { justification: request.justification } : {}),
      // Stage 2g item 3: the tool call's id rides the request so the UI can
      // anchor the approval card to the tool line inline. Absent stays absent.
      ...(request.callId !== undefined ? { callId: request.callId } : {}),
      expiresAt: request.expiresAt,
      // Stage 2a gap fix: convey the core-owned pause state so the UI can
      // render it. The core re-emits this event on pause/resume, so the UI
      // never has to drive timer state itself.
      timerPaused: request.timerPaused,
      // Stage 2a defect 2: whether the user deferred this request. The core
      // re-emits on a deferral too, and without this flag the re-emit would be
      // indistinguishable from the registration event.
      deferred: request.deferred,
      // Stage 2d item 2: the rule the UI offers for an "Always" button. The
      // tool's suggestion travels on the request; absent means no button.
      ...(request.ruleSuggestion !== undefined ? { ruleSuggestion: request.ruleSuggestion } : {}),
      // Stage 2g item 1: the per-segment split travels with the request, so the
      // UI can render one row per segment with a Skip/Always/Never selector.
      // Absent means no segment dialog (the single ruleSuggestion row, if any).
      ...(request.segments !== undefined ? { segments: request.segments } : {}),
    };
    options.emit(request.chatId, event);
  };

  /**
   * Announce a state change on a still-pending request (pause, resume, expiry)
   * by re-emitting its `approval-requested` event with the CURRENT deadline and
   * pause state. Clients already render a pending request from this event, so
   * re-emitting is the same channel every other state change travels on — no
   * new event type, and the UI's countdown is derived from what arrives.
   */
  const announce = (entry: PendingEntry): void => {
    emitRequest(entry);
  };

  /** Disarm the entry's expiry timer if one is armed. */
  const disarm = (entry: PendingEntry): void => {
    if (entry.timerHandle !== undefined) {
      cancelTimer(entry.timerHandle);
      entry.timerHandle = undefined;
    }
  };

  /**
   * Arm the expiry timer for a finite, unpaused deadline. The callback re-checks
   * the deadline against the clock when it fires, so a stale or shifted timer
   * can never defer a request whose deadline has since moved (pause pushed it,
   * resume pulled it back).
   */
  const armExpiry = (entry: PendingEntry): void => {
    disarm(entry);
    const expiresAt = entry.request.expiresAt;
    if (expiresAt === null) return; // Indefinite: no timer, never expires.
    const delayMs = Math.max(0, expiresAt - now());
    entry.timerHandle = scheduleTimer(delayMs, () => {
      entry.timerHandle = undefined;
      // The request may have been answered, cancelled, paused or resolved in
      // the meantime; only a still-pending, unpaused, passed deadline defers.
      const current = pending.get(entry.request.requestId);
      if (!current || current.request.expiresAt === null) return;
      if (current.request.timerPaused) return;
      if (now() < current.request.expiresAt) return; // Deadline moved forward.
      deferOnExpiry(current);
    });
  };

  /**
   * The expiry behaviour itself: DEFER, never deny (DESIGN.md §7). The waiting
   * caller resolves with a `defer` decision carrying a visible note (the agent
   * continues with unrelated work), and an `approval-expired` event makes the
   * change visible to clients on the same channel as every other state change.
   *
   * Stage 2b fix 3 (decision 009): unlike a user deferral, expiry resolves the
   * caller AND then keeps the request in the pending list, marked deferred and
   * `callerSettled`, with its timer disarmed. The request is now a RECORD, not
   * a permission still to be given: the tool call already returned to the model,
   * so a late approve/deny/defer is meaningless (those are refused on a
   * caller-settled entry). The record stays so a client still showing the banner
   * can DISMISS it — the one action that drops it — and so the deferral is not
   * silently forgotten while a banner is on screen. Never throws; never needs
   * the renderer.
   */
  const deferOnExpiry = (entry: PendingEntry): void => {
    disarm(entry);
    const request = entry.request;
    // Keep the request pending as a deferred record (stage 2b fix 3), marked
    // caller-settled: the caller below is resolved with `defer`, and only
    // `dismiss` may still act on this entry.
    entry.request = { ...request, deferred: true };
    entry.callerSettled = true;
    const decision: ApprovalDecision = {
      requestId: request.requestId,
      decision: 'defer',
      note: 'expired: deferred by the core, never denied',
    };
    // Stage 2b item 4: stamped through the chat's sink like every other event.
    const event: ApprovalEventPayload = {
      type: 'approval-expired',
      agentId: request.agentId,
      requestId: request.requestId,
      tool: request.tool,
      summary: request.summary,
      exactAction: request.exactAction,
      ...(request.justification !== undefined ? { justification: request.justification } : {}),
    };
    options.emit(request.chatId, event);
    // Re-announce the request as deferred so a client still showing the banner
    // learns the deferral landed and switches to the dismiss-only banner (the
    // same `approval-requested` re-emit a pause/resume/deferral already uses).
    announce(entry);
    entry.resolve(decision);
  };

  /**
   * Announce that a request the core no longer holds is gone from ITS point of
   * view, so a client cannot keep showing a banner for it. Used by
   * `cancelAll()`: the emergency stop resolves every waiting caller as denied,
   * and this is the matching event on the same validated channel every other
   * approval state change travels (see `approvalCancelledEventSchema`).
   *
   * Emitted per request, BEFORE its promise resolves, so a client that receives
   * the event and then answers cannot answer a request the core still holds.
   */
  const emitCancelled = (request: PendingApproval): void => {
    // Stage 2b item 4: stamped through the chat's sink like every other event.
    const event: ApprovalEventPayload = {
      type: 'approval-cancelled',
      agentId: request.agentId,
      requestId: request.requestId,
      tool: request.tool,
      summary: request.summary,
      exactAction: request.exactAction,
      ...(request.justification !== undefined ? { justification: request.justification } : {}),
    };
    options.emit(request.chatId, event);
  };

  /**
   * Stage 3a item 3 (decision 032): report an audit event through the
   * optional hook. A throw inside the hook must never break the approval
   * flow — the registry's own bookkeeping (resolve, forget, emit) is the
   * contract; the hook is a record of it.
   */
  const audit = (event: ApprovalAuditEvent): void => {
    try {
      options.onAudit?.(event);
    } catch {
      // The audit record is best-effort; the approval flow is not.
    }
  };

  const resolveAndForget = (
    requestId: string,
    decision: ApprovalDecision,
    deciderId?: string,
  ): void => {
    const entry = pending.get(requestId);
    if (entry) disarm(entry);
    pending.delete(requestId);
    resolvedIds.add(requestId);
    if (entry !== undefined) {
      audit({
        kind: 'resolved',
        requestId,
        chatId: entry.request.chatId,
        tool: entry.request.tool,
        summary: entry.request.summary,
        exactAction: entry.request.exactAction,
        ...(entry.request.justification !== undefined
          ? { justification: entry.request.justification }
          : {}),
        ...(deciderId !== undefined ? { decidedBy: deciderId } : {}),
        decision: decision.decision,
        ...(decision.note !== undefined ? { note: decision.note } : {}),
      });
    }
    entry?.resolve(decision);
  };

  /** The shared unknown/already-resolved error for a timer command. */
  const timerError = (
    requestId: string,
  ): { ok: false; reason: 'unknown' | 'already-resolved'; message: string } => {
    if (resolvedIds.has(requestId)) {
      return {
        ok: false,
        reason: 'already-resolved',
        message: `Approval request ${requestId} was already resolved`,
      };
    }
    return {
      ok: false,
      reason: 'unknown',
      message: `Unknown approval request ${requestId}`,
    };
  };

  return {
    request(input) {
      nextId += 1;
      const requestId = input.requestId ?? `approval-${nextId}`;
      const agentId = input.agentId ?? options.agentId;
      const expiresAt = input.indefinite ? null : (input.expiresAt ?? now() + deadlineFor());
      // A finite timeout shorter than the floor is raised to the floor, never
      // honoured as given (DESIGN.md section 7: suggested floor 30 s). The
      // floor is measured from the REGISTRATION instant, which is also the
      // instant the first timer is armed at.
      const effectiveExpiresAt =
        expiresAt === null
          ? null
          : Math.max(expiresAt, now() + Math.min(minTimeoutMs, defaultTimeoutMs));

      const entry: PendingEntry = {
        request: {
          requestId,
          agentId,
          chatId: input.chatId,
          tool: input.tool,
          summary: input.summary,
          exactAction: input.exactAction,
          ...(input.justification !== undefined ? { justification: input.justification } : {}),
          // Stage 2g item 3: the tool call's id, carried from tools.run onto
          // the request so the emitted event (and the UI's inline card) sees it.
          ...(input.callId !== undefined ? { callId: input.callId } : {}),
          // Stage 2d item 2: the tool's rule suggestion, carried onto the
          // request so the event (and the UI's "Always" button) see it.
          ...(input.ruleSuggestion !== undefined ? { ruleSuggestion: input.ruleSuggestion } : {}),
          // Stage 2g item 1: carried from the tool's segments seam onto the
          // request, so the emitted event (and the UI's dialog) sees it.
          ...(input.segments !== undefined ? { segments: input.segments } : {}),
          expiresAt: effectiveExpiresAt,
          timerPaused: false,
          // Never deferred at registration: a request that starts deferred would
          // have been answered before it was ever shown.
          deferred: false,
        },
        resolve: () => undefined,
      };

      // A promise, resolved by `answer` / expiry / `cancelAll`. The tool path
      // awaits it; the event above is what the user sees while it is pending.
      const settled = new Promise<ApprovalDecision>((resolve) => {
        entry.resolve = resolve;
        pending.set(requestId, entry);
      });
      emitRequest(entry);
      // Stage 3a item 3 (decision 032): record the request for the audit and
      // for crash recovery. The service persists it as a `pending` row; a
      // restart cancels every pending row because the turn waiting on it is
      // gone. Best-effort: the hook never breaks the request.
      audit({
        kind: 'request',
        requestId,
        chatId: input.chatId,
        tool: input.tool,
        summary: input.summary,
        exactAction: input.exactAction,
        ...(input.justification !== undefined ? { justification: input.justification } : {}),
      });
      // Arm the deadline timer now, so expiry is the core's own schedule and
      // does not depend on any client being alive to drive it.
      armExpiry(entry);
      return settled;
    },

    answer(requestId, deciderId, decision, note) {
      const entry = pending.get(requestId);
      if (!entry) {
        return timerError(requestId);
      }
      if (deciderId === entry.request.agentId) {
        return {
          ok: false,
          reason: 'not-allowed',
          message: 'The requesting agent cannot decide its own approval request',
        };
      }
      // Stage 2b fix 3 (decision 009): a request whose caller already resolved —
      // only expiry does this — is a RECORD, not a permission still to be given.
      // The tool call already returned to the model, so approve/deny/defer would
      // be meaningless or dangerous; the only action left is `dismiss`, which
      // drops the record. Refuse everything else with a clean, honest result.
      if (entry.callerSettled === true && decision !== 'dismiss') {
        return {
          ok: false,
          reason: 'not-allowed',
          message:
            'This request was deferred and the tool call has already returned to the model; dismiss it instead',
        };
      }
      // `defer` leaves the request pending (DESIGN.md section 7: expiry and
      // defer both DEFER, never deny). The caller still learns the decision.
      //
      // Stage 2a defect 2: because the request STAYS pending, the deferral has
      // to be announced on the same channel every other state change travels.
      // Before this, the UI's only signal was the command result — and
      // `answerApproval()` dropped the banner on any `ok` result, so a deferred
      // request became invisible while still pending in the core: a deferred
      // action the user cannot see or re-answer is worse than one they can.
      //
      // The core re-emits the request's own event (the existing pause/resume
      // `announce` path, so no new event type and no new client contract), which
      // is what tells a client "this is still pending, here is its current
      // deadline". The banner stays; the note the user typed stays with it.
      if (decision === 'defer') {
        // Record the deferral on the request the core still holds, then
        // re-announce it so every client learns the request is still pending AND
        // that the deferral landed. Idempotent: deferring twice changes nothing
        // but the announcement, which is the same honest picture each time.
        entry.request = { ...entry.request, deferred: true };
        announce(entry);
        // Stage 3a item 3: a deferral is a decision the audit records (the
        // request stays pending in the core, but the user's deferral is real).
        audit({
          kind: 'resolved',
          requestId,
          chatId: entry.request.chatId,
          tool: entry.request.tool,
          summary: entry.request.summary,
          exactAction: entry.request.exactAction,
          ...(entry.request.justification !== undefined
            ? { justification: entry.request.justification }
            : {}),
          decidedBy: deciderId,
          decision,
          ...(note !== undefined ? { note } : {}),
        });
        return {
          ok: true,
          resolution: {
            request: { ...entry.request },
            decision: { requestId, decision, ...(note !== undefined ? { note } : {}) },
          },
        };
      }
      // Stage 2b fix 3 (decision 009): `dismiss` drops an already-deferred
      // request. The core resolves the caller (if it is still waiting — a user
      // deferral leaves it waiting, an expiry already resolved it, and a second
      // resolve is a no-op) and forgets the request, so no late approval can ever
      // land and no zombie pending request survives. The caller receives an
      // honest "not run" outcome it can turn into the tool's output.
      if (decision === 'dismiss') {
        const approvalDecision: ApprovalDecision = {
          requestId,
          decision: 'dismiss',
          ...(note !== undefined ? { note } : {}),
        };
        resolveAndForget(requestId, approvalDecision, deciderId);
        return { ok: true, resolution: { request: entry.request, decision: approvalDecision } };
      }
      const approvalDecision: ApprovalDecision = {
        requestId,
        decision,
        ...(note !== undefined ? { note } : {}),
      };
      resolveAndForget(requestId, approvalDecision, deciderId);
      return { ok: true, resolution: { request: entry.request, decision: approvalDecision } };
    },

    pauseTimer(requestId) {
      const entry = pending.get(requestId);
      if (!entry) return timerError(requestId);
      // Stage 2b fix 3: a caller-settled record (expired) has no live countdown
      // to pause — only `dismiss` may act on it. Nothing changes; not an error.
      if (entry.callerSettled === true) return { ok: true };
      // Already paused, or no deadline to pause: nothing changes, and that is
      // not an error — the command is idempotent by design.
      if (entry.request.timerPaused || entry.request.expiresAt === null) return { ok: true };

      const remainingMs = Math.max(0, entry.request.expiresAt - now());
      entry.remainingWhenPaused = remainingMs;
      entry.request = { ...entry.request, timerPaused: true, expiresAt: now() + remainingMs };
      disarm(entry);
      announce(entry);
      return { ok: true };
    },

    resumeTimer(requestId) {
      const entry = pending.get(requestId);
      if (!entry) return timerError(requestId);
      // Stage 2b fix 3: a caller-settled record (expired) has no countdown to
      // resume — only `dismiss` may act on it. Nothing changes; not an error.
      if (entry.callerSettled === true) return { ok: true };
      // Not paused, or no deadline to resume: nothing changes, not an error.
      if (!entry.request.timerPaused || entry.remainingWhenPaused === undefined)
        return { ok: true };

      const remainingMs = entry.remainingWhenPaused;
      entry.remainingWhenPaused = undefined;
      entry.request = { ...entry.request, timerPaused: false, expiresAt: now() + remainingMs };
      announce(entry);
      armExpiry(entry);
      return { ok: true };
    },

    cancelAll() {
      const requests: PendingApproval[] = [];
      for (const entry of pending.values()) {
        const snapshot = { ...entry.request };
        requests.push(snapshot);
        // Announce the cancellation FIRST, then resolve the caller. A client
        // that sees the event and answers in the same tick therefore gets the
        // honest "already resolved" refusal for a request that is genuinely
        // gone, rather than resolving a request twice.
        emitCancelled(snapshot);
        resolveAndForget(
          entry.request.requestId,
          {
            requestId: entry.request.requestId,
            decision: 'deny',
            note: 'cancelled: emergency stop',
          },
          'emergency-stop',
        );
      }
      return requests.length > 0 ? { cancelled: true, requests } : { cancelled: false, requests };
    },

    pending() {
      return [...pending.values()].map((entry) => ({ ...entry.request }));
    },

    isPending(requestId) {
      return pending.has(requestId);
    },

    dispose() {
      for (const entry of pending.values()) {
        disarm(entry);
      }
    },
  };
}
