import { z } from 'zod';

import type { ChatMessage } from '@kleio/protocol';

/** One chunk coming off the wire. */
export const streamChunkSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string() }),
  z.object({ kind: z.literal('reasoning'), text: z.string() }),
]);

export type StreamChunk = z.infer<typeof streamChunkSchema>;

/** What the server reported about the run, when it reported anything. */
export interface StreamUsage {
  inputTokens?: number;
  outputTokens?: number;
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
  /** Stream one completion. */
  stream(
    request: { messages: ChatMessage[]; model: string; temperature?: number },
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
