/**
 * A fake OpenAI-compatible server for driving the real built app end to end
 * (stage 1.5 item 8).
 *
 * Why it exists: unit tests exercise the client against a scripted `fetch`,
 * which proves the parsing logic but nothing about a real socket, a real SSE
 * body, a real disconnect or a real 400. This server is the other half of that
 * gap — run the actual app against it and watch the window.
 *
 * It is deliberately dependency-free (`node:http` only) and small. Everything
 * it serves is shaped like what llama.cpp / Unsloth Studio serve:
 *
 *   GET  /props               llama.cpp serves this at the SERVER ROOT, not
 *                             under /v1 (stage 1.5 item 3). `n_ctx` lives in
 *                             `default_generation_settings`, surrounded by the
 *                             same noise a real /props body carries, so a reader
 *                             that scans top-level keys picks up nothing useful.
 *                             Mirrors `packages/core/src/model/fixtures/props.ts`
 *                             so the fixture and the server cannot drift apart.
 *   GET  /v1/models           a small model list.
 *   POST /v1/chat/completions SSE, streamed SLOWLY, with `reasoning` on some
 *                             deltas — including one delta carrying BOTH
 *                             reasoning and content, in that order (the item-5
 *                             regression), and a final chunk with `usage`
 *                             (item 6). Honours client disconnect so the Stop
 *                             button is tested against a real socket.
 *
 * Flags (or the KLEIO_E2E_* env var of the same name):
 *
 *   --port <n>            listen port.            KLEIO_E2E_PORT          (default 8791)
 *   --delay <ms>          pause between chunks.   KLEIO_E2E_DELAY_MS      (default 400)
 *   --chunks <n>          content deltas.         KLEIO_E2E_CHUNKS        (default 24)
 *   --context-size <n>    the `n_ctx` this server reports in /props,
 *                         under `default_generation_settings` where llama.cpp
 *                         and Unsloth Studio put it (stage 1.6 item 2).
 *                         Default 16384. It exists so a run can report ONE size,
 *                         quit, report a DIFFERENT one, and prove the app uses
 *                         the new value instead of the size a previous server
 *                         left behind in its settings. Without it the hard-coded
 *                         16384 could never be told apart from a stale persisted
 *                         value, because both are 16384. `n` must be a positive
 *                         integer.                          KLEIO_E2E_CONTEXT_SIZE
 *   --fail-next [detail]
 *                         answer 400 to the NEXT chat request and only that one,
 *                         then stream normally (stage 1.6 item 6). The failure is
 *                         refused BEFORE any body byte, which is the only shape
 *                         that cannot duplicate output, so the run exercises the
 *                         app's failed-turn marker and Retry over a real socket.
 *                         `detail` is the message text, default "upstream model
 *                         failed (fake server)".
 *                                                            KLEIO_E2E_FAIL_NEXT
 *   --long-line <n>       stream ONE reasoning delta of `n` characters with
 *                         no whitespace anywhere in it (stage 1.6 item 5).
 *                         The hard case for a wrapping bug: there is no break
 *                         opportunity, so a box that only says
 *                         `overflow-wrap: break-word` — or nothing at all —
 *                         widens the page instead of wrapping. Default 0
 *                         (off), so every existing end-to-end run is
 *                         unchanged. `n` must be a positive integer.
 *                         KLEIO_E2E_LONG_LINE
 *   --reject-stream-options
 *                         answer 400 to a request that carries `stream_options`
 *                         so the client's exactly-once retry (item 6) runs
 *                         against a real socket. With `--reject-once` only the
 *                         FIRST such request is refused; the retry succeeds.
 *                         KLEIO_E2E_REJECT_STREAM_OPTIONS=1|always
 *   --auth                require a Bearer token and answer 401 without one,
 *                         so the key path (item 2) is observable end to end.
 *                         KLEIO_E2E_AUTH=1
 *   --routes <both|v1|root>
 *                         WHICH route aliases this server answers (stage 1.6
 *                         item 3). The default `both` serves /props, /models
 *                         and /chat/completions under BOTH the server root and
 *                         /v1, which cannot express the bug: a base URL with or
 *                         without /v1 always works. `v1` answers only
 *                         /v1/props, /v1/models and /v1/chat/completions;
 *                         `root` answers only /props, /models and
 *                         /chat/completions. Anything else 404s, so a client
 *                         that guesses the wrong alias sees the same 404 a real
 *                         llama.cpp or a proxy would send.
 *                         KLEIO_E2E_ROUTES=both|v1|root
 *   --quiet               do not log requests.    KLEIO_E2E_QUIET=1
 *
 * Run it with `pnpm e2e:server` and point the app's Base URL at
 * `http://127.0.0.1:<port>/v1`.
 *
 * NOT part of the app: nothing in `packages/` or `apps/` imports this file, and
 * the app never starts it. It exists so a human (or an agent) can reproduce the
 * end-to-end check described in the stage report.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * Which route aliases the server answers (stage 1.6 item 3).
 *
 * `both` is the default and serves every route twice — once at the server root,
 * once under `/v1` — because that is what a real llama.cpp-plus-proxy setup
 * looks like and it keeps every existing end-to-end run working. `v1` and `root`
 * exist because `both` CANNOT express the bug this item fixes: with both aliases
 * always present, a base URL typed with or without `/v1` works and the client's
 * one retry is never observable.
 */
export type RouteMode = 'both' | 'v1' | 'root';
/** The knobs, all of them settable from the command line or the environment. */
interface Options {
  port: number;
  /** Pause between streamed chunks, in milliseconds. */
  delayMs: number;
  /** How many content deltas to stream. */
  chunks: number;
  /**
   * Length of the single unbroken reasoning delta to prepend (stage 1.6
   * item 5), or 0 for the normal short reasoning. The line contains no
   * whitespace at all, so it is the hardest input a wrapping rule can meet.
   */
  longLine: number;
  /** Refuse `stream_options` on every request, or only the first. */
  rejectStreamOptions: 'off' | 'once' | 'always';
  /** Require a Bearer token on every route. */
  requireAuth: boolean;
  /** Which of `/…` and `/v1/…` this server answers. */
  routes: RouteMode;
  /**
   * The context window this server REPORTS in `/props` (stage 1.6 item 2).
   * Settable so two runs can disagree, which is the only way to tell "the app
   * read the new server's size" apart from "the app never read anything".
   */
  contextSize: number;
  /**
   * How many upcoming chat requests to refuse with a 400 before streaming
   * normally again (stage 1.6 item 6). `0` streams everything; `1` fails exactly
   * the next one, which is what the failed-turn and Retry check needs.
   */
  failNext: number;
  /** The error message `--fail-next` reports. Never a secret; it is a test server. */
  failDetail: string;
  quiet: boolean;
}

/**
 * The routes this mode answers, as bare path suffixes (`models`, `props`,
 * `chat/completions`). Anything outside this list 404s, which is exactly what a
 * server without that alias does.
 */
function routesFor(mode: RouteMode): string[] {
  if (mode === 'v1') return ['v1/models', 'v1/props', 'v1/chat/completions'];
  if (mode === 'root') return ['models', 'props', 'chat/completions'];
  return ['models', 'props', 'chat/completions', 'v1/models', 'v1/props', 'v1/chat/completions'];
}

/** The Bearer token `--auth` expects. Not a secret: it is a test server. */
const TEST_TOKEN = 'e2e-test-token';

/** A small, obviously-fake model list. */
const MODELS = ['kleio-e2e-reasoning-8b', 'kleio-e2e-plain-8b', 'kleio-e2e-slow-8b'] as const;

/**
 * The `/props` body, with the context window at `contextSize`.
 *
 * A realistic llama.cpp body, kept in step with
 * `packages/core/src/model/fixtures/props.ts`: the same nesting, the same
 * misleading top-level numbers, the same noise. `n_ctx` is deliberately
 * DIFFERENT from `n_ctx_train` (default 16384 vs 32768) so a wrong reader is
 * visible in the report rather than looking correct.
 *
 * A function rather than a constant because the number is a KNOB: the whole
 * point of `--context-size` is that two runs of the app can be told by
 * different servers. `n_ctx` stays inside `default_generation_settings` and
 * stays different from `n_ctx_train`, so a wrong reader is still visibly wrong
 * whatever the knob is set to.
 */
/**
 * The `/props` body, with the context window at `contextSize`.
 *
 * Exported so the stage 2b TOOLS fake server (`e2e-fake-tools-server.ts`) can
 * serve the SAME props body without copying it: the two servers must not drift
 * on the shape a reader parses.
 */
export function propsBody(contextSize: number): Record<string, unknown> {
  return {
    build_info: 'b4580-e2efake',
    model_path: '/home/user/.config/unsloth/models/kleio-e2e-8b-q4_k_m.gguf',
    model_alias: 'kleio-e2e',
    chat_template: 'qwen3',
    n_ctx_train: 32768,
    n_ctx_max: 32768,
    n_parallel: 1,
    n_gpu_layers: 99,
    n_threads: 8,
    total_slots: 1,
    slot: [{ id: 0, n_ctx: 0, n_sequences: 1, is_processing: false, prompt: 'hi' }],
    timing_stats: { prompt_n: 4, prompt_ms: 12.5, prompt_per_token_ms: 3.125 },
    // The real location of the context window (stage 1.5 item 3).
    default_generation_settings: {
      n_ctx: contextSize,
      n_gpu_layers: 99,
      seed: -1,
      params: { temperature: 0.7, top_k: 40, top_p: 0.95, min_p: 0.0 },
      antiprompt: ['<|user|>'],
      samplers: ['min_p', 'temperature', 'top_k', 'top_p'],
    },
    vocab: { type: 'bpe' },
    n_vocab: 151936,
    modalities: { vision: false, audio: false },
  };
}

/** The size a server reports when `--context-size` was not given. */
export const DEFAULT_CONTEXT_SIZE = 16384;

/** What `--fail-next` says when it was given no detail of its own. */
export const DEFAULT_FAIL_DETAIL = 'upstream model failed (fake server)';

/** Read one flag, falling back to the environment. */
function flag(argv: string[], name: string, env: string): string | undefined {
  const index = argv.indexOf(name);
  if (index !== -1) return argv[index + 1];
  const fromEnv = process.env[env];
  return fromEnv === undefined || fromEnv.length === 0 ? undefined : fromEnv;
}

/** Read a boolean flag, falling back to the environment. */
function boolFlag(argv: string[], name: string, env: string): boolean {
  if (argv.includes(name)) return true;
  const fromEnv = process.env[env];
  return fromEnv === '1' || fromEnv === 'true';
}

const ROUTE_MODES: RouteMode[] = ['both', 'v1', 'root'];

/**
 * Parse `--routes`, falling back to the environment and then to `both`.
 *
 * An unrecognised value is an ERROR, not a silent default: a test that meant
 * `--routes root` and typo'd it must not quietly run in `both` mode, where the
 * base-URL retry it is trying to observe cannot be told apart from success.
 * Returns undefined for a caller that has not set the flag at all.
 */
function parseRouteMode(argv: string[], env: string): RouteMode | undefined {
  const raw = flag(argv, '--routes', env);
  if (raw === undefined) return undefined;
  if (!ROUTE_MODES.includes(raw as RouteMode)) {
    throw new Error(
      `--routes must be one of ${ROUTE_MODES.join(', ')} (got "${raw}"); refusing to guess`,
    );
  }
  return raw as RouteMode;
}

/**
 * Parse `--long-line`, falling back to the environment and then to 0 (off).
 *
 * Like `--routes`, an unusable value is an ERROR rather than a silent default:
 * a run that meant `--long-line 5000` and typo'd it must not quietly stream the
 * short reasoning, where the wrapping behaviour under test is invisible.
 */
function parseLongLine(argv: string[], env: string): number {
  const raw = flag(argv, '--long-line', env);
  if (raw === undefined) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== raw.trim()) {
    throw new Error(`--long-line must be a non-negative integer (got "${raw}"); refusing to guess`);
  }
  return parsed;
}

/**
 * Parse a flag that must be a positive integer, falling back to the environment
 * and then to `fallback`.
 *
 * An unusable value is an ERROR rather than a silent default, for the same
 * reason as `--routes` and `--long-line`: a run that meant `--context-size
 * 65536` and typo'd it must not quietly report 16384, where "the app picked up
 * the new size" is indistinguishable from "nothing changed".
 */
function parsePositiveInt(argv: string[], name: string, env: string, fallback: number): number {
  const raw = flag(argv, name, env);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
    throw new Error(`${name} must be a positive integer (got "${raw}"); refusing to guess`);
  }
  return parsed;
}

/**
 * Parse `--fail-next` and the message it may carry.
 *
 * Accepted shapes, in the order they are read:
 *
 *   --fail-next                 fail exactly one request, with the default text
 *   --fail-next 3               fail three
 *   --fail-next "text"          fail one, reporting `text`
 *   --fail-next 2 "text"        fail two, reporting `text`
 *
 * Anything that is neither a positive count nor prose is an ERROR rather than a
 * silent default, for the same reason as `--routes`: a run that meant to fail a
 * reply and typo'd it must not quietly stream a healthy reply, where "Retry
 * recovered" is indistinguishable from "nothing ever failed".
 */
function parseFailNext(argv: string[], env: string): { count: number; detail: string } {
  const raw = flag(argv, '--fail-next', env);
  if (raw === undefined) return { count: 0, detail: DEFAULT_FAIL_DETAIL };

  // Prose rather than a count: anything that is not a positive integer IS the
  // message, and the count is one.
  if (!/^\d+$/.test(raw)) return { count: 1, detail: raw };

  const count = Number.parseInt(raw, 10);
  if (count <= 0) {
    throw new Error(`--fail-next must be a positive count or a message (got "${raw}")`);
  }

  // A value AFTER the flag that is not itself a flag is the message. Reading it
  // this way — rather than swallowing `argv[index + 1]` blindly — is what keeps
  // `--fail-next 3 --routes v1` from turning "--routes" into failure prose.
  const index = argv.indexOf('--fail-next');
  const next = index === -1 ? undefined : argv[index + 1];
  const detail = next !== undefined && !next.startsWith('--') ? next : DEFAULT_FAIL_DETAIL;
  return { count, detail };
}

function parseOptions(argv: string[]): Options {
  const portRaw = flag(argv, '--port', 'KLEIO_E2E_PORT');
  const delayRaw = flag(argv, '--delay', 'KLEIO_E2E_DELAY_MS');
  const chunksRaw = flag(argv, '--chunks', 'KLEIO_E2E_CHUNKS');
  const rejectOnce = boolFlag(argv, '--reject-once', 'KLEIO_E2E_REJECT_ONCE');

  let rejectStreamOptions: Options['rejectStreamOptions'] = 'off';
  if (boolFlag(argv, '--reject-stream-options', 'KLEIO_E2E_REJECT_STREAM_OPTIONS')) {
    rejectStreamOptions = rejectOnce ? 'once' : 'always';
  }

  const fail = parseFailNext(argv, 'KLEIO_E2E_FAIL_NEXT');

  return {
    port: portRaw === undefined ? 8791 : Number.parseInt(portRaw, 10),
    delayMs: delayRaw === undefined ? 400 : Number.parseInt(delayRaw, 10),
    chunks: chunksRaw === undefined ? 24 : Number.parseInt(chunksRaw, 10),
    longLine: parseLongLine(argv, 'KLEIO_E2E_LONG_LINE'),
    rejectStreamOptions,
    requireAuth: boolFlag(argv, '--auth', 'KLEIO_E2E_AUTH'),
    routes: parseRouteMode(argv, 'KLEIO_E2E_ROUTES') ?? 'both',
    contextSize: parsePositiveInt(
      argv,
      '--context-size',
      'KLEIO_E2E_CONTEXT_SIZE',
      DEFAULT_CONTEXT_SIZE,
    ),
    failNext: fail.count,
    failDetail: fail.detail,
    quiet: boolFlag(argv, '--quiet', 'KLEIO_E2E_QUIET'),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** True when the request carries a Bearer token that matches {@link TEST_TOKEN}. */
function authorised(request: IncomingMessage, options: Options): boolean {
  if (!options.requireAuth) return true;
  return request.headers.authorization === `Bearer ${TEST_TOKEN}`;
}

/**
 * A single run of `length` characters with NO whitespace anywhere in it
 * (stage 1.6 item 5).
 *
 * The point is the absence of a break opportunity: a line of ordinary words
 * wraps at a space even in a box with no wrapping rule at all, so it proves
 * nothing. A 5000-character token run only wraps if the box says so
 * (`overflow-wrap: anywhere`), and otherwise forces the page sideways — which
 * is exactly the defect this item fixes.
 *
 * The characters are printable ASCII with no space, tab or newline, so the run
 * survives JSON encoding and an SSE line intact.
 */
export function unbrokenRun(length: number): string {
  // A repeating pattern rather than one repeated character: a browser or a
  // screenshot can show WHERE it broke, and a reader that collapses runs would
  // be visible rather than looking correct.
  const pattern = 'Qwen3TokenRun';
  let run = '';
  while (run.length < length) {
    run += pattern;
  }
  return run.slice(0, length);
}

/**
 * Build the SSE frames for one reply.
 *
 * Order matters and is the point of the whole stream:
 * 1. reasoning-only deltas — preceded by ONE unbroken line when `--long-line`
 *    is set (stage 1.6 item 5),
 * 2. ONE delta carrying BOTH `reasoning` and `content` — reasoning first —
 *    which is the item-5 regression: a reader that assigns one field over the
 *    other loses half of it,
 * 3. content-only deltas,
 * 4. a chunk with `choices: []` and `usage` (OpenAI / vLLM shape, item 6),
 * 5. `[DONE]`.
 */
function buildFrames(options: Options): string[] {
  const frames: string[] = [];
  const push = (delta: Record<string, unknown>, finishReason?: string): void => {
    frames.push(
      `data: ${JSON.stringify({
        id: 'chatcmpl-e2e',
        object: 'chat.completion.chunk',
        model: MODELS[0],
        choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
      })}`,
    );
  };

  // 1. Reasoning only. The unbroken line comes FIRST, so it is the first thing
  //    the UI has to lay out and the failure is visible immediately rather than
  //    after a screenful of normal text.
  if (options.longLine > 0) {
    push({ role: 'assistant', content: null, reasoning: unbrokenRun(options.longLine) });
  }
  for (const word of ['Thinking about', ' the', ' question', ' first.']) {
    push({ role: 'assistant', content: null, reasoning: word });
  }
  // 2. BOTH fields in one delta, in order. This is the frame that catches the
  //    item-5 regression for real.
  push({ content: 'Here ', reasoning: 'Now the answer:' });
  // 3. Content only.
  for (let index = 0; index < options.chunks; index += 1) {
    push({ content: `token-${index} ` });
  }
  push({}, 'stop');
  // 4. Usage, on a chunk with no choices (the shape `stream_options` buys).
  frames.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl-e2e',
      object: 'chat.completion.chunk',
      model: MODELS[0],
      choices: [],
      usage: { prompt_tokens: 42, completion_tokens: options.chunks + 6 },
    })}`,
  );
  // 5. Done.
  frames.push('data: [DONE]');
  return frames;
}

/**
 * Stream the frames, stopping the moment the client goes away. Returns how many
 * frames were actually written, so the log can prove the disconnect was seen.
 */
async function streamReply(
  response: ServerResponse,
  options: Options,
): Promise<{ sent: number; disconnected: boolean }> {
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  let disconnected = false;
  // A real client that presses Stop closes the socket. Node reports that as
  // `close` (and `aborted` on older versions); writing afterwards throws.
  response.on('close', () => {
    disconnected = true;
  });

  let sent = 0;
  for (const frame of buildFrames(options)) {
    if (disconnected || response.writableEnded || response.destroyed) break;
    try {
      const ok = response.write(`${frame}\n\n`);
      sent += 1;
      if (!ok) {
        // Backpressure: wait for the socket to drain rather than buffer forever.
        await new Promise<void>((resolve) => response.once('drain', resolve));
      }
    } catch {
      disconnected = true;
      break;
    }
    await sleep(options.delayMs);
  }

  if (!response.writableEnded && !response.destroyed) {
    response.end();
  }
  return { sent, disconnected };
}

/**
 * True when `path` (a bare request path, leading slash included) is one of the
 * routes this mode answers.
 *
 * This is the whole of the item-3 capability: with `routes: 'v1'` a request to
 * `/models` 404s, and with `routes: 'root'` a request to `/v1/models` 404s, so a
 * client that resolves the base URL correctly is the only one that succeeds.
 * Without it, both aliases always answered and the resolution could not be told
 * apart from an accident.
 */
function routeIsServed(path: string, mode: RouteMode): boolean {
  const bare = path.replace(/^\/+/, '');
  return routesFor(mode).includes(bare);
}

/** Create the server. Exported so it can be started from a test or a driver. */
export function createFakeServer(options: Options) {
  let streamOptionsRequests = 0;
  // How many more chat requests to refuse (stage 1.6 item 6). Counted down, so
  // `--fail-next` fails EXACTLY that many and then the server is healthy again:
  // a run that left it failing would hide whether Retry actually recovered.
  let failuresLeft = options.failNext;

  return createServer((request, response) => {
    const url = request.url ?? '/';
    const method = request.method ?? 'GET';
    const log = (line: string): void => {
      if (!options.quiet) console.log(`[fake] ${line}`);
    };
    log(`${method} ${url}`);

    if (!authorised(request, options)) {
      json(response, 401, {
        error: { message: 'Invalid API key (fake server)', type: 'invalid_request_error' },
      });
      return;
    }

    if (method === 'GET' && routeIsServed(url, options.routes) && url.endsWith('/props')) {
      json(response, 200, propsBody(options.contextSize));
      return;
    }

    if (method === 'GET' && routeIsServed(url, options.routes) && url.endsWith('/models')) {
      json(response, 200, {
        object: 'list',
        data: MODELS.map((id) => ({
          id,
          object: 'model',
          created: 1700000000,
          owned_by: 'kleio-e2e',
        })),
      });
      return;
    }

    if (
      method === 'POST' &&
      routeIsServed(url, options.routes) &&
      url.endsWith('/chat/completions')
    ) {
      void readBody(request)
        .then(async (raw) => {
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            body = {};
          }

          // The failed-turn path (stage 1.6 item 6), over a real socket. Like
          // the `stream_options` refusal below, this is a 400 BEFORE any body
          // byte, so nothing was generated and the client cannot have emitted
          // anything — the only shape in which a user-facing failure is honest.
          if (failuresLeft > 0) {
            failuresLeft -= 1;
            log(`refused the chat request with 400: ${options.failDetail}`);
            json(response, 400, {
              error: { message: options.failDetail, type: 'invalid_request_error' },
            });
            return;
          }

          // The item-6 retry path, over a real socket. A 400 BEFORE any body
          // byte is the only situation in which the client's single retry is
          // safe, so that is exactly what this sends.
          if (body.stream_options !== undefined && options.rejectStreamOptions !== 'off') {
            streamOptionsRequests += 1;
            const refuse = options.rejectStreamOptions === 'always' || streamOptionsRequests === 1;
            if (refuse) {
              log('refused stream_options with 400 (exercises the client retry)');
              json(response, 400, {
                error: {
                  message: 'Unknown parameter: stream_options (fake server)',
                  type: 'invalid_request_error',
                },
              });
              return;
            }
            log('accepted stream_options on the retry');
          }

          const outcome = await streamReply(response, options);
          log(
            `stream finished: sent=${outcome.sent} frames, ` +
              `clientDisconnected=${String(outcome.disconnected)}`,
          );
        })
        .catch((error: unknown) => {
          log(`chat request failed: ${error instanceof Error ? error.message : String(error)}`);
          if (!response.headersSent) {
            json(response, 500, { error: { message: 'fake server error' } });
          }
        });
      return;
    }

    json(response, 404, { error: { message: `no route for ${method} ${url}` } });
  });
}

function main(): void {
  const options = parseOptions(process.argv.slice(2));
  const server = createFakeServer(options);

  server.listen(options.port, '127.0.0.1', () => {
    console.log(`[fake] Kleio e2e fake server on http://127.0.0.1:${options.port}`);
    console.log(`[fake]   base URL for the app:  http://127.0.0.1:${options.port}/v1`);
    console.log(`[fake]   routes served: ${options.routes}`);
    console.log(
      `[fake]   routes: ${options.routes}; /props reports n_ctx=${options.contextSize} ` +
        `(stage 1.6 item 2 — the number the app should detect)`,
    );
    console.log(`[fake]   ${options.chunks} content deltas, ${options.delayMs}ms apart`);
    console.log(
      options.longLine > 0
        ? `[fake]   unbroken reasoning line: ${options.longLine} chars, no whitespace ` +
            '(item 5 — the wrapping hard case)'
        : '[fake]   unbroken reasoning line: off',
    );
    console.log(`[fake]   reject stream_options: ${options.rejectStreamOptions}`);
    console.log(
      options.failNext > 0
        ? `[fake]   will refuse the next ${options.failNext} chat request(s): ` +
            `"${options.failDetail}" (stage 1.6 item 6)`
        : '[fake]   fail-next: off',
    );
    console.log(`[fake]   require auth: ${String(options.requireAuth)}`);
  });

  server.on('error', (error: Error) => {
    console.error(`[fake] failed to listen: ${error.message}`);
    process.exitCode = 1;
  });

  const shutdown = (): void => {
    server.close(() => process.exit(0));
    // Do not hang on a client that is mid-stream when asked to stop.
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Only run as a program, so importing `createFakeServer` stays side-effect free.
if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main();
}
