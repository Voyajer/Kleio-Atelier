import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ModelError, type ModelClient } from './client.js';
import { llamaCppProps, llamaCppPropsWithoutContext } from './fixtures/props.js';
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

  it('returns both reasoning and content when a single delta carries both, in order', async () => {
    // This is the test that would have caught the original bug: when one delta has both fields,
    // they must be emitted in order (reasoning first, then text), not overwritten.
    const sse = [
      'data: {"choices":[{"delta":{"reasoning":"thinking","content":"answer"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');

    const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(collect(client, new AbortController().signal)).resolves.toEqual([
      'reasoning:thinking',
      'text:answer',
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

  it('handles a delta with only reasoning', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"reasoning":"only thinking"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');

    const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(collect(client, new AbortController().signal)).resolves.toEqual([
      'reasoning:only thinking',
    ]);
  });

  it('handles a delta with only content', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"only text"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');

    const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(collect(client, new AbortController().signal)).resolves.toEqual([
      'text:only text',
    ]);
  });

  it('handles a delta with neither reasoning nor content', async () => {
    const sse = ['data: {"choices":[{"delta":{"role":"assistant"}}]}', '', 'data: [DONE]', ''].join(
      '\n',
    );

    const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(collect(client, new AbortController().signal)).resolves.toEqual([]);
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
  it('detects the context size from a realistic llama.cpp /props body at the server root', async () => {
    // llama.cpp serves /props at the SERVER ROOT, so for baseUrl http://x/v1 the
    // probe must try http://x/props (root) — not /v1/props. The realistic
    // fixture nests n_ctx under default_generation_settings among much noise;
    // a top-level-only reader would find nothing (or the wrong n_ctx_train).
    const { impl, calls } = stubFetch({ '/props': { body: llamaCppProps } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(client.detectContextSize('m', new AbortController().signal)).resolves.toBe(8192);
    // The root /props is tried FIRST.
    expect(calls[0]?.url).toBe('http://x/props');
    // The decoy top-level route must never be consulted when root succeeds.
    expect(calls.map((call) => call.url)).toEqual(['http://x/props']);
  });

  it('falls back to <baseUrl>/props for servers that serve it under /v1', async () => {
    // When the root has no /props (404), the client falls back to the full
    // base URL. Both locations are tried, root first.
    const { impl, calls } = stubFetch({
      '/v1/props': { body: { n_ctx: 4096 } },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(client.detectContextSize('m', new AbortController().signal)).resolves.toBe(4096);
    expect(calls.map((call) => call.url)).toEqual([
      'http://x/props', // tried first, gets 404
      'http://x/v1/props', // fallback, succeeds
    ]);
  });

  it('tolerates trailing slashes and bases that already lack /v1', async () => {
    // Root derivation must strip trailing slashes and only strip /v1 when
    // present. A base without /v1 keeps its own root and does not probe twice.
    const withSlash = stubFetch({ '/props': { body: llamaCppProps } });
    const client1 = createOpenAiClient({ baseUrl: 'http://x/v1/', fetchImpl: withSlash.impl });
    await expect(client1.detectContextSize('m', new AbortController().signal)).resolves.toBe(8192);
    expect(withSlash.calls.map((call) => call.url)).toEqual(['http://x/props']);

    const noV1 = stubFetch({ '/props': { body: llamaCppProps } });
    const client2 = createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: noV1.impl });
    await expect(client2.detectContextSize('m', new AbortController().signal)).resolves.toBe(8192);
    // No /v1 to strip, so root and baseUrl coincide — probed exactly once.
    expect(noV1.calls.map((call) => call.url)).toEqual(['http://x:8888/props']);
  });

  it('uses top-level n_ctx as a fallback when the nested block is missing', async () => {
    // Older or non-llama.cpp servers may report the window only at the top
    // level. That remains a valid fallback, documented in readContextSize().
    const { impl } = stubFetch({ '/props': { body: { n_ctx: 2048 } } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await expect(client.detectContextSize('m', new AbortController().signal)).resolves.toBe(2048);
  });

  it('returns undefined when no /props location reports a context size', async () => {
    // The fixture's nested n_ctx is 0 (llama.cpp before a model is loaded) and
    // no top-level key exists. Detection fails silently (undefined); the core
    // turns that into a user-visible message via contextSizeDetectionFailed.
    const { impl } = stubFetch({
      '/props': { status: 404, body: {} },
      '/v1/props': { body: llamaCppPropsWithoutContext },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await expect(
      client.detectContextSize('m', new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it('rejects a non-positive or non-finite context size', async () => {
    // n_ctx: 0, -1, NaN and Infinity are not context sizes.
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { impl } = stubFetch({ '/props': { body: { n_ctx: bad } } });
      const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
      await expect(
        client.detectContextSize('m', new AbortController().signal),
      ).resolves.toBeUndefined();
    }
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

/**
 * Timeouts (stage 1.5 item 4).
 *
 * The first two tests use a REAL node:http server on an ephemeral port, so the
 * delayed-first-byte case exercises actual socket behaviour rather than a
 * fetch stub: the server holds the response open (headers withheld, exactly as
 * llama.cpp does while it digests a long prompt) and then either sends a chunk
 * or stays silent. The mid-stream stall test uses a stubbed fetch whose body
 * simply stops producing bytes, because the interesting part there is the
 * reset rule, not the socket.
 *
 * Timeouts are kept short (tens of milliseconds) so the suite stays fast.
 */
describe('timeouts', () => {
  let server: Server;
  let baseUrl: string;
  /** Resolved once the slow routes have written their (late) answer. */
  let slowResponded: Promise<void>;
  let resolveSlowResponded: (() => void) | undefined;

  beforeAll(async () => {
    slowResponded = new Promise<void>((resolve) => {
      resolveSlowResponded = resolve;
    });

    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');

      if (url.pathname === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'm' }] }));
        return;
      }

      if (url.pathname === '/v1/chat/completions' || url.pathname === '/props') {
        // Delayed first byte: hold the response open for 150 ms before any
        // header or body byte is written. A 50 ms timeout must fire first;
        // a generous one must not.
        setTimeout(() => {
          if (url.pathname === '/v1/chat/completions') {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write('data: {"choices":[{"delta":{"content":"late"}}]}\n\n');
            res.write('data: [DONE]\n\n');
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(llamaCppProps));
          }
          res.end();
          resolveSlowResponded?.();
        }, 150);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('test server did not bind a port');
    }
    baseUrl = `http://127.0.0.1:${String((address as AddressInfo).port)}/v1`;
  });

  afterAll(async () => {
    server.close();
    await once(server, 'close');
  });

  it('reports a delayed first byte as server-slow, not unreachable', async () => {
    // 50 ms idle timeout against a server that starts after 150 ms.
    const client = createOpenAiClient({ baseUrl, idleTimeoutSeconds: 0.05 });
    const error = await collect(client, new AbortController().signal).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).kind).toBe('server-slow');
    expect((error as ModelError).retryable).toBe(true);
    // The message must not claim the server is down.
    expect((error as ModelError).message).not.toMatch(/cannot reach/i);
    await slowResponded;
  });

  it('does NOT time out a slow-but-alive response when the timeout is generous', async () => {
    // Same server, 2 s idle timeout: the 150 ms delay is well within it, so
    // the reply must arrive intact. This is the regression the user reported.
    const client = createOpenAiClient({ baseUrl, idleTimeoutSeconds: 2 });
    await expect(collect(client, new AbortController().signal)).resolves.toEqual(['text:late']);
  });

  it('aborts a stream that goes silent mid-body, and says so', async () => {
    // A stubbed fetch whose body produces one chunk and then nothing at all.
    // The idle timer must fire during that silence and report a stall — the
    // case the old code did not handle at all (no timeout covered the body).
    const impl = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'),
          );
          // Then silence: the stream is never closed and sends no more bytes.
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    const client = createOpenAiClient({
      baseUrl: 'http://x/v1',
      idleTimeoutSeconds: 0.05,
      fetchImpl: impl,
    });
    const stream = client.stream({ messages: [], model: 'm' }, new AbortController().signal);

    const first = await stream.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ kind: 'text', text: 'first' });

    const second = await stream.next().catch((cause: unknown) => cause);
    expect(second).toBeInstanceOf(ModelError);
    expect((second as ModelError).kind).toBe('server-slow');
    expect((second as ModelError).message).toMatch(/stopped sending data/i);
  });

  it('keeps the short probe timeout from hanging on a busy server', async () => {
    // A 20 ms probe timeout against the 150 ms /props route: the probe must
    // give up quickly and say the server is busy, not "no context size".
    const client = createOpenAiClient({ baseUrl, probeTimeoutMs: 20 });
    const error = await client
      .detectContextSize('m', new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).kind).toBe('server-slow');
    await slowResponded;
  });

  it('still answers /models instantly on the same server', async () => {
    // The short probe timeout must not interfere with a server that answers.
    const client = createOpenAiClient({ baseUrl });
    await expect(client.listModels(new AbortController().signal)).resolves.toEqual(['m']);
  });
});
