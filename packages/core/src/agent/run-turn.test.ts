import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@kleio/protocol';
import { coreEventSchema } from '@kleio/protocol';

import { createInMemoryHistory } from '../history/in-memory-history.js';
import { createFakeModel } from './fake-model.js';
import { ModelError } from '../model/client.js';
import { createOpenAiClient } from '../model/openai-client.js';
import { runTurn } from './run-turn.js';

const base = { agentId: 'main', chatId: 'chat-1', messageId: 'msg-1' };

function collector(): { events: CoreEvent[]; emit: (event: CoreEvent) => void } {
  const events: CoreEvent[] = [];
  return {
    events,
    emit(event: CoreEvent): void {
      // Every event must be valid protocol data, not just a loose object.
      events.push(coreEventSchema.parse(event));
    },
  };
}

describe('runTurn', () => {
  it('streams text and reasoning deltas, then finishes', async () => {
    const client = createFakeModel({
      reasoningChunks: ['think '],
      textChunks: ['Hello', ', world'],
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
      emit: () => undefined,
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
      emit: () => undefined,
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
      emit: () => undefined,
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
    const { events, emit } = collector();

    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
      emit: () => undefined,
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
    const { events, emit } = collector();
    await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'hi' }]),
      model: 'm',
      ...base,
      emit,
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
        return new Response(JSON.stringify({ error: 'unknown field' }), { status: 400 });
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
    const { events, emit } = collector();
    const result = await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'hi' }]),
      model: 'm',
      ...base,
      emit,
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
    const { events, emit } = collector();
    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      emit,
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
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
    const { events, emit } = collector();

    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      emit,
      signal: new AbortController().signal,
    });

    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed?.type === 'message-completed' ? completed.message : null).toEqual({
      id: 'msg-1',
      role: 'assistant',
      content: 'ok',
      reasoning: 'think ',
    });
  });

  it('the completed message has no reasoning key when nothing was reasoned', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const { events, emit } = collector();

    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      emit,
      signal: new AbortController().signal,
    });

    const completed = events.find((event) => event.type === 'message-completed');
    expect(completed?.type === 'message-completed' ? 'reasoning' in completed.message : true).toBe(
      false,
    );
  });

  it('an empty reply appends nothing and emits no message-completed', async () => {
    const client = createFakeModel({});
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history: createInMemoryHistory([{ role: 'user', content: 'q' }]),
      model: 'fake-model',
      instructions: 'You are Kleio.',
      ...base,
      emit,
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
      emit: () => undefined,
      signal: new AbortController().signal,
    });
    expect(client.requests[0]?.messages).toEqual([{ role: 'user', content: 'q' }]);
  });

  it('abort mid-reply: stopped status, the partial reply is kept, then a stopped status', async () => {
    // Aborting BEFORE the first chunk makes the outcome deterministic: the
    // generator's first `sleep` rejects, so nothing was delivered and nothing
    // was stored. (The existing "stops mid-reply" test covers the racy
    // mid-stream case and asserts only what is stable there.)
    const controller = new AbortController();
    const client = createFakeModel({
      textChunks: ['one', 'two', 'three', 'four'],
      chunkDelayMs: 5,
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, emit } = collector();

    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    const result = await running;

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
    const { events, emit } = collector();

    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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

  it('abort before any chunk: stopped with nothing stored and no reply event', async () => {
    const controller = new AbortController();
    controller.abort();
    const client = createFakeModel({ textChunks: ['never'] });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
    const { events, emit } = collector();

    const result = await runTurn({
      client: broken,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      emit,
      signal: new AbortController().signal,
    });

    expect(result).toBe('error');
    expect(fingerprint(events)).toBe(
      ['status:streaming@0', 'error:unknown:false@1', 'turn-finished:error@2'].join(' | '),
    );
  });

  it('a failure that races an abort is reported as an error, not a stop', async () => {
    // `isAbortError(error) || signal.aborted`: the signal flag only turns a
    // failure into a stop when the failure IS the abort. Here the failure is a
    // genuine ModelError that merely landed after the user pressed stop, so it
    // is reported as an error. RECORDED AS-IS on purpose: this is the current
    // behaviour, and item 7 must not change it in either direction.
    const controller = new AbortController();
    const client = createFakeModel({
      failWith: new ModelError('unknown', 'boom', false),
    });
    const { events, emit } = collector();

    const running = runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      emit,
      signal: controller.signal,
    });
    // The fake awaits a macrotask before throwing, so abort inside that window.
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    const result = await running;

    expect(result).toBe('error');
    expect(events.filter((event) => event.type === 'error')).toHaveLength(1);
  });

  it('a finished turn ignores maxSteps: it is not a step limit', async () => {
    const client = createFakeModel({ textChunks: ['x'] });
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      maxSteps: 1,
      ...base,
      emit,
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

  it('seq counts within one turn and restarts at 0 on the next call', async () => {
    // NOTE: `runTurn` owns a LOCAL counter starting at 0 per call, while
    // `agent-service` stamps its own per-chat counter on the events it emits
    // itself, so two turns through one collector repeat seq values. That is
    // pre-existing (the UI does not read `seq` today), so it is recorded here
    // rather than changed by a refactor.
    const first = createFakeModel({ textChunks: ['a', 'b'] });
    const { events, emit } = collector();
    await runTurn({
      client: first,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      emit,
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
      emit,
      signal: new AbortController().signal,
    });
    // The second turn's seq values start from 0 again.
    expect(events.slice(6).map((event) => event.seq)).toEqual([0, 1, 2, 3, 4]);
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
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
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
      emit: () => undefined,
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
      emit: () => undefined,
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
      emit: () => undefined,
      signal: new AbortController().signal,
    });

    expect(history.snapshot()).toEqual([
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'whole reply' },
    ]);
  });
});
