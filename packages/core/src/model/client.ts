import { z } from 'zod';

import type { DetectedCapabilities } from '@kleio/protocol';

/**
 * One chunk coming off the wire.
 *
 * Stage 2b item 3 (decision 010): a `tool-call` chunk is emitted ONCE PER
 * COMPLETED CALL by the client, with the fully concatenated `arguments` string.
 * The per-fragment buffering that produces it lives inside the client
 * (`openai-client.ts`), keyed by the delta's `index`, so nothing downstream
 * ever sees fragments.
 *
 * `malformedArguments` marks the case the client cannot promise JSON for:
 * the server sent `arguments` that did not parse. The RAW text is always
 * preserved either way — the client hands the loop the facts, the loop owns
 * the verdict (DESIGN.md §6 / STAGE-2.md item 1: every call gets a result,
 * invalid calls are skipped correctly). It is never thrown and never dropped.
 */
export const streamChunkSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({ kind: z.literal('reasoning'), text: z.string() }),
  z.object({
    kind: z.literal('tool-call'),
    /** The server's call id, when it sent one. Empty string when it did not. */
    id: z.string(),
    /** The tool name the model asked for. */
    name: z.string(),
    /** The full concatenated arguments text — possibly not valid JSON. */
    arguments: z.string(),
    /** True when the concatenated arguments did not parse as JSON. */
    malformedArguments: z.boolean(),
  }),
]);

export type StreamChunk = z.infer<typeof streamChunkSchema>;

/** What the server reported about the run, when it reported anything. */
export interface StreamUsage {
  inputTokens?: number;
  outputTokens?: number;
}

/**
 * One advertised tool, as the model request carries it (DESIGN.md §5: tools
 * wired into the model request). `parameters` is the JSON Schema the tool's
 * zod input validates against — plain data, produced by the tool registry
 * (`advertised()`), never run by the client.
 */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * A content part in a multimodal message (stage 3c item 4). When the model has
 * the vision flag, image attachments are sent as base64 data URLs in
 * `image_url` parts.
 */
export type ContentPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

/**
 * A message on the wire, potentially carrying image parts. This is the OpenAI
 * chat message format with support for multimodal content arrays.
 */
export interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool' | 'local_note';
  content: string | ContentPart[];
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>;
  /**
   * Stage 3c item 4 (decision 045): the Kleio fields that ride at runtime.
   * The service hands the wire builder stored messages whose runtime shape
   * carries these; the wire builder consumes and strips them — EXCEPT
   * `reasoning`, which the openai-client sends as `reasoning_content` when
   * the message carries it (fix pass item 2; absent stays absent). Declaring
   * them optional keeps `WireMessage` structurally compatible with the stored
   * `ChatMessage` so a recorded request can be inspected without a cast.
   */
  reasoning?: string;
  rowId?: string;
  attachments?: ReadonlyArray<{
    name: string;
    mime: string;
    size: number;
    hash: string;
    width?: number;
    height?: number;
  }>;
  toolImages?: ReadonlyArray<{
    name: string;
    mime: string;
    size: number;
    hash: string;
    callId: string;
  }>;
}

/** What one `stream` call was asked with. */
export interface StreamRequest {
  messages: WireMessage[];
  model: string;
  temperature?: number;
  /**
   * The tools the model may call this request (stage 2b item 2). Absent or
   * empty means no tools are advertised — the stage-1 shape, unchanged.
   */
  tools?: ToolSpec[];
  /**
   * The resolved preserve-reasoning setting for this request (stage 4 item 1).
   * Always sent when present: top-level `preserve_thinking` (Unsloth Studio)
   * and inside `chat_template_kwargs` (plain llama.cpp), keeping any other
   * kwargs. Absent means the caller has no answer — the client then omits the
   * field rather than guessing.
   */
  preserveThinking?: boolean;
  /** Extra chat-template kwargs to merge into `chat_template_kwargs`. */
  chatTemplateKwargs?: Record<string, unknown>;
}

/**
 * Everything a turn needs to talk to a server. `stream` yields chunks and resolves
 * when the reply is complete; it must reject when the request fails and settle
 * quietly when the signal aborts it.
 */
export interface ModelClient {
  /**
   * The base URL that ANSWERED the last metadata probe (stage 1.6 item 3), or
   * undefined when none has run yet. A client that had to add or remove `/v1`
   * reports the form that worked, so the settings form can show "Using <url>"
   * and the user can save that address. Chat requests never resolve anything, so
   * this is always the address a PROBE used — never a different one.
   */
  resolvedBaseUrl(): string | undefined;
  /** List model ids the server offers. */
  listModels(signal: AbortSignal): Promise<string[]>;
  /**
   * Context window the server reports for `model`, or undefined when it does not say.
   * Stage 1 only needs a best-effort probe; a manual field covers the rest.
   */
  detectContextSize(model: string, signal: AbortSignal): Promise<number | undefined>;
  /**
   * Stage 3c item 1: the capabilities the server reports for `model`, when it
   * reports anything at all (llama.cpp's `/props` carries `modalities`
   * `{ vision, audio }`; most servers say nothing). Best-effort like
   * `detectContextSize`: undefined fields mean "the server said nothing",
   * never "the model lacks it" — the manual profile always wins and a
   * missing flag warns instead of failing. OPTIONAL on the interface so a
   * client that has no detection path (the fake, the leak-audit stubs) is
   * still a valid ModelClient; the probe calls it only when present.
   */
  detectCapabilities?(
    model: string,
    signal: AbortSignal,
  ): Promise<DetectedCapabilities | undefined>;
  /** Stream one completion. */
  stream(
    request: StreamRequest,
    signal: AbortSignal,
  ): AsyncGenerator<StreamChunk, StreamUsage | undefined>;
}

/** Error codes the UI understands. Kept next to the client that produces them. */
export type ModelErrorKind =
  | 'server-unreachable'
  | 'server-slow'
  | 'model-loading'
  | 'model-not-found'
  | 'unauthorized'
  | 'bad-request'
  | 'aborted'
  | 'unknown';

export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  readonly retryable: boolean;

  constructor(kind: ModelErrorKind, message: string, retryable = false) {
    super(message);
    this.name = 'ModelError';
    this.kind = kind;
    this.retryable = retryable;
  }
}

/** True when the error came from an AbortSignal rather than the server. */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Helper to safely get text content from a WireMessage.
 * Returns the string content if present, or extracts text from ContentPart[] if needed.
 * This avoids type errors when code expects content to be a string.
 */
export function getTextContent(message: WireMessage): string {
  if (typeof message.content === 'string') {
    return message.content;
  }
  // Extract text parts from ContentPart[]
  const textParts = message.content
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text);
  return textParts.join('\n');
}

/**
 * Helper to safely get the first image URL from a WireMessage.
 * Returns undefined if no image parts are present.
 */
export function getFirstImageUrl(message: WireMessage): string | undefined {
  if (typeof message.content === 'string') {
    return undefined;
  }
  const imagePart = message.content.find(
    (part): part is { type: 'image_url'; image_url: { url: string } } => part.type === 'image_url',
  );
  return imagePart?.image_url.url;
}

/**
 * Check if a WireMessage has any image parts.
 */
export function hasImageParts(message: WireMessage): boolean {
  if (typeof message.content === 'string') {
    return false;
  }
  return message.content.some((part) => part.type === 'image_url');
}

/**
 * Check if a WireMessage content is multimodal (array of parts).
 */
export function isMultimodalContent(message: WireMessage): boolean {
  return Array.isArray(message.content);
}
