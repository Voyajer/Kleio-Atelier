import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@kleio/protocol';
import { coreEventSchema } from '@kleio/protocol';
import { z } from 'zod';

import { createApprovals, type Approvals } from '../approvals/approvals.js';
import { createChatEventSink } from './event-seq.js';
import { createFakeModel } from './fake-model.js';
import { createInMemoryHistory, type History } from '../history/in-memory-history.js';
import { createToolRegistry, defineTool, type ToolDefinition } from '../tools/tools.js';
import { TEXT_LOOP_NOTICE, TOOL_LOOP_NOTICE, TOOL_LOOP_SKIPPED_TEXT, runTurn } from './run-turn.js';
import { LOOP_TRIM_MARKER } from './loop-trim.js';

/**
 * Loop detection through the REAL turn loop (STAGE-3.md part 3d, items 2, 3
 * and 6): a fake model scripts each loop type — split at arbitrary chunk
 * boundaries — and the tests read the STORED HISTORY and the REQUEST the fake
 * model received, not the detectors in isolation.
 */

const base = { agentId: 'main', chatId: 'chat-1', messageId: 'msg-1' };

function collector(): { events: CoreEvent[]; sink: ReturnType<typeof createChatEventSink> } {
  const events: CoreEvent[] = [];
  const sink = createChatEventSink({
    agentId: 'main',
    chatId: 'chat-1',
    forward: (event) => {
      events.push(coreEventSchema.parse(event));
    },
  });
  return { events, sink };
}

/**
 * An echo tool that needs NO approval: the loop tests are about the
 * detectors, not about answering approval banners, and the tool-loop tests
 * must be able to prove a call ran without a test-driven approval dance.
 */
function echoTool(): ToolDefinition {
  return defineTool({
    name: 'echo',
    description: 'Echo the given text back',
    approval: 'never',
    input: z.object({ text: z.string().min(1) }),
    async run(input: { text: string }) {
      return input.text;
    },
  });
}

function registryFor(tools: ToolDefinition[]) {
  const approvals: Approvals = createApprovals({
    emit: () => undefined,
    agentId: 'main',
    scheduleTimer: () => undefined,
    cancelTimer: () => undefined,
    minTimeoutMs: 1,
  });
  const registry = createToolRegistry({
    tools,
    approvals,
    chatId: 'chat-1',
    agentId: 'main',
    timeoutMs: 2000,
  });
  return { approvals, registry };
}

describe('a text loop through the real turn loop (stage 3d item 2)', () => {
  it('a short repeat aborts the stream, stores the partial incomplete with the marker, and ends the turn with the notice', async () => {
    // The loop split at ARBITRARY chunk boundaries: the repeat unit only
    // becomes visible once several chunks have landed.
    const unit = 'this is a test. ';
    const chunks: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      chunks.push(unit.slice(0, 4), unit.slice(4));
    }
    const client = createFakeModel({ textChunks: chunks });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('loop-detected');
    // The turn-finished event carries the loop reason and the visible notice.
    const finished = events.find((event) => event.type === 'turn-finished');
    if (finished?.type !== 'turn-finished') throw new Error('unreachable');
    expect(finished.reason).toBe('loop-detected');
    expect(finished.notice).toBe(TEXT_LOOP_NOTICE);
    // No error event: a loop stop is a notice, not a failure.
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    // The stream was ABORTED: the fake delivered fewer chunks than scripted.
    expect(client.deliveredChunks).toBeLessThan(chunks.length);

    // The partial is in the history, incomplete, with the loop marker.
    const last = history.snapshot().at(-1);
    expect(last?.role).toBe('assistant');
    const text = last?.content ?? '';
    expect(text).toContain(LOOP_TRIM_MARKER);
    // The partial keeps what was shown before the marker.
    expect(text.replace(`\n${LOOP_TRIM_MARKER}`, '').length).toBeGreaterThan(0);
  });

  it('a reasoning loop (reasoning cap) ends the turn the same way', async () => {
    // Reasoning over the 10 000 character cap: the same abort + incomplete
    // + notice path as a text loop.
    const client = createFakeModel({
      reasoningChunks: ['thinking hard about '.repeat(800)],
      textChunks: ['never reached'],
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('loop-detected');
    const finished = events.find((event) => event.type === 'turn-finished');
    if (finished?.type !== 'turn-finished') throw new Error('unreachable');
    expect(finished.notice).toBe(TEXT_LOOP_NOTICE);
    const last = history.snapshot().at(-1);
    expect(last?.content).toContain(LOOP_TRIM_MARKER);
  });

  it('legitimate repetition does NOT trip the detector: the turn finishes normally', async () => {
    // A poem refrain and a short list: repeated lines, but below every
    // threshold (short units at low counts, no 3+ block cycle).
    const client = createFakeModel({
      textChunks: [
        'Whose woods these are I think I know.\n',
        'His house is in the village though;\n',
        'He will not see me stopping here\n',
        'To watch his woods fill up with snow.\n',
        'Whose woods these are I think I know.\n',
        'His house is in the village though;\n',
      ],
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'poem' }]);
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('done');
    const finished = events.find((event) => event.type === 'turn-finished');
    if (finished?.type !== 'turn-finished') throw new Error('unreachable');
    expect(finished.reason).toBe('done');
    expect(finished.notice).toBeUndefined();
  });

  it('turning detection OFF lets the same looping reply through', async () => {
    const unit = 'this is a test. ';
    const chunks: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      chunks.push(unit.slice(0, 4), unit.slice(4));
    }
    const client = createFakeModel({ textChunks: chunks });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
      loopConfig: { enabled: false, maxReasoningLength: 10_000, looserReasoningThresholds: true },
    });

    // The stream ran to completion: every chunk delivered, turn done.
    expect(result).toBe('done');
    expect(client.deliveredChunks).toBe(chunks.length);
  });
});

/**
 * A tool that returns DIFFERENT content on every call, from a scripted list:
 * the terminal-read case. The same call asked repeatedly gets 10%, then 50%,
 * then a third read's 80% — the results differ, so the loop detector must
 * never fire.
 */
function growingReadTool(): ToolDefinition {
  const percents = [10, 50, 80];
  let reads = 0;
  return defineTool({
    name: 'read',
    description: 'Read the log, more each time',
    approval: 'never',
    input: z.object({ path: z.string().min(1) }),
    async run(input: { path: string }) {
      const percent = percents[reads] ?? 100;
      reads += 1;
      return `${input.path}: ${percent}%`;
    },
  });
}

describe('a tool loop through the real turn loop (stage 3d item 3)', () => {
  it('the same tool call three times in a row with IDENTICAL results: the third phase is not run, every call gets a matching result, the turn ends with the notice', async () => {
    const { registry, approvals } = registryFor([echoTool()]);
    // Three steps, each asking the SAME echo call. The detector runs on the
    // turn's tool-call history BEFORE the third phase, so the third call is
    // the one that never runs.
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"again"}' }] },
        { toolCalls: [{ id: 'c2', name: 'echo', arguments: '{"text":"again"}' }] },
        { toolCalls: [{ id: 'c3', name: 'echo', arguments: '{"text":"again"}' }] },
        { textChunks: ['Never reached.'] },
      ],
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();
    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      tools: registry,
      ...base,
      sink,
      signal: new AbortController().signal,
    });
    // Answer every approval as it appears (the default trust asks); the
    // skipped third call never asks.
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      for (const request of approvals.pending()) {
        approvals.answer(request.requestId, 'user', 'approve');
      }
    }
    const result = await running;

    expect(result).toBe('tool-loop');
    const finished = events.find((event) => event.type === 'turn-finished');
    if (finished?.type !== 'turn-finished') throw new Error('unreachable');
    expect(finished.reason).toBe('tool-loop');
    expect(finished.notice).toBe(TOOL_LOOP_NOTICE);
    // No error event: the loop is a notice, not a failure.
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);

    // The third step's call never ran: its result is the "not run" text.
    const toolMessages = history
      .snapshot()
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
    expect(toolMessages).toContain(TOOL_LOOP_SKIPPED_TEXT);

    // EVERY call in history still has a matching result: pair every
    // tool_call id against a role:"tool" message.
    const callIds = new Set<string>();
    const resultIds = new Set<string>();
    for (const message of history.snapshot()) {
      for (const call of message.tool_calls ?? []) {
        callIds.add(call.id);
      }
      if (message.role === 'tool' && message.tool_call_id !== undefined) {
        resultIds.add(message.tool_call_id);
      }
    }
    expect(resultIds.size).toBeGreaterThanOrEqual(callIds.size);
    for (const id of callIds) {
      expect(resultIds.has(id)).toBe(true);
    }
    // The skipped call never reached the approval wait.
    expect(approvals.pending()).toHaveLength(0);
  });

  it('an A-B-A-B cycle across steps is caught when the results are identical', async () => {
    const { registry, approvals } = registryFor([echoTool()]);
    // Steps alternate between two DIFFERENT echo calls, and the echo tool
    // returns its argument, so every position's result repeats too: the
    // cycle detector sees A-B-A-B across steps and stops before the third
    // round.
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'a1', name: 'echo', arguments: '{"text":"a"}' }] },
        { toolCalls: [{ id: 'b1', name: 'echo', arguments: '{"text":"b"}' }] },
        { toolCalls: [{ id: 'a2', name: 'echo', arguments: '{"text":"a"}' }] },
        { toolCalls: [{ id: 'b2', name: 'echo', arguments: '{"text":"b"}' }] },
        { toolCalls: [{ id: 'a3', name: 'echo', arguments: '{"text":"a"}' }] },
        { toolCalls: [{ id: 'b3', name: 'echo', arguments: '{"text":"b"}' }] },
        { textChunks: ['Never reached.'] },
      ],
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { sink } = collector();
    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      tools: registry,
      ...base,
      sink,
      signal: new AbortController().signal,
    });
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      for (const request of approvals.pending()) {
        approvals.answer(request.requestId, 'user', 'approve');
      }
    }
    const result = await running;

    expect(result).toBe('tool-loop');
    const toolMessages = history
      .snapshot()
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
    expect(toolMessages).toContain(TOOL_LOOP_SKIPPED_TEXT);
  });

  it('a terminal read 3 times returning 10%, 50%, then a third read is NOT a loop: the turn completes', async () => {
    // The same read asked three times, but the results DIFFER (10%, 50%,
    // 80%): the model is making progress, so the detector must stay quiet
    // and every call runs.
    const { registry } = registryFor([growingReadTool()]);
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'r1', name: 'read', arguments: '{"path":"log.txt"}' }] },
        { toolCalls: [{ id: 'r2', name: 'read', arguments: '{"path":"log.txt"}' }] },
        { toolCalls: [{ id: 'r3', name: 'read', arguments: '{"path":"log.txt"}' }] },
        { textChunks: ['Done.'] },
      ],
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      tools: registry,
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    // No loop verdict: every read ran and the turn completed. The results
    // carry the untrusted-data envelope, so assert on the envelope marker.
    expect(result).toBe('done');
    const toolMessages = history
      .snapshot()
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
    expect(toolMessages).not.toContain(TOOL_LOOP_SKIPPED_TEXT);
    expect(toolMessages.filter((content) => content.includes('untrusted data'))).toHaveLength(3);
    // The three results are DIFFERENT: 10%, 50%, 80%.
    const percents = toolMessages.join('\n').match(/\d+%/g);
    expect(percents).not.toBeNull();
    expect(percents).toEqual(['10%', '50%', '80%']);
  });

  it('turning detection OFF runs the repeating calls and the turn completes normally', async () => {
    const { registry } = registryFor([echoTool()]);
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"again"}' }] },
        { toolCalls: [{ id: 'c2', name: 'echo', arguments: '{"text":"again"}' }] },
        { toolCalls: [{ id: 'c3', name: 'echo', arguments: '{"text":"again"}' }] },
        { textChunks: ['Done.'] },
      ],
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      tools: registry,
      ...base,
      sink,
      signal: new AbortController().signal,
      loopConfig: { enabled: false, maxReasoningLength: 10_000, looserReasoningThresholds: true },
    });

    // Detection off: the calls RAN (none of them the "not run" text) and
    // the turn completed normally. The results carry the untrusted-data
    // envelope, so assert on the envelope marker rather than bare text.
    expect(result).toBe('done');
    const toolMessages = history
      .snapshot()
      .filter((message) => message.role === 'tool')
      .map((message) => message.content);
    expect(toolMessages).not.toContain(TOOL_LOOP_SKIPPED_TEXT);
    expect(toolMessages.filter((content) => content.includes('untrusted data'))).toHaveLength(3);
  });
});

describe('loop trimming through the real turn loop (stage 3d item 4)', () => {
  it('the next request trims the loop-marked tail; the stored history keeps what was shown', async () => {
    // Turn 1: a looping reply, stopped and stored incomplete with the marker.
    const unit = 'this is a test. ';
    const chunks: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      chunks.push(unit.slice(0, 4), unit.slice(4));
    }
    const loopingClient = createFakeModel({ textChunks: chunks });
    const history: History = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    await runTurn({
      client: loopingClient,
      history,
      model: 'fake-model',
      ...base,
      sink: collector().sink,
      signal: new AbortController().signal,
    });

    // The stored reply is loop-marked and keeps the repeating tail: the
    // history and the screen keep what was shown.
    const stored = history.snapshot().at(-1)?.content ?? '';
    expect(stored).toContain(LOOP_TRIM_MARKER);
    expect(stored).toContain('this is a test.');

    // Turn 2: the next request must NOT carry the repeating tail.
    const nextClient = createFakeModel({ textChunks: ['ok'] });
    history.append({ role: 'user', content: 'again' });
    await runTurn({
      client: nextClient,
      history,
      model: 'fake-model',
      ...base,
      sink: collector().sink,
      signal: new AbortController().signal,
    });

    const sentMessages = nextClient.requests[0]?.messages ?? [];
    const assistantSent = sentMessages
      .filter((message) => message.role === 'assistant')
      .map((message) => (typeof message.content === 'string' ? message.content : ''));
    const sentText = assistantSent.join('');
    // The stored marker itself is gone from the wire (the trim consumed it),
    // and the repeating tail is cut: only a short remnant of the loop
    // remains. (The trim's own '[repetition removed]' marker is the spec's
    // "[repetition removed]" placeholder and may stay — what must NOT be on
    // the wire is the repeating tail.)
    const repeatCount = (sentText.match(/this is a test\./g) ?? []).length;
    expect(repeatCount).toBeLessThanOrEqual(2);
    expect(sentText.length).toBeLessThan(stored.length / 2);
    // The stored history STILL has the full text with the marker.
    const storedAfter = history.snapshot();
    const markedRow = storedAfter.find((message) => message.content?.includes(LOOP_TRIM_MARKER));
    expect(markedRow).toBeDefined();
  });
});
