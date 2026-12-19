import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFakeServer, unbrokenRun } from './e2e-fake-server.js';

/**
 * Tests for the e2e fake server itself. The point of the server is to be run
 * against the real app, but its own behaviour is part of the evidence for that
 * run, so it gets tests like everything else (AGENTS.md rule 8): if the stream
 * shape silently changed, the end-to-end check would be proving nothing.
 */

/**
 * The suite's own server, bound to an ephemeral port for the reason given at
 * `EPHEMERAL` below. `BASE` is read back after `beforeAll` starts listening.
 */
let BASE = '';

type Options = Parameters<typeof createFakeServer>[0];

/**
 * The port a server under test binds.
 *
 * Every server in this file now asks the OS for an ephemeral port (port 0)
 * instead of a numbered one. Numbered ports are a trap that cost real time to
 * find: a worker killed mid-run leaves its sockets in TIME_WAIT, the next run's
 * first test on that port gets EADDRINUSE, and the failure is reported against
 * whichever test happened to be running — so a leaked socket from an unrelated
 * earlier run looks like a bug in the code under test. Ephemeral ports cannot
 * collide with a previous run at all.
 *
 * `start()` reads the port back off the listening handle, so no test has to
 * know which number it got.
 */
const EPHEMERAL = 0;

/** The port a started server actually bound to. */
function portOf(target: ReturnType<typeof createFakeServer>): number {
  const address = target.address();
  if (address === null || typeof address === 'string') {
    throw new Error('the server is not listening on a TCP port');
  }
  return address.port;
}

function options(overrides: Partial<Options> = {}): Options {
  return {
    port: EPHEMERAL,
    delayMs: 0,
    chunks: 3,
    longLine: 0,
    rejectStreamOptions: 'off',
    requireAuth: false,
    routes: 'both',
    contextSize: 16384,
    failNext: 0,
    failDetail: 'upstream model failed (fake server)',
    quiet: true,
    ...overrides,
  };
}

/** Servers started by the restriction tests, so they can be closed again. */
const started: ReturnType<typeof createFakeServer>[] = [];

/**
 * Start a server on its own port and return its base URL.
 *
 * `listen()` REJECTS on EADDRINUSE, and an unawaited rejection inside this
 * helper would surface as an unhandled error attributed to whichever test was
 * running last — which is how a leaked socket from an earlier run masquerades as
 * a failure of the code under test. The rejection is captured and re-thrown from
 * the test that asked for the port, so the cause names the real port.
 */
async function start(overrides: Partial<Options> = {}): Promise<string> {
  const server = createFakeServer(options(overrides));
  const listened = new Promise<void>((resolve) => server.listen(EPHEMERAL, '127.0.0.1', resolve));
  const failure = new Promise<never>((_resolve, reject) => server.once('error', reject));
  await Promise.race([listened, failure]);
  started.push(server);
  return `http://127.0.0.1:${portOf(server)}`;
}

let server: ReturnType<typeof createFakeServer>;

beforeAll(async () => {
  server = createFakeServer(options());
  const listened = new Promise<void>((resolve) => server.listen(EPHEMERAL, '127.0.0.1', resolve));
  const failure = new Promise<never>((_resolve, reject) => server.once('error', reject));
  await Promise.race([listened, failure]);
  BASE = `http://127.0.0.1:${portOf(server)}`;
});

/**
 * Close one server, bounding the wait.
 *
 * `close()` waits for every open connection to end, and a live keep-alive socket
 * would hang the suite here — a hang that looks like a test failure but is a
 * leaked socket. Destroying the connections first releases them; the timeout is
 * belt and braces so one stuck server can never hold the whole run.
 */
async function closeServer(target: ReturnType<typeof createFakeServer>): Promise<void> {
  const closed = new Promise<void>((resolve) => target.close(() => resolve()));
  target.closeAllConnections();
  await Promise.race([closed, sleep(500)]);
}

/**
 * Close the server the most recent `start()` opened and forget it, so a test
 * that owns its own server does not have one closed twice.
 */
async function closeLast(): Promise<void> {
  const last = started.pop();
  if (last) await closeServer(last);
}

afterAll(async () => {
  for (const extra of started) {
    await closeServer(extra);
  }
  await closeServer(server);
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
    const base = await start({ delayMs: 60, chunks: 40 });
    try {
      const response = await fetch(`${base}/v1/chat/completions`, {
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
      await sleep(120);
      // The proof is in the server's own log line, which is silenced here; what
      // matters is that the read ended without throwing and the server is still
      // able to answer another request.
      const again = await fetch(`${base}/v1/models`);
      expect(again.status).toBe(200);
      await again.text();
    } finally {
      await closeServer(started[started.length - 1] as ReturnType<typeof createFakeServer>);
      started.pop();
    }
  });
});

describe('the stream_options rejection (item 6 retry path)', () => {
  it('answers 400 before any body byte when asked to refuse', async () => {
    const base = await start({ rejectStreamOptions: 'always' });
    try {
      const response = await fetch(`${base}/v1/chat/completions`, {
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
      const retry = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'x', messages: [], stream: true }),
      });
      expect(retry.status).toBe(200);
      await retry.text();
    } finally {
      await closeLast();
    }
  });

  it('refuses only the FIRST request with --reject-once, so the retry succeeds', async () => {
    const base = await start({ rejectStreamOptions: 'once' });
    try {
      const body = JSON.stringify({
        model: 'x',
        messages: [],
        stream: true,
        stream_options: { include_usage: true },
      });
      const first = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(first.status).toBe(400);
      await first.text();
      const second = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(second.status).toBe(200);
      await second.text();
    } finally {
      await closeLast();
    }
  });
});

describe('the auth mode (item 2 key path)', () => {
  it('answers 401 without a Bearer token and 200 with one', async () => {
    const base = await start({ requireAuth: true });
    try {
      const anon = await fetch(`${base}/v1/models`);
      expect(anon.status).toBe(401);
      await anon.text();
      const keyed = await fetch(`${base}/v1/models`, {
        headers: { authorization: 'Bearer e2e-test-token' },
      });
      expect(keyed.status).toBe(200);
      await keyed.text();
    } finally {
      await closeLast();
    }
  });
});

/**
 * Stage 1.6 item 3. The base-URL tolerance fix needs a server that CAN answer
 * 404 for one alias only. With both aliases always served — the default, and
 * what every test above runs against — a base URL typed with or without `/v1`
 * always works, so a client that never resolved anything would pass every test
 * there is. These prove the restriction actually restricts, in both directions,
 * before any client test relies on it.
 */
describe('route restriction modes (item 3)', () => {
  /** Every metadata route the client knows how to ask for, in both aliases. */
  const METADATA_ROUTES = [
    { path: '/v1/models', method: 'GET' },
    { path: '/models', method: 'GET' },
    { path: '/v1/props', method: 'GET' },
    { path: '/props', method: 'GET' },
  ] as const;

  /** The status of every metadata route, in order, with the bodies drained. */
  async function statusesOf(base: string): Promise<number[]> {
    const statuses: number[] = [];
    for (const route of METADATA_ROUTES) {
      const response = await fetch(`${base}${route.path}`, { method: route.method });
      statuses.push(response.status);
      // Drain: an unread body holds the keep-alive socket open.
      await response.text();
    }
    return statuses;
  }

  /** The status of one chat request at `path`. */
  async function postChat(base: string, path: string): Promise<number> {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [], stream: true }),
    });
    const status = response.status;
    await response.text();
    return status;
  }

  it('serves ONLY /v1 routes when routes is "v1"', async () => {
    const base = await start({ routes: 'v1' });
    // /v1/models and /v1/props answer; the root aliases 404.
    expect(await statusesOf(base)).toEqual([200, 404, 200, 404]);
    expect(await postChat(base, '/v1/chat/completions')).toBe(200);
    expect(await postChat(base, '/chat/completions')).toBe(404);
  });

  it('serves ONLY root routes when routes is "root"', async () => {
    const base = await start({ routes: 'root' });
    // The mirror image: the root answers, the /v1 aliases 404.
    expect(await statusesOf(base)).toEqual([404, 200, 404, 200]);
    expect(await postChat(base, '/chat/completions')).toBe(200);
    expect(await postChat(base, '/v1/chat/completions')).toBe(404);
  });

  it('serves BOTH aliases in the default mode, so the restriction is what changed', async () => {
    // The control. The same requests that 404 above must succeed here, or the
    // two cases above would pass for the wrong reason.
    const base = await start({});
    expect(await statusesOf(base)).toEqual([200, 200, 200, 200]);
  });
});

/**
 * Stage 1.6 item 5. The wrapping fix is about a line with NO break
 * opportunity, and no existing stream produces one: every reasoning delta here
 * is a short word. `--long-line` adds that input so the real-window check can
 * exercise the hard case. These tests prove the flag actually produces it.
 */
describe('the unbroken long line (item 5)', () => {
  /** Every reasoning string in the stream, in order, as a client concatenates them. */
  async function reasoningOf(base: string): Promise<string[]> {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [], stream: true }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    return text
      .split('\n')
      .filter((line) => line.startsWith('data:') && !line.includes('[DONE]'))
      .map((line) => line.slice(5).trim())
      .filter((payload) => payload.startsWith('{'))
      .map((payload) => JSON.parse(payload) as { choices?: { delta?: { reasoning?: unknown } }[] })
      .flatMap((chunk) => chunk.choices ?? [])
      .map((choice) => choice.delta?.reasoning)
      .filter((value): value is string => typeof value === 'string');
  }

  it('builds a run of exactly the requested length with no whitespace in it', () => {
    const run = unbrokenRun(5000);
    expect(run).toHaveLength(5000);
    // The whole point: no space, tab, newline, or any other whitespace. A run
    // with a space in it would wrap at the space and prove nothing.
    expect(/\s/.test(run)).toBe(false);
    // And it is not one collapsed character repeated in a way a reader might
    // normalise away — the pattern is visible, so a break point is locatable.
    expect(new Set(run).size).toBeGreaterThan(1);
  });

  it('streams the unbroken run as the FIRST reasoning delta when --long-line is set', async () => {
    const base = await start({ longLine: 5000, chunks: 2 });
    const reasoning = await reasoningOf(base);

    expect(reasoning).toHaveLength(6);
    // FIRST, so the failure is visible immediately rather than after a screen
    // of ordinary text.
    expect(reasoning[0]).toHaveLength(5000);
    expect(/\s/.test(reasoning[0] ?? '')).toBe(false);
    // The short deltas are unchanged after it, so the existing item-5 ordering
    // assertion (both-fields delta, then content) still holds.
    expect(reasoning.slice(1).join('')).toBe('Thinking about the question first.Now the answer:');
  });

  it('streams the normal short reasoning when --long-line is not set (the control)', async () => {
    const base = await start({ chunks: 2 });
    const reasoning = await reasoningOf(base);

    // Five deltas, none of them long: without this control the test above
    // could pass for a server that always emits the long line.
    expect(reasoning).toHaveLength(5);
    expect(Math.max(...reasoning.map((value) => value.length))).toBeLessThan(100);
  });
});

/**
 * Stage 1.6 item 2. The stale-context bug could not be reproduced with a server
 * that always reports the same number: a hard-coded 16384 is indistinguishable
 * from a 16384 the app persisted yesterday. `--context-size` makes the reported
 * size a knob so two runs can disagree, and these tests prove the knob moves the
 * number the client reads — in the nested location, and in no other.
 */
describe('the reported context size (item 2)', () => {
  /** The `n_ctx` this server reports, read the way the client reads it. */
  async function reportedCtx(base: string): Promise<unknown> {
    const response = await fetch(`${base}/props`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    return (body.default_generation_settings as Record<string, unknown>).n_ctx;
  }

  it('reports 16384 by default, so existing runs are unchanged (the control)', async () => {
    const base = await start({});
    expect(await reportedCtx(base)).toBe(16384);
  });

  it('reports a DIFFERENT size when --context-size is given', async () => {
    const base = await start({ contextSize: 65536 });
    expect(await reportedCtx(base)).toBe(65536);
  });

  it('leaves the decoys alone, so a wrong reader is still visibly wrong', async () => {
    // `n_ctx_train` (32768) is a top-level decoy and `slot[0].n_ctx` is 0. If a
    // knob moved a top-level key, a reader that scans top-level keys would look
    // correct and the test above would prove nothing.
    const base = await start({ contextSize: 65536 });
    const response = await fetch(`${base}/props`);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.n_ctx_train).toBe(32768);
    expect(body.n_ctx).toBeUndefined();
    const slot = body.slot as { n_ctx: number }[];
    expect(slot[0]?.n_ctx).toBe(0);
  });

  it('reports the same size under both route aliases', async () => {
    // The app may probe either alias depending on the base URL it resolved, so
    // the knob has to move BOTH or the check would depend on which one answered.
    const base = await start({ contextSize: 65536 });
    expect(await reportedCtx(base)).toBe(65536);
    const v1 = await fetch(`${base}/v1/props`);
    expect(v1.status).toBe(200);
    const body = (await v1.json()) as Record<string, unknown>;
    expect((body.default_generation_settings as Record<string, unknown>).n_ctx).toBe(65536);
  });
});

/**
 * Stage 1.6 item 6. The failed-turn marker and Retry were proven in jsdom
 * against a fake connection. These prove the SERVER half over a real socket: a
 * refusal that arrives before any body byte (the only shape that cannot
 * duplicate output), and a server that is healthy again afterwards — otherwise
 * "Retry worked" would be indistinguishable from "nothing ever failed".
 */
describe('the fail-next refusal (item 6 failed turn)', () => {
  /** The status of one chat request, with the body drained. */
  async function postChat(base: string): Promise<number> {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [], stream: true }),
    });
    const status = response.status;
    await response.text();
    return status;
  }

  it('refuses exactly the NEXT request and then streams normally', async () => {
    const base = await start({ failNext: 1, chunks: 2 });
    expect(await postChat(base)).toBe(400);
    // The recovery is the point: a server that stayed broken would hide whether
    // Retry actually resent and got a reply.
    expect(await postChat(base)).toBe(200);
    expect(await postChat(base)).toBe(200);
  });

  it('refuses the number it was given, not one more', async () => {
    const base = await start({ failNext: 2, chunks: 2 });
    expect(await postChat(base)).toBe(400);
    expect(await postChat(base)).toBe(400);
    expect(await postChat(base)).toBe(200);
  });

  it('reports the message it was given, so the UI shows a real detail', async () => {
    const base = await start({
      failNext: 1,
      failDetail: 'upstream model failed (fake server)',
      chunks: 2,
    });
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'x', messages: [], stream: true }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { message?: string } };
    expect(body.error?.message).toBe('upstream model failed (fake server)');
  });

  it('never refuses when the flag is absent (the control)', async () => {
    const base = await start({ chunks: 2 });
    expect(await postChat(base)).toBe(200);
  });

  it('does not let a refusal consume the props or models routes', async () => {
    // A failed chat must not make the server unreadable: the app probes /props
    // and /models around every turn, and losing those would look like a
    // connection failure rather than a failed reply.
    const base = await start({ failNext: 1, chunks: 2 });
    expect(await postChat(base)).toBe(400);
    const props = await fetch(`${base}/props`);
    expect(props.status).toBe(200);
    await props.text();
    const models = await fetch(`${base}/v1/models`);
    expect(models.status).toBe(200);
    await models.text();
  });
});
