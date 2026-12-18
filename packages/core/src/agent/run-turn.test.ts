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
