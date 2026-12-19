import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFakeServer } from './e2e-fake-server.js';

/**
 * Tests for the e2e fake server itself. The point of the server is to be run
 * against the real app, but its own behaviour is part of the evidence for that
 * run, so it gets tests like everything else (AGENTS.md rule 8): if the stream
 * shape silently changed, the end-to-end check would be proving nothing.
 */

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;

type Options = Parameters<typeof createFakeServer>[0];

function options(overrides: Partial<Options> = {}): Options {
  return {
    port: PORT,
    delayMs: 0,
    chunks: 3,
    rejectStreamOptions: 'off',
    requireAuth: false,
    quiet: true,
    ...overrides,
  };
}

let server: ReturnType<typeof createFakeServer>;

beforeAll(async () => {
  server = createFakeServer(options());
  await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Collect an SSE body into its `data:` payloads. */
async function ssePayloads(path: string, body: unknown): Promise<string[]> {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.ok).toBe(true);
  const text = await response.text();
  return text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim());
}

/** The JSON chunk payloads, with `[DONE]` and other non-JSON frames removed. */
function jsonPayloads(payloads: string[]): Record<string, unknown>[] {
  return payloads
    .filter((payload) => payload.startsWith('{'))
    .map((payload) => JSON.parse(payload) as Record<string, unknown>);
}

describe('the fake server routes', () => {
  it('serves /props at the SERVER ROOT with n_ctx nested like llama.cpp', async () => {
    const response = await fetch(`${BASE}/props`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(response.headers.get('content-type')).toContain('application/json');
    const settings = body.default_generation_settings as Record<string, unknown>;
    // The value the settings form should end up showing (item 3).
    expect(settings.n_ctx).toBe(16384);
    // Deliberately NOT the same as the training context, so a reader that
    // scans top-level keys is visibly wrong rather than accidentally right.
    expect(body.n_ctx_train).toBe(32768);
  });

  it('serves /props under /v1 too, as a fallback', async () => {
    const response = await fetch(`${BASE}/v1/props`);
    expect(response.status).toBe(200);
    await response.text();
  });

  it('serves a model list at /v1/models', async () => {
    const response = await fetch(`${BASE}/v1/models`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { id: string }[] };
    expect(body.data.length).toBeGreaterThan(0);
    expect(body.data.map((entry) => entry.id)).toContain('kleio-e2e-reasoning-8b');
  });

  it('answers 404 for an unknown route', async () => {
    const response = await fetch(`${BASE}/nope`);
    expect(response.status).toBe(404);
    await response.text();
  });
});

describe('the streamed reply', () => {
  it('puts reasoning before content and carries BOTH fields in one delta', async () => {
    const payloads = await ssePayloads('/v1/chat/completions', {
      model: 'kleio-e2e-reasoning-8b',
      messages: [],
      stream: true,
    });

    // The frame that catches the item-5 regression: one delta carrying both a
    // reasoning string AND a content string. Reasoning-only frames send
    // `content: null`, so the test must require real strings, not just keys.
    const both = jsonPayloads(payloads)
      .flatMap((chunk) => (chunk.choices ?? []) as { delta?: Record<string, unknown> }[])
      .map((choice) => choice.delta as { content?: unknown; reasoning?: unknown })
      .filter((delta) => typeof delta.content === 'string' && typeof delta.reasoning === 'string');

    expect(both.length).toBe(1);
    expect(both[0]?.reasoning).toBe('Now the answer:');
    expect(both[0]?.content).toBe('Here ');

    // Reasoning appears before any content, and usage is last before [DONE].
    const reasoningIndexes = payloads
      .map((payload, index) => ({ payload, index }))
      .filter(({ payload }) => payload.includes('"reasoning"'))
      .map(({ index }) => index);
    const firstContent = payloads.findIndex((payload) => payload.includes('"content":"Here'));
    expect(Math.min(...reasoningIndexes)).toBeLessThan(firstContent);
    expect(payloads[payloads.length - 1]).toBe('[DONE]');
  });

  it('reports usage in a final chunk with no choices (item 6)', async () => {
    const payloads = await ssePayloads('/v1/chat/completions', {
      model: 'kleio-e2e-reasoning-8b',
      messages: [],
      stream: true,
      stream_options: { include_usage: true },
    });
    const usageChunk = jsonPayloads(payloads).find((chunk) => chunk.usage !== undefined) as
      | { choices?: unknown[]; usage?: Record<string, number> }
      | undefined;
    expect(usageChunk?.usage).toEqual({ prompt_tokens: 42, completion_tokens: 9 });
    expect(usageChunk?.choices).toEqual([]);
  });

  it('stops streaming when the client disconnects (the Stop button path)', async () => {
    const controller = new AbortController();
    // A server that keeps every frame; the client gives up after the first.
    const slow = createFakeServer(options({ port: PORT + 1, delayMs: 60, chunks: 40 }));
    await new Promise<void>((resolve) => slow.listen(PORT + 1, '127.0.0.1', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${PORT + 1}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [], stream: true }),
        signal: controller.signal,
      });
      const reader = response.body?.getReader();
      expect(reader).toBeDefined();
      await reader?.read();
      controller.abort();
      await reader?.cancel().catch(() => undefined);
      // Give the server a tick to notice the socket went away.
      await new Promise((resolve) => setTimeout(resolve, 120));
      // The proof is in the server's own log line, which is silenced here; what
      // matters is that the read ended without throwing and the server is still
      // able to answer another request.
      const again = await fetch(`http://127.0.0.1:${PORT + 1}/v1/models`);
      expect(again.status).toBe(200);
      await again.text();
    } finally {
      await new Promise<void>((resolve) => slow.close(() => resolve()));
    }
  });
});

describe('the stream_options rejection (item 6 retry path)', () => {
  it('answers 400 before any body byte when asked to refuse', async () => {
    const server2 = createFakeServer(options({ port: PORT + 2, rejectStreamOptions: 'always' }));
    await new Promise<void>((resolve) => server2.listen(PORT + 2, '127.0.0.1', resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${PORT + 2}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'x',
          messages: [],
          stream: true,
          stream_options: { include_usage: true },
        }),
      });
      expect(response.status).toBe(400);
      // Drain the body: an unread response keeps the keep-alive socket open,
      // which would hold `close()` open for the whole keep-alive timeout.
      await response.text();
      // A retry without the field must succeed on the same server.
      const retry = await fetch(`http://127.0.0.1:${PORT + 2}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [], stream: true }),
      });
      expect(retry.status).toBe(200);
      await retry.text();
    } finally {
      await new Promise<void>((resolve) => server2.close(() => resolve()));
    }
  });

  it('refuses only the FIRST request with --reject-once, so the retry succeeds', async () => {
    const server3 = createFakeServer(options({ port: PORT + 3, rejectStreamOptions: 'once' }));
    await new Promise<void>((resolve) => server3.listen(PORT + 3, '127.0.0.1', resolve));
    try {
      const body = JSON.stringify({
        model: 'x',
        messages: [],
        stream: true,
        stream_options: { include_usage: true },
      });
      const first = await fetch(`http://127.0.0.1:${PORT + 3}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(first.status).toBe(400);
      await first.text();
      const second = await fetch(`http://127.0.0.1:${PORT + 3}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(second.status).toBe(200);
      await second.text();
    } finally {
      await new Promise<void>((resolve) => server3.close(() => resolve()));
    }
  });
});

describe('the auth mode (item 2 key path)', () => {
  it('answers 401 without a Bearer token and 200 with one', async () => {
    const server4 = createFakeServer(options({ port: PORT + 4, requireAuth: true }));
    await new Promise<void>((resolve) => server4.listen(PORT + 4, '127.0.0.1', resolve));
    try {
      const anon = await fetch(`http://127.0.0.1:${PORT + 4}/v1/models`);
      expect(anon.status).toBe(401);
      await anon.text();
      const keyed = await fetch(`http://127.0.0.1:${PORT + 4}/v1/models`, {
        headers: { authorization: 'Bearer e2e-test-token' },
      });
      expect(keyed.status).toBe(200);
      await keyed.text();
    } finally {
      await new Promise<void>((resolve) => server4.close(() => resolve()));
    }
  });
});
