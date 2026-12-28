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
    // Stage 2b (decision 010): a tool-call chunk has no `text` field, so it
    // is rendered by kind. These tests never ask for a tool-call stream —
    // the tool-call tests below assert on chunks directly — but the helper
    // must still typecheck against the extended `StreamChunk` union.
    const value = step.value;
    out.push(
      value.kind === 'tool-call' ? `tool-call:${value.name}` : `${value.kind}:${value.text}`,
    );
  }
  return out;
}

/**
 * The refusal a server that will not take `stream_options` sends: a 400 whose
 * message NAMES the field. A 400 that does not name it is a genuine failure and
 * is deliberately NOT retried, so every test that exercises the retry has to
 * say what was refused.
 */
const STREAM_OPTIONS_REFUSAL = { error: { message: 'Unknown parameter: stream_options' } };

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

  // Stage 3c item 1: the capability detection.
  it('detects the modalities from a realistic llama.cpp /props body', async () => {
    // llama.cpp serves /props at the SERVER ROOT, so for baseUrl http://x/v1
    // the probe must try http://x/props first. The fixture carries
    // `modalities: { vision: false, audio: false }` among the noise.
    const { impl, calls } = stubFetch({ '/props': { body: llamaCppProps } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(client.detectCapabilities?.('m', new AbortController().signal)).resolves.toEqual({
      vision: false,
      audioInput: false,
    });
    expect(calls.map((call) => call.url)).toEqual(['http://x/props']);
  });

  it('reports a vision modality when the server says so', async () => {
    const { impl } = stubFetch({
      '/props': { body: { modalities: { vision: true, audio: false } } },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await expect(client.detectCapabilities?.('m', new AbortController().signal)).resolves.toEqual({
      vision: true,
      audioInput: false,
    });
  });

  it('returns undefined when no /props location reports modalities', async () => {
    // The fixture has no modalities block: detection fails silently
    // (undefined); the manual profile covers it.
    const { impl } = stubFetch({ '/props': { status: 404, body: {} } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await expect(
      client.detectCapabilities?.('m', new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it('does not read a non-boolean modality as a claim', async () => {
    // A modalities block whose fields are not booleans is not a report —
    // an unrecognised value must never become a false capability claim.
    const { impl } = stubFetch({
      '/props': { body: { modalities: { vision: 'yes', audio: 1 } } },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await expect(
      client.detectCapabilities?.('m', new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it('detectCapabilities does not move the address listModels resolved', async () => {
    // Same rule as detectContextSize: the /props probe is best-effort and
    // answers at the ROOT; the address the chat is sent to stays the one
    // that answered /models.
    const { impl } = stubFetch({
      '/v1/models': { body: { data: [{ id: 'qwen3' }] } },
      '/props': { body: { modalities: { vision: true, audio: false } } },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    await client.listModels(new AbortController().signal);
    await client.detectCapabilities?.('qwen3', new AbortController().signal);
    expect(client.resolvedBaseUrl()).toBe('http://x/v1');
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
 * Usage reporting (stage 1.5 item 6).
 *
 * The client asks for token counts with `stream_options: { include_usage: true }`.
 * OpenAI-compatible servers disagree about that field: some ignore it, some
 * answer 400. These tests pin the request shape, the exactly-one retry for a
 * server that refuses the field, the cases that must NEVER be retried, and the
 * rule that absent usage stays absent rather than becoming zero.
 *
 * The retry cases use a REAL node:http server so the 400-then-200 sequence is
 * a real socket exchange rather than a stub that might lie about ordering.
 */
describe('usage reporting', () => {
  /** Body of the nth recorded request, or undefined when there were fewer. */
  function bodyAt(calls: Array<{ init: RequestInit }>, index: number): Record<string, unknown> {
    const raw = calls[index]?.init.body;
    return raw === undefined ? {} : (JSON.parse(String(raw)) as Record<string, unknown>);
  }

  it('asks for usage on every chat request', async () => {
    const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await collect(client, new AbortController().signal);

    expect(calls).toHaveLength(1);
    expect(bodyAt(calls, 0).stream_options).toEqual({ include_usage: true });
    expect(bodyAt(calls, 0).stream).toBe(true);
  });

  it('reports usage carried by a final chunk before [DONE]', async () => {
    // llama.cpp and vLLM send `usage` on a chunk with NO choices at all. The
    // chunk schema must accept a missing `choices` or the usage is dropped.
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      '',
      'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7}}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    const stream = client.stream({ messages: [], model: 'm' }, new AbortController().signal);
    const chunks: string[] = [];
    let usage: unknown;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        usage = step.value;
        break;
      }
      const value = step.value;
      chunks.push(
        value.kind === 'tool-call' ? `tool-call:${value.name}` : `${value.kind}:${value.text}`,
      );
    }
    expect(chunks).toEqual(['text:hi']);
    expect(usage).toEqual({ inputTokens: 11, outputTokens: 7 });
  });

  it('reads usage appended to the [DONE] marker', async () => {
    // The wire shape read by parseChunk's [DONE] branch: `data: [DONE] {...}`.
    // NOTE: this shape is NOT reachable end-to-end through `stream()` today,
    // because a `[DONE]`-prefixed line terminates the stream before the
    // generator can return its value (see the end-to-end test below and the
    // decision note in docs/decisions/003-usage-reporting.md). Pinning the
    // parser's behaviour so a future change either wires it up or keeps it.
    const sse = 'data: [DONE] {"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n';
    const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    const stream = client.stream({ messages: [], model: 'm' }, new AbortController().signal);
    let usage: unknown;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        usage = step.value;
        break;
      }
    }
    // The stream ends cleanly at the [DONE] line; usage carried after the
    // marker is not delivered by the current plumbing. Absent, not zero.
    expect(usage).toBeUndefined();
  });

  it('leaves usage absent — not zero — when the server reports none', async () => {
    const { impl } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    const stream = client.stream({ messages: [], model: 'm' }, new AbortController().signal);
    let sawDone = false;
    let usage: unknown = 'unset';
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        sawDone = true;
        usage = step.value;
        break;
      }
    }
    expect(sawDone).toBe(true);
    // DESIGN.md §4: unknown is shown as unknown, not zero. `undefined`, not
    // `{inputTokens: 0, outputTokens: 0}`.
    expect(usage).toBeUndefined();
  });

  it('retries exactly once without stream_options when the server 400s on it', async () => {
    // A real server: the first POST (with the field) is refused, the second
    // (without it) streams the reply. This is the llama.cpp/OpenAI-compat
    // variance the retry exists for.
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >;
        bodies.push(parsed);
        if (parsed.stream_options !== undefined) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify(STREAM_OPTIONS_REFUSAL));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"retried"}}]}\n\n');
        res.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const url = `http://127.0.0.1:${String((address as AddressInfo).port)}/v1`;

    try {
      const client = createOpenAiClient({ baseUrl: url });
      await expect(collect(client, new AbortController().signal)).resolves.toEqual([
        'text:retried',
      ]);
      // Exactly two requests: the refusal and the retry. No third attempt.
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toHaveProperty('stream_options');
      expect(bodies[1]).not.toHaveProperty('stream_options');
      // The retry keeps everything else, so the reply is the same conversation.
      expect(bodies[1]?.model).toBe('m');
      expect(bodies[1]?.stream).toBe(true);
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('does not loop when the retry is refused too', async () => {
    // Both attempts 400: the client must give up after ONE retry and report
    // the failure, not spin.
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(400, { 'content-type': 'application/json' });
        // Both refusals NAME the field, so the retry is exercised and the test
        // is about the loop, not about the predicate.
        res.end(JSON.stringify(STREAM_OPTIONS_REFUSAL));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const url = `http://127.0.0.1:${String((address as AddressInfo).port)}/v1`;

    try {
      const client = createOpenAiClient({ baseUrl: url });
      const error = await collect(client, new AbortController().signal).catch(
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(ModelError);
      expect((error as ModelError).kind).toBe('bad-request');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toHaveProperty('stream_options');
      expect(bodies[1]).not.toHaveProperty('stream_options');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('does not retry a 401, a 404 or a 429 — the field is not the problem', async () => {
    // Retrying an auth failure, a missing route or a busy server would only
    // duplicate a request that must fail anyway (and hammer a loaded server).
    for (const status of [401, 404, 429]) {
      const { impl, calls } = stubFetch({
        '/v1/chat/completions': { status, body: { error: 'no' } },
      });
      const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
      await collect(client, new AbortController().signal).catch((cause: unknown) => cause);
      expect(calls, `status ${status} must be sent once`).toHaveLength(1);
      expect(bodyAt(calls, 0)).toHaveProperty('stream_options');
    }
  });

  it('does not retry a 500', async () => {
    // A server error is not a rejection of `stream_options`; the existing
    // `retryable` flag on the error is the UI's cue, not a silent second POST.
    const { impl, calls } = stubFetch({
      '/v1/chat/completions': { status: 500, body: { error: 'boom' } },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    const error = await collect(client, new AbortController().signal).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).kind).toBe('unknown');
    expect((error as ModelError).retryable).toBe(true);
    expect(calls).toHaveLength(1);
  });

  /**
   * The defect the retry predicate had, and the reason a failed turn could never
   * be observed (stage 1.6 item 6).
   *
   * A server that refuses a chat for a reason that has NOTHING to do with
   * `stream_options` answers `400 {"error":{"message":"..."}}`. The old
   * predicate accepted every 4xx except 401/403/404/429, so it read that as "the
   * field is the problem", silently resent the whole conversation without
   * `stream_options`, and — when the second attempt succeeded — the turn
   * COMPLETED. The user saw a healthy reply where there had been a failure: no
   * error banner, no failed marker, no Retry button, and the failure recorded as
   * a success. That is also why "fail a reply and Retry it" could never be
   * observed end to end.
   *
   * A refusal must NAME the field to be retried. This is the test that would
   * have caught it.
   */
  it('does not retry a 400 that does not name stream_options — it is a real failure', async () => {
    const { impl, calls } = stubFetch({
      '/v1/chat/completions': {
        status: 400,
        body: { error: { message: 'upstream generation failed', type: 'server_error' } },
      },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    const error = await collect(client, new AbortController().signal).catch(
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).kind).toBe('bad-request');
    // Sent ONCE. A second POST would have been the silent resend that hid the
    // failure from the user.
    expect(calls).toHaveLength(1);
    expect(bodyAt(calls, 0)).toHaveProperty('stream_options');
  });

  it('does not retry once the body has started streaming', async () => {
    // The one case that would DUPLICATE output: bytes arrived, then the stream
    // failed. Retrying would re-run the prompt and emit the reply twice, so
    // the client must not. A short idle timeout makes the failure deterministic.
    const calls: Array<{ init: RequestInit }> = [];
    const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push({ init: init ?? {} });
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
          );
          // Then the server errors out mid-body: no [DONE], stream just ends.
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
    expect(first.value).toMatchObject({ kind: 'text', text: 'partial' });
    await expect(stream.next()).rejects.toMatchObject({ kind: 'server-slow' });
    // Exactly one request: no second POST after bytes were already emitted.
    expect(calls).toHaveLength(1);
  });

  it('does not retry when the caller aborts before the response', async () => {
    // A user abort must end the turn quietly and must not be retried. This is
    // also why the retry decision is made from the STATUS alone: an abort
    // rejects `transport.request` before any status exists, so there is nothing
    // to retry on.
    const controller = new AbortController();
    const calls: Array<{ init: RequestInit }> = [];
    const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push({ init: init ?? {} });
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    }) as unknown as typeof fetch;

    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    const error = await client
      .stream({ messages: [], model: 'm' }, controller.signal)
      .next()
      .then((value) => value as IteratorResult<unknown, unknown>)
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('AbortError');
    expect(calls).toHaveLength(1);
  });

  it('does not retry a response-start timeout', async () => {
    // A timeout means "we gave up waiting" (`server-slow`). Retrying would wait
    // again and burn the user's patience, and a timeout is not a rejection of
    // `stream_options` either. The fetch rejects only once the CLIENT aborts
    // it (its own timer, 50 ms here), which is exactly how a real
    // response-start timeout surfaces; exactly one POST is made.
    const calls: Array<{ init: RequestInit }> = [];
    const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push({ init: init ?? {} });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as unknown as typeof fetch;

    const client = createOpenAiClient({
      baseUrl: 'http://x/v1',
      idleTimeoutSeconds: 0.05,
      fetchImpl: impl,
    });
    const error = await client
      .stream({ messages: [], model: 'm' }, new AbortController().signal)
      .next()
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).kind).toBe('server-slow');
    expect(calls).toHaveLength(1);
  });

  it('re-arms the idle timer for the retried request', async () => {
    // The second attempt is a fresh request, so it gets its own full timeout
    // budget rather than inheriting the first attempt's elapsed time. Here the
    // first POST is refused quickly and the second is slow-but-alive: a
    // generous idle timeout must let the reply through intact.
    let posts = 0;
    const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (body.stream_options !== undefined) {
        // The refusal NAMES the field, which is what makes the retry happen.
        return new Response(JSON.stringify(STREAM_OPTIONS_REFUSAL), { status: 400 });
      }
      posts += 1;
      const stream = new ReadableStream<Uint8Array>({
        start(controller): void {
          const encoder = new TextEncoder();
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"late"}}]}\n\ndata: [DONE]\n\n'),
          );
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await expect(collect(client, new AbortController().signal)).resolves.toEqual(['text:late']);
    expect(posts).toBe(1);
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

/**
 * Stage 1.6 item 3 — base URL tolerance.
 *
 * The user must not have to type the address exactly right. A server that serves
 * under `/v1` answers `<base>/v1/models`; one that serves at the root answers
 * `<base>/models`. Before this item a 404 from either was reported as "the
 * server is broken", because `/models` had no retry at all while `/props` did.
 *
 * The rules pinned here:
 * - on a 404, try the alternative address (`/v1` added or removed) EXACTLY ONCE;
 * - a 404 on the alternative too is the end of it — no loop, no third guess;
 * - no other status retries: 401, 403, 429, 5xx, a timeout and an abort all mean
 *   the address is real and something else is wrong;
 * - the address that answered is reported by `resolvedBaseUrl()`, and the model
 *   list and the context probe share that record, so they cannot disagree;
 * - the CHAT request never resolves anything: decision 003's no-duplicate-output
 *   boundary is untouched by this item.
 */
describe('base URL tolerance (item 3)', () => {
  /** A stub that answers 200 at `okPath` and 404 everywhere else. */
  function onlyRoute(okPath: string, body: unknown): ReturnType<typeof stubFetch> {
    return stubFetch({ [okPath]: { body } });
  }

  it('resolves a base typed WITHOUT /v1 against a server that serves only /v1', async () => {
    // The reported bug: `http://localhost:8888` against a /v1 server 404s on
    // /models and the user is told the server is broken.
    //
    // `/v1` is tried FIRST now (the chat-404 fix), so on this server the first
    // candidate answers and there is no fallback request at all.
    const { impl, calls } = onlyRoute('/v1/models', { data: [{ id: 'qwen3' }] });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl });

    await expect(client.listModels(new AbortController().signal)).resolves.toEqual(['qwen3']);
    expect(calls.map((call) => call.url)).toEqual(['http://x:8888/v1/models']);
    expect(client.resolvedBaseUrl()).toBe('http://x:8888/v1');
  });

  it('resolves a base typed WITH /v1 against a server that serves only the root', async () => {
    // The mirror case: the /v1 the user typed is removed and the retry answers.
    const { impl, calls } = onlyRoute('/models', { data: [{ id: 'qwen3' }] });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888/v1', fetchImpl: impl });

    await expect(client.listModels(new AbortController().signal)).resolves.toEqual(['qwen3']);
    expect(calls.map((call) => call.url)).toEqual([
      'http://x:8888/v1/models',
      'http://x:8888/models',
    ]);
    expect(client.resolvedBaseUrl()).toBe('http://x:8888');
  });
  it('makes exactly ONE retry when both addresses 404 — no loop, no third guess', async () => {
    const { impl, calls } = stubFetch({});
    const error = await createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl })
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);

    expect((error as ModelError).kind).toBe('model-not-found');
    // Two requests, and the second is the typed root form — never /api,
    // /openai, /api/v1. `/v1` is first now, so the fallback is the root.
    expect(calls.map((call) => call.url)).toEqual([
      'http://x:8888/v1/models',
      'http://x:8888/models',
    ]);
  });

  it('does not retry when the typed address already answered', async () => {
    const { impl, calls } = onlyRoute('/v1/models', { data: [{ id: 'qwen3' }] });
    await createOpenAiClient({ baseUrl: 'http://x:8888/v1', fetchImpl: impl }).listModels(
      new AbortController().signal,
    );
    expect(calls.map((call) => call.url)).toEqual(['http://x:8888/v1/models']);
  });

  it('does NOT retry a 401, a 403, a 429 or a 5xx — the address is not the problem', async () => {
    for (const status of [401, 403, 429, 500, 503]) {
      const { impl, calls } = stubFetch({ '/v1/models': { status, body: {} } });
      await createOpenAiClient({ baseUrl: 'http://x:8888/v1', fetchImpl: impl })
        .listModels(new AbortController().signal)
        .catch(() => undefined);
      // Exactly one request per failure: no fallback attempt was made.
      expect(calls.map((call) => call.url)).toEqual(['http://x:8888/v1/models']);
    }
  });

  it('does NOT retry a probe timeout — a busy server is not a wrong address', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    const client = createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl });

    const error = await client
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect((error as ModelError).kind).toBe('server-unreachable');
  });

  it('reports the address that answered through resolvedBaseUrl()', async () => {
    const { impl } = onlyRoute('/models', { data: [{ id: 'qwen3' }] });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888/v1', fetchImpl: impl });

    // Nothing probed yet: no address to report rather than a guessed one.
    expect(client.resolvedBaseUrl()).toBeUndefined();
    await client.listModels(new AbortController().signal);
    expect(client.resolvedBaseUrl()).toBe('http://x:8888');
  });

  it('shares one resolved address between the model list and the context probe', async () => {
    // Requirement 5: the model list must not come from a different address than
    // the one shown to the user. Both probes record into the same slot.
    //
    // A base typed WITH /v1 against a server that serves /props under BOTH
    // aliases: the model list 404s at the typed base and moves to the root, the
    // /props probe answers at the root first (llama.cpp's layout), and the
    // address both report is the SAME one. A client that resolved the two
    // probes separately would report two different addresses here.
    const { impl, calls } = stubFetch({
      '/models': { body: { data: [{ id: 'qwen3' }] } },
      '/props': { body: llamaCppProps },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888/v1', fetchImpl: impl });

    await client.listModels(new AbortController().signal);
    const afterModels = client.resolvedBaseUrl();
    await client.detectContextSize('qwen3', new AbortController().signal);

    expect(afterModels).toBe('http://x:8888');
    expect(calls.map((call) => call.url)).toEqual([
      'http://x:8888/v1/models', // 404
      'http://x:8888/models', // the one retry, and it answered
      'http://x:8888/props', // root first, answered
    ]);
    // The context probe did not move the reported address: it is still the one
    // the model list answered at, which is what the form shows.
    expect(client.resolvedBaseUrl()).toBe('http://x:8888');
  });

  it('does NOT retry a chat completion on a 404 (decision 003 is untouched)', async () => {
    // The duplication guarantee: a chat request is never re-sent at another
    // address. Only probes/GETs resolve.
    const { impl, calls } = stubFetch({});
    const error = await collect(
      createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl }),
      new AbortController().signal,
    ).catch((cause: unknown) => cause);

    expect((error as ModelError).kind).toBe('model-not-found');
    expect(calls.map((call) => call.url)).toEqual(['http://x:8888/chat/completions']);
  });

  /*
   * The chat 404 (stage 1.6, found against a real server).
   *
   * The probe had already worked out that this server lives under /v1 and had
   * already reported it, and the chat request IGNORED that: it built its URL
   * from the address the user typed, so a base typed without /v1 posted to the
   * root /chat/completions, 404'd, and — correctly, per decision 003 — was not
   * retried. The user could never complete a turn against such a server even
   * though the app was showing "Using http://x:8888/v1".
   *
   * These are the tests that would have caught it. The first is the exact
   * reported sequence (probe, then chat); the second pins that the fix is a
   * single up-front address choice and NOT a retry, which is the line decision
   * 003 draws.
   */
  it('sends the chat to the address the probe RESOLVED, not the typed one', async () => {
    // The reported bug: base typed WITHOUT /v1, server serves only /v1.
    const { impl, calls } = stubFetch({
      '/v1/models': { body: { data: [{ id: 'qwen3' }] } },
      '/v1/chat/completions': {
        sse: 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
      },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl });

    await client.listModels(new AbortController().signal);
    await expect(collect(client, new AbortController().signal)).resolves.toEqual(['text:hi']);

    // The chat arrived at /v1 — the address /models answered at — and there was
    // exactly one chat POST.
    expect(calls.map((call) => call.url)).toEqual([
      'http://x:8888/v1/models', // probe: answered first try (/v1 is tried first)
      'http://x:8888/v1/chat/completions', // the chat, at the RESOLVED address
    ]);
  });

  it('chooses the chat address ONCE and never re-sends the chat at another', async () => {
    // Decision 003's boundary, restated for the fix: applying the resolved
    // address is not a retry. A chat that 404s AT the resolved address is still
    // never re-sent, so a single request is still all a failing chat makes.
    const { impl, calls } = stubFetch({
      // The probe resolves to /v1; the chat then 404s THERE.
      '/v1/models': { body: { data: [{ id: 'qwen3' }] } },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl });

    await client.listModels(new AbortController().signal);
    const error = await collect(client, new AbortController().signal).catch(
      (cause: unknown) => cause,
    );

    expect((error as ModelError).kind).toBe('model-not-found');
    // One probe plus exactly ONE chat POST — no second chat attempt.
    expect(calls.map((call) => call.url)).toEqual([
      'http://x:8888/v1/models',
      'http://x:8888/v1/chat/completions',
    ]);
  });

  it('uses the typed base for the chat when nothing has been probed', async () => {
    // No probe has run, so there is nothing resolved and the typed address is
    // used unchanged. Guards against a client that now refuses to work before a
    // probe.
    const { impl, calls } = stubFetch({
      '/v1/chat/completions': { sse: 'data: [DONE]\n\n' },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888/v1', fetchImpl: impl });

    await expect(collect(client, new AbortController().signal)).resolves.toEqual([]);
    expect(calls.map((call) => call.url)).toEqual(['http://x:8888/v1/chat/completions']);
  });

  it('keeps the resolved address even when /props later 404s', async () => {
    // The chat must not inherit a half-finished /props probe. `detectContextSize`
    // restores the address `listModels` resolved (item 3), and the chat reads
    // that same slot, so a context probe that finds nothing still leaves the chat
    // pointed at the address that answered /models.
    const { impl, calls } = stubFetch({
      '/v1/models': { body: { data: [{ id: 'qwen3' }] } },
      '/v1/chat/completions': { sse: 'data: [DONE]\n\n' },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl });

    await client.listModels(new AbortController().signal);
    await client.detectContextSize('qwen3', new AbortController().signal);
    await collect(client, new AbortController().signal);

    expect(client.resolvedBaseUrl()).toBe('http://x:8888/v1');
    // One request per /props location, both 404 (best effort, then the end of
    // it), and the chat still goes to the address /models answered at.
    expect(calls.map((call) => call.url)).toEqual([
      'http://x:8888/v1/models',
      'http://x:8888/props', // 404, best effort
      'http://x:8888/v1/chat/completions', // still the resolved address
    ]);
  });

  it('resolves against a REAL server that serves only /v1 routes', async () => {
    // The stub proves the branch; this proves it over a real socket, with a real
    // 404 status line, which is what a llama.cpp or a proxy actually sends.
    const server = createServer((request, response) => {
      const url = request.url ?? '/';
      if (url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'real-qwen' }] }));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `no route for ${url}` } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('test server did not bind a port');
    }
    const base = `http://127.0.0.1:${String((address as AddressInfo).port)}`;
    try {
      const client = createOpenAiClient({ baseUrl: base });
      await expect(client.listModels(new AbortController().signal)).resolves.toEqual(['real-qwen']);
      expect(client.resolvedBaseUrl()).toBe(`${base}/v1`);
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('resolves against a REAL server that serves only root routes', async () => {
    const server = createServer((request, response) => {
      const url = request.url ?? '/';
      if (url === '/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'root-qwen' }] }));
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `no route for ${url}` } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('test server did not bind a port');
    }
    const base = `http://127.0.0.1:${String((address as AddressInfo).port)}`;
    try {
      const client = createOpenAiClient({ baseUrl: `${base}/v1` });
      await expect(client.listModels(new AbortController().signal)).resolves.toEqual(['root-qwen']);
      expect(client.resolvedBaseUrl()).toBe(base);
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('does not let detectContextSize overwrite the address listModels resolved', async () => {
    // Stage 1.6 item 3 bug: when listModels resolved to /v1 (because the root
    // form 404'd), and then detectContextSize probed /props at the root (which
    // also 404'd), the shared `resolved` slot was overwritten with the root
    // address. The settings form then showed no "Using <url>" hint, because the
    // resolved address EQUALLED the typed address, even though listModels had
    // actually answered at /v1.
    //
    // The fix: detectContextSize remembers what listModels resolved and restores
    // it after probing, so the address the settings form shows is always the one
    // that answered /models, not the one that /props happened to probe.
    const { impl, calls } = stubFetch({
      '/v1/models': { body: { data: [{ id: 'qwen3' }] } },
      // No /props route: both root and /v1 will 404.
    });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl });

    // listModels 404s at the root, resolves to /v1.
    await client.listModels(new AbortController().signal);
    expect(client.resolvedBaseUrl()).toBe('http://x:8888/v1');

    // detectContextSize probes /props at the root (llama.cpp layout), which 404s.
    // It should NOT overwrite the resolved address.
    await client.detectContextSize('qwen3', new AbortController().signal);

    // The resolved address is still the one listModels answered at.
    expect(client.resolvedBaseUrl()).toBe('http://x:8888/v1');

    // The calls prove the sequence: /models at /v1 (200, first candidate now),
    // then /props at root (404). The resolved slot was written twice (once by
    // listModels, once by detectContextSize), but detectContextSize restored it.
    expect(calls.map((call) => call.url)).toEqual([
      'http://x:8888/v1/models',
      'http://x:8888/props',
    ]);
  });

  /**
   * The REAL remaining half of the chat 404 (stage 1.6).
   *
   * `detectContextSize` restores the address `listModels` resolved, but an
   * earlier version restored it only AFTER the loop. The `return size` path —
   * the one that SUCCEEDS — skipped the restore, so the shared slot was left
   * holding the /props location. On a server that answers /props at the root and
   * chat only under /v1, that sent the chat to the root, where it 404s.
   *
   * This is the test that would have caught it: /models resolves to /v1, /props
   * answers at the ROOT with a real size, and the chat must still go to /v1.
   */
  it('keeps the resolved address when /props SUCCEEDS at a different location', async () => {
    const { impl, calls } = stubFetch({
      '/v1/models': { body: { data: [{ id: 'qwen3' }] } },
      // /props answers at the ROOT, with a size — the early-return path.
      '/props': { body: llamaCppProps },
      '/v1/chat/completions': { sse: 'data: [DONE]\n\n' },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x:8888', fetchImpl: impl });

    await client.listModels(new AbortController().signal);
    expect(client.resolvedBaseUrl()).toBe('http://x:8888/v1');

    await client.detectContextSize('qwen3', new AbortController().signal);
    // The context probe answered at the root, but the resolved address is still
    // the one /models answered at.
    expect(client.resolvedBaseUrl()).toBe('http://x:8888/v1');

    await collect(client, new AbortController().signal);
    expect(calls.map((call) => call.url)).toEqual([
      'http://x:8888/v1/models',
      'http://x:8888/props', // answered at the root
      'http://x:8888/v1/chat/completions', // NOT the root, even though /props was
    ]);
  });

  /**
   * The REAL Unsloth Studio route shape (stage 1.6, chat 404).
   *
   * Probed live: `GET /models` and `GET /v1/models` BOTH answer 200 with the
   * same body, but `POST /chat/completions` 404s while
   * `POST /v1/chat/completions` streams. So the root is a legitimate answer for
   * the /models probe and says NOTHING about where chat lives — a client that
   * treats "the probe answered at the root" as "chat is at the root" 404s every
   * completion, with no retry allowed to cover it (decision 003).
   *
   * This is the server that reports the bug. `both` mode in the e2e fake cannot:
   * with every route served twice the chat always lands.
   */
  it('completes a chat against a server that serves /models at BOTH but chat only under /v1', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"hello from /v1"}}]}\n\ndata: [DONE]\n\n';
    const seen: string[] = [];
    const server = createServer((request, response) => {
      const url = request.url ?? '/';
      seen.push(`${String(request.method)} ${url}`);
      if (url === '/models' || url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'real-qwen' }] }));
        return;
      }
      if (url === '/v1/chat/completions') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(sse);
        return;
      }
      // Every other route — including the ROOT chat route — 404s, exactly as the
      // real server answers `{"detail":"API endpoint not found"}`.
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: 'API endpoint not found' }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('test server did not bind a port');
    }
    const base = `http://127.0.0.1:${String((address as AddressInfo).port)}`;
    try {
      // The base the user typed: the ROOT, which the /models probe accepts.
      const client = createOpenAiClient({ baseUrl: base });
      await expect(client.listModels(new AbortController().signal)).resolves.toEqual(['real-qwen']);

      // The chat must still complete. Before the fix it posted to the root
      // /chat/completions, 404'd, and — correctly — was not retried.
      await expect(collect(client, new AbortController().signal)).resolves.toEqual([
        'text:hello from /v1',
      ]);

      // Exactly ONE chat POST, at /v1. Not a retry: the address was chosen once,
      // up front, and the root chat route was never even tried.
      expect(seen.filter((entry) => entry.includes('chat/completions'))).toEqual([
        'POST /v1/chat/completions',
      ]);
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  /**
   * Why the root is NOT assumed to be `/v1` (the alternative fix considered).
   *
   * A server that serves ONLY the root — plain llama.cpp, which is what the
   * `--routes root` mode of the e2e fake is — must keep working. Preferring
   * `<base>/v1` whenever the user typed no suffix would send its chat to a route
   * that does not exist, and the one retry decision 003 forbids is exactly what
   * would be needed to recover. The probe's answer is the only safe source of
   * truth, which is why the fix applies it rather than guessing a shape.
   */
  it('still chats at the ROOT for a server that serves only root routes', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"hello from root"}}]}\n\ndata: [DONE]\n\n';
    const seen: string[] = [];
    const server = createServer((request, response) => {
      const url = request.url ?? '/';
      seen.push(`${String(request.method)} ${url}`);
      if (url === '/models') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: [{ id: 'root-qwen' }] }));
        return;
      }
      if (url === '/chat/completions') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(sse);
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: 'API endpoint not found' }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('test server did not bind a port');
    }
    const base = `http://127.0.0.1:${String((address as AddressInfo).port)}`;
    try {
      const client = createOpenAiClient({ baseUrl: base });
      await client.listModels(new AbortController().signal);
      await expect(collect(client, new AbortController().signal)).resolves.toEqual([
        'text:hello from root',
      ]);
      // The root chat route was tried, and only it — no /v1 guess was made.
      expect(seen.filter((entry) => entry.includes('chat/completions'))).toEqual([
        'POST /chat/completions',
      ]);
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  /**
   * Stage 3c item 3: full resolution by default. The client passes the
   * message CONTENT through byte for byte — with no cap set there is no
   * downscaling, no re-encoding and no trimming anywhere on the request path,
   * so the bytes the user attached are the bytes the server receives. (The
   * `image_url` part SHAPE is stage 3c item 4; this pins the passthrough the
   * wire work must not break.)
   */
  it('sends message content through unchanged (no downscaling with the cap off)', async () => {
    const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
    const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

    // Bytes that are NOT valid UTF-8 text on their own: a passthrough that
    // re-encodes or trims would corrupt them, and the comparison would fail.
    const raw = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x42, 0x01, 0x7f]);
    const dataUrl = `data:image/png;base64,${Buffer.from(raw).toString('base64')}`;
    const content = [
      { type: 'text', text: 'look at this' },
      { type: 'image_url', image_url: { url: dataUrl } },
    ];

    const stream = client.stream(
      { messages: [{ role: 'user', content: content as unknown as string }], model: 'm' },
      new AbortController().signal,
    );
    for (;;) {
      const step = await stream.next();
      if (step.done) break;
    }

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]?.init.body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    // The content rode the wire EXACTLY as it was handed in — same parts,
    // same base64, byte for byte.
    expect(body.messages[0]?.content).toEqual(content);
    const parts = body.messages[0]?.content as Array<{ image_url?: { url?: string } }>;
    const sentUrl = parts[1]?.image_url?.url;
    expect(sentUrl).toBe(dataUrl);
    // And the base64 decodes to the SAME bytes that went in — bytes sent equal
    // bytes stored, with the cap off.
    const decoded = Buffer.from(String(sentUrl).split('base64,')[1] ?? '', 'base64');
    expect(Buffer.from(decoded).equals(Buffer.from(raw))).toBe(true);
  });

  // Fix pass item 2: the request body carries ONLY the OpenAI wire fields.
  // The Kleio runtime fields (`rowId`, `attachments`, `toolImages`) that ride
  // `WireMessage` for the in-process consumers are stripped at the one place
  // the body is built — they must never reach the server. Reasoning is the
  // EXCEPTION: a message that carries `reasoning` (the stored history handed
  // it back because the model's profile preserves it) sends it as
  // `reasoning_content`, the OpenAI-compatible field the prior-turn thinking
  // rides on. The client's own reasoning support is unchanged: the SERVER's
  // streamed deltas (asserted above) are still how reasoning arrives.
  describe('fix item 2: the request body carries wire fields only, reasoning as reasoning_content', () => {
    it('sends reasoning_content when a message carries reasoning; strips the other runtime fields', async () => {
      const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
      const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

      const stream = client.stream(
        {
          messages: [
            {
              role: 'system',
              content: 'be kind',
              reasoning: 'runtime-only',
              rowId: 'row-42',
            },
            {
              role: 'user',
              content: 'look at this',
              rowId: 'row-43',
              attachments: [{ name: 'photo.png', mime: 'image/png', size: 68, hash: 'abc' }],
            },
            {
              role: 'assistant',
              content: '',
              reasoning: 'the preserved thinking',
              tool_calls: [
                { id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{}' } },
              ],
            },
            {
              role: 'tool',
              content: 'done',
              tool_call_id: 'call-1',
              name: 'echo',
              toolImages: [
                { name: 'shot.png', mime: 'image/png', size: 4, hash: 'd', callId: 'call-1' },
              ],
            },
          ],
          model: 'm',
        },
        new AbortController().signal,
      );
      for (;;) {
        const step = await stream.next();
        if (step.done) break;
      }

      expect(calls).toHaveLength(1);
      const body = JSON.parse(String(calls[0]?.init.body)) as {
        messages: Array<Record<string, unknown>>;
      };

      // ASSERTION 1: the OTHER runtime fields survive on no message.
      for (const message of body.messages) {
        expect(message).not.toHaveProperty('rowId');
        expect(message).not.toHaveProperty('attachments');
        expect(message).not.toHaveProperty('toolImages');
        // The Kleio field name never rides; only the wire name does.
        expect(message).not.toHaveProperty('reasoning');
      }

      // ASSERTION 2: the declared wire fields still ride, unchanged, and the
      // preserved reasoning rides as `reasoning_content`.
      expect(body.messages[0]).toEqual({
        role: 'system',
        content: 'be kind',
        reasoning_content: 'runtime-only',
      });
      expect(body.messages[1]).toEqual({ role: 'user', content: 'look at this' });
      expect(body.messages[2]).toEqual({
        role: 'assistant',
        content: '',
        reasoning_content: 'the preserved thinking',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{}' } },
        ],
      });
      expect(body.messages[3]).toEqual({
        role: 'tool',
        content: 'done',
        tool_call_id: 'call-1',
        name: 'echo',
      });
    });

    it('a message WITHOUT reasoning sends no reasoning_content field', async () => {
      const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
      const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

      const stream = client.stream(
        { messages: [{ role: 'user', content: 'hi' }], model: 'm' },
        new AbortController().signal,
      );
      for (;;) {
        const step = await stream.next();
        if (step.done) break;
      }

      const body = JSON.parse(String(calls[0]?.init.body)) as {
        messages: Array<Record<string, unknown>>;
      };
      expect(body.messages[0]).toEqual({ role: 'user', content: 'hi' });
      expect(body.messages[0]).not.toHaveProperty('reasoning_content');
    });

    it('reasoning behaviour is unchanged: streamed reasoning still arrives', async () => {
      // The outbound `reasoning` field maps to `reasoning_content`; the
      // reasoning support is the SERVER's streamed deltas. Sending the
      // preserved reasoning must not change that — the stream still carries
      // it.
      const sse = [
        'data: {"choices":[{"delta":{"reasoning":"thinking hard"}}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      const { impl } = stubFetch({ '/v1/chat/completions': { sse } });
      const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });

      const stream = client.stream(
        {
          messages: [{ role: 'user', content: 'hi', reasoning: 'preserved thinking' }],
          model: 'm',
        },
        new AbortController().signal,
      );
      const chunks: string[] = [];
      for (;;) {
        const step = await stream.next();
        if (step.done) break;
        const value = step.value;
        // A tool-call chunk has no `text` field (decision 010), so it is
        // rendered by kind — the same shape `collect` uses above.
        chunks.push(
          value.kind === 'tool-call' ? `tool-call:${value.name}` : `${value.kind}:${value.text}`,
        );
      }
      expect(chunks).toEqual(['reasoning:thinking hard']);
    });
  });
});

/**
 * Stage 4 item 1: the resolved preserve-reasoning setting rides every chat
 * request, in BOTH spellings (Unsloth Studio top-level, plain llama.cpp
 * chat_template_kwargs), and a server that refuses either field is retried once
 * without them. These tests pin the request body with the setting on and off.
 */
describe('preserve reasoning wire fields (stage 4 item 1)', () => {
  /** Body of the nth recorded request, or undefined when there were fewer. */
  function bodyAt(calls: Array<{ init: RequestInit }>, index: number): Record<string, unknown> {
    const raw = calls[index]?.init.body;
    return raw === undefined ? {} : (JSON.parse(String(raw)) as Record<string, unknown>);
  }

  it('sends preserve_thinking and chat_template_kwargs when the setting is on', async () => {
    const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await client
      .stream(
        {
          messages: [{ role: 'user', content: 'hi' }],
          model: 'm',
          preserveThinking: true,
        },
        new AbortController().signal,
      )
      .next();

    expect(calls).toHaveLength(1);
    const body = bodyAt(calls, 0);
    expect(body.preserve_thinking).toBe(true);
    expect(body.chat_template_kwargs).toEqual({ preserve_thinking: true });
  });

  it('sends preserve_thinking false when the setting is off', async () => {
    const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await client
      .stream(
        {
          messages: [{ role: 'user', content: 'hi' }],
          model: 'm',
          preserveThinking: false,
        },
        new AbortController().signal,
      )
      .next();

    expect(calls).toHaveLength(1);
    const body = bodyAt(calls, 0);
    expect(body.preserve_thinking).toBe(false);
    expect(body.chat_template_kwargs).toEqual({ preserve_thinking: false });
  });

  it('omits the fields when the caller has no answer', async () => {
    const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await collect(client, new AbortController().signal);

    expect(calls).toHaveLength(1);
    const body = bodyAt(calls, 0);
    expect(body).not.toHaveProperty('preserve_thinking');
    expect(body).not.toHaveProperty('chat_template_kwargs');
  });

  it('merges extra chat-template kwargs with the setting', async () => {
    const { impl, calls } = stubFetch({ '/v1/chat/completions': { sse: 'data: [DONE]\n\n' } });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    await client
      .stream(
        {
          messages: [{ role: 'user', content: 'hi' }],
          model: 'm',
          preserveThinking: true,
          chatTemplateKwargs: { enable_thinking: true, extra: 'kept' },
        },
        new AbortController().signal,
      )
      .next();

    expect(calls).toHaveLength(1);
    const body = bodyAt(calls, 0);
    expect(body.preserve_thinking).toBe(true);
    expect(body.chat_template_kwargs).toEqual({
      preserve_thinking: true,
      enable_thinking: true,
      extra: 'kept',
    });
  });

  it('retries exactly once without the preserve fields when the server 400s on them', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >;
        bodies.push(parsed);
        if (parsed.preserve_thinking !== undefined) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              error: { message: 'Unknown parameter: preserve_thinking' },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"retried"}}]}\n\n');
        res.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const url = `http://127.0.0.1:${String((address as AddressInfo).port)}/v1`;

    try {
      const client = createOpenAiClient({ baseUrl: url });
      await expect(
        (async () => {
          const stream = client.stream(
            {
              messages: [{ role: 'user', content: 'hi' }],
              model: 'm',
              preserveThinking: true,
            },
            new AbortController().signal,
          );
          const chunks: string[] = [];
          for (;;) {
            const step = await stream.next();
            if (step.done) break;
            const value = step.value;
            chunks.push(
              value.kind === 'tool-call'
                ? `tool-call:${value.name}`
                : `${value.kind}:${value.text}`,
            );
          }
          return chunks;
        })(),
      ).resolves.toEqual(['text:retried']);

      expect(bodies).toHaveLength(2);
      expect(bodies[0]).toHaveProperty('preserve_thinking');
      expect(bodies[0]).toHaveProperty('chat_template_kwargs');
      expect(bodies[1]).not.toHaveProperty('preserve_thinking');
      expect(bodies[1]).not.toHaveProperty('chat_template_kwargs');
      // The retry keeps stream_options so the usage report is not lost.
      expect(bodies[1]).toHaveProperty('stream_options');
      expect(bodies[1]?.model).toBe('m');
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('does not retry a 400 that does not name the preserve fields', async () => {
    const { impl, calls } = stubFetch({
      '/v1/chat/completions': {
        status: 400,
        body: { error: { message: 'upstream generation failed', type: 'server_error' } },
      },
    });
    const client = createOpenAiClient({ baseUrl: 'http://x/v1', fetchImpl: impl });
    const error = await client
      .stream(
        {
          messages: [{ role: 'user', content: 'hi' }],
          model: 'm',
          preserveThinking: true,
        },
        new AbortController().signal,
      )
      .next()
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).kind).toBe('bad-request');
    expect(calls).toHaveLength(1);
    expect(bodyAt(calls, 0)).toHaveProperty('preserve_thinking');
  });
});
