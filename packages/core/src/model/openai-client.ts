import { z } from 'zod';

import {
  IDLE_TIMEOUT_DEFAULT_SECONDS,
  PROBE_TIMEOUT_SECONDS,
  type DetectedCapabilities,
} from '@kleio/protocol';

import { baseUrlCandidates, isMissingRoute, stripTrailingSlash, withoutV1 } from './base-url.js';
import {
  ModelError,
  type ModelClient,
  type StreamChunk,
  type StreamRequest,
  type StreamUsage,
  type ToolSpec,
  type WireMessage,
} from './client.js';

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
            // Stage 2b item 3 (decision 010): streamed tool-call deltas.
            // `arguments` arrives as PARTIAL JSON fragments across chunks;
            // the buffering below concatenates them per `index` and emits a
            // call only once it is complete. Anything unrecognised inside a
            // delta is still ignored rather than guessed.
            tool_calls: z
              .array(
                z.object({
                  // Present on the OpenAI-compatible format the real server
                  // speaks. Optional here so a nonconforming server degrades
                  // to arrival-order handling instead of dropping the call.
                  index: z.number().int().optional(),
                  id: z.string().nullish(),
                  function: z
                    .object({
                      name: z.string().nullish(),
                      arguments: z.string().nullish(),
                    })
                    .nullish(),
                }),
              )
              .nullish(),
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
 * One streamed `delta.tool_calls` entry, before buffering (decision 010).
 * `key` is the stream-local buffer identity: the wire `index` when the server
 * sent one, otherwise a negative synthetic key in arrival order (negative so
 * it can never collide with a real index, which is a non-negative integer).
 */
interface ToolCallFragment {
  key: number;
  id?: string;
  name?: string;
  arguments?: string;
}

/** The concatenation state for ONE tool call, keyed by its fragment `key`. */
interface ToolCallBuffer {
  id: string;
  name: string;
  arguments: string;
}

/** True when parsed tool-call arguments are a JSON object (not a bare string, array or null). */
function isJsonObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turn one buffered tool call into the chunk the loop receives (decision 010).
 *
 * The RAW concatenated `arguments` are always preserved, parseable or not.
 * When they do not parse as a JSON object the chunk is marked
 * `malformedArguments: true` — the client hands the loop the FACTS and the
 * loop owns the verdict (every call still gets a result). An empty arguments
 * string is the OpenAI shape for a no-argument call and is NOT malformed; the
 * loop treats it as `{}`.
 */
function completedToolCall(buffer: ToolCallBuffer): StreamChunk {
  const malformed = buffer.arguments.length > 0 && !isJsonObject(tryJsonSafely(buffer.arguments));
  return {
    kind: 'tool-call',
    id: buffer.id,
    name: buffer.name,
    arguments: buffer.arguments,
    malformedArguments: malformed,
  };
}

/** JSON.parse that returns undefined instead of throwing, for the malformed check. */
function tryJsonSafely(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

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

type ChatRequest = StreamRequest;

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
   *
   * `detail` is the same redacted body snippet `toError` builds, so the retry
   * decision can look at WHAT the server said and not only at its status. It is
   * always present, even when the body could not be read (then it is empty), so
   * a caller cannot forget to handle the unreadable case.
   */
  request(
    path: string,
    init: RequestInit,
    signal: AbortSignal,
    timeouts: { timeoutMs: number; idleTimeoutMs?: number },
  ): Promise<{ response: Response; status: number; detail?: string }>;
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
 * The result of one metadata GET that may have had to move to the alternative
 * address: the response, and the base URL that produced it.
 */
interface ProbedResponse {
  response: Response;
  /** The base URL this response came from — the one that answered. */
  baseUrl: string;
}

/**
 * One metadata GET, with the item-3 tolerance: try the address the user typed,
 * and on a 404 try the alternative (`/v1` appended, or removed) EXACTLY ONCE.
 *
 * Why this is safe and the chat retry is not (decision 003): a GET that 404s
 * generated nothing, so there is no output to duplicate — the risk that bounds
 * the chat retry does not exist here. What DOES bound it is the same narrow
 * trigger: only `isMissingRoute(status)`, so a 401, a 403, a 429, a 5xx, an
 * abort or a probe timeout is returned as-is and never retried, and a 404 that
 * the alternative also 404s on is returned as-is too. Two requests maximum,
 * always; there is no loop.
 *
 * The resolved address is recorded in `resolved`, so the model list, the context
 * probe and the "Using <url>" line can never disagree about which address was
 * used (item 3, requirement 5).
 */
async function getWithTolerance(
  transport: Transport,
  path: string,
  bases: readonly string[],
  signal: AbortSignal,
  timeoutMs: number,
  resolved: { baseUrl: string | undefined },
): Promise<ProbedResponse> {
  let first: ProbedResponse | undefined;
  for (const baseUrl of bases) {
    const absolute = `${stripTrailingSlash(baseUrl)}${path}`;
    const { response, status } = await transport.request(
      absolute,
      { method: 'GET', headers: transport.headers() },
      signal,
      { timeoutMs },
    );
    resolved.baseUrl = baseUrl;
    const probed: ProbedResponse = { response, baseUrl };
    if (first === undefined) {
      first = probed;
      // Not a 404: the address is real, something else is wrong. No retry.
      if (!isMissingRoute(status)) return probed;
      continue;
    }
    // The alternative answered with a 404 too. Stop — exactly one retry.
    return probed;
  }
  // Unreachable: `bases` always has at least one entry.
  throw new ModelError('unknown', 'No base URL to probe');
}

function createTransport(options: OpenAiClientOptions, doFetch: typeof fetch): Transport {
  const url = (path: string): string => {
    // Absolute URLs (the /props and /models probes build their own) pass through.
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

  /**
   * The redacted body snippet of a response, or '' when it cannot be read.
   *
   * Read BEFORE the body is consumed, and shared by the two places that need
   * it: `toError` builds the user-facing message from it, and `request` returns
   * it so the `stream_options` retry decision can look at WHAT a server said
   * and not only at its status. A server that echoes the Authorization header
   * back would otherwise reflect the key into the UI, so it is redacted here
   * rather than trusted to be absent.
   */
  const bodyDetail = async (response: Response): Promise<string> => {
    try {
      const body = redactSecret((await response.text()).slice(0, 500), options.apiKey);
      return body.length > 0 ? `: ${body}` : '';
    } catch {
      return '';
    }
  };

  /** Turn a failed response into a ModelError the UI can show meaningfully. */
  const toError = async (response: Response): Promise<ModelError> => {
    // Unchanged mapping: 401/403 unauthorized, 404 model-not-found,
    // 429 model-loading (retryable), 5xx unknown (retryable), anything else
    // bad-request.
    const detail = await bodyDetail(response);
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
  ): Promise<{ response: Response; status: number; detail?: string }> => {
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

    // The caller may need the status code AND what the server said even for a
    // non-ok response (it decides whether a rejection is worth retrying without
    // `stream_options`), so a rejected response is returned with both rather
    // than thrown here. Everything that used to throw still does, at the call
    // site.
    //
    // The body is read ONLY for a rejection: an accepted response must still
    // have its body for the caller to parse, and a response body can be read
    // once. `detail` is therefore optional and absent for every 2xx.
    return response.ok
      ? { response, status: response.status }
      : { response, status: response.status, detail: await bodyDetail(response) };
  };

  return { request, toError, headers };
}

/**
 * True when a chat response says, in as many words, that `stream_options` is the
 * part it will not accept — the only situation in which retrying without that
 * field cannot duplicate output (stage 1.5 item 6).
 *
 * The field is optional, so a refusal of it is a refusal of the FIELD, not of
 * the conversation. Dropping it and sending the identical request again is safe
 * precisely because nothing has been generated yet: the response is still a
 * status line, before `readSseStream` has seen a single byte.
 *
 * THE STATUS IS NOT ENOUGH, and this was a real defect. The predicate used to
 * accept every 4xx except 401/403/404/429, so ANY bad request — an upstream
 * failure, a schema rejection, a malformed payload — looked like "the field is
 * the problem". The client then silently resent the whole conversation without
 * `stream_options`; when the second attempt succeeded the turn completed, so the
 * user never saw a failure, never saw the Retry affordance, and a failed request
 * was recorded as a success. That also made stage 1.6 item 6 impossible to
 * observe end to end: a server that refused a chat could not make the app show
 * the failed turn at all.
 *
 * So the refusal must NAME the field. `unknown parameter`, `unrecognized field`
 * and `unsupported parameter` are the spellings seen in the wild — llama.cpp and
 * the OpenAI-compatible servers say "Unknown parameter: stream_options", OpenAI
 * says "Unrecognized request argument supplied: stream_options". A refusal that
 * does not mention the field is a genuine failure and is reported as one.
 *
 * `404` is excluded twice over: the field is not the problem, and decision 003
 * forbids re-sending a chat on a 404.
 */
function isUsageRejection(status: number, detail: string): boolean {
  if (status !== 400) return false;
  const named = /stream[-_ ]?options/i.test(detail);
  const refused = /unknown|unrecognized|unsupported|not supported|invalid|unexpected/i.test(detail);
  return named && refused;
}

/**
 * True when a chat response says, in as many words, that one of the optional
 * preserve-reasoning fields is the part it will not accept (stage 4 item 1).
 * The fields are additive, so dropping them and resending is safe before any
 * body byte arrives — the same reasoning as `isUsageRejection`.
 *
 * `404` is excluded for the same reason as the usage retry: decision 003
 * forbids re-sending a chat on a 404.
 */
function isPreserveFieldRejection(status: number, detail: string): boolean {
  if (status !== 400) return false;
  const named =
    /preserve[-_ ]?thinking/i.test(detail) || /chat[-_ ]?template[-_ ]?kwargs/i.test(detail);
  const refused = /unknown|unrecognized|unsupported|not supported|invalid|unexpected/i.test(detail);
  return named && refused;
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

/**
 * Stage 3c item 1: read the capability MODALITIES a server reports, if it
 * reports any at all. llama.cpp's `/props` carries a top-level
 * `modalities: { vision: boolean, audio: boolean }`; anything else is not
 * read rather than guessed (the stage's rule: detect what the server
 * reports, otherwise the manual profile covers it).
 *
 * A field that is not a boolean is absent, never coerced — an unrecognised
 * report must not become a false capability claim.
 */
export function readCapabilities(body: unknown): DetectedCapabilities | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const modalities = record.modalities;
  if (typeof modalities !== 'object' || modalities === null) return undefined;
  const modalitiesRecord = modalities as Record<string, unknown>;
  const vision = modalitiesRecord.vision;
  const audio = modalitiesRecord.audio;
  if (typeof vision !== 'boolean' && typeof audio !== 'boolean') return undefined;
  return {
    ...(typeof vision === 'boolean' ? { vision } : {}),
    ...(typeof audio === 'boolean' ? { audioInput: audio } : {}),
  };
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
/** One parsed delta's worth of output: chunks, buffered fragments, usage. */
interface ParsedChunk {
  chunks: StreamChunk[];
  /** Tool-call fragments to concatenate; never chunks on their own. */
  fragments: ToolCallFragment[];
  usage?: StreamUsage;
}

/** The delta fields `deltaChunks` reads, structurally. */
interface DeltaTextFields {
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
}

/**
 * The text and reasoning chunks of one delta, in emission order (reasoning
 * first, then text — the fix the original single-assignment bug needed).
 */
function deltaChunks(delta: DeltaTextFields): StreamChunk[] {
  const chunks: StreamChunk[] = [];
  const reasoning = delta.reasoning ?? delta.reasoning_content ?? undefined;
  if (reasoning !== undefined && reasoning.length > 0) {
    chunks.push({ kind: 'reasoning', text: reasoning });
  }
  const text = delta.content ?? undefined;
  if (text !== undefined && text.length > 0) {
    chunks.push({ kind: 'text', text });
  }
  return chunks;
}

/**
 * The tool-call fragments of one delta (stage 2b item 3, decision 010).
 *
 * Tool-call deltas are BUFFERED, not chunked: `parseChunk` only extracts the
 * fragments; the per-`index` concatenation and the emit-once-complete rule
 * live in `readSseStream`.
 */
function deltaFragments(
  delta: {
    tool_calls?: Array<{
      index?: number;
      id?: string | null;
      function?: { name?: string | null; arguments?: string | null } | null;
    }> | null;
  },
  syntheticKey: { value: number },
): ToolCallFragment[] {
  const fragments: ToolCallFragment[] = [];
  for (const entry of delta.tool_calls ?? []) {
    // The wire `index` distinguishes parallel calls and is never guessed
    // from arrival order. Without one, a synthetic negative key in arrival
    // order keeps the call buffered instead of dropping it (decision 010
    // requires the call to SURFACE, malformed included). The counter keeps
    // decreasing across the whole stream, so two index-less fragments never
    // share a buffer.
    const key = entry.index ?? syntheticKey.value;
    if (entry.index === undefined) syntheticKey.value -= 1;
    fragments.push({
      key,
      ...(entry.id !== undefined && entry.id !== null && entry.id.length > 0
        ? { id: entry.id }
        : {}),
      ...(entry.function?.name !== undefined && entry.function?.name !== null
        ? { name: entry.function.name }
        : {}),
      ...(entry.function?.arguments !== undefined && entry.function?.arguments !== null
        ? { arguments: entry.function.arguments }
        : {}),
    });
  }
  return fragments;
}

function parseChunk(payload: string, syntheticKey: { value: number }): ParsedChunk {
  if (isDonePayload(payload)) {
    // `[DONE]` alone carries nothing; `[DONE] {json}` may carry the usage.
    const rest = payload.slice(DONE_MARKER.length).trim();
    const usage = rest.length > 0 ? readUsage(asUsageWire(tryJson(rest))) : undefined;
    return usage ? { chunks: [], fragments: [], usage } : { chunks: [], fragments: [] };
  }
  const parsed = chatChunkSchema.safeParse(tryJson(payload));
  if (!parsed.success) return { chunks: [], fragments: [] };

  const choice = parsed.data.choices?.[0];
  if (!choice) {
    const usage = readUsage(parsed.data.usage);
    return usage ? { chunks: [], fragments: [], usage } : { chunks: [], fragments: [] };
  }

  const chunks = deltaChunks(choice.delta);
  const fragments = deltaFragments(choice.delta, syntheticKey);
  const usage = readUsage(parsed.data.usage);
  return usage ? { chunks, fragments, usage } : { chunks, fragments };
}

/**
 * Concatenate one chunk's tool-call fragments into its buffers (decision 010).
 *
 * A fragment carries only what it has: `id`/`name` typically arrive on the
 * first fragment of a call, `arguments` fragments follow. A fragment for an
 * unknown key opens a buffer; a known key extends it.
 */
function bufferFragments(
  buffers: Map<number, ToolCallBuffer>,
  fragments: ToolCallFragment[],
): void {
  for (const fragment of fragments) {
    const existing = buffers.get(fragment.key);
    if (existing === undefined) {
      buffers.set(fragment.key, {
        id: fragment.id ?? '',
        name: fragment.name ?? '',
        arguments: fragment.arguments ?? '',
      });
      continue;
    }
    if (fragment.id !== undefined) existing.id = fragment.id;
    if (fragment.name !== undefined) existing.name = fragment.name;
    if (fragment.arguments !== undefined) existing.arguments += fragment.arguments;
  }
}

/**
 * Finish every still-buffered tool call, in `index` order (decision 010).
 *
 * Called when the stream ends ([DONE], end of body, or a `finish_reason`)
 * and — for a well-behaved server — implicitly when later deltas carry no
 * more fragments for an index. A buffer that never received any fragment is
 * not a call and is dropped; an ABORTED stream must not emit partial calls,
 * and the abort path in `readSseStream` simply never calls this.
 */
function flushToolCallBuffers(buffers: Map<number, ToolCallBuffer>): StreamChunk[] {
  const keys = [...buffers.keys()].sort((a, b) => a - b);
  const chunks: StreamChunk[] = [];
  for (const key of keys) {
    const buffer = buffers.get(key);
    // A buffer with neither a name nor arguments was never a real call.
    if (buffer === undefined || (buffer.name.length === 0 && buffer.arguments.length === 0)) {
      continue;
    }
    chunks.push(completedToolCall(buffer));
  }
  buffers.clear();
  return chunks;
}

/**
 * One complete SSE line's worth of work: parse it, collect any chunks or usage,
 * and report whether the stream is over (`[DONE]`). Extracted from
 * `readSseStream` to keep that function's complexity down.
 */
function consumeLine(
  line: string,
  state: {
    usage: StreamUsage | undefined;
    /** Per-`index` concatenation state for streamed tool calls (decision 010). */
    toolCalls: Map<number, ToolCallBuffer>;
    /** Counter for index-less fragments; keeps decreasing across the stream. */
    syntheticKey: { value: number };
    /** Set when a delta carried a `finish_reason` — a completion signal arrived. */
    finished: boolean;
  },
): { chunks: StreamChunk[]; done: boolean } {
  if (line.length === 0 || line.startsWith(':')) return { chunks: [], done: false };
  if (!line.startsWith('data:')) return { chunks: [], done: false };

  const payload = line.slice(5).trim();
  const parsed = parseChunk(payload, state.syntheticKey);
  // Record usage BEFORE the chunk early-return: a server may attach the usage
  // to the last content chunk, and dropping it there would lose the count.
  if (parsed.usage) state.usage = parsed.usage;
  // Tool-call fragments are buffered, never yielded as chunks (decision 010).
  bufferFragments(state.toolCalls, parsed.fragments);
  // A `finish_reason` delta says the model is done calling tools, so every
  // buffered call is complete and is emitted now, in `index` order. EVERY
  // finish_reason flushes, not only the first: a server may interleave
  // text, a call, text, another call in ONE stream (the follow-up item 1
  // two-call shape) and signal each call's completion with its own
  // finish_reason chunk — the first chunk alone would leave the later
  // fragments buffered past the text that follows, and the loop would see
  // the calls out of order. `finished` records that a completion signal
  // arrived; it does not gate the flush.
  const chunks = [...parsed.chunks];
  if (finishReasonOf(payload) !== undefined) {
    state.finished = true;
    chunks.push(...flushToolCallBuffers(state.toolCalls));
  }
  if (chunks.length > 0) return { chunks, done: false };
  return { chunks: [], done: isDonePayload(payload) };
}

/**
 * The `finish_reason` of a data payload, when it carries one. Parsed with a
 * minimal shape on purpose: the value is only used as "present or absent",
 * never inspected, so nothing here can fail on an unusual server spelling.
 */
function finishReasonOf(payload: string): string | undefined {
  const parsed = chatChunkSchema.safeParse(tryJson(payload));
  if (!parsed.success) return undefined;
  return parsed.data.choices?.[0]?.finish_reason ?? undefined;
}

/**
 * The stream state `consumeLine` and the completion rule share (decision 010).
 */
interface SseStreamState {
  usage: StreamUsage | undefined;
  /** Per-`index` concatenation state for streamed tool calls. */
  toolCalls: Map<number, ToolCallBuffer>;
  /** Counter for index-less fragments; keeps decreasing across the stream. */
  syntheticKey: { value: number };
  /** Set when a delta carried a `finish_reason` — a completion signal arrived. */
  finished: boolean;
}

/**
 * Yield every still-buffered tool call, in `index` order (decision 010).
 *
 * Called when the stream ENDS NORMALLY ([DONE] or end of body): the server
 * sent no more fragments, so what was buffered is the complete call. An
 * ABORTED stream never reaches here — the abort path throws instead — which
 * is what keeps a partial call from being emitted as complete.
 */
async function* yieldBufferedToolCalls(state: SseStreamState): AsyncGenerator<StreamChunk, void> {
  for (const chunk of flushToolCallBuffers(state.toolCalls)) {
    yield chunk;
  }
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
  const state: SseStreamState = {
    usage: undefined,
    toolCalls: new Map(),
    syntheticKey: { value: -1 },
    finished: false,
  };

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
        if (consumed.done) {
          // [DONE] ends the stream: any call still buffered is complete (the
          // server sent no more fragments), so it is emitted now — in index
          // order. An ABORT takes the catch path below and never gets here,
          // which is what keeps a partial call from being emitted as complete
          // (decision 010, the abort obligation).
          yield* yieldBufferedToolCalls(state);
          return state.usage;
        }
      }
    }
    // End of body without [DONE]: same completion rule as above.
    yield* yieldBufferedToolCalls(state);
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

/**
 * The request body with the optional reasoning fields removed — the retry shape
 * when a server refuses them (stage 4 item 1). `stream_options` is kept so a
 * preserve-reasoning retry does not lose the usage report.
 */
function withoutPreserveFields(body: Record<string, unknown>): Record<string, unknown> {
  const {
    preserve_thinking: _preserveThinking,
    chat_template_kwargs: _chatTemplateKwargs,
    ...rest
  } = body;
  return rest;
}

/**
 * The chat-template kwargs a request should carry, merging the resolved
 * preserve-reasoning setting (when the caller has one) over any extra kwargs
 * the caller supplied. Returns undefined when there is nothing to send, so the
 * field stays absent rather than becoming an empty object.
 */
function chatTemplateKwargsFor(req: ChatRequest): Record<string, unknown> | undefined {
  const extra = req.chatTemplateKwargs;
  const preserve = req.preserveThinking;
  if (preserve === undefined && extra === undefined) return undefined;
  return { ...(extra ?? {}), ...(preserve !== undefined ? { preserve_thinking: preserve } : {}) };
}

/** Apply the preserve-reasoning wire fields to a request body (stage 4 item 1). */
function applyPreserveFields(body: Record<string, unknown>, req: ChatRequest): void {
  if (req.preserveThinking !== undefined) body.preserve_thinking = req.preserveThinking;
  const kwargs = chatTemplateKwargsFor(req);
  if (kwargs !== undefined) body.chat_template_kwargs = kwargs;
}

/** The request body with `stream_options` removed — the retry shape. */
function withoutStreamOptions(body: Record<string, unknown>): Record<string, unknown> {
  const { stream_options: _streamOptions, ...rest } = body;
  return rest;
}

/**
 * The advertised tools in the OpenAI chat-completions wire shape
 * (`tools: [{ type: 'function', function: { name, description, parameters } }]`).
 * Stage 2b item 2: this is the only place the core speaks the tools wire
 * format; the registry produces the data, the client serialises it.
 */
function toWireTools(tools: ToolSpec[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/**
 * The request messages, in the OPENAI wire shape only.
 *
 * `WireMessage` carries optional Kleio runtime fields (`rowId`,
 * `attachments`, `toolImages`) that the service and the wire builder put on
 * messages for the in-process consumers to inspect (decision 045). They are
 * NOT OpenAI chat-completions fields: serialising them into the POST body
 * sends data the server does not understand and leaks local structure. This
 * function is the single boundary — every message that leaves through
 * `stream()` is rebuilt here with ONLY the declared wire fields
 * (`role`, `content`, `tool_call_id`, `name`, `tool_calls`), and the runtime
 * fields are dropped.
 *
 * Fix pass item 2 — reasoning RIDES THE WIRE: when a message carries
 * `reasoning` (the stored history handed it back because the model's profile
 * preserves it — see `chat-history.ts` `snapshot()`), it is sent as
 * `reasoning_content`, the OpenAI-compatible field llama.cpp and friends
 * read for a prior turn's thinking. A message with no reasoning sends no
 * `reasoning_content` field at all — absent stays absent, exactly like
 * `temperature`. The client's own reasoning SUPPORT is unchanged: the
 * SERVER's streamed `reasoning`/`reasoning_content` deltas (see
 * `deltaChunks`) are still how reasoning arrives.
 */
function toWireBodyMessages(messages: readonly WireMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    const wire: Record<string, unknown> = { role: message.role, content: message.content };
    // Fix pass item 2: the preserved reasoning rides as `reasoning_content`.
    if (message.reasoning !== undefined) wire.reasoning_content = message.reasoning;
    if (message.tool_call_id !== undefined) wire.tool_call_id = message.tool_call_id;
    if (message.name !== undefined) wire.name = message.name;
    if (message.tool_calls !== undefined) wire.tool_calls = message.tool_calls;
    return wire;
  });
}

export function createOpenAiClient(options: OpenAiClientOptions): ModelClient {
  const doFetch = options.fetchImpl ?? fetch;
  const transport = createTransport(options, doFetch);

  const idleTimeoutMs = (options.idleTimeoutSeconds ?? IDLE_TIMEOUT_DEFAULT_SECONDS) * 1000;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_SECONDS * 1000;

  /**
   * The base URL that answered the last metadata probe (stage 1.6 item 3).
   * Shared by `listModels` and `detectContextSize`, which both go through
   * `getWithTolerance`, and — since the chat 404 fix — by the chat request too,
   * so the model list can never come from a different address than the one the
   * settings form shows or than the completion is sent to.
   *
   * Declared before `postChat` because the chat reads it.
   */
  const resolved: { baseUrl: string | undefined } = { baseUrl: undefined };

  /**
   * The address a chat request is built against: the one that ANSWERED the probe
   * when a probe has run, otherwise the typed address (stage 1.6, chat 404 fix).
   *
   * Falling back to the typed address keeps a client that was never probed
   * behaving exactly as before, so nothing outside the probe-then-chat sequence
   * changes.
   */
  const chatBaseUrl = (): string => resolved.baseUrl ?? options.baseUrl;

  /**
   * One POST to /chat/completions. Each call goes through `transport.request`
   * from a fresh state, so the second attempt re-arms both the response-start
   * wait and the idle timer exactly as the first one did — a retry is a new
   * request, not a continuation, and nothing about the previous attempt's
   * timers survives into it.
   *
   * The URL is built from the address that ANSWERED the probe, not from the one
   * the user typed (stage 1.6, chat 404 fix). A server that serves only under
   * `/v1` answers `GET /v1/models` and 404s `POST /chat/completions` at the
   * root, so a chat built from the typed address never worked against it even
   * though the probe had already found the right address and reported it.
   *
   * This is NOT a retry and does not weaken decision 003: the address is chosen
   * ONCE, before the request is sent, from a probe that already succeeded, and a
   * chat is still never re-sent at another address after a 404. The existing
   * `stream_options` retry below is the only re-send this client makes, and it
   * only ever fires before the first body byte.
   */
  const postChat = (
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ response: Response; status: number; detail?: string }> =>
    transport.request(
      // Absolute, so `transport`'s own typed-base joining is bypassed.
      `${stripTrailingSlash(chatBaseUrl())}/chat/completions`,
      { method: 'POST', headers: transport.headers(), body: JSON.stringify(body) },
      signal,
      // The response-START wait for a chat request is the IDLE timeout, not
      // the short probe timeout: llama.cpp withholds headers until the first
      // token on a long prompt, which can legitimately take minutes.
      { timeoutMs: idleTimeoutMs, idleTimeoutMs },
    );

  return {
    resolvedBaseUrl: (): string | undefined => resolved.baseUrl,

    async listModels(signal: AbortSignal): Promise<string[]> {
      // Probes get the SHORT timeout: /models answers near-instantly on a
      // reachable server, so a slow answer means the server is busy, not down.
      // Item 3: on a 404 this retries ONCE at the alternative address
      // (`/v1` added or removed) and remembers which one answered.
      const { response } = await getWithTolerance(
        transport,
        '/models',
        baseUrlCandidates(options.baseUrl).filter((base): base is string => base !== undefined),
        signal,
        probeTimeoutMs,
        resolved,
      );
      if (!response.ok) throw await transport.toError(response);
      const parsed = modelsResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        throw new ModelError('bad-request', 'Server returned an unexpected /models response');
      }
      return parsed.data.data.map((entry) => entry.id);
    },

    async detectContextSize(model: string, signal: AbortSignal): Promise<number | undefined> {
      // llama.cpp serves /props at the SERVER ROOT, not under /v1, so the root
      // form of the base URL is tried FIRST and the typed form is the fallback.
      // Servers that do serve /props under the base URL keep working. Best
      // effort overall: proxies may not pass /props through at all (DESIGN.md
      // section 4), and the UI always allows a manual context size.
      //
      // Stage 1.5 item 4: each candidate carries the SHORT probe timeout, so a
      // busy server cannot hang the settings UI. A probe timeout is reported as
      // `server-slow` and is NOT swallowed here — the caller needs to know the
      // server was reached but busy, which is different from "no /props".
      //
      // Stage 1.6 item 3: this shares `resolved` with `listModels`, so the
      // address reported for the context size and for the model list is the same
      // one. The two candidates are the SAME pair item 3 allows (root first
      // because of llama.cpp's layout), and a 404 on the second is the end of
      // it — no further location is tried.
      //
      // IMPORTANT: `detectContextSize` must NOT overwrite `resolved.baseUrl` if
      // it was already set by `listModels`. The /props probe is best-effort and
      // may not exist on all servers, so the address that answered /models is
      // the one the settings form should show. This is captured in a local slot
      // that is only written to the shared `resolved` slot if it was empty.
      void model;
      // Root first: that is where llama.cpp serves /props. A base that already
      // lacks /v1 produces one candidate, so it is probed once, not twice.
      const candidates = [
        ...new Set([withoutV1(options.baseUrl), stripTrailingSlash(options.baseUrl)]),
      ];

      // Remember what listModels resolved, so we do not overwrite it. The /props
      // probe is best-effort and answers at a DIFFERENT location than the model
      // list on purpose (llama.cpp's layout), so it must not move the address the
      // rest of the app uses: that address is where /models answered and where a
      // completion has to be sent.
      const resolvedByModels = resolved.baseUrl;

      // Restore on EVERY exit path. An earlier version restored only after the
      // loop, so the `return size` path left the shared slot holding the /props
      // location — which then sent the chat to a route that does not serve it.
      // That is the real-server chat 404: /models resolved to /v1, /props answered
      // at the root, and the chat was posted to the root.
      try {
        for (const base of candidates) {
          try {
            const probed = await getWithTolerance(
              transport,
              '/props',
              [base],
              signal,
              probeTimeoutMs,
              resolved,
            );
            const { response } = probed;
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
      } finally {
        // Whatever happened above — a size found, no size found, or a rethrow —
        // the address the settings form shows and the chat is sent to stays the
        // one that answered /models.
        if (resolvedByModels !== undefined) {
          resolved.baseUrl = resolvedByModels;
        }
      }
    },

    async detectCapabilities(
      model: string,
      signal: AbortSignal,
    ): Promise<DetectedCapabilities | undefined> {
      // Stage 3c item 1: llama.cpp serves /props at the SERVER ROOT (same
      // layout as the context probe), so the root form of the base URL is
      // tried first and the typed form is the fallback. Best-effort overall:
      // a server that reports no modalities yields undefined, and the manual
      // profile covers it. Shares the resolved-address slot with listModels
      // and detectContextSize, and restores it on EVERY exit path exactly
      // like `detectContextSize` does — the /props location must never move
      // the address the chat is sent to.
      void model;
      const candidates = [
        ...new Set([withoutV1(options.baseUrl), stripTrailingSlash(options.baseUrl)]),
      ];
      const resolvedByModels = resolved.baseUrl;

      try {
        for (const base of candidates) {
          try {
            const probed = await getWithTolerance(
              transport,
              '/props',
              [base],
              signal,
              probeTimeoutMs,
              resolved,
            );
            const { response } = probed;
            if (!response.ok) throw await transport.toError(response);
            const capabilities = readCapabilities(await response.json());
            if (capabilities !== undefined) return capabilities;
          } catch (error) {
            // An unreachable OR busy server cannot answer at either location —
            // rethrow so the caller can distinguish the two.
            if (
              error instanceof ModelError &&
              (error.kind === 'server-unreachable' || error.kind === 'server-slow')
            ) {
              throw error;
            }
            // Otherwise (404, bad JSON, no modalities in the body) try the next
            // location; after all candidates fail the caller sees undefined.
          }
        }

        return undefined;
      } finally {
        // Whatever happened above — a report found, nothing found, or a rethrow —
        // the address the settings form shows and the chat is sent to stays the
        // one that answered /models.
        if (resolvedByModels !== undefined) {
          resolved.baseUrl = resolvedByModels;
        }
      }
    },

    async *stream(
      req: ChatRequest,
      signal: AbortSignal,
    ): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
      // Blank settings are not sent, so the server default applies.
      // Fix pass item 5: the messages are rebuilt from the declared wire
      // fields only — the Kleio runtime fields never reach the server.
      const body: Record<string, unknown> = {
        model: req.model,
        messages: toWireBodyMessages(req.messages),
        stream: true,
        stream_options: INCLUDE_USAGE_STREAM_OPTIONS,
      };
      if (req.temperature !== undefined) body.temperature = req.temperature;
      // Stage 2b item 2: advertised tools ride on the request (DESIGN.md §5).
      // Absent stays absent — a request without tools is sent exactly as before.
      if (req.tools !== undefined && req.tools.length > 0) body.tools = toWireTools(req.tools);

      // Stage 4 item 1: tell the server the resolved preserve-reasoning setting.
      // Both spellings are sent so Unsloth Studio (top-level) and plain
      // llama.cpp (chat_template_kwargs) both receive the answer. Any extra
      // kwargs the caller supplied are merged in. Absent means the caller has
      // no answer, so the field is omitted rather than guessed.
      applyPreserveFields(body, req);

      // The response-START wait for a chat request is the IDLE timeout, not the
      // short probe timeout: with a very long prompt llama.cpp withholds the
      // response headers until the first token, which can legitimately take
      // minutes. Aborting that at 10 s would report a working server as broken.
      const attempt = await postChat(body, signal);

      // A server that refuses `stream_options` answers 400 BEFORE generating
      // anything, so retrying once without the field cannot duplicate output
      // (nothing has been yielded yet — the yield loop is below and only runs
      // for a response we accepted). Exactly one retry, and only for a refusal
      // that NAMES the field (`isUsageRejection`), so an auth failure, a
      // missing route, a busy server, a 5xx, a caller abort, a timeout AND any
      // other bad request are never retried and the idle timer is never re-armed
      // for free. A refusal that is not about the field is a real failure and
      // must reach the user as one.
      let { response } = attempt;
      if (response.ok) {
        // Accepted. If the server silently ignored `stream_options` there is
        // simply no usage in the stream, and usage stays ABSENT — never zero
        // (DESIGN.md §4: unknown is shown as unknown, not zero).
      } else if (isUsageRejection(attempt.status, attempt.detail ?? '')) {
        const retry = await postChat(withoutStreamOptions(body), signal);
        if (!retry.response.ok) throw await transport.toError(retry.response);
        response = retry.response;
      } else if (isPreserveFieldRejection(attempt.status, attempt.detail ?? '')) {
        // Stage 4 item 1: a server that refuses the preserve-reasoning fields
        // also answers 400 before generating anything. Retry once without them,
        // keeping `stream_options` so the usage report is not lost.
        const retry = await postChat(withoutPreserveFields(body), signal);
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
