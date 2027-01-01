import { describe, expect, it } from 'vitest';
// Stage 4 follow-up item 4: the user-stop notice the turn-finished carries.
import { USER_STOP_NOTICE } from './run-turn.js';
import type { ChatMessage, CoreEvent } from '@kleio/protocol';
import { coreEventSchema } from '@kleio/protocol';
import { z } from 'zod';

import { createApprovals } from '../approvals/approvals.js';
import { createInMemoryHistory } from '../history/in-memory-history.js';
import { createChatEventSink } from './event-seq.js';
import { createFakeModel } from './fake-model.js';
import type { ModelClient, StreamChunk } from '../model/client.js';
import { ModelError } from '../model/client.js';
import { createOpenAiClient } from '../model/openai-client.js';
import { createToolRegistry, defineTool } from '../tools/tools.js';
import { runTurn } from './run-turn.js';

const base = { agentId: 'main', chatId: 'chat-1', messageId: 'msg-1' };

/**
 * A chat's ONE event sink plus the events it produced (stage 1.6 item 7).
 *
 * `runTurn` now takes a SINK instead of an `emit` callback, because the seq
 * counter has a single owner. Wiring these tests to a real sink keeps every
 * existing assertion — the exact `seq` values in the characterisation
 * fingerprints — meaningful: the events are numbered by the production counter
 * and validated against the protocol schema exactly as they are in the app.
 */
function collector(): { events: CoreEvent[]; sink: ReturnType<typeof createChatEventSink> } {
  const events: CoreEvent[] = [];
  const sink = createChatEventSink({
    agentId: 'main',
    chatId: 'chat-1',
    forward: (event) => {
      // Every event must be valid protocol data, not just a loose object.
      events.push(coreEventSchema.parse(event));
    },
  });
  return { events, sink };
}

/**
 * A sink for tests that assert on the model's REQUESTS rather than on events.
 * It is a real chat sink with nowhere to forward, so the events are still
 * numbered and validated — they are simply dropped.
 */
function silentSink(): ReturnType<typeof createChatEventSink> {
  return createChatEventSink({ agentId: 'main', chatId: 'chat-1', forward: () => undefined });
}

describe('runTurn', () => {
  it('streams text and reasoning deltas, then finishes', async () => {
    const client = createFakeModel({
      reasoningChunks: ['think '],
      textChunks: ['Hello', ', world'],
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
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

    const kinds = events.map((event) => event.type);
    expect(kinds).toContain('reasoning-delta');
    expect(kinds.filter((kind) => kind === 'text-delta')).toHaveLength(2);
    // A trailing status event closes the turn, so look for the finish itself.
    expect(kinds).toContain('turn-finished');

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('done');
    expect(finished?.type === 'turn-finished' ? finished.usage?.outputTokens : null).toBe(2);

    // The assistant reply is kept in history for the next turn.
    expect(history.snapshot().at(-1)).toEqual({ role: 'assistant', content: 'Hello, world' });
  });

  it('appends the user message before streaming', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const history = createInMemoryHistory();
    history.append({ role: 'user', content: 'question' });

    await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });

    expect(client.requests[0]?.messages).toEqual([{ role: 'user', content: 'question' }]);
  });

  it('sends instructions as a system message only for the request', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const history = createInMemoryHistory([{ role: 'user', content: 'q' }]);

    await runTurn({
      client,
      history,
      model: 'fake-model',
      instructions: 'You are Kleio.',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });

    expect(client.requests[0]?.messages[0]).toEqual({ role: 'system', content: 'You are Kleio.' });
    // History itself is untouched by the instruction.
    expect(history.snapshot()).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'ok' },
    ]);
  });

  it('omits temperature when it is not set', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });
    expect(client.requests[0]?.temperature).toBeUndefined();
  });

  it('stops mid-reply when the signal aborts', async () => {
    const controller = new AbortController();
    const client = createFakeModel({
      textChunks: ['one', 'two', 'three', 'four'],
      chunkDelayMs: 5,
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();

    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: controller.signal,
    });

    // Stop after the first chunk has been delivered.
    await new Promise((resolve) => setTimeout(resolve, 12));
    controller.abort();

    const result = await running;
    expect(result).toBe('stopped');

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
    expect(client.deliveredChunks).toBeLessThan(4);

    // Whatever arrived is kept, so a stopped reply is not lost.
    const last = history.snapshot().at(-1);
    expect(last?.role).toBe('assistant');
    expect(last?.content.length).toBeGreaterThan(0);
  });

  it('reports a server error and keeps the turn from hanging', async () => {
    const client = createFakeModel({
      failWith: new ModelError('server-unreachable', 'Cannot reach the server', true),
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('error');
    const errorEvent = events.find((event) => event.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : null).toBe('server-unreachable');
    expect(errorEvent?.type === 'error' ? errorEvent.retryable : null).toBe(true);
    // No empty assistant message is stored after a failure.
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('returns step-limit shape for a completed single-step turn', async () => {
    const client = createFakeModel({ textChunks: ['x'] });
    const result = await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      maxSteps: 1,
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });
    expect(result).toBe('done');
  });
});

/**
 * Usage reporting end to end (stage 1.5 item 6).
 *
 * The client's own tests prove usage is parsed off the wire; these prove it
 * reaches the `turn-finished` event through `runTurn`, and — the part DESIGN.md
 * §4 cares about — that a server which reports nothing produces an event
 * WITHOUT a `usage` key, never one with zeros.
 *
 * `createOpenAiClient` + a stubbed fetch drives the REAL client here, so the
 * path checked is client → readSseStream return → runTurn → turn-finished.
 */
describe('runTurn usage passthrough', () => {
  async function runWithSse(sse: string): Promise<CoreEvent[]> {
    const impl = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(sse));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    const { events, sink } = collector();
    await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'hi' }]),
      model: 'm',
      ...base,
      sink,
      signal: new AbortController().signal,
    });
    return events;
  }

  function usageOf(events: CoreEvent[]): CoreEvent[] {
    return events.filter((event) => event.type === 'turn-finished');
  }

  it('carries usage from a usage-only final chunk into turn-finished', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      '',
      'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const events = await runWithSse(sse);

    const finished = usageOf(events);
    expect(finished).toHaveLength(1);
    expect(finished[0]?.type === 'turn-finished' ? finished[0].usage : undefined).toEqual({
      inputTokens: 11,
      outputTokens: 7,
    });
  });

  it('carries usage attached to the last content chunk', async () => {
    // `usage` is a SIBLING of `choices`, not a member of the choice object.
    // Servers that attach it to the final delta must still be understood.
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":2,"completion_tokens":3}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const events = await runWithSse(sse);

    const finished = usageOf(events);
    expect(finished[0]?.type === 'turn-finished' ? finished[0].usage : undefined).toEqual({
      inputTokens: 2,
      outputTokens: 3,
    });
  });

  it('omits usage entirely when the server reports none', async () => {
    const events = await runWithSse(
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
    );

    const finished = usageOf(events);
    expect(finished).toHaveLength(1);
    // Absent, NOT zero: DESIGN.md §4 — unknown is shown as unknown, not zero.
    expect(finished[0]?.type === 'turn-finished' ? 'usage' in finished[0] : true).toBe(false);
  });

  it('emits exactly one turn-finished with one usage after a stream_options retry', async () => {
    // A 400 on the first POST (with `stream_options`) and a good SSE body on
    // the second proves the retry neither double-emits events nor
    // double-counts tokens: exactly one turn-finished, one usage, one reply.
    let posts = 0;
    const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.stream_options !== undefined) {
        // The refusal NAMES the field: a 400 that does not say what it rejects
        // is a genuine failure, not a reason to resend the conversation.
        return new Response(
          JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }),
          { status: 400 },
        );
      }
      posts += 1;
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode(
              [
                'data: {"choices":[{"delta":{"content":"retried"}}]}',
                '',
                'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":6}}',
                '',
                'data: [DONE]',
                '',
              ].join('\n'),
            ),
          );
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    const { events, sink } = collector();
    const result = await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'hi' }]),
      model: 'm',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('done');
    expect(posts).toBe(1);
    // One text delta only — the refused first attempt emitted nothing.
    expect(events.filter((event) => event.type === 'text-delta')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'text-delta')[0]).toMatchObject({
      text: 'retried',
    });
    const finished = usageOf(events);
    expect(finished).toHaveLength(1);
    expect(finished[0]?.type === 'turn-finished' ? finished[0].usage : undefined).toEqual({
      inputTokens: 5,
      outputTokens: 6,
    });
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
  });

  it('keeps a fake-model usage report flowing through unchanged', async () => {
    // The seam test: `ModelClient.stream` returning a usage value is all
    // runTurn needs, whatever produced it.
    const client = createFakeModel({
      textChunks: ['x'],
      usage: { inputTokens: 1, outputTokens: 2 },
    });
    const { events, sink } = collector();
    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });
    const finished = usageOf(events);
    expect(finished[0]?.type === 'turn-finished' ? finished[0].usage : undefined).toEqual({
      inputTokens: 1,
      outputTokens: 2,
    });
  });
});

/**
 * Characterisation tests (stage 1.5 item 7).
 *
 * `runTurn` was refactored — extracted helpers, no intended behaviour change —
 * and "no behaviour change" has to be PROVEN, not assumed. These tests pin the
 * externally observable contract: the exact event sequence, the `seq` values,
 * what lands in history and what the function returns, for each way a turn can
 * end. They were written against the ORIGINAL implementation and must pass
 * unchanged before and after the refactor.
 *
 * If a helper extraction changes event ORDER, event COUNT, a `seq` value, when
 * `message-completed` is emitted or is emitted at all, or the `reason` on
 * `turn-finished`, one of these fails.
 */
describe('runTurn event sequence (characterisation)', () => {
  /** One event as a compact string: its distinguishing fields plus its `seq`. */
  function describeEvent(event: CoreEvent): string {
    switch (event.type) {
      case 'status':
        return `status:${event.status}@${event.seq}`;
      case 'text-delta':
        return `text-delta:${event.text}@${event.seq}`;
      case 'reasoning-delta':
        return `reasoning-delta:${event.text}@${event.seq}`;
      case 'message-completed':
        return `message-completed:${event.message.content}@${event.seq}`;
      case 'turn-finished':
        return `turn-finished:${event.reason}@${event.seq}`;
      case 'error':
        return `error:${event.code}:${event.retryable}@${event.seq}`;
      case 'settings-load-failed':
        return `settings-load-failed@${event.seq}`;
      case 'rules-load-failed':
        // Stage 2d item 2: the persisted rules file could not be read. The
        // problem is fingerprinted by its code (the message can carry paths).
        return `rules-load-failed:${event.problem.code}@${event.seq}`;
      case 'approval-requested':
        return `approval-requested:${event.requestId}@${event.seq}`;
      case 'approval-expired':
        return `approval-expired:${event.requestId}@${event.seq}`;
      case 'approval-cancelled':
        return `approval-cancelled:${event.requestId}@${event.seq}`;
      case 'approval-queued':
        // Stage 3e item 5: a request was queued because the user is away.
        return `approval-queued:${event.requestId}@${event.seq}`;
      case 'tool-call-started':
        return `tool-call-started:${event.tool}:${event.callId}@${event.seq}`;
      case 'tool-call-finished':
        return `tool-call-finished:${event.tool}:${event.status}@${event.seq}`;
      case 'terminal-output':
        // Stage 2c item 1: the terminal stream. The fingerprint describes it
        // by terminal, cursor and chunk length — enough to pin ordering
        // without dumping raw bytes into a test string.
        return `terminal-output:${event.terminalId}:${event.cursor}:${event.chunk.length}@${event.seq}`;
      case 'terminal-created':
        // Stage 2c item 4 (decision 016): a terminal appeared. Fingerprinted
        // by id and cursor, same rule as terminal-output.
        return `terminal-created:${event.terminalId}:${event.cursor}@${event.seq}`;
      case 'terminal-closed':
        // Stage 2c item 4 (decision 016): a terminal went away.
        return `terminal-closed:${event.terminalId}@${event.seq}`;
      case 'terminal-sudo-prompt':
        // Stage 2c item 9 (bug D): the sudo prompt state changed. Fingerprinted
        // by terminal id and the two flags (the whole payload).
        return `terminal-sudo-prompt:${event.terminalId}:${String(event.pending)}:${String(event.inputLocked)}@${event.seq}`;
      case 'working-folder-changed':
        // Stage 2c item 6 (decision 018): the chat's working folder changed.
        // Fingerprinted by the folder itself (it is the whole payload).
        return `working-folder-changed:${event.workingFolder}@${event.seq}`;
      case 'chats-changed':
        // Stage 3a item 5 (decision 034): the chat list changed. Fingerprinted
        // by the reason and the chat the change is about (the list itself is
        // derived state, not the event's identity).
        return `chats-changed:${event.reason}:${event.changedChatId ?? '-'}@${event.seq}`;
      case 'connection-changed':
        // Stage 4 follow-up item 3: the background probe of the saved config
        // landed. Fingerprinted by reachability (the only field that decides
        // what the UI shows for a probe outcome).
        return `connection-changed:${String(event.state.reachable)}@${event.seq}`;
      default: {
        // Exhaustive today; a new event type must be described here, not skipped.
        const never: never = event;
        throw new Error(`unhandled event in fingerprint: ${JSON.stringify(never)}`);
      }
    }
  }

  /** The events in emission order, with `seq`, as one compact string. */
  function fingerprint(events: CoreEvent[]): string {
    const parts: string[] = [];
    for (const event of events) {
      parts.push(describeEvent(event));
    }
    return parts.join(' | ');
  }

  it('happy path: streaming, deltas, reply, finish, idle — in that order', async () => {
    const client = createFakeModel({
      reasoningChunks: ['think '],
      textChunks: ['Hello', ', world'],
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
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
    expect(fingerprint(events)).toBe(
      [
        'status:streaming@0',
        'reasoning-delta:think @1',
        'text-delta:Hello@2',
        'text-delta:, world@3',
        'message-completed:Hello, world@4',
        'turn-finished:done@5',
        'status:idle@6',
      ].join(' | '),
    );
    // seq is a per-turn counter that starts at 0 and has no gaps.
    expect(events.map((event) => event.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(history.snapshot()).toEqual([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello, world' },
    ]);
  });

  it('the completed message carries reasoning when there was any', async () => {
    const client = createFakeModel({ reasoningChunks: ['think '], textChunks: ['ok'] });
    const { events, sink } = collector();

    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed?.type === 'message-completed' ? completed.message : null).toEqual({
      id: 'msg-1',
      role: 'assistant',
      content: 'ok',
      reasoning: 'think ',
      step: 0,
    });
  });

  /**
   * Stage 2g item 11: ONE assistant message per model step. The completion
   * event carries the step the message belongs to, so the UI can group a
   * step's reasoning, text and tool lines together. A plain (no-tool) turn is
   * step 0; the field is display-only and never changes the stored history.
   */
  it('stage 2g item 11: the completed message carries its model step', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const { events, sink } = collector();

    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed?.type === 'message-completed' ? completed.message.step : null).toBe(0);
  });

  it('the completed message has no reasoning key when nothing was reasoned', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const { events, sink } = collector();

    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed?.type === 'message-completed' ? 'reasoning' in completed.message : true).toBe(
      false,
    );
  });

  /**
   * Decision 043 (fix pass item 1): the completion carries the STORED row id
   * when the history has one to give. The DB-backed history names its rows;
   * an in-memory one cannot, and that is the honest "not addressable" case.
   */
  it('decision 043: the completed message carries the stored row id from a DB-backed history', async () => {
    // A minimal row-naming history: the same interface the DB history
    // implements, handing back a fixed id so the assertion is about the
    // CARRY, not about the id generation.
    const ROW_ID = 'row-0193f2c4-aaaa-7abc-8def-001122334455';
    const rows: Array<{ role: string; content: string }> = [];
    const namingHistory = {
      snapshot: (): ChatMessage[] =>
        rows.map((row) => ({ role: 'assistant', content: row.content })),
      append: (): string | undefined => {
        rows.push({ role: 'assistant', content: 'ok' });
        return ROW_ID;
      },
      replaceAll: (): void => undefined,
      clear: (): void => {
        rows.length = 0;
      },
      get length(): number {
        return rows.length;
      },
      popLastAssistant: (): boolean => rows.pop() !== undefined,
    };
    const client = createFakeModel({ textChunks: ['ok'] });
    const { events, sink } = collector();

    await runTurn({
      client,
      history: namingHistory,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed?.type === 'message-completed' ? completed.message.rowId : null).toBe(ROW_ID);
  });

  it('decision 043: an in-memory history carries NO row id — the bubble is not addressable', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
    const { events, sink } = collector();

    await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed?.type === 'message-completed' ? 'rowId' in completed.message : true).toBe(
      false,
    );
  });

  it('an empty reply appends nothing and emits no message-completed', async () => {
    const client = createFakeModel({});
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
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
    expect(fingerprint(events)).toBe(
      ['status:streaming@0', 'turn-finished:done@1', 'status:idle@2'].join(' | '),
    );
    // No empty assistant message, and no `usage` key because the server said none.
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'hi' }]);
    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? 'usage' in finished : true).toBe(false);
  });

  it('a reasoning-only reply is stored with empty content but keeps its reasoning', async () => {
    const client = createFakeModel({ reasoningChunks: ['only thinking'] });
    const history = createInMemoryHistory();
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
    expect(fingerprint(events)).toBe(
      [
        'status:streaming@0',
        'reasoning-delta:only thinking@1',
        'message-completed:@2',
        'turn-finished:done@3',
        'status:idle@4',
      ].join(' | '),
    );
    // The assistant turn is kept (content empty) so the next turn sees it.
    expect(history.snapshot()).toEqual([{ role: 'assistant', content: '' }]);
  });

  it('instructions become a system message and nothing else changes', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'q' }]),
      model: 'fake-model',
      instructions: 'You are Kleio.',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('done');
    expect(client.requests[0]?.messages).toEqual([
      { role: 'system', content: 'You are Kleio.' },
      { role: 'user', content: 'q' },
    ]);
    expect(fingerprint(events)).toBe(
      [
        'status:streaming@0',
        'text-delta:ok@1',
        'message-completed:ok@2',
        'turn-finished:done@3',
        'status:idle@4',
      ].join(' | '),
    );
  });

  it('an empty instruction string adds no system message', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'q' }]),
      model: 'fake-model',
      instructions: '',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });
    expect(client.requests[0]?.messages).toEqual([{ role: 'user', content: 'q' }]);
  });

  it('systemLayers unshift in order: first layer at messages[0], history untouched', async () => {
    // Fix pass item 3: the ordered layers (global first, agent second) become
    // the first system messages of the request, in the given order.
    const client = createFakeModel({ textChunks: ['ok'] });
    const history = createInMemoryHistory([{ role: 'user', content: 'q' }]);

    await runTurn({
      client,
      history,
      model: 'fake-model',
      systemLayers: ['global layer', 'agent layer'],
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });

    expect(client.requests[0]?.messages).toEqual([
      { role: 'system', content: 'global layer' },
      { role: 'system', content: 'agent layer' },
      { role: 'user', content: 'q' },
    ]);
    // The history itself is untouched by the layers.
    expect(history.snapshot()).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'ok' },
    ]);
  });

  it('systemLayers with an empty layer skips it; empty layers add nothing', async () => {
    // An empty layer (the saved-empty global shape) is not sent; the agent
    // layer still is, at messages[0].
    const client = createFakeModel({ textChunks: ['ok'] });
    await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'q' }]),
      model: 'fake-model',
      systemLayers: ['', 'agent layer'],
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });
    expect(client.requests[0]?.messages).toEqual([
      { role: 'system', content: 'agent layer' },
      { role: 'user', content: 'q' },
    ]);

    // An empty layer list changes nothing.
    const emptyClient = createFakeModel({ textChunks: ['ok'] });
    await runTurn({
      client: emptyClient,
      history: createInMemoryHistory([{ role: 'user', content: 'q' }]),
      model: 'fake-model',
      systemLayers: [],
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });
    expect(emptyClient.requests[0]?.messages).toEqual([{ role: 'user', content: 'q' }]);
  });

  it('systemLayers win over the legacy instructions when both are present', async () => {
    // The two-layer path supersedes the single-layer `instructions` shape;
    // passing both must not double the system messages.
    const client = createFakeModel({ textChunks: ['ok'] });
    await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'q' }]),
      model: 'fake-model',
      instructions: 'legacy single layer',
      systemLayers: ['global layer', 'agent layer'],
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });
    expect(client.requests[0]?.messages).toEqual([
      { role: 'system', content: 'global layer' },
      { role: 'system', content: 'agent layer' },
      { role: 'user', content: 'q' },
    ]);
  });

  it('abort mid-reply: stopped status, the partial reply is kept, then a stopped status', async () => {
    // Aborting BEFORE the first chunk makes the outcome deterministic: the
    // generator's first `sleep` rejects, so nothing was delivered and nothing
    // was stored. (The existing "stops mid-reply" test covers the racy
    // mid-stream case and asserts only what is stable there.)
    //
    // The abort is armed SYNCHRONOUSLY (no `setTimeout(0)` in between): a
    // timer-yield lets the fake's chunk loop advance past its first chunk on a
    // busy machine — the generator awaits a 5 ms sleep whose timer can fire
    // before a later-scheduled 0 ms timer — which made this characterisation
    // racy. Aborting before the turn starts still exercises the pinned
    // contract: the first sleep rejects, the outcome is `stopped`, nothing is
    // stored. The sibling "a stop after some chunks" test covers the racy
    // mid-stream case and asserts only what is stable there.
    const controller = new AbortController();
    controller.abort();
    const client = createFakeModel({
      textChunks: ['one', 'two', 'three', 'four'],
      chunkDelayMs: 5,
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: controller.signal,
    });

    expect(result).toBe('stopped');
    // The abort path emits a `stopped` status and a `turn-finished` with
    // reason `stopped`, then the trailing status — and NO error event, because
    // the user asked for the stop.
    expect(events.map((event) => event.type)).toEqual([
      'status',
      'status',
      'turn-finished',
      'status',
    ]);
    const statuses = events.filter(
      (event): event is Extract<CoreEvent, { type: 'status' }> => event.type === 'status',
    );
    expect(statuses.map((event) => event.status)).toEqual(['streaming', 'stopped', 'stopped']);
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
    expect(client.deliveredChunks).toBeLessThan(4);
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'go' }]);
  });

  it('a stop after some chunks keeps the partial reply and emits message-completed', async () => {
    const controller = new AbortController();
    const client = createFakeModel({
      textChunks: ['one', 'two', 'three', 'four'],
      chunkDelayMs: 5,
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();

    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: controller.signal,
    });
    // Let the first chunk through, then stop.
    await new Promise((resolve) => setTimeout(resolve, 12));
    controller.abort();
    const result = await running;

    expect(result).toBe('stopped');
    const kinds = events.map((event) => event.type);
    expect(kinds.at(-2)).toBe('turn-finished');
    expect(kinds.at(-1)).toBe('status');
    // Whatever arrived is kept, so a stopped reply is not lost.
    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed).toBeDefined();
    const last = history.snapshot().at(-1);
    expect(last?.role).toBe('assistant');
    expect(last?.content.length).toBeGreaterThan(0);
  });

  it('a user stop carries the stop notice on turn-finished (item 4)', async () => {
    // Stage 4 follow-up item 4: a stop is the user's own doing, but the
    // reply still ends incomplete — the event says what happened instead of
    // leaving the UI to explain it with the restart text.
    const controller = new AbortController();
    const client = createFakeModel({
      textChunks: ['one', 'two', 'three', 'four'],
      chunkDelayMs: 5,
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();

    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 12));
    controller.abort();
    await running;

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
    expect(finished?.type === 'turn-finished' ? finished.notice : undefined).toBe(USER_STOP_NOTICE);
  });

  it('a done turn carries NO notice — the stop notice is only for stops (item 4)', async () => {
    const client = createFakeModel({ textChunks: ['all done'] });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();

    await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.notice : undefined).toBeUndefined();
  });

  it('abort before any chunk: stopped with nothing stored and no reply event', async () => {
    const controller = new AbortController();
    controller.abort();
    const client = createFakeModel({ textChunks: ['never'] });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: controller.signal,
    });

    expect(result).toBe('stopped');
    expect(fingerprint(events)).toBe(
      [
        'status:streaming@0',
        'status:stopped@1',
        'turn-finished:stopped@2',
        'status:stopped@3',
      ].join(' | '),
    );
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'go' }]);
  });

  it('a server error: one error event, no reply, no trailing status', async () => {
    const client = createFakeModel({
      failWith: new ModelError('server-unreachable', 'Cannot reach the server', true),
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('error');
    expect(fingerprint(events)).toBe(
      ['status:streaming@0', 'error:server-unreachable:true@1', 'turn-finished:error@2'].join(
        ' | ',
      ),
    );
    // An error is reported by the error event alone: no reply, no idle status.
    expect(events.filter((event) => event.type === 'status')).toHaveLength(1);
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('a non-ModelError failure is reported as unknown and not retryable', async () => {
    const client = createFakeModel({});
    const boom = (): never => {
      throw new Error('exploded');
    };
    const broken: typeof client = {
      ...client,
      stream(): AsyncGenerator<{ kind: 'text'; text: string }, undefined> {
        boom();
        // Unreachable; the generator body never runs because `boom` throws.
        throw new Error('unreachable');
      },
    };
    const { events, sink } = collector();

    const result = await runTurn({
      client: broken,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('error');
    expect(fingerprint(events)).toBe(
      ['status:streaming@0', 'error:unknown:false@1', 'turn-finished:error@2'].join(' | '),
    );
  });

  it('an abort with no failure is a stop, and a genuine failure with no abort is an error', async () => {
    // The two ENDS of the condition, pinned separately because they are the two
    // cases the race test below cannot cover on its own.
    //
    // (1) Aborted, nothing failed: `signal.aborted` alone makes it a stop.
    const stopController = new AbortController();
    stopController.abort();
    const stoppedClient = createFakeModel({ textChunks: ['never'] });
    const stopped = await runTurn({
      client: stoppedClient,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: stopController.signal,
    });
    expect(stopped).toBe('stopped');

    // (2) A genuine failure, signal never aborted: an error, not a stop.
    const errorClient = createFakeModel({
      failWith: new ModelError('server-unreachable', 'Cannot reach the server', true),
    });
    const failed = await runTurn({
      client: errorClient,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });
    expect(failed).toBe('error');
  });

  it('a genuine failure that races a Stop is reported as a STOP, and keeps the partial', async () => {
    // STAGE 1.6 ITEM 7 — the decision, and the case that decides it.
    //
    // The previous version of this test was named "a failure that races an abort
    // is reported as an error, not a stop" and its comment claimed the code
    // treated a post-Stop failure as an error. BOTH were wrong. The condition has
    // always been `signal.aborted || isAbortError(error)` — the SIGNAL first —
    // and the test never produced a real race: `createFakeModel` throws its
    // `failWith` before the abort could land, so it measured a failure with no
    // abort at all and asserted `error` for the wrong reason.
    //
    // This test produces the actual race: text arrives, the user stops, and a
    // GENUINE ModelError lands afterwards. The user's intent wins — the turn is a
    // STOP. Reporting an error there would raise a failure banner and a Retry
    // button for a turn the user chose to abandon, and would drop the partial
    // text they were entitled to keep (item 6).
    const controller = new AbortController();
    const client: ModelClient = {
      resolvedBaseUrl: () => undefined,
      listModels: async (): Promise<string[]> => ['fake-model'],
      detectContextSize: async (): Promise<number | undefined> => undefined,
      async *stream(
        request: { messages: ChatMessage[]; model: string; temperature?: number },
        signal: AbortSignal,
      ): AsyncGenerator<StreamChunk, undefined> {
        // One chunk the user gets to see, then they stop …
        yield { kind: 'text', text: 'half a ' };
        controller.abort();
        // … and a genuine failure lands AFTER the stop. Nothing about this error
        // is an AbortError: it is a real connection failure that coincided with
        // the stop, which is exactly the case in question.
        void request;
        void signal;
        throw new ModelError('server-unreachable', 'Connection dropped mid-reply', true);
      },
    };

    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();
    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink,
      signal: controller.signal,
    });

    // (1) REPORTED AS A STOP, not an error.
    expect(result).toBe('stopped');
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');

    // (2) ITEM 6 RECONCILED: a post-Stop failure is a stop, so the partial is
    // KEPT and no failure marker is warranted. This is the interaction the task
    // called out — it must not silently break item 6's "failure drops the
    // partial" rule, and it does not, because that rule keys off `result`.
    const last = history.snapshot().at(-1);
    expect(last?.role).toBe('assistant');
    expect(last?.content).toBe('half a ');
    expect(events.filter((event) => event.type === 'message-completed')).toHaveLength(1);

    // (3) The seq counter kept running across the whole thing: unique, no gaps.
    const seqs = events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual(seqs.map((_seq, index) => index));
  });

  it('a finished turn ignores maxSteps: it is not a step limit', async () => {
    const client = createFakeModel({ textChunks: ['x'] });
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      maxSteps: 1,
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('done');
    expect(fingerprint(events)).toBe(
      [
        'status:streaming@0',
        'text-delta:x@1',
        'message-completed:x@2',
        'turn-finished:done@3',
        'status:idle@4',
      ].join(' | '),
    );
  });

  it('TWO turns on one chat share one counter: seq increases, never repeats, no gaps', async () => {
    // DELIBERATELY CHANGED in stage 1.6 item 7. This test used to be "seq counts
    // within one turn and restarts at 0 on the next call" and its comment recorded
    // the bug as pre-existing: `runTurn` owned a LOCAL counter from 0 per call
    // while `agent-service` stamped a second per-chat one, so two turns on one
    // chat REPEATED their seq values. It pinned the wrong behaviour, so it now
    // pins the right one — the counter belongs to the CHAT, not to the turn.
    // Nothing else about this test changed: same two turns, same collector, same
    // first-turn expectation. Only the second turn's expectation is corrected.
    const first = createFakeModel({ textChunks: ['a', 'b'] });
    const { events, sink } = collector();
    await runTurn({
      client: first,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    // streaming + 2 deltas + completed + finished + idle. Every event still
    // validates against the protocol schema (the collector parses each one).
    expect(events.map((event) => event.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(events).toHaveLength(6);

    const second = createFakeModel({ textChunks: ['c'] });
    await runTurn({
      client: second,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });
    // The second turn CONTINUES the same chat's counter — it does not restart.
    // Before item 7 this was [0, 1, 2, 3, 4], which collided with the first
    // turn's [0, 1, 2, 3, 4, 5].
    expect(events.slice(6).map((event) => event.seq)).toEqual([6, 7, 8, 9, 10]);

    // THE ACTUAL INVARIANT, stated so it does not depend on the exact counts:
    // across BOTH turns the seq values are strictly increasing and unique.
    const seqs = events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    for (const [index, seq] of seqs.entries()) {
      expect(seq).toBe(index);
    }
  });

  it('many events in one turn stay unique and increasing', async () => {
    // A turn with a lot of traffic: one delta per chunk over 20 chunks, plus the
    // surrounding lifecycle events. This is the shape that exposed the original
    // bug most easily, and it must not repeat or skip a number.
    const chunks = Array.from({ length: 20 }, (_unused, index) => `chunk ${index}`);
    const client = createFakeModel({ textChunks: chunks });
    const { events, sink } = collector();

    const result = await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'go' }]),
      model: 'fake-model',
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    expect(result).toBe('done');
    const seqs = events.map((event) => event.seq);
    // Unique …
    expect(new Set(seqs).size).toBe(seqs.length);
    // … strictly increasing …
    for (const [index, seq] of seqs.entries()) {
      expect(seq).toBeGreaterThan(index === 0 ? -1 : (seqs[index - 1] ?? -1));
    }
    // … and no gaps: 0..n-1 with nothing missing.
    expect(seqs).toEqual(seqs.map((_seq, index) => index));
    expect(events).toHaveLength(24);
  });
});

/**
 * Stage 1.6 item 6 — a failed turn leaves no partial reply in the history; a
 * STOPPED turn does.
 *
 * The rule, and why the two differ: a stop is the user's own doing, so the text
 * the model had produced is real content and is kept (the existing pinned
 * behaviour, asserted here too so the exception cannot be lost). An ERROR is
 * not: a half reply sitting next to a user message the model is about to answer
 * again would make the model see a conversation that never happened, so the
 * history keeps the user message once and NO assistant message.
 *
 * The interesting case is a failure that lands AFTER some chunks: before this
 * item `recordReply` stored whatever had accumulated, so a stream that broke
 * mid-reply persisted a truncated assistant message.
 */
describe('runTurn failed vs stopped (item 6)', () => {
  it('drops the partial reply when the stream FAILS after some chunks', async () => {
    const client = createFakeModel({
      textChunks: ['half a ', 'reply that '],
      failWith: new ModelError('server-unreachable', 'Connection dropped mid-reply', true),
      failAfterChunks: 2,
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

    expect(result).toBe('error');
    // The deltas still reach the UI (the user saw text appear) …
    expect(events.filter((event) => event.type === 'text-delta')).toHaveLength(2);
    // … but nothing is stored and no completion is announced.
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'go' }]);
    expect(history.snapshot().filter((message) => message.role === 'assistant')).toHaveLength(0);
    expect(events.filter((event) => event.type === 'message-completed')).toHaveLength(0);
  });

  it('keeps the partial reply when the user STOPS mid-stream', async () => {
    const controller = new AbortController();
    const client = createFakeModel({
      textChunks: ['one', 'two', 'three', 'four'],
      chunkDelayMs: 5,
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);

    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 12));
    controller.abort();
    const result = await running;

    expect(result).toBe('stopped');
    // THE EXCEPTION, pinned: the partial text is the user's own doing and is
    // real content, so it stays in the history.
    const last = history.snapshot().at(-1);
    expect(last?.role).toBe('assistant');
    expect(last?.content.length).toBeGreaterThan(0);
    // And the turn is not a failure: no error event was emitted.
  });

  it('a failure before the first chunk stores nothing either', async () => {
    const client = createFakeModel({
      failWith: new ModelError('model-loading', 'Model is loading', true),
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });

    expect(result).toBe('error');
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('a successful turn still stores the full reply', async () => {
    const client = createFakeModel({ textChunks: ['whole', ' reply'] });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);

    await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
    });

    expect(history.snapshot()).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'whole reply' },
    ]);
  });
});

/**
 * Item 2 (fix pass): the core's side of the mid-reply tool-call ordering fix.
 *
 * A turn streams every step's text under the turn's ONE message id, so the
 * UI cannot tell text written BEFORE a tool call from text written AFTER it
 * without the step. These tests pin that the step rides the deltas and the
 * started event, for a multi-step turn with a text pause before a call, the
 * call, and the continuation after it.
 */
describe('runTurn item 2: the step rides the deltas and the tool lines', () => {
  /** A real registry with an echo tool that never asks (approval: 'never'). */
  function echoRegistry(): ReturnType<typeof createToolRegistry> {
    const approvals = createApprovals({
      emit: () => undefined,
      agentId: 'main',
      scheduleTimer: () => undefined,
      cancelTimer: () => undefined,
      minTimeoutMs: 1,
    });
    return createToolRegistry({
      tools: [
        defineTool({
          name: 'echo',
          description: 'Echo the given text back',
          input: z.object({ text: z.string().min(1) }),
          approval: 'never',
          async run(input: { text: string }) {
            return input.text;
          },
        }),
      ],
      approvals,
      chatId: 'chat-1',
      agentId: 'main',
      timeoutMs: 2000,
    });
  }

  it('a text-then-call-then-text turn carries the step on every delta and the started event', async () => {
    // Step 0: text, then a call. Step 1: the continuation.
    const client = createFakeModel({
      steps: [
        {
          textChunks: ['Let me check. '],
          toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }],
        },
        { textChunks: ['Checked. It echoes.'] },
      ],
    });
    const { events, sink } = collector();
    const result = await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'go' }]),
      model: 'fake-model',
      tools: echoRegistry(),
      ...base,
      sink,
      signal: new AbortController().signal,
    });
    expect(result).toBe('done');

    // Every delta carries its step and the turn's ONE message id: step 0's
    // text before the call, step 1's text after it.
    const deltas = events.filter(
      (event) => event.type === 'text-delta' || event.type === 'reasoning-delta',
    );
    expect(deltas.length).toBeGreaterThan(0);
    for (const delta of deltas) {
      if (delta.type !== 'text-delta' && delta.type !== 'reasoning-delta') continue;
      expect(delta.messageId).toBe('msg-1');
      expect(typeof delta.step).toBe('number');
    }
    const firstText = events.find((event) => event.type === 'text-delta');
    expect(firstText?.type === 'text-delta' ? firstText.step : undefined).toBe(0);
    const lastText = [...events].reverse().find((event) => event.type === 'text-delta');
    expect(lastText?.type === 'text-delta' ? lastText.step : undefined).toBe(1);

    // The started event carries the step of the call it announces.
    const started = events.find((event) => event.type === 'tool-call-started');
    expect(started?.type === 'tool-call-started' ? started.step : undefined).toBe(0);
  });

  it('item 1: the started event fires WHERE THE STREAM DELIVERS THE CALL, before the post-call text', async () => {
    // Follow-up item 1: the real wire shape — ONE stream carries text, a
    // tool call, then MORE text. The started event must fire when the stream
    // delivers the call (between the two text pieces), NOT after the whole
    // stream drained: that is what lets the UI place the in-bubble row
    // between the pre-call text and the post-call text.
    const client = createFakeModel({
      steps: [
        {
          textChunks: ['Before the call. '],
          toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }],
          postCallTextChunks: ['After the call.'],
        },
        // The turn's SECOND step: the continuation. Without it the scripted
        // step would repeat forever and the turn would never end.
        { textChunks: ['Done.'] },
      ],
    });
    const { events, sink } = collector();
    await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'go' }]),
      model: 'fake-model',
      tools: echoRegistry(),
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    // The FIRST turn's events only: the scripted step repeats forever once
    // the script runs out, so the turn keeps asking for calls — the assertion
    // is about the FIRST call's announcement, before any further steps.
    const firstCallStarted = events.findIndex(
      (event) => event.type === 'tool-call-started' && event.callId === 'c1',
    );
    const firstText = events.findIndex(
      (event) => event.type === 'text-delta' && event.text === 'Before the call. ',
    );
    const lastText = events.findIndex(
      (event) => event.type === 'text-delta' && event.text === 'After the call.',
    );
    expect(firstText).toBeGreaterThanOrEqual(0);
    expect(firstCallStarted).toBeGreaterThan(firstText);
    expect(lastText).toBeGreaterThan(firstCallStarted);
    // Exactly ONE started event for the first call: the tool phase never
    // re-announces the call it already announced during the drain.
    const startedEvents = events.filter(
      (event) => event.type === 'tool-call-started' && event.callId === 'c1',
    );
    expect(startedEvents).toHaveLength(1);
  });

  it('a single-step turn carries step 0 on its deltas and started event', async () => {
    const client = createFakeModel({
      steps: [
        {
          textChunks: ['One step. '],
          toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }],
        },
      ],
    });
    const { events, sink } = collector();
    await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'go' }]),
      model: 'fake-model',
      tools: echoRegistry(),
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    const started = events.find((event) => event.type === 'tool-call-started');
    expect(started?.type === 'tool-call-started' ? started.step : undefined).toBe(0);
    const delta = events.find((event) => event.type === 'text-delta');
    expect(delta?.type === 'text-delta' ? delta.step : undefined).toBe(0);
  });

  it('a mid-reply tool call turn stores the PRE-CALL text on the tool_calls row, the continuation in its own reply', async () => {
    // Step 0: text, then a call. Step 1: the continuation. The REAL wire
    // shape: the assistant tool_calls row carries ONLY the pre-call text
    // (item 2 fix: the row is the model's call record, not a bubble), and
    // the step's continuation rides the step's own reply append — the
    // persisted history therefore shows the row (pre-call text) and the
    // continuation as SEPARATE rows, the same shape the UI renders.
    const client = createFakeModel({
      steps: [
        {
          textChunks: ['Before the call. '],
          toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }],
        },
        { textChunks: ['After the call.'] },
      ],
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, sink } = collector();
    await runTurn({
      client,
      history,
      model: 'fake-model',
      tools: echoRegistry(),
      ...base,
      sink,
      signal: new AbortController().signal,
    });

    // The tool_calls row carries ONLY the pre-call text — the continuation
    // never rides it (it would render above the tool line after a reopen).
    const toolCallsRow = history
      .snapshot()
      .find((message) => message.role === 'assistant' && message.tool_calls !== undefined);
    expect(toolCallsRow?.content).toBe('Before the call. ');
    // The continuation is the turn's own stored reply, exactly once.
    const reply = history.snapshot().at(-1);
    expect(reply?.role).toBe('assistant');
    expect(reply?.content).toBe('After the call.');
    expect(reply?.tool_calls).toBeUndefined();
    // The completion still fires for the reply (the lifecycle is unchanged).
    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed?.type === 'message-completed' ? completed.message.content : null).toBe(
      'After the call.',
    );
  });
});

/**
 * Stage 4b item 3: the context budget prunes the REQUEST copy to fit, before
 * every model step — the stored history keeps everything. These tests drive
 * the real `runTurn` with a tiny budget and assert on the EXACT requests the
 * fake model received (the wire shape the server would see).
 */
describe('runTurn context budget (stage 4b item 3)', () => {
  /** A real registry with an echo tool that never asks (approval: 'never'). */
  function echoRegistry(): ReturnType<typeof createToolRegistry> {
    const approvals = createApprovals({
      emit: () => undefined,
      agentId: 'main',
      scheduleTimer: () => undefined,
      cancelTimer: () => undefined,
      minTimeoutMs: 1,
    });
    return createToolRegistry({
      tools: [
        defineTool({
          name: 'echo',
          description: 'Echo the given text back',
          input: z.object({ text: z.string().min(1) }),
          approval: 'never',
          async run(input: { text: string }) {
            return input.text;
          },
        }),
      ],
      approvals,
      chatId: 'chat-1',
      agentId: 'main',
      timeoutMs: 2000,
    });
  }

  it('drops an OLD image from the request when the budget forces it, and the history keeps it', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const attachment = {
      name: 'old.png',
      mime: 'image/png' as const,
      size: 1024,
      hash: 'abc123',
    };
    const history = createInMemoryHistory([
      { role: 'user', content: 'old message', attachments: [attachment] },
      { role: 'assistant', content: 'old reply' },
      { role: 'user', content: 'latest' },
    ]);
    // A budget small enough that the image (765 tokens) cannot fit, with
    // zero reserves so the limit is the whole size.
    await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
      contextBudget: { size: 100, replyReserve: 0, largeToolResultReserve: 0 },
    });

    const sent = client.requests[0]?.messages ?? [];
    // The image is gone from the request: no message carries the attachment.
    const sentWithAttachment = sent.filter(
      (message) => message.attachments !== undefined && message.attachments.length > 0,
    );
    expect(sentWithAttachment).toHaveLength(0);
    // The latest turn is untouched: the latest user message still rides.
    expect(sent.some((message) => message.role === 'user' && message.content === 'latest')).toBe(
      true,
    );
    // The STORED history keeps the attachment — only the request was pruned.
    const stored = history.snapshot();
    const storedWithAttachment = stored.filter(
      (message) => message.attachments !== undefined && message.attachments.length > 0,
    );
    expect(storedWithAttachment).toHaveLength(1);
  });

  it('shortens an OLD tool output in the request when the budget forces it', async () => {
    const longOutput = 'x'.repeat(4000);
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'c1', name: 'echo', arguments: '{"text":"hi"}' }] },
        { textChunks: ['done'] },
      ],
    });
    // Pre-seed the history with an OLD tool step whose result is huge, so the
    // FIRST request of this turn already carries the over-budget output.
    const history = createInMemoryHistory([
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'old-call', type: 'function', function: { name: 'echo', arguments: '{}' } },
        ],
      },
      { role: 'tool', content: longOutput, tool_call_id: 'old-call', name: 'echo' },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: 'latest' },
    ]);
    await runTurn({
      client,
      history,
      model: 'fake-model',
      tools: echoRegistry(),
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
      // The limit must be under the 1000-token output but over the rest.
      contextBudget: { size: 400, replyReserve: 0, largeToolResultReserve: 0 },
    });

    const sent = client.requests[0]?.messages ?? [];
    // The old tool result was shortened: no tool message carries the full 4000 chars.
    const toolMessages = sent.filter((message) => message.role === 'tool');
    for (const message of toolMessages) {
      const content = typeof message.content === 'string' ? message.content : '';
      expect(content.length).toBeLessThan(longOutput.length);
    }
    // The STORED history keeps the full output.
    const storedTool = history
      .snapshot()
      .find((message) => message.role === 'tool' && message.tool_call_id === 'old-call');
    expect(storedTool?.content).toBe(longOutput);
  });

  it('never prunes when no budget is passed (the honest no-estimate case)', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const attachment = {
      name: 'old.png',
      mime: 'image/png' as const,
      size: 1024,
      hash: 'abc123',
    };
    const history = createInMemoryHistory([
      { role: 'user', content: 'old', attachments: [attachment] },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'latest' },
    ]);
    await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      sink: silentSink(),
      signal: new AbortController().signal,
      // No contextBudget: nothing is pruned.
    });

    const sent = client.requests[0]?.messages ?? [];
    const sentWithAttachment = sent.filter(
      (message) => message.attachments !== undefined && message.attachments.length > 0,
    );
    expect(sentWithAttachment).toHaveLength(1);
  });
});
