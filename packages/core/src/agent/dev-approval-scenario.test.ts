import { setTimeout as sleep } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';
import { coreEventSchema, type CoreEvent } from '@kleio/protocol';

import { createApprovals } from '../approvals/approvals.js';
import { createChatEventSinkRegistry } from './event-seq.js';
import { createAgentService } from './agent-service.js';
import { createDevApprovalScenario, isDevToolsEnabled } from './dev-approval-scenario.js';
import { createFakeModel } from './fake-model.js';

/**
 * Stage 2a gap fix — the dev-only approvals scenario.
 *
 * The three claims the task asks to be proven, each pinned here:
 *
 *  1. With the env var UNSET the scenario is unreachable and no approval event
 *     is ever emitted, so no banner can appear.
 *  2. With it set, an `approval-requested` event reaches the event stream with
 *     the fields the banner needs — `exactAction` above all, because the
 *     banner shows it first.
 *  3. Nothing on this path answers the request: the request stays pending
 *     until a real decider answers it, and no code in the scenario resolves
 *     it early.
 */

/** A registry whose events land in an array, with timers the tests drive. */
function setupRegistry(agentId = 'main') {
  const events: CoreEvent[] = [];
  // Stage 2b item 4: a REAL per-chat sink stamps and validates the events, so
  // what these tests assert on is exactly what production emits.
  const sinks = createChatEventSinkRegistry({
    agentId,
    forward: (event) => {
      events.push(coreEventSchema.parse(event));
    },
  });
  const approvals = createApprovals({
    emit: (chatId, event) => sinks.sinkFor(chatId).emit(event),
    agentId,
    // The tests answer or cancel before any deadline passes, so a stub timer
    // pair keeps them fast and deterministic (same choice as echo.test.ts).
    scheduleTimer: () => undefined,
    cancelTimer: () => undefined,
  });
  return { approvals, events };
}

describe('the dev tools gate', () => {
  it('is off when either variable is unset — fail closed', () => {
    expect(isDevToolsEnabled({})).toBe(false);
    expect(isDevToolsEnabled({ KLEIO_DEV_TOOLS: '1' })).toBe(false);
    expect(isDevToolsEnabled({ KLEIO_DEV_TOOLS_PORT: '9333' })).toBe(false);
  });

  it('is off for every KLEIO_DEV_TOOLS value other than the exact "1"', () => {
    // No inference: "true", "yes", "on", "0", "2", "" and whitespace are all off.
    for (const value of ['true', 'TRUE', 'yes', 'on', '0', '2', '', ' 1', '1 ']) {
      expect(isDevToolsEnabled({ KLEIO_DEV_TOOLS: value, KLEIO_DEV_TOOLS_PORT: '9333' })).toBe(
        false,
      );
    }
  });

  it('is off for every port other than a positive integer in range', () => {
    for (const value of ['', '0', '-1', '65536', '99999', 'abc', '1.5', ' 9333', '9333 ']) {
      expect(isDevToolsEnabled({ KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: value })).toBe(false);
    }
  });

  it('is on only for the exact flag and a valid port', () => {
    expect(isDevToolsEnabled({ KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '1' })).toBe(true);
    expect(isDevToolsEnabled({ KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' })).toBe(true);
    expect(isDevToolsEnabled({ KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '65535' })).toBe(true);
  });

  it('reads the environment at call time, not at module load', () => {
    // A mutable env proves the gate is re-read: flipping it changes the answer.
    const env: { KLEIO_DEV_TOOLS?: string; KLEIO_DEV_TOOLS_PORT?: string } = {};
    expect(isDevToolsEnabled(env)).toBe(false);
    env.KLEIO_DEV_TOOLS = '1';
    env.KLEIO_DEV_TOOLS_PORT = '9333';
    expect(isDevToolsEnabled(env)).toBe(true);
    delete env.KLEIO_DEV_TOOLS;
    expect(isDevToolsEnabled(env)).toBe(false);
  });
});

describe('the scenario itself', () => {
  it('emits approval-requested through the REAL registry and stays pending', async () => {
    const { approvals, events } = setupRegistry();
    const scenario = createDevApprovalScenario({ approvals, chatId: 'chat-1', agentId: 'main' });

    const running = scenario.run();

    // The request is in the real registry, pending, and the event is the real
    // one the UI renders from.
    expect(approvals.isPending('approval-1')).toBe(true);
    const requested = events.find((event) => event.type === 'approval-requested');
    expect(requested?.type === 'approval-requested' ? requested.tool : null).toBe('echo');
    expect(requested?.type === 'approval-requested' ? requested.exactAction : null).toBe(
      'echo through the approvals registry',
    );

    // Nothing has answered it yet: the scenario never does.
    let settled = false;
    void running.then(() => {
      settled = true;
    });
    await sleep(5);
    expect(settled).toBe(false);
    expect(approvals.isPending('approval-1')).toBe(true);

    // A real decider finishes it, and the tool reports what happened.
    approvals.answer('approval-1', 'user', 'approve');
    const result = await running;
    expect(result.status).toBe('approved');
  });

  it("never answers the request on the user's behalf", async () => {
    const { approvals } = setupRegistry();
    const scenario = createDevApprovalScenario({ approvals, chatId: 'chat-1', agentId: 'main' });

    const running = scenario.run();
    // Wait long enough that an auto-approve shortcut would have fired.
    await sleep(20);

    // Still pending, and no decision was ever recorded against it.
    expect(approvals.isPending('approval-1')).toBe(true);
    expect(approvals.pending()).toHaveLength(1);

    approvals.cancelAll();
    const result = await running;
    expect(result.status).toBe('cancelled');
  });
});

/**
 * The service-level proof of unreachability, which is where the gate lives.
 *
 * `runDevApprovalScenario` is the ONLY caller of the scenario, so if it refuses
 * when the gate is closed, nothing can produce an approval request in a normal
 * run — no command, no settings value and no default reaches it.
 */
describe('the service gate', () => {
  /** A service over a real registry, with an injectable environment. */
  function serviceWith(env: { KLEIO_DEV_TOOLS?: string; KLEIO_DEV_TOOLS_PORT?: string }) {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      env,
      agentId: 'main',
    });
    return { service, events };
  }

  it('refuses and emits nothing when either variable is unset', async () => {
    const cases = [{}, { KLEIO_DEV_TOOLS: '1' }, { KLEIO_DEV_TOOLS_PORT: '9333' }];

    for (const env of cases) {
      const { service, events } = serviceWith(env);
      const result = await service.runDevApprovalScenario('chat-1');

      expect(result.ok).toBe(false);
      expect(result.ok === false ? result.code : null).toBe('bad-request');
      // NOTHING was emitted: with no `approval-requested` there is no banner.
      expect(events).toEqual([]);
    }
  });

  it('refuses for a value that is not exactly "1" or a valid port', async () => {
    const { service, events } = serviceWith({
      KLEIO_DEV_TOOLS: 'true',
      KLEIO_DEV_TOOLS_PORT: '9333',
    });
    const result = await service.runDevApprovalScenario('chat-1');
    expect(result.ok).toBe(false);
    expect(events).toEqual([]);

    const badPort = serviceWith({ KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '0' });
    const badPortResult = await badPort.service.runDevApprovalScenario('chat-1');
    expect(badPortResult.ok).toBe(false);
    expect(badPort.events).toEqual([]);
  });

  it('emits approval-requested when the double-locked gate is open', async () => {
    const { service, events } = serviceWith({ KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' });

    const result = await service.runDevApprovalScenario('chat-1');

    expect(result.ok).toBe(true);
    const requested = events.find((event) => event.type === 'approval-requested');
    expect(requested?.type === 'approval-requested').toBe(true);
    if (requested?.type !== 'approval-requested') throw new Error('expected a request event');
    // The fields the banner shows, in the order it shows them.
    expect(requested.exactAction).toBe('echo through the approvals registry');
    expect(requested.summary).toBe('Echo the given text back to the user');
    expect(requested.justification).toBe('The user asked for the text to be echoed');
    expect(requested.tool).toBe('echo');
    // The deadline is the core's, never the UI's.
    expect(requested.expiresAt).toBeTypeOf('number');
    expect(requested.timerPaused).toBe(false);

    // And it is still pending: the service did not answer it.
    await sleep(10);
    const answered = events.filter((event) => event.type === 'approval-expired');
    expect(answered).toHaveLength(0);
  });

  it('the scenario gate is not reachable through any command', async () => {
    // Even with the gate OPEN, no command triggers the no-model scenario: the
    // scenario is a separate dev action, not a command handler. A normal run
    // therefore cannot reach it by sending messages. A fake model answers the
    // turn so the test does not reach for the network.
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
      agentId: 'main',
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
    });

    await service.handle({
      type: 'set-connection',
      agentId: 'main',
      chatId: 'chat-1',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });
    await service.handle({ type: 'send-message', agentId: 'main', chatId: 'chat-1', text: 'hi' });

    expect(events.filter((event) => event.type === 'approval-requested')).toHaveLength(0);
  });
});
