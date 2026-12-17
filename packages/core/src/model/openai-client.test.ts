import { describe, expect, it } from 'vitest';

import { ModelError, type ModelClient } from './client.js';
import { createOpenAiClient } from './openai-client.js';

/** A fetch stub that answers from a table of paths. */
function stubFetch(routes: Record<string, { status?: number; body?: unknown; sse?: string }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const path = new URL(url).pathname;
    const route = routes[path];
    if (!route) {
      return new Response('not found', { status: 404 });
    }
    if (route.sse !== undefined) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(route.sse ?? ''));
          controller.close();
        },
      });
      return new Response(stream, { status: route.status ?? 200 });
    }
    return new Response(JSON.stringify(route.body ?? {}), {
      status: route.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

async function collect(client: ModelClient, signal: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  const stream = client.stream({ messages: [{ role: 'user', content: 'hi' }], model: 'm' }, signal);
  for (;;) {
    const step = await stream.next();
    if (step.done) break;
    out.push(`${step.value.kind}:${step.value.text}`);
  }
  return out;
}

describe('createOpenAiClient', () => {
  it('lists models from /v1/models', async () => {
    const { impl, calls } = stubFetch({
      '/v1/models': { body: { data: [{ id: 'qwen3' }, { id: 'llama' }] } },
    });
    const client = createOpenAiClient({ baseUrl: 'http://localhost:8888/v1', fetchImpl: impl });

    await expect(client.listModels(new AbortController().signal)).resolves.toEqual([
      'qwen3',
      'llama',
    ]);
    expect(calls[0]?.url).toBe('http://localhost:8888/v1/models');
  });

  it('streams text and reasoning deltas from SSE', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning":" hmm "}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"Hello"}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"!"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');

    const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(collect(client, new AbortController().signal)).resolves.toEqual([
      'reasoning: hmm ',
      'text:Hello',
      'text:!',
    ]);
  });

  it('does not send temperature when it is undefined', async () => {
    const { impl, calls } = stubFetch({
      '/v1/chat/completions': { sse: 'data: [DONE]\n\n' },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await collect(client, new AbortController().signal);

    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('temperature');
    expect(body.stream).toBe(true);
  });

  it('sends temperature when set', async () => {
    const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    const stream = client.stream(
      { messages: [{ role: 'user', content: 'hi' }], model: 'm', temperature: 0.4 },
      new AbortController().signal,
    );
    await stream.next();

    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body.temperature).toBe(0.4);
  });

  it('sends the API key as a bearer token only when one is set', async () => {
    const withKey = stubFetch({ '/v1/models': { body: { data: [] } } });
    await createOpenAiClient({
      baseUrl: 'http://x/v1',
      apiKey: 'secret',
      fetchImpl: withKey.impl,
    }).listModels(new AbortController().signal);
    const auth = (withKey.calls[0]?.init.headers as Record<string, string> | undefined)
      ?.authorization;
    expect(auth).toBe('Bearer secret');

    const withoutKey = stubFetch({ '/v1/models': { body: { data: [] } } });
    await createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: withoutKey.impl }).listModels(
      new AbortController().signal,
    );
    const headers = withoutKey.calls[0]?.init.headers as Record<string, string> | undefined;
    expect(headers).not.toHaveProperty('authorization');
  });

  it('reports a server that cannot be reached', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const client = createOpenAiClient({ baseUrl: 'http://down/v1', fetchImpl: impl });

    const error = await client
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).kind).toBe('server-unreachable');
    expect((error as ModelError).retryable).toBe(true);
  });

  it('maps 401 to unauthorized and 429 to model-loading', async () => {
    const { impl } = stubFetch({ '/v1/models': { status: 401, body: { error: 'no' } } });
    const error = await createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl })
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect((error as ModelError).kind).toBe('unauthorized');

    const busy = stubFetch({ '/v1/models': { status: 429, body: {} } });
    const busyError = await createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: busy.impl })
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect((busyError as ModelError).kind).toBe('model-loading');
  });

  it('rejects an unexpected /models body', async () => {
    const { impl } = stubFetch({ '/v1/models': { body: { nope: true } } });
    const error = await createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl })
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect((error as ModelError).kind).toBe('bad-request');
  });
  it('detects context size from /v1/props and returns undefined when absent', async () => {
    // The client appends its paths to the base URL, so /props lands on /v1/props.
    const withCtx = stubFetch({ '/v1/props': { body: { n_ctx: 8192 } } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: withCtx.impl });
    await expect(client.detectContextSize('m', new AbortController().signal)).resolves.toBe(8192);

    const noCtx = stubFetch({ '/v1/props': { status: 404, body: {} } });
    const client2 = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: noCtx.impl });
    await expect(
      client2.detectContextSize('m', new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it('stops streaming when the signal aborts mid-body', async () => {
    const controller = new AbortController();
    const sse = 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
    const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    const stream = client.stream({ messages: [], model: 'm' }, controller.signal);
    const first = await stream.next();
    expect(first.done).toBe(false);
    controller.abort();

    const second: IteratorResult<unknown, unknown> | Error = await stream
      .next()
      .then((value) => value as IteratorResult<unknown, unknown>)
      .catch((cause: unknown) => cause as Error);
    // Either an AbortError or a clean end; both mean "no more chunks".
    const ended = second instanceof Error ? second.name === 'AbortError' : second.done === true;
    expect(ended).toBe(true);
  });
});
