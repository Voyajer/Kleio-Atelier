import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@kleio/protocol';

import { createApprovals, type Approvals } from './approvals.js';

function setup(options: { now?: () => number } = {}): {
  approvals: Approvals;
  events: CoreEvent[];
} {
  const events: CoreEvent[] = [];
  const approvals = createApprovals({
    emit: (event) => events.push(event),
    agentId: 'main',
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  return { approvals, events };
}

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

  it('stamps the default expiry five minutes out and honours an override', () => {
    const fixedNow = 1_000_000;
    const { approvals } = setup({ now: () => fixedNow });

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
    expect(def?.expiresAt).toBe(fixedNow + 5 * 60 * 1000);
    expect(cust?.expiresAt).toBe(fixedNow + 90_000);
    expect(ind?.expiresAt).toBe(null);
  });

  it('raises a finite timeout shorter than the floor', () => {
    const fixedNow = 1_000_000;
    const { approvals } = setup({ now: () => fixedNow });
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
