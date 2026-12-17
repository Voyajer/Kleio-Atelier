import { z } from 'zod';

import type { ChatMessage } from '@kleio/protocol';

import { ModelError, type ModelClient, type StreamChunk, type StreamUsage } from './client.js';

/**
 * Minimal OpenAI-compatible chat client written against `fetch`. Stage 1 needs
 * streaming text and reasoning deltas plus model listing; it does not need the
 * AI SDK's tool-calling machinery yet (that arrives with the agent loop).
 *
 * Reasoning is read from the non-standard `reasoning` / `reasoning_content` fields
 * that llama.cpp servers emit, and from `delta.reasoning`. Anything unrecognised is
 * ignored rather than guessed at.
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
  apiKey?: string;
  /** Extra headers, e.g. for a server that wants a specific user agent. */
  headers?: Record<string, string>;
  /** Milliseconds before an abandoned request gives up. Default 120s. */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function createOpenAiClient(options: OpenAiClientOptions): ModelClient {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 120_000;

  const url = (path: string): string => {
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

  return {
    async listModels(signal: AbortSignal): Promise<string[]> {
      const response = await request('/models', { method: 'GET', headers: headers() }, signal);
      const parsed = modelsResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ModelError('bad-request', 'Server returned an unexpected /models response');
      }
      return parsed.data.data.map((entry) => entry.id);
    },

    async detectContextSize(model: string, signal: AbortSignal): Promise<number | undefined> {
      // llama.cpp exposes the window on /props, but proxy servers often do not pass
      // it through (DESIGN.md section 4), so this is best effort and may return undefined.
      try {
        const response = await request(`/props`, { method: 'GET', headers: headers() }, signal);
        const body: unknown = await response.json();
        if (typeof body !== 'object' || body === null) return undefined;
        const record = body as Record<string, unknown>;
        for (const key of ['n_ctx', 'context_size', 'contextLength', 'n_context']) {
          const value = record[key];
          if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
            return Math.floor(value);
          }
        }
      } catch (error) {
        if (error instanceof ModelError && error.kind === 'server-unreachable') throw error;
      }
      void model;
      return undefined;
    },

    async *stream(
      req: { messages: ChatMessage[]; model: string; temperature?: number },
      signal: AbortSignal,
    ): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
      // Blank settings are not sent, so the server default applies.
      const body: Record<string, unknown> = {
        model: req.model,
        messages: req.messages,
        stream: true,
      };
      if (req.temperature !== undefined) body.temperature = req.temperature;

      const response = await request(
        '/chat/completions',
        { method: 'POST', headers: headers(), body: JSON.stringify(body) },
        signal,
      );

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
            const payload = line.slice(5).trim();
            if (payload === '[DONE]') return usage;

            const parsed = chatChunkSchema.safeParse(tryJson(payload));
            if (!parsed.success) continue;
            const choice = parsed.data.choices[0];
            if (!choice) continue;

            const reasoning = choice.delta.reasoning ?? choice.delta.reasoning_content ?? undefined;
            if (reasoning !== undefined && reasoning.length > 0) {
              yield { kind: 'reasoning', text: reasoning };
            }
            const text = choice.delta.content ?? undefined;
            if (text !== undefined && text.length > 0) {
              yield { kind: 'text', text };
            }
            const rawUsage = parsed.data.usage;
            if (rawUsage) {
              usage = {
                inputTokens: rawUsage.prompt_tokens,
                outputTokens: rawUsage.completion_tokens,
              };
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }

      return usage;
    },
  };
}

function tryJson(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}
