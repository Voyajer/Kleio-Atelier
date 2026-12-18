import { z } from 'zod';

import type { ChatMessage } from '@kleio/protocol';

import { ModelError, type ModelClient, type StreamChunk, type StreamUsage } from './client.js';

/**
 * Minimal OpenAI-compatible chat client written against `fetch`. Stage 1 needs
 * streaming text and reasoning deltas plus model listing; it does not need the
 * AI SDK's tool-calling machinery yet (that arrives with the agent loop).
 *
 * Reasoning is read from the `reasoning` and `reasoning_content` fields that
 * llama.cpp style servers emit. Anything unrecognised is ignored rather than guessed.
 */

const modelsResponseSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
});

const chatChunkSchema = z.object({
  choices: z.array(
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
  ),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
    })
    .optional(),
});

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
  /** Milliseconds before an abandoned request gives up. Default 120s. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface ChatRequest {
  messages: ChatMessage[];
  model: string;
  temperature?: number;
}

/** Everything the client needs to talk to one server. */
interface Transport {
  request(path: string, init: RequestInit, signal: AbortSignal): Promise<Response>;
  headers(): Record<string, string>;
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
  const timeoutMs = options.timeoutMs ?? 120_000;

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
    let detail = '';
    try {
      const body = (await response.text()).slice(0, 500);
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
  ): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = (): void => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });

    let response: Response;
    try {
      response = await doFetch(url(path), { ...init, signal: controller.signal });
    } catch (error) {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new ModelError(
        'server-unreachable',
        `Cannot reach the server at ${options.baseUrl} (${reason})`,
        true,
      );
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }

    if (!response.ok) {
      throw await toError(response);
    }
    return response;
  };

  return { request, headers };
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

/** Pull one chunk of interest out of an SSE data payload. */
function parseChunk(payload: string): { chunk?: StreamChunk; usage?: StreamUsage } {
  if (payload === '[DONE]') return {};
  const parsed = chatChunkSchema.safeParse(tryJson(payload));
  if (!parsed.success) return {};

  const choice = parsed.data.choices[0];
  const result: { chunk?: StreamChunk; usage?: StreamUsage } = {};

  if (choice) {
    const reasoning = choice.delta.reasoning ?? choice.delta.reasoning_content ?? undefined;
    if (reasoning !== undefined && reasoning.length > 0) {
      result.chunk = { kind: 'reasoning', text: reasoning };
    }
    const text = choice.delta.content ?? undefined;
    if (text !== undefined && text.length > 0) {
      result.chunk = { kind: 'text', text };
    }
  }

  const rawUsage = parsed.data.usage;
  if (rawUsage) {
    result.usage = {
      inputTokens: rawUsage.prompt_tokens,
      outputTokens: rawUsage.completion_tokens,
    };
  }
  return result;
}

/** Parse an SSE body into chunks, stopping when the signal is aborted. */
async function* readSseStream(
  response: Response,
  signal: AbortSignal,
): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new ModelError('bad-request', 'Server returned no response body');
  }

  const decoder = new TextDecoder();
  let buffer = '';
  let usage: StreamUsage | undefined;

  try {
    for (;;) {
      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');

        if (line.length === 0 || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;

        const parsed = parseChunk(line.slice(5).trim());
        if (parsed.chunk) yield parsed.chunk;
        if (parsed.usage) usage = parsed.usage;
        if (line.slice(5).trim() === '[DONE]') return usage;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return usage;
}

function tryJson(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

export function createOpenAiClient(options: OpenAiClientOptions): ModelClient {
  const doFetch = options.fetchImpl ?? fetch;
  const transport = createTransport(options, doFetch);

  return {
    async listModels(signal: AbortSignal): Promise<string[]> {
      const response = await transport.request(
        '/models',
        { method: 'GET', headers: transport.headers() },
        signal,
      );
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
      // Each candidate goes through the same transport.request path, so a short
      // per-request timeout can be applied here later (stage 1.5 item 4) without
      // restructuring this probe.
      void model;
      const candidates: string[] = [];
      for (const base of [rootOf(options.baseUrl), options.baseUrl.replace(/\/+$/, '')]) {
        const candidate = `${base}/props`;
        if (!candidates.includes(candidate)) candidates.push(candidate);
      }

      for (const candidate of candidates) {
        try {
          const response = await transport.request(
            candidate,
            { method: 'GET', headers: transport.headers() },
            signal,
          );
          const size = readContextSize(await response.json());
          if (size !== undefined) return size;
        } catch (error) {
          // An unreachable server cannot answer at either location — rethrow.
          if (error instanceof ModelError && error.kind === 'server-unreachable') throw error;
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
      };
      if (req.temperature !== undefined) body.temperature = req.temperature;

      const response = await transport.request(
        '/chat/completions',
        { method: 'POST', headers: transport.headers(), body: JSON.stringify(body) },
        signal,
      );

      const usage = yield* readSseStream(response, signal);
      return usage;
    },
  };
}
