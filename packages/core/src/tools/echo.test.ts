import { setTimeout as sleep } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';

import { createApprovals } from '../approvals/approvals.js';
import { createEchoTool } from './echo.js';

function setup() {
  const events: Array<{ type: string; requestId?: string; exactAction?: string }> = [];
  const approvals = createApprovals({
    emit: (event) =>
      events.push(event as { type: string; requestId?: string; exactAction?: string }),
    agentId: 'main',
    // The core owns the expiry timer, so the registry requires the host to
    // supply timer functions. These tests answer/cancel before any deadline
    // passes, so a never-firing stub is enough (and keeps them fast).
    scheduleTimer: () => undefined,
    cancelTimer: () => undefined,
  });
  const tool = createEchoTool({ approvals, chatId: 'chat-1', agentId: 'main' });
  return { approvals, tool, events };
}

describe('echo tool', () => {
  it('requests approval and echoes the text when approved', async () => {
    const { approvals, tool } = setup();
    const running = tool.run({ text: 'hello world' });

    // The request must be pending while nothing has been answered.
    expect(approvals.isPending('approval-1')).toBe(true);
    approvals.answer('approval-1', 'user', 'approve');

    const result = await running;
    expect(result.status).toBe('approved');
    expect(result.output).toBe('hello world');
    expect(result.requestId).toBe('approval-1');
    expect(approvals.isPending('approval-1')).toBe(false);
  });

  it('returns the denial with the note when the user denies', async () => {
    const { approvals, tool } = setup();
    const running = tool.run({ text: 'secret' });
    approvals.answer('approval-1', 'user', 'deny', 'not this one');

    const result = await running;
    expect(result.status).toBe('denied');
    expect(result.output).toBeUndefined();
    expect(result.note).toBe('not this one');
  });

  it('reports deferred-pending when the user defers', async () => {
    const { approvals, tool } = setup();
    const running = tool.run({ text: 'later' });
    approvals.answer('approval-1', 'user', 'defer', 'think about it');

    // Defer does not resolve the wait, so the tool cannot finish yet.
    let settled = false;
    void running.then(() => {
      settled = true;
    });
    await sleep(5);
    expect(settled).toBe(false);
    expect(approvals.isPending('approval-1')).toBe(true);

    // Answering afterwards completes it.
    approvals.answer('approval-1', 'user', 'deny');
    const result = await running;
    expect(result.status).toBe('denied');
  });

  it('reports cancelled when the emergency stop cancels the request', async () => {
    const { approvals, tool } = setup();
    const running = tool.run({ text: 'stopped' });
    approvals.cancelAll();

    const result = await running;
    expect(result.status).toBe('cancelled');
    expect(result.output).toBeUndefined();
  });

  it('rejects empty input without asking for approval', async () => {
    const { approvals, tool } = setup();
    const result = await tool.run({ text: '' });

    expect(result.status).toBe('denied');
    expect(approvals.pending()).toHaveLength(0);
  });
});
