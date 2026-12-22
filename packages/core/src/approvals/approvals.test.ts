import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { coreEventSchema, type CoreEvent } from '@kleio/protocol';

import { createChatEventSinkRegistry } from '../agent/event-seq.js';
import { createApprovals, type Approvals } from './approvals.js';

/**
 * Stage 2a gap fix: the CORE owns the approval deadline. These tests use VITEST
 * FAKE TIMERS so the deadline, pause/resume arithmetic and the "expiry defers,
 * never denies" behaviour are exercised deterministically and instantly — no
 * real waiting, and no dependence on a renderer being alive.
 */

/** A controllable clock plus a fake timer pair wired into the registry. */
function setup(options: { defaultTimeoutMs?: number; minTimeoutMs?: number } = {}): {
  approvals: Approvals;
  events: CoreEvent[];
  /** Advance the fake clock AND fire any timers whose deadline has passed. */
  advance: (ms: number) => void;
  /** Current fake time. */
  now: () => number;
} {
  const events: CoreEvent[] = [];
  // A fixed starting instant. `vi.setSystemTime` makes `Date.now()` (the
  // registry's default clock) agree with the fake timer queue, so an absolute
  // `expiresAt` and the timer fired by `vi.advanceTimersByTime` line up.
  const start = 1_000_000;
  vi.useFakeTimers();
  vi.setSystemTime(start);

  // Stage 2b item 4: route the registry's events through a REAL per-chat sink,
  // so the events these tests see are stamped (chatId, seq) and validated by
  // the protocol schema exactly as in production — the approval events are no
  // longer built with a hardcoded seq.
  const sinks = createChatEventSinkRegistry({
    agentId: 'main',
    forward: (event) => {
      events.push(coreEventSchema.parse(event));
    },
  });
  const approvals = createApprovals({
    emit: (chatId, event) => sinks.sinkFor(chatId).emit(event),
    agentId: 'main',
    // The registry requires the host to supply timer functions (core has no DOM
    // lib). Here we hand it the FAKE timer pair via vitest's global timers, so
    // expiry is driven by the test clock — exactly as the real host hands it
    // Node's timers. `vi.useFakeTimers()` replaces the globals, so referring to
    // `setTimeout`/`clearTimeout` here picks up the fakes.
    scheduleTimer: (delayMs, callback) => setTimeout(callback, delayMs),
    cancelTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    ...(options.defaultTimeoutMs !== undefined
      ? { defaultTimeoutMs: options.defaultTimeoutMs }
      : {}),
    ...(options.minTimeoutMs !== undefined ? { minTimeoutMs: options.minTimeoutMs } : {}),
  });

  return {
    approvals,
    events,
    advance: (ms: number) => {
      vi.advanceTimersByTime(ms);
    },
    // The LIVE fake time, not the start instant: `vi.setSystemTime` keeps
    // `Date.now()` in step with the fake queue, so this is what the registry's
    // own clock reports at any point in the test.
    now: () => Date.now(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('approvals registry', () => {
  it('emits an approval-requested event when a request is registered', () => {
    const { approvals, events } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hello',
    });
    void settled.catch(() => undefined);

    const event = events.find((candidate) => candidate.type === 'approval-requested');
    expect(event?.type === 'approval-requested' ? event.requestId : null).toMatch(/^approval-/);
    expect(event?.type === 'approval-requested' ? event.tool : null).toBe('echo');
    expect(event?.type === 'approval-requested' ? event.exactAction : null).toBe('echo hello');
    expect(approvals.isPending('approval-1')).toBe(true);
  });

  it('resolves a request exactly once when it is answered', async () => {
    const { approvals } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
    });

    const outcome = approvals.answer('approval-1', 'user', 'approve', 'go ahead');
    expect(outcome.ok).toBe(true);

    const decision = await settled;
    expect(decision.decision).toBe('approve');
    expect(decision.note).toBe('go ahead');
    expect(approvals.isPending('approval-1')).toBe(false);
  });

  it('returns an error for an unknown request id, not a crash', () => {
    const { approvals } = setup();
    const outcome = approvals.answer('no-such-id', 'user', 'approve');
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false ? outcome.reason : null).toBe('unknown');
  });

  it('returns an error for a second answer to the same request', async () => {
    const { approvals } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
    });
    void settled.catch(() => undefined);

    const first = approvals.answer('approval-1', 'user', 'approve');
    expect(first.ok).toBe(true);
    await settled;

    const second = approvals.answer('approval-1', 'user', 'deny');
    expect(second.ok).toBe(false);
    expect(second.ok === false ? second.reason : null).toBe('already-resolved');
  });

  it('refuses an answer from the requesting agent itself', async () => {
    const { approvals } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
      agentId: 'agent-x',
    });
    void settled.catch(() => undefined);

    const outcome = approvals.answer('approval-1', 'agent-x', 'approve');
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false ? outcome.reason : null).toBe('not-allowed');
    // Still pending: the refused answer changed nothing.
    expect(approvals.isPending('approval-1')).toBe(true);
  });

  it('leaves the request pending on defer', async () => {
    const { approvals } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
    });

    const outcome = approvals.answer('approval-1', 'user', 'defer');
    expect(outcome.ok).toBe(true);
    expect(approvals.isPending('approval-1')).toBe(true);

    // And it can still be answered after the defer.
    approvals.answer('approval-1', 'user', 'deny', 'no');
    const decision = await settled;
    expect(decision.decision).toBe('deny');
  });

  /**
   * Stage 2a defect 2: a deferral has to be VISIBLE. The request stays pending
   * (above), so the core re-emits the request's own event — the same channel a
   * pause/resume announcement travels — which is what tells a client "still
   * pending, here is the current deadline". Without it the UI had no signal
   * except the command result, and it dropped the banner on any `ok`.
   */
  it('re-announces the request on defer so a deferred request stays visible', async () => {
    const { approvals, events } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
    });

    const outcome = approvals.answer('approval-1', 'user', 'defer', 'later');
    expect(outcome.ok).toBe(true);

    const announced = events.filter((event) => event.type === 'approval-requested');
    // The registration event plus the deferral announcement: one per state
    // change, on the same event type, so no new client contract is needed.
    expect(announced).toHaveLength(2);
    expect(announced[1]).toMatchObject({
      type: 'approval-requested',
      chatId: 'chat-1',
      requestId: 'approval-1',
      tool: 'echo',
      exactAction: 'echo hi',
    });
    // A deferral is NOT a resolution: nothing expired and nothing was cancelled.
    expect(events.some((event) => event.type === 'approval-expired')).toBe(false);
    expect(events.some((event) => event.type === 'approval-cancelled')).toBe(false);
    // And the caller is still waiting: the promise has not settled. One microtask
    // turn is enough to observe that — a promise resolved inside `answer()` (a
    // synchronous call above) would already have run its `.then` by now, whereas
    // a pending one has not. No timer is awaited, so the fake clock is untouched.
    let settledYet = false;
    void settled.then(() => {
      settledYet = true;
    });
    await Promise.resolve();
    expect(settledYet).toBe(false);
    expect(approvals.isPending('approval-1')).toBe(true);

    // The deferral did not stop a later real decision.
    approvals.answer('approval-1', 'user', 'approve');
    expect((await settled).decision).toBe('approve');
  });

  /**
   * Stage 2b fix 3 (decision 009): once a request is deferred, the banner offers
   * a Dismiss button only, and Dismiss makes the CORE drop the pending request.
   * The caller (the tool's wait) is resolved with a `dismiss` decision so the
   * caller gets a result and no zombie pending request survives.
   */
  it('dismiss drops a deferred request and resolves the waiting caller', async () => {
    const { approvals } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
    });

    // Defer it first (the request stays pending, the caller still waits)...
    approvals.answer('approval-1', 'user', 'defer');
    expect(approvals.isPending('approval-1')).toBe(true);

    // ...then dismiss: the core resolves the caller and forgets the request.
    const outcome = approvals.answer('approval-1', 'user', 'dismiss');
    expect(outcome.ok).toBe(true);
    const decision = await settled;
    expect(decision.decision).toBe('dismiss');
    expect(decision.requestId).toBe('approval-1');
    expect(approvals.isPending('approval-1')).toBe(false);
    expect(approvals.pending()).toHaveLength(0);
  });

  it('dismiss on a non-deferred request still drops it (no special case)', async () => {
    // The core does not police WHICH deferred path produced the banner: a
    // dismiss drops whatever request the id refers to. This keeps the core's
    // contract simple and the UI's Dismiss-only banner the single source of the
    // "deferred first" rule.
    const { approvals } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
    });

    const outcome = approvals.answer('approval-1', 'user', 'dismiss');
    expect(outcome.ok).toBe(true);
    const decision = await settled;
    expect(decision.decision).toBe('dismiss');
    expect(approvals.isPending('approval-1')).toBe(false);
  });

  it('a second answer to a dismissed request is already-resolved, not a crash', async () => {
    const { approvals } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
    });
    void settled.catch(() => undefined);

    approvals.answer('approval-1', 'user', 'defer');
    approvals.answer('approval-1', 'user', 'dismiss');

    const second = approvals.answer('approval-1', 'user', 'dismiss');
    expect(second.ok).toBe(false);
    expect(second.ok === false ? second.reason : null).toBe('already-resolved');
  });

  it('emits nothing extra for an answer that is refused', () => {
    const { approvals, events } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo',
      exactAction: 'echo hi',
      agentId: 'agent-x',
    });
    void settled.catch(() => undefined);

    // The requesting agent cannot decide its own request, and a refusal must
    // not look like a state change on the request.
    approvals.answer('approval-1', 'agent-x', 'defer');

    expect(events.filter((event) => event.type === 'approval-requested')).toHaveLength(1);
    expect(approvals.isPending('approval-1')).toBe(true);
  });

  it('cancels every pending request on cancelAll', async () => {
    const { approvals } = setup();
    const first = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'One',
      exactAction: 'echo one',
    });
    const second = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Two',
      exactAction: 'echo two',
    });

    const outcome = approvals.cancelAll();
    expect(outcome.cancelled).toBe(true);
    expect(outcome.requests).toHaveLength(2);

    const [firstDecision, secondDecision] = await Promise.all([first, second]);
    expect(firstDecision.decision).toBe('deny');
    expect(secondDecision.decision).toBe('deny');
    expect(approvals.pending()).toEqual([]);
  });

  /**
   * Stage 2a defect 1: the emergency stop must be VISIBLE. `cancelAll()` used
   * to emit nothing, so the UI kept a banner for a request the core had
   * already resolved — a zombie the user could click, and which then answered
   * "already resolved". The core now emits one `approval-cancelled` per request.
   */
  it('emits one approval-cancelled event per pending request on cancelAll', async () => {
    const { approvals, events } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo one',
      exactAction: 'echo one',
      justification: 'the user asked',
    });
    const other = approvals.request({
      chatId: 'chat-2',
      tool: 'echo',
      summary: 'Echo two',
      exactAction: 'echo two',
    });

    approvals.cancelAll();

    const cancelled = events.filter((event) => event.type === 'approval-cancelled');
    expect(cancelled).toHaveLength(2);
    // Each event describes the request it cancelled, on that request's chat.
    expect(cancelled[0]).toMatchObject({
      type: 'approval-cancelled',
      chatId: 'chat-1',
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo one',
      exactAction: 'echo one',
      justification: 'the user asked',
    });
    expect(cancelled[1]).toMatchObject({ chatId: 'chat-2', requestId: 'approval-2' });
    // The waiting callers still resolve as cancelled, exactly as before.
    expect((await settled).note).toBe('cancelled: emergency stop');
    expect((await other).note).toBe('cancelled: emergency stop');
    // And no expiry event: an emergency stop CANCELS, it never defers.
    expect(events.some((event) => event.type === 'approval-expired')).toBe(false);
  });

  it('emits no approval-cancelled event when nothing is pending', () => {
    const { approvals, events } = setup();
    const outcome = approvals.cancelAll();

    expect(outcome.cancelled).toBe(false);
    expect(events.filter((event) => event.type === 'approval-cancelled')).toEqual([]);
  });

  it('does not emit approval-cancelled for a request already answered', async () => {
    const { approvals, events } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Echo one',
      exactAction: 'echo one',
    });
    approvals.answer('approval-1', 'user', 'approve');
    await settled;

    approvals.cancelAll();

    // The request is gone, so there is nothing to announce; a second event for
    // an already-resolved id would make the UI drop a banner that belongs to
    // nothing and hide the fact that the answer already landed.
    expect(events.filter((event) => event.type === 'approval-cancelled')).toEqual([]);
  });

  it('stamps the default expiry one hour out and honours an override', () => {
    const { approvals, now } = setup();
    const fixedNow = now();

    const defaultSettled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Default',
      exactAction: 'echo default',
    });
    void defaultSettled.catch(() => undefined);
    const customSettled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Custom',
      exactAction: 'echo custom',
      expiresAt: fixedNow + 90_000,
    });
    void customSettled.catch(() => undefined);
    const indefiniteSettled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Indefinite',
      exactAction: 'echo forever',
      indefinite: true,
    });
    void indefiniteSettled.catch(() => undefined);

    const [def, cust, ind] = approvals.pending();
    expect(def?.expiresAt).toBe(fixedNow + 60 * 60 * 1000);
    expect(cust?.expiresAt).toBe(fixedNow + 90_000);
    expect(ind?.expiresAt).toBe(null);
  });

  it('raises a finite timeout shorter than the floor', () => {
    const { approvals, now } = setup();
    const fixedNow = now();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Too short',
      exactAction: 'echo short',
      expiresAt: fixedNow + 1_000,
    });
    void settled.catch(() => undefined);

    const [request] = approvals.pending();
    // The floor (30 s) wins over the too-short request.
    expect(request?.expiresAt).toBe(fixedNow + 30_000);
  });
});

describe('core-owned deadline (stage 2a gap fix)', () => {
  it('defaults the deadline to one hour from registration (stage 2g item 10)', async () => {
    const { approvals, now, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Default',
      exactAction: 'echo default',
    });
    void settled.catch(() => undefined);

    const [request] = approvals.pending();
    expect(request?.expiresAt).toBe(now() + 60 * 60 * 1000);

    // Just before the deadline: still pending, not expired.
    advance(60 * 60 * 1000 - 1_000);
    expect(approvals.isPending('approval-1')).toBe(true);

    // At the deadline: the core defers it itself.
    advance(1_000);
    const decision = await settled;
    expect(decision.decision).toBe('defer');
    // Stage 2b fix 3: it stays pending as a caller-settled record to dismiss.
    expect(approvals.isPending('approval-1')).toBe(true);
  });

  it('honours an agent-set longer timeout', async () => {
    const { approvals, now, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Longer',
      exactAction: 'echo longer',
      expiresAt: now() + 2 * 60 * 60 * 1000,
    });
    void settled.catch(() => undefined);

    const [request] = approvals.pending();
    expect(request?.expiresAt).toBe(now() + 2 * 60 * 60 * 1000);

    // Past the default 1 hour but before the custom 2: still pending.
    advance(60 * 60 * 1000 + 60_000);
    expect(approvals.isPending('approval-1')).toBe(true);

    // Past the custom deadline: deferred by the core.
    advance(60 * 60 * 1000 - 60_000);
    const decision = await settled;
    expect(decision.decision).toBe('defer');
  });

  it('honours an agent-set shorter timeout down to the floor', async () => {
    const { approvals, now, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Shorter',
      exactAction: 'echo shorter',
      expiresAt: now() + 60_000,
    });
    void settled.catch(() => undefined);

    const [request] = approvals.pending();
    expect(request?.expiresAt).toBe(now() + 60_000);

    // Past 60 s but the request is finite: deferred.
    advance(61_000);
    const decision = await settled;
    expect(decision.decision).toBe('defer');
  });

  it('applies the 30 s floor to a too-short finite timeout', async () => {
    const { approvals, now, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Too short',
      exactAction: 'echo short',
      expiresAt: now() + 1_000,
    });
    void settled.catch(() => undefined);

    const [request] = approvals.pending();
    // The floor wins: the deadline is 30 s out, not 1 s.
    expect(request?.expiresAt).toBe(now() + 30_000);

    // At 1 s the request is NOT expired — the floor held it.
    advance(1_000);
    expect(approvals.isPending('approval-1')).toBe(true);

    // At 30 s it defers.
    advance(29_000);
    const decision = await settled;
    expect(decision.decision).toBe('defer');
  });

  it('never expires an indefinite request, however long the clock runs', async () => {
    const { approvals, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Indefinite',
      exactAction: 'echo forever',
      indefinite: true,
    });
    void settled.catch(() => undefined);

    const [request] = approvals.pending();
    expect(request?.expiresAt).toBe(null);

    // Run the clock far past any finite deadline: still pending, never expired.
    advance(60 * 60 * 1000);
    expect(approvals.isPending('approval-1')).toBe(true);
    const [still] = approvals.pending();
    expect(still?.expiresAt).toBe(null);

    // And it can still be answered.
    approvals.answer('approval-1', 'user', 'approve');
    const decision = await settled;
    expect(decision.decision).toBe('approve');
  });

  it('expiry DEFERS, never denies, and keeps a caller-settled record to dismiss', async () => {
    const { approvals, events, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Will expire',
      exactAction: 'echo expire',
      expiresAt: 1_000_000 + 60_000,
    });

    // Before the deadline: no expiry event yet.
    advance(30_000);
    expect(events.some((e) => e.type === 'approval-expired')).toBe(false);

    // At the deadline: the core defers it and announces it.
    advance(30_000);
    const decision = await settled;
    // DEFER, never deny (DESIGN.md §7).
    expect(decision.decision).toBe('defer');
    expect(decision.note).toContain('expired');

    const expiry = events.find((e) => e.type === 'approval-expired');
    expect(expiry?.type === 'approval-expired' ? expiry.requestId : null).toBe('approval-1');
    // Stage 2b fix 3 (decision 009): the request STAYS pending as a deferred,
    // caller-settled record so a client still showing the banner can dismiss it.
    expect(approvals.isPending('approval-1')).toBe(true);
    const [record] = approvals.pending();
    expect(record?.deferred).toBe(true);
    // The core re-announced it as deferred, so the banner switches to Dismiss-only.
    const reannounced = events.filter((e) => e.type === 'approval-requested');
    expect(reannounced).toHaveLength(2);
    expect(
      reannounced[1]?.type === 'approval-requested' ? reannounced[1].deferred : undefined,
    ).toBe(true);

    // Only `dismiss` may act on a caller-settled record: approve/deny/defer are
    // refused, and dismissing drops it.
    expect(approvals.answer('approval-1', 'user', 'approve').ok).toBe(false);
    expect(approvals.answer('approval-1', 'user', 'deny').ok).toBe(false);
    expect(approvals.answer('approval-1', 'user', 'defer').ok).toBe(false);
    expect(approvals.answer('approval-1', 'user', 'dismiss').ok).toBe(true);
    expect(approvals.isPending('approval-1')).toBe(false);
    expect(approvals.pending()).toHaveLength(0);
  });

  it('pause stops the countdown and resume continues from the remaining time', async () => {
    const { approvals, now, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Pausable',
      exactAction: 'echo pause',
      expiresAt: now() + 60_000,
    });
    void settled.catch(() => undefined);

    // Run 20 s, then pause: 40 s of budget remain.
    advance(20_000);
    const paused = approvals.pauseTimer('approval-1');
    expect(paused.ok).toBe(true);
    const [pausedRequest] = approvals.pending();
    expect(pausedRequest?.timerPaused).toBe(true);
    // The deadline moved forward by the remaining budget (40 s from now).
    expect(pausedRequest?.expiresAt).toBe(now() + 40_000);

    // Run PAST the original deadline while paused: it must NOT expire.
    advance(120_000);
    expect(approvals.isPending('approval-1')).toBe(true);

    // Resume: the deadline is 40 s from the resume instant, and the timer is
    // re-armed for exactly that remaining budget.
    const resumed = approvals.resumeTimer('approval-1');
    expect(resumed.ok).toBe(true);
    const [resumedRequest] = approvals.pending();
    expect(resumedRequest?.timerPaused).toBe(false);
    expect(resumedRequest?.expiresAt).toBe(now() + 40_000);

    // 39 s later: still pending (budget not exhausted).
    advance(39_000);
    expect(approvals.isPending('approval-1')).toBe(true);

    // 1 s more: the remaining budget is spent, so the core defers.
    advance(1_000);
    const decision = await settled;
    expect(decision.decision).toBe('defer');
  });

  it('pausing twice, or resuming a request that is not paused, changes nothing', async () => {
    const { approvals, now } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Idempotent',
      exactAction: 'echo idem',
      expiresAt: now() + 60_000,
    });
    void settled.catch(() => undefined);

    approvals.pauseTimer('approval-1');
    const firstExpiry = approvals.pending()[0]?.expiresAt;
    // Pausing again is not an error and does not move the deadline again.
    const second = approvals.pauseTimer('approval-1');
    expect(second.ok).toBe(true);
    expect(approvals.pending()[0]?.expiresAt).toBe(firstExpiry);

    // Resuming a request that was never paused is not an error either.
    const resumedFresh = approvals.resumeTimer('approval-1');
    expect(resumedFresh.ok).toBe(true);
    void settled.catch(() => undefined);
  });

  it('after expiry the record is caller-settled: decisions refused, pause/resume no-op, dismiss drops it', async () => {
    const { approvals, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Expiring',
      exactAction: 'echo expire',
      expiresAt: 1_000_000 + 60_000,
    });
    void settled.catch(() => undefined);

    // Let the deadline pass: the core defers it and keeps a caller-settled record.
    advance(60_000);
    await settled;

    // Stage 2b fix 3 (decision 009): the request is still pending, but the caller
    // already resolved, so it is a RECORD — approve/deny/defer are refused with a
    // clean, honest result (never a crash, never a second resolution).
    const outcome = approvals.answer('approval-1', 'user', 'approve');
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false ? outcome.reason : null).toBe('not-allowed');

    // Pausing/resuming a caller-settled record is a clean no-op, not a throw.
    const pauseOutcome = approvals.pauseTimer('approval-1');
    expect(pauseOutcome.ok).toBe(true);
    const resumeOutcome = approvals.resumeTimer('approval-1');
    expect(resumeOutcome.ok).toBe(true);

    // Only `dismiss` may act: it drops the record.
    const dismissed = approvals.answer('approval-1', 'user', 'dismiss');
    expect(dismissed.ok).toBe(true);
    expect(approvals.isPending('approval-1')).toBe(false);
  });

  it('pause/resume for an unknown id is a clean error, never a crash', () => {
    const { approvals } = setup();
    const pauseOutcome = approvals.pauseTimer('no-such-id');
    expect(pauseOutcome.ok).toBe(false);
    expect(pauseOutcome.ok === false ? pauseOutcome.reason : null).toBe('unknown');

    const resumeOutcome = approvals.resumeTimer('no-such-id');
    expect(resumeOutcome.ok).toBe(false);
    expect(resumeOutcome.ok === false ? resumeOutcome.reason : null).toBe('unknown');
  });

  it('answering a request disarms its expiry timer (no stray defer)', async () => {
    const { approvals, advance, events } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Answered early',
      exactAction: 'echo early',
      expiresAt: 1_000_000 + 60_000,
    });

    approvals.answer('approval-1', 'user', 'approve');
    const decision = await settled;
    expect(decision.decision).toBe('approve');

    // Past the deadline: nothing defers, because the timer was disarmed.
    advance(60_000);
    expect(approvals.pending()).toHaveLength(0);
    // The request was answered, so no expiry event was ever emitted for it.
    expect(events.some((e) => e.type === 'approval-expired')).toBe(false);
  });

  it('cancelAll disarms every expiry timer', async () => {
    const { approvals, advance } = setup();
    const settled = approvals.request({
      chatId: 'chat-1',
      tool: 'echo',
      summary: 'Cancelled',
      exactAction: 'echo cancel',
      expiresAt: 1_000_000 + 60_000,
    });

    approvals.cancelAll();
    const decision = await settled;
    expect(decision.decision).toBe('deny');

    // Past the deadline: no stray defer event for a cancelled request.
    advance(60_000);
    expect(approvals.pending()).toHaveLength(0);
  });
});

/**
 * Stage 2b item 4: approval events go through the per-chat `seq` sink instead
 * of stamping a hardcoded 0. The `setup()` above routes the registry's events
 * through a REAL `createChatEventSinkRegistry`, so the `seq` values asserted
 * here are the ones production emits — the same counter a turn's events use.
 */
describe('approval events are stamped through the per-chat seq sink (stage 2b item 4)', () => {
  it('stamps a registration event with the chat counter, never a hardcoded 0', () => {
    const { approvals, events } = setup();
    void approvals
      .request({ chatId: 'chat-1', tool: 'echo', summary: 's', exactAction: 'a' })
      .catch(() => undefined);

    const requested = events.find((event) => event.type === 'approval-requested');
    expect(requested?.type === 'approval-requested').toBe(true);
    if (requested?.type !== 'approval-requested') throw new Error('expected a request event');
    // The FIRST event on a fresh chat is seq 0 — the existing scheme's first
    // value (event-seq.ts starts at -1 and increments before emitting).
    expect(requested.seq).toBe(0);
    expect(requested.chatId).toBe('chat-1');
  });

  it('no approval event ever carries seq 0 by accident after the first', () => {
    const { approvals, events } = setup();
    void approvals
      .request({ chatId: 'chat-1', tool: 'echo', summary: 'one', exactAction: 'a' })
      .catch(() => undefined);
    void approvals
      .request({ chatId: 'chat-1', tool: 'echo', summary: 'two', exactAction: 'b' })
      .catch(() => undefined);

    // Every event on this chat is numbered by the one counter: unique, and the
    // only 0 is the chat's genuine first event.
    const seqs = events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs.filter((seq) => seq === 0)).toHaveLength(1);
    for (const [index, seq] of seqs.entries()) {
      expect(seq).toBe(index);
    }
  });

  it('interleaves with turn events in true emission order on one counter', () => {
    // A turn event and an approval event on the SAME chat must share one
    // monotonic counter and arrive in the order they were emitted. The sink is
    // built directly here (the service wires it the same way) so the test is
    // not dependent on running a real turn.
    const events: CoreEvent[] = [];
    const sinks = createChatEventSinkRegistry({
      agentId: 'main',
      forward: (event) => events.push(coreEventSchema.parse(event)),
    });
    const approvals = createApprovals({
      emit: (chatId, event) => sinks.sinkFor(chatId).emit(event),
      agentId: 'main',
      scheduleTimer: () => undefined,
      cancelTimer: () => undefined,
    });

    // 1. a turn event (status) — the service's own event, through the sink.
    sinks.sinkFor('chat-1').emit({ type: 'status', status: 'connecting' });
    // 2. an approval request — now stamped through the SAME sink.
    void approvals
      .request({ chatId: 'chat-1', tool: 'echo', summary: 's', exactAction: 'a' })
      .catch(() => undefined);
    // 3. another turn event after the approval.
    sinks.sinkFor('chat-1').emit({ type: 'status', status: 'streaming' });
    // 4. the approval expires (defer) — also through the sink.
    // (No finite deadline is armed by the stub timer, so cancel instead to get
    // a third approval event through the same counter.)
    approvals.cancelAll();

    const types = events.map((event) => event.type);
    expect(types).toEqual(['status', 'approval-requested', 'status', 'approval-cancelled']);
    // One counter, strictly increasing, no gaps, no repeats — across the mixed
    // turn/approval stream. This is the invariant the hardcoded seq: 0 broke.
    const seqs = events.map((event) => event.seq);
    expect(seqs).toEqual([0, 1, 2, 3]);
  });

  it('keeps each chat on its own counter — approval events do not cross chats', () => {
    const { approvals, events } = setup();
    void approvals
      .request({ chatId: 'chat-1', tool: 'echo', summary: 'one', exactAction: 'a' })
      .catch(() => undefined);
    void approvals
      .request({ chatId: 'chat-2', tool: 'echo', summary: 'two', exactAction: 'b' })
      .catch(() => undefined);

    const chat1 = events.filter((event) => event.chatId === 'chat-1');
    const chat2 = events.filter((event) => event.chatId === 'chat-2');
    // Each chat starts at 0 independently; neither is stamped 0 "by accident".
    expect(chat1.map((event) => event.seq)).toEqual([0]);
    expect(chat2.map((event) => event.seq)).toEqual([0]);
  });
});
