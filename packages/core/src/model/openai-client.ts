import { z } from 'zod';

import {
  IDLE_TIMEOUT_DEFAULT_SECONDS,
  PROBE_TIMEOUT_SECONDS,
  type ChatMessage,
} from '@kleio/protocol';

import { ModelError, type ModelClient, type StreamChunk, type StreamUsage } from './client.js';

/**
 * Minimal OpenAI-compatible chat client written against `fetch`. Stage 1 needs
 * streaming text and reasoning deltas plus model listing; it does not need the
 * AI SDK's tool-calling machinery yet (that arrives with the agent loop).
 *
 * Reasoning is read from the `reasoning` and `reasoning_content` fields that
 * llama.cpp style servers emit. Anything unrecognised is ignored rather than guessed.
 *
 * Usage reporting (stage 1.5 item 6): chat requests ask for token counts with
 * `stream_options: { include_usage: true }`. llama.cpp, vLLM and other
 * OpenAI-compatible servers differ here — some ignore the unknown field, some
 * answer `400`. When a request that asked for usage is rejected before any body
 * byte arrives, the request is retried EXACTLY ONCE without the field. The
 * retry is safe only because nothing has been emitted yet; see `stream()`.
 */

const modelsResponseSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
});

const chatChunkSchema = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            reasoning: z.string().nullish(),
            reasoning_content: z.string().nullish(),
          })
          .passthrough(),
        finish_reason: z.string().nullish(),
      }),
    )
    // A usage-only chunk carries NO `choices` key at all (OpenAI's
    // `stream_options.include_usage` final chunk), so this cannot be required.
    .optional(),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
    })
    .optional(),
});

/**
 * `stream_options` asks the server to report token usage in the final chunk
 * (stage 1.5 item 6). llama.cpp, vLLM and other OpenAI-compatible servers
 * differ: some ignore the unknown field, some answer `400`. The field is sent
 * unconditionally and the retry in `stream()` covers the servers that refuse it.
 */
const INCLUDE_USAGE_STREAM_OPTIONS = { include_usage: true } as const;

export interface OpenAiClientOptions {
  baseUrl: string;
  /**
   * The API key, delivered out-of-band by the main process (from the system
   * keyring) — never through the command channel, the persisted config, an
   * event or a result (DESIGN.md section 4; stage 1.5 item 2). An empty value
   * means no key. Held in memory only.
   */
  apiKey?: string;
  /** Extra headers, e.g. for a server that wants a specific user agent. */
  headers?: Record<string, string>;
  /**
   * Seconds of silence allowed before a streaming response is treated as
   * stalled (stage 1.5 item 4). The timer resets on every chunk, so a slow
   * but progressing reply is never cut off — only genuine silence aborts,
   * reported as `server-slow` rather than `server-unreachable`. Defaults to
   * IDLE_TIMEOUT_DEFAULT_SECONDS (300).
   */
  idleTimeoutSeconds?: number;
  /**
   * Milliseconds before a /models or /props probe gives up. These answer
   * near-instantly on a reachable server; a slow answer means the server is
   * busy processing something, not that it is down. Defaults to
   * PROBE_TIMEOUT_SECONDS (10). Not user-configurable on purpose: it is a
   * property of the probe, not a preference.
   */
  probeTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface ChatRequest {
  messages: ChatMessage[];
  model: string;
  temperature?: number;
}

/** Everything the client needs to talk to one server. */
interface Transport {
  /**
   * Perform one request. `timeoutMs` bounds the wait for the response headers
   * (the probe path: /models, /props). `idleTimeoutMs`, when given, bounds the
   * wait for the FIRST byte of a streaming body and is then handed to
   * `readSseStream` to keep bounding silence between chunks.
   *
   * Resolves with the response AND its status. A non-ok response is NOT thrown
   * here: `stream()` needs to see a `400` in order to decide whether a retry
   * without `stream_options` is worth making (stage 1.5 item 6), and that
   * decision is only meaningful when the status is still available. Callers
   * that do not retry still turn a non-ok response into a `ModelError` through
   * `toError`.
   */
  request(
    path: string,
    init: RequestInit,
    signal: AbortSignal,
    timeouts: { timeoutMs: number; idleTimeoutMs?: number },
  ): Promise<{ response: Response; status: number }>;
  /** Turn a non-ok response into the `ModelError` the UI shows. */
  toError(response: Response): Promise<ModelError>;
  headers(): Record<string, string>;
}

/**
 * Strip the API key from a piece of text that is about to be shown to the user
 * (stage 1.5 item 2). Two things can carry it into an error message:
 *
 * - the transport's own rejection, which some stacks build from the failing
 *   request and therefore includes the `Authorization` header;
 * - a server that echoes the credential back in its error body.
 *
 * Neither is something the app controls, so the key is removed here rather than
 * trusted to be absent. Bearer-token shaped text is matched too, which covers a
 * server that reports only what it received.
 */
function redactSecret(text: string, apiKey?: string): string {
  let redacted = text;
  if (apiKey !== undefined && apiKey.length > 0) {
    redacted = redacted.split(apiKey).join('[redacted]');
    redacted = redacted.replace(
      new RegExp(`Bearer\\s+${escapeRegExp(apiKey)}`, 'gi'),
      'Bearer [redacted]',
    );
  }
  return redacted.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]');
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The server root for a base URL: drop trailing slashes, then a trailing
 * `/v1`. Bases that already lack `/v1` (or end in something else) are left
 * alone, so the result is a valid fallback for any base URL.
 */
function rootOf(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
}

function createTransport(options: OpenAiClientOptions, doFetch: typeof fetch): Transport {
  const url = (path: string): string => {
    // Absolute URLs (used for the root /props probe) pass through unchanged.
    if (/^https?:\/\//i.test(path)) return path;
    const base = options.baseUrl.replace(/\/+$/, '');
    return `${base}${path}`;
  };

  const headers = (): Record<string, string> => {
    const result: Record<string, string> = { 'content-type': 'application/json' };
    if (options.apiKey && options.apiKey.length > 0) {
      result.authorization = `Bearer ${options.apiKey}`;
    }
    return { ...result, ...options.headers };
  };

  /** Turn a failed response into a ModelError the UI can show meaningfully. */
  const toError = async (response: Response): Promise<ModelError> => {
    // Unchanged mapping: 401/403 unauthorized, 404 model-not-found,
    // 429 model-loading (retryable), 5xx unknown (retryable), anything else
    // bad-request. The body snippet is redacted first: a server that echoes the
    // Authorization header back would otherwise reflect the key to the UI.
    let detail = '';
    try {
      const body = redactSecret((await response.text()).slice(0, 500), options.apiKey);
      detail = body.length > 0 ? `: ${body}` : '';
    } catch {
      detail = '';
    }
    if (response.status === 401 || response.status === 403) {
      return new ModelError(
        'unauthorized',
        `Server rejected the API key (${response.status})${detail}`,
      );
    }
    if (response.status === 404) {
      return new ModelError(
        'model-not-found',
        `Server has no such model or route (${response.status})${detail}`,
      );
    }
    if (response.status === 429) {
      return new ModelError(
        'model-loading',
        `Server is busy or loading the model (${response.status})`,
        true,
      );
    }
    if (response.status >= 500) {
      return new ModelError('unknown', `Server error (${response.status})${detail}`, true);
    }
    return new ModelError('bad-request', `Request failed (${response.status})${detail}`);
  };

  const request = async (
    path: string,
    init: RequestInit,
    signal: AbortSignal,
    timeouts: { timeoutMs: number; idleTimeoutMs?: number },
  ): Promise<{ response: Response; status: number }> => {
    const controller = new AbortController();
    // Set when OUR timer fires, so a fetch rejection can be told apart from a
    // caller abort and from a genuine connection refusal.
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onTimeout = (): void => {
      timedOut = true;
      controller.abort();
    };
    timer = setTimeout(onTimeout, timeouts.timeoutMs);

    const onAbort = (): void => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });

    let response: Response;
    try {
      response = await doFetch(url(path), { ...init, signal: controller.signal });
    } catch (error) {
      if (timedOut) {
        throw new ModelError(
          'server-slow',
          `The server did not start a response within ${Math.round(timeouts.timeoutMs / 1000)}s. It may still be processing a long prompt — this is not the same as being unreachable.`,
          true,
        );
      }
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const reason = redactSecret(error instanceof Error ? error.message : String(error));
      throw new ModelError(
        'server-unreachable',
        `Cannot reach the server at ${options.baseUrl} (${reason})`,
        true,
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }

    // The caller may need the status code even for a non-ok response (it
    // decides whether a rejection is worth retrying without `stream_options`),
    // so a rejected response is returned with its status rather than thrown
    // here. Everything that used to throw still does, at the call site.
    return { response, status: response.status };
  };

  return { request, toError, headers };
}

/**
 * True when a response that ASKED for usage was refused before any body byte
 * arrived — the only situation in which retrying without `stream_options`
 * cannot duplicate output (stage 1.5 item 6).
 *
 * The signal is a 4xx: the request itself was rejected, so nothing was
 * generated and nothing was emitted. Every other outcome is left alone:
 *
 * - `2xx` — the server took the field (it may ignore it and simply send no
 *   usage). Retrying would regenerate the reply for no reason.
 * - `5xx` — a server failure, not a rejection of the field; a retry would very
 *   likely fail the same way and the UI already shows `retryable` for it.
 * - `401`/`403` — the key was refused. Dropping `stream_options` does not
 *   change that, so retrying would only double a request that must fail.
 * - `404`/`429` — a missing route or a busy server; the field is not the
 *   problem, and `429` must not be hammered.
 *
 * So the retry is deliberately narrow: 400 and other 4xx EXCEPT the ones
 * above. This is the boundary that keeps the retry safe against duplication,
 * aborts and timeouts: it can only fire while the response is still a status
 * line, before `readSseStream` has seen a single byte.
 */
function isUsageRejection(status: number): boolean {
  return (
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    status !== 404 &&
    status !== 429
  );
}

/**
 * Read the context window a server reports, if it reports one at all.
 *
 * Order of preference:
 * 1. `default_generation_settings.n_ctx` — the llama.cpp /props location
 * 2. Top-level keys as fallbacks: `n_ctx`, `context_size`, `contextLength`, `n_context`
 *
 * A non-positive or non-finite value is not a context size.
 */
function readContextSize(body: unknown): number | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const record = body as Record<string, unknown>;

  // Try the llama.cpp nested location first.
  const dgs = record.default_generation_settings;
  if (typeof dgs === 'object' && dgs !== null) {
    const dgsRecord = dgs as Record<string, unknown>;
    const nCtx = dgsRecord.n_ctx;
    if (typeof nCtx === 'number' && Number.isFinite(nCtx) && nCtx > 0) {
      return Math.floor(nCtx);
    }
  }

  // Fall back to top-level keys.
  for (const key of ['n_ctx', 'context_size', 'contextLength', 'n_context']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
  }
  return undefined;
}

/** The wire shape of a `usage` object. Kept next to the schema that reads it. */
interface UsageWire {
  prompt_tokens?: number;
  completion_tokens?: number;
}

/** Marker some OpenAI-compatible servers use for the terminal SSE event. */
const DONE_MARKER = '[DONE]';

/** True when an SSE data payload is the terminal event, with or without JSON after it. */
function isDonePayload(payload: string): boolean {
  return payload.startsWith(DONE_MARKER);
}

/**
 * Narrow arbitrary JSON to the `usage` wire shape. Anything that is not an
 * object with the expected fields is not usage, so it reports nothing rather
 * than being guessed at.
 */
function asUsageWire(value: unknown): UsageWire | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return value as UsageWire;
}

/**
 * Map the wire's `usage` object to `StreamUsage`, or undefined when absent.
 *
 * A `usage` object with neither counter is treated as ABSENT: emitting
 * `{inputTokens: undefined, outputTokens: undefined}` would put a `usage` key
 * on `turn-finished` that means "zero", and DESIGN.md §4 requires unknown to
 * stay unknown.
 */
function readUsage(raw: UsageWire | undefined): StreamUsage | undefined {
  if (!raw) return undefined;
  if (raw.prompt_tokens === undefined && raw.completion_tokens === undefined) return undefined;
  return { inputTokens: raw.prompt_tokens, outputTokens: raw.completion_tokens };
}

/**
 * Parse an SSE data payload into one or more chunks, preserving order.
 *
 * Returns an array because a single delta can carry both reasoning and content,
 * and they must be emitted in that order (reasoning first, then text). An empty
 * array means the payload carried neither (e.g. `[DONE]` or a role-only delta).
 *
 * This fixes the bug where one overwrote the other: when both fields are present,
 * we now return both, in order, rather than letting the second assignment overwrite
 * the first.
 *
 * Usage (stage 1.5 item 6) is recognised in three shapes, because servers
 * disagree about where it goes:
 * - on a chunk with `choices: []` just before `[DONE]` (OpenAI, vLLM);
 * - appended to the `[DONE]` marker itself (`[DONE] {"usage":{...}}`);
 * - on the last content chunk, alongside a delta.
 */
function parseChunk(payload: string): { chunks: StreamChunk[]; usage?: StreamUsage } {
  if (isDonePayload(payload)) {
    // `[DONE]` alone carries nothing; `[DONE] {json}` may carry the usage.
    const rest = payload.slice(DONE_MARKER.length).trim();
    const usage = rest.length > 0 ? readUsage(asUsageWire(tryJson(rest))) : undefined;
    return usage ? { chunks: [], usage } : { chunks: [] };
  }
  const parsed = chatChunkSchema.safeParse(tryJson(payload));
  if (!parsed.success) return { chunks: [] };

  const choice = parsed.data.choices?.[0];
  const chunks: StreamChunk[] = [];

  if (choice) {
    const reasoning = choice.delta.reasoning ?? choice.delta.reasoning_content ?? undefined;
    if (reasoning !== undefined && reasoning.length > 0) {
      chunks.push({ kind: 'reasoning', text: reasoning });
    }
    const text = choice.delta.content ?? undefined;
    if (text !== undefined && text.length > 0) {
      chunks.push({ kind: 'text', text });
    }
  }

  const usage = readUsage(parsed.data.usage);
  return usage ? { chunks, usage } : { chunks };
}

/**
 * One complete SSE line's worth of work: parse it, collect any chunks or usage,
 * and report whether the stream is over (`[DONE]`). Extracted from
 * `readSseStream` to keep that function's complexity down.
 */
function consumeLine(
  line: string,
  state: { usage: StreamUsage | undefined },
): { chunks: StreamChunk[]; done: boolean } {
  if (line.length === 0 || line.startsWith(':')) return { chunks: [], done: false };
  if (!line.startsWith('data:')) return { chunks: [], done: false };

  const payload = line.slice(5).trim();
  const parsed = parseChunk(payload);
  // Record usage BEFORE the chunk early-return: a server may attach the usage
  // to the last content chunk, and dropping it there would lose the count.
  if (parsed.usage) state.usage = parsed.usage;
  if (parsed.chunks.length > 0) return { chunks: parsed.chunks, done: false };
  return { chunks: [], done: isDonePayload(payload) };
}

/**
 * Parse an SSE body into chunks, stopping when the signal is aborted.
 *
 * `idleTimeoutMs` bounds SILENCE, not total time: the timer is (re)armed after
 * every read that produced bytes, so a slow but progressing reply is never cut
 * off (stage 1.5 item 4). A stall longer than that aborts the read and raises
 * `server-slow`, which the UI shows as "still processing" rather than
 * "unreachable". The caller's own signal still wins: aborting it ends the
 * stream quietly, exactly as before (DESIGN.md section 5, one signal reaches
 * everything).
 */
async function* readSseStream(
  response: Response,
  signal: AbortSignal,
  idleTimeoutMs?: number,
): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new ModelError('bad-request', 'Server returned no response body');
  }

  const decoder = new TextDecoder();
  const state: { usage: StreamUsage | undefined } = { usage: undefined };

  // Idle-timeout plumbing. `stalled` is set only by our own timer, so the
  // catch below can tell a stall apart from a user abort.
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = idleTimeoutMs === undefined ? undefined : new AbortController();
  const onIdle = (): void => {
    stalled = true;
    controller?.abort();
  };
  const arm = (): void => {
    if (controller === undefined || idleTimeoutMs === undefined) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(onIdle, idleTimeoutMs);
  };
  const onCallerAbort = (): void => controller?.abort();
  if (controller !== undefined) {
    signal.addEventListener('abort', onCallerAbort, { once: true });
    arm();
  }

  try {
    let buffer = '';
    for (;;) {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await readWithIdleTimeout(reader, controller?.signal);
      if (done) break;
      // Any bytes at all reset the silence timer — including SSE keep-alive
      // comments, which are traffic even when they carry no chunk.
      arm();
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');

        const consumed = consumeLine(line, state);
        for (const chunk of consumed.chunks) {
          yield chunk;
        }
        if (consumed.done) return state.usage;
      }
    }
  } catch (error) {
    if (stalled) {
      throw new ModelError(
        'server-slow',
        `The server stopped sending data for more than ${Math.round((idleTimeoutMs ?? 0) / 1000)}s. It may still be processing a long prompt — this is not the same as being unreachable.`,
        true,
      );
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener('abort', onCallerAbort);
    await reader.cancel().catch(() => undefined);
  }

  return state.usage;
}

/**
 * One `reader.read()` that gives up when `idleSignal` fires. A read cannot be
 * interrupted directly, so the abort is observed with a race: whichever
 * settles first wins, and the losing promise is left to settle on its own
 * (the reader is cancelled by the caller's `finally`).
 */
async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleSignal: AbortSignal | undefined,
): Promise<{ done: boolean; value?: Uint8Array }> {
  const reading = reader.read();
  if (idleSignal === undefined) return reading;

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'));
    if (idleSignal.aborted) onAbort();
    else idleSignal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    return await Promise.race([reading, aborted]);
  } finally {
    if (onAbort !== undefined) idleSignal.removeEventListener('abort', onAbort);
  }
}

function tryJson(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

/** The request body with `stream_options` removed — the retry shape. */
function withoutStreamOptions(body: Record<string, unknown>): Record<string, unknown> {
  const { stream_options: _streamOptions, ...rest } = body;
  return rest;
}

export function createOpenAiClient(options: OpenAiClientOptions): ModelClient {
  const doFetch = options.fetchImpl ?? fetch;
  const transport = createTransport(options, doFetch);

  const idleTimeoutMs = (options.idleTimeoutSeconds ?? IDLE_TIMEOUT_DEFAULT_SECONDS) * 1000;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_SECONDS * 1000;

  /**
   * One POST to /chat/completions. Each call goes through `transport.request`
   * from a fresh state, so the second attempt re-arms both the response-start
   * wait and the idle timer exactly as the first one did — a retry is a new
   * request, not a continuation, and nothing about the previous attempt's
   * timers survives into it.
   */
  const postChat = (
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ response: Response; status: number }> =>
    transport.request(
      '/chat/completions',
      { method: 'POST', headers: transport.headers(), body: JSON.stringify(body) },
      signal,
      // The response-START wait for a chat request is the IDLE timeout, not
      // the short probe timeout: llama.cpp withholds headers until the first
      // token on a long prompt, which can legitimately take minutes.
      { timeoutMs: idleTimeoutMs, idleTimeoutMs },
    );

  return {
    async listModels(signal: AbortSignal): Promise<string[]> {
      // Probes get the SHORT timeout: /models answers near-instantly on a
      // reachable server, so a slow answer means the server is busy, not down.
      const { response } = await transport.request(
        '/models',
        { method: 'GET', headers: transport.headers() },
        signal,
        { timeoutMs: probeTimeoutMs },
      );
      if (!response.ok) throw await transport.toError(response);
      const parsed = modelsResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ModelError('bad-request', 'Server returned an unexpected /models response');
      }
      return parsed.data.data.map((entry) => entry.id);
    },

    async detectContextSize(model: string, signal: AbortSignal): Promise<number | undefined> {
      // llama.cpp serves /props at the SERVER ROOT, not under /v1, so derive the
      // root from the base URL (drop a trailing /v1) and try <root>/props first.
      // Servers that do serve /props under the base URL keep working through the
      // fallback. Best effort overall: proxies may not pass /props through at all
      // (DESIGN.md section 4), and the UI always allows a manual context size.
      //
      // Stage 1.5 item 4: each candidate carries the SHORT probe timeout, so a
      // busy server cannot hang the settings UI. A probe timeout is reported as
      // `server-slow` and is NOT swallowed here — the caller needs to know the
      // server was reached but busy, which is different from "no /props".
      void model;
      const candidates: string[] = [];
      for (const base of [rootOf(options.baseUrl), options.baseUrl.replace(/\/+$/, '')]) {
        const candidate = `${base}/props`;
        if (!candidates.includes(candidate)) candidates.push(candidate);
      }

      for (const candidate of candidates) {
        try {
          const { response } = await transport.request(
            candidate,
            { method: 'GET', headers: transport.headers() },
            signal,
            { timeoutMs: probeTimeoutMs },
          );
          if (!response.ok) throw await transport.toError(response);
          const size = readContextSize(await response.json());
          if (size !== undefined) return size;
        } catch (error) {
          // An unreachable OR busy server cannot answer at either location —
          // rethrow so the caller can distinguish the two.
          if (
            error instanceof ModelError &&
            (error.kind === 'server-unreachable' || error.kind === 'server-slow')
          ) {
            throw error;
          }
          // Otherwise (404, bad JSON, no context size in the body) try the next
          // location; after all candidates fail the caller sees undefined.
        }
      }
      return undefined;
    },

    async *stream(
      req: ChatRequest,
      signal: AbortSignal,
    ): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
      // Blank settings are not sent, so the server default applies.
      const body: Record<string, unknown> = {
        model: req.model,
        messages: req.messages,
        stream: true,
        stream_options: INCLUDE_USAGE_STREAM_OPTIONS,
      };
      if (req.temperature !== undefined) body.temperature = req.temperature;

      // The response-START wait for a chat request is the IDLE timeout, not the
      // short probe timeout: with a very long prompt llama.cpp withholds the
      // response headers until the first token, which can legitimately take
      // minutes. Aborting that at 10 s would report a working server as broken.
      const attempt = await postChat(body, signal);

      // A server that refuses `stream_options` answers 400 BEFORE generating
      // anything, so retrying once without the field cannot duplicate output
      // (nothing has been yielded yet — the yield loop is below and only runs
      // for a response we accepted). Exactly one retry, and only for the narrow
      // set of statuses `isUsageRejection` accepts, so an auth failure, a
      // missing route, a busy server, a 5xx, a caller abort or a timeout is
      // never retried and the idle timer is never re-armed for free.
      let { response } = attempt;
      if (response.ok) {
        // Accepted. If the server silently ignored `stream_options` there is
        // simply no usage in the stream, and usage stays ABSENT — never zero
        // (DESIGN.md §4: unknown is shown as unknown, not zero).
      } else if (isUsageRejection(attempt.status)) {
        const retry = await postChat(withoutStreamOptions(body), signal);
        if (!retry.response.ok) throw await transport.toError(retry.response);
        response = retry.response;
      } else {
        // Everything else keeps its existing error mapping and `retryable`
        // flag; the second attempt above is the only retry this client makes.
        throw await transport.toError(response);
      }

      const usage = yield* readSseStream(response, signal, idleTimeoutMs);
      return usage;
    },
  };
}
