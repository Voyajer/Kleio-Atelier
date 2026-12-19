import type { ApprovalRequestedEvent, CoreEvent } from '@kleio/protocol';

/**
 * Stage 2a: pending approval requests, held IN MEMORY (STAGE-2.md item 6).
 * Nothing is persisted yet — the database is stage 3 — so this module owns the
 * whole lifecycle of a request: registration, exactly-once resolution, and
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
 */

/** A pending request, as registered by the module. */
export interface PendingApproval {
  requestId: string;
  agentId: string;
  chatId: string;
  tool: string;
  summary: string;
  exactAction: string;
  justification?: string;
  /** Epoch-ms deadline, or null for "no expiry". */
  expiresAt: number | null;
}

/** What the user (or emergency stop) decided about a request. */
export interface ApprovalDecision {
  requestId: string;
  decision: 'approve' | 'deny' | 'defer';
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
  /** Where the `approval-requested` event goes when a request is registered. */
  emit: (event: CoreEvent) => void;
  /** Chat identity used when emitting the request event. */
  agentId: string;
  /**
   * Suggested expiry in milliseconds when the caller does not set one. The
   * DESIGN.md default is 5 minutes. Values below the floor are raised to it;
   * `null` means the request never expires (the requesting agent may set
   * indefinite; the floor still applies to a finite duration).
   */
  defaultTimeoutMs?: number;
  /** Floor for a finite timeout (DESIGN.md section 7: suggested 30 s). */
  minTimeoutMs?: number;
  /** Clock for expiry stamps. Injected in tests; defaults to Date.now. */
  now?: () => number;
}

export interface Approvals {
  /**
   * Register a request and emit its `approval-requested` event. The returned
   * object resolves when the request is answered, deferred away, or cancelled
   * — it never rejects. `expiresAt` (epoch ms) overrides the default;
   * `indefinite: true` registers a request with no expiry.
   */
  request(input: {
    /** Optional caller-supplied id. Generated (`approval-N`) when omitted. */
    requestId?: string;
    chatId: string;
    tool: string;
    summary: string;
    exactAction: string;
    justification?: string;
    agentId?: string;
    expiresAt?: number | null;
    indefinite?: boolean;
  }): Promise<ApprovalDecision>;
  /**
   * Resolve a pending request. Returns an error outcome (never throws) when
   * the id is unknown, when it was already resolved, or when the decider is
   * the requesting agent itself — the agent can never approve its own request.
   * `defer` does NOT resolve: it leaves the request pending, per DESIGN.md
   * section 7 (expiry defers, never denies).
   */
  answer(
    requestId: string,
    deciderId: string,
    decision: 'approve' | 'deny' | 'defer',
    note?: string,
  ): AnswerOutcome;
  /**
   * Cancel everything that is still pending (emergency stop: "marks pending
   * approvals cancelled"). Returns whether anything was cancelled and which
   * requests went with it. Waiting callers resolve with a `deny` decision
   * marked as a cancellation note.
   */
  cancelAll(): CancelOutcome;
  /** Pending requests, oldest first. A copy; mutating it changes nothing. */
  pending(): PendingApproval[];
  /** Whether a request with this id is still pending. */
  isPending(requestId: string): boolean;
}

/** Default 5 minutes (DESIGN.md section 7); suggested floor 30 s. */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MIN_TIMEOUT_MS = 30 * 1000;

/**
 * Create the in-memory approval registry. One per service instance; it holds
 * no timers of its own — expiry is stamped onto each request as `expiresAt`
 * and reported, and the UI countdown and the "expires → defer" behaviour are
 * driven from that value (the timer itself is part 2a item 5's UI, later).
 */
export function createApprovals(options: ApprovalsOptions): Approvals {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const minTimeoutMs = options.minTimeoutMs ?? DEFAULT_MIN_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());

  /** id -> pending request, plus the resolver of whoever is waiting for it. */
  const pending = new Map<
    string,
    { request: PendingApproval; resolve: (d: ApprovalDecision) => void }
  >();
  /** Ids that were resolved once, kept so a second answer is "already" not "unknown". */
  const resolvedIds = new Set<string>();
  let nextId = 0;

  const emitRequest = (request: PendingApproval): void => {
    const event: ApprovalRequestedEvent = {
      type: 'approval-requested',
      agentId: request.agentId,
      chatId: request.chatId,
      // `seq` is stamped by the chat's sink downstream; this payload is the
      // event's own fields only.
      seq: 0,
      requestId: request.requestId,
      tool: request.tool,
      summary: request.summary,
      exactAction: request.exactAction,
      ...(request.justification !== undefined ? { justification: request.justification } : {}),
      expiresAt: request.expiresAt,
    };
    options.emit(event);
  };

  const resolveAndForget = (requestId: string, decision: ApprovalDecision): void => {
    const entry = pending.get(requestId);
    pending.delete(requestId);
    resolvedIds.add(requestId);
    entry?.resolve(decision);
  };

  return {
    request(input) {
      nextId += 1;
      const requestId = input.requestId ?? `approval-${nextId}`;
      const agentId = input.agentId ?? options.agentId;
      const expiresAt = input.indefinite ? null : (input.expiresAt ?? now() + defaultTimeoutMs);
      // A finite timeout shorter than the floor is raised to the floor, never
      // honoured as given (DESIGN.md section 7: suggested floor 30 s).
      const effectiveExpiresAt =
        expiresAt === null
          ? null
          : Math.max(expiresAt, now() + Math.min(minTimeoutMs, defaultTimeoutMs));

      const request: PendingApproval = {
        requestId,
        agentId,
        chatId: input.chatId,
        tool: input.tool,
        summary: input.summary,
        exactAction: input.exactAction,
        ...(input.justification !== undefined ? { justification: input.justification } : {}),
        expiresAt: effectiveExpiresAt,
      };

      // A promise, resolved by `answer` / `cancelAll`. The tool path awaits
      // it; the event above is what the user sees while it is pending.
      const settled = new Promise<ApprovalDecision>((resolve) => {
        pending.set(requestId, { request, resolve });
      });
      emitRequest(request);
      return settled;
    },

    answer(requestId, deciderId, decision, note) {
      const entry = pending.get(requestId);
      if (!entry) {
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
      }
      if (deciderId === entry.request.agentId) {
        return {
          ok: false,
          reason: 'not-allowed',
          message: 'The requesting agent cannot decide its own approval request',
        };
      }
      // `defer` leaves the request pending (DESIGN.md section 7: expiry and
      // defer both DEFER, never deny). The caller still learns the decision.
      if (decision === 'defer') {
        return {
          ok: true,
          resolution: {
            request: entry.request,
            decision: { requestId, decision, ...(note !== undefined ? { note } : {}) },
          },
        };
      }
      const approvalDecision: ApprovalDecision = {
        requestId,
        decision,
        ...(note !== undefined ? { note } : {}),
      };
      resolveAndForget(requestId, approvalDecision);
      return { ok: true, resolution: { request: entry.request, decision: approvalDecision } };
    },

    cancelAll() {
      const requests: PendingApproval[] = [];
      for (const entry of pending.values()) {
        requests.push(entry.request);
        resolveAndForget(entry.request.requestId, {
          requestId: entry.request.requestId,
          decision: 'deny',
          note: 'cancelled: emergency stop',
        });
      }
      return requests.length > 0 ? { cancelled: true, requests } : { cancelled: false, requests };
    },

    pending() {
      return [...pending.values()].map((entry) => ({ ...entry.request }));
    },

    isPending(requestId) {
      return pending.has(requestId);
    },
  };
}
