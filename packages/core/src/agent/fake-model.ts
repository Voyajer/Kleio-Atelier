import type { ChatMessage } from '@kleio/protocol';

import type { ModelClient, StreamChunk, StreamUsage } from '../model/client.js';
import type { ModelError } from '../model/client.js';

/**
 * A model that answers from a script instead of a server, so the turn runner can be
 * tested for streaming, stopping and errors without a network.
 */
export interface FakeModelOptions {
  /** Text chunks to emit, in order. */
  textChunks?: string[];
  /** Reasoning chunks to emit before the text. */
  reasoningChunks?: string[];
  /** Delay in ms between chunks; 0 by default so tests stay fast. */
  chunkDelayMs?: number;
  /** Fail with this on any call: listModels, detectContextSize and stream. */
  failWith?: ModelError;
  /**
   * Emit this many text chunks in `stream()` and THEN fail with `failWith`
   * (stage 1.6 item 6): a stream that broke mid-reply, the case a failed turn
   * must handle by dropping the partial text instead of persisting it. Without
   * it a `failWith` throws before the first chunk, which cannot tell "dropped a
   * partial reply" apart from "stored nothing because nothing arrived".
   */
  failAfterChunks?: number;
  /** Emit this many text chunks then hang until aborted. */
  hangAfterChunks?: number;
  usage?: StreamUsage;
  models?: string[];
  contextSize?: number;
  /**
   * What `resolvedBaseUrl()` reports (stage 1.6 item 3). A test that wants to
   * see the "Using <url>" path set this to the address the fake "answered" at;
   * left out, the fake reports none, exactly as a client that has not probed.
   */
  resolvedBaseUrl?: string;
}

export interface FakeModel extends ModelClient {
  /** Messages the fake was asked with, oldest request first. */
  readonly requests: Array<{ messages: ChatMessage[]; model: string; temperature?: number }>;
  /** How many chunks were actually delivered before a stop. */
  deliveredChunks: number;
}

export function createFakeModel(options: FakeModelOptions = {}): FakeModel {
  const requests: Array<{ messages: ChatMessage[]; model: string; temperature?: number }> = [];
  let deliveredChunks = 0;

  const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

  /**
   * Yield chunks one at a time, honouring the delay and the abort signal, and
   * stop after `limit`. ONE helper for both loops — the normal reply and the
   * stream that breaks mid-reply (stage 1.6 item 6) — so the delay/abort
   * handling cannot drift between them and `stream` stays readable.
   *
   * A closure over `deliveredChunks` rather than a return value because that
   * count is what the tests assert about a stop. Declared after `sleep`, which
   * it calls, so the reading order matches the call order.
   */
  const yieldChunks = async function* (
    chunks: StreamChunk[],
    limit: number,
    signal: AbortSignal,
  ): AsyncGenerator<StreamChunk, void> {
    for (const [index, chunk] of chunks.entries()) {
      if (index >= limit) return;
      const delay = options.chunkDelayMs ?? 0;
      if (delay > 0) await sleep(delay, signal);
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      deliveredChunks += 1;
      yield chunk;
    }
  };

  return {
    requests,
    get deliveredChunks(): number {
      return deliveredChunks;
    },

    resolvedBaseUrl: (): string | undefined => options.resolvedBaseUrl,

    async listModels(signal: AbortSignal): Promise<string[]> {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (options.failWith) throw options.failWith;
      return options.models ?? ['fake-model'];
    },

    async detectContextSize(): Promise<number | undefined> {
      if (options.failWith) throw options.failWith;
      return options.contextSize;
    },

    async *stream(
      req: { messages: ChatMessage[]; model: string; temperature?: number },
      signal: AbortSignal,
    ): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
      requests.push({ ...req, messages: [...req.messages] });

      const chunks: StreamChunk[] = [
        ...(options.reasoningChunks ?? []).map((text) => ({ kind: 'reasoning' as const, text })),
        ...(options.textChunks ?? []).map((text) => ({ kind: 'text' as const, text })),
      ];

      // A stream that breaks MID-REPLY (stage 1.6 item 6) delivers some chunks
      // and then fails. That is a different shape from a connection that never
      // answered, so it is handled before the fail-before-first-chunk path
      // below rather than sharing it.
      if (options.failWith && options.failAfterChunks !== undefined) {
        yield* yieldChunks(chunks, options.failAfterChunks, signal);
        // Let the caller see the attempt before the failure lands.
        await sleep(0, signal);
        throw options.failWith;
      }

      if (options.failWith) {
        // Let the caller see the connection attempt before the failure lands.
        await sleep(0, signal);
        throw options.failWith;
      }

      yield* yieldChunks(chunks, options.hangAfterChunks ?? chunks.length, signal);

      if (options.hangAfterChunks !== undefined) {
        // Never finishes on its own; only the abort signal ends it.
        await new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        });
      }

      return options.usage;
    },
  };
}
