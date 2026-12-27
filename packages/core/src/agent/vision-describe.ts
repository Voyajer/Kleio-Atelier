/**
 * Stage 3c item 6: the describeImage fallback for no-vision models.
 *
 * When a user sends an image to a model WITHOUT vision, and a vision model is
 * configured, the image is described ONCE (cached by hash and prompt) and the
 * description is inserted as a text part labelled with the model that produced
 * it. This module provides the pure logic; the actual model call goes through
 * the injected client.
 *
 * The cache key is (hash, prompt) — the same image with the same prompt
 * produces the same description, and a different prompt (or a different image)
 * misses. The cache is in-memory only; a restart clears it.
 */

import type { ModelClient } from '../model/client.js';

/** Minimal structural type for an abort signal (the core compiles without DOM). */
export interface DescribeAbortSignal {
  readonly aborted: boolean;
}

/**
 * One cached description entry. The cache is keyed by a string (the hash)
 * and stores the description text plus the model that produced it.
 */
interface CacheEntry {
  readonly description: string;
  readonly model: string;
}

/**
 * The describeImage function's dependencies, injected so tests can provide a
 * fake model and fake cache without touching the file system or the network.
 */
export interface DescribeImageOptions {
  /** The model client to call for the description. */
  readonly client: ModelClient;
  /** The model identifier to use (the vision model's model field). */
  readonly model: string;
  /** The prompt to send with the image (the user's text or a default). */
  readonly prompt: string;
  /** The image bytes to describe. */
  readonly bytes: Uint8Array;
  /** The MIME type of the image. */
  readonly mime: string;
  /** The hash of the image bytes (for cache key). */
  readonly hash: string;
  /**
   * The cache: a function that takes a key and returns the cached entry if
   * present, or undefined on a miss. The caller owns the cache implementation.
   */
  readonly cache: {
    get(key: string): CacheEntry | undefined;
    set(key: string, entry: CacheEntry): void;
  };
  /** An abort signal, so a long description can be cancelled. */
  readonly signal: DescribeAbortSignal;
}

/**
 * The result of a describeImage call: the description text, whether it came
 * from the cache, and the model that produced it.
 */
export interface DescribeImageResult {
  /** The description text. */
  readonly description: string;
  /** True when the description came from the cache (not a fresh call). */
  readonly fromCache: boolean;
  /** The model that produced the description (cached or fresh). */
  readonly model: string;
}

/**
 * Build the cache key for a (hash, prompt) pair. The key is a simple string
 * that combines both; a collision would mean the same image with the same
 * prompt, which is the cache HIT case, so no further disambiguation is needed.
 */
function cacheKey(hash: string, prompt: string): string {
  return `${hash}:${prompt}`;
}

/**
 * Describe one image through the configured vision model, with hash+prompt
 * caching. When the cache hits, the stored description is returned without
 * calling the model. When it misses, the model is called once and the result
 * is cached before being returned.
 *
 * Fail-closed: if the model call fails, the error propagates (the caller
 * decides how to handle it — the no-vision prompt offers alternatives).
 *
 * The description is returned as a plain string; the caller decides how to
 * label it in the message (item 6 says "a text part labelled with the model
 * that produced it").
 */
export async function describeImage(options: DescribeImageOptions): Promise<DescribeImageResult> {
  const { client, model, prompt, bytes, mime, hash, cache, signal } = options;
  const key = cacheKey(hash, prompt);

  // Cache hit: return the stored description, no model call.
  const cached = cache.get(key);
  if (cached !== undefined) {
    return { description: cached.description, fromCache: true, model: cached.model };
  }

  // Cache miss: call the model. The prompt is sent as the user message; the
  // image rides as an image_url part (the same wire shape as a chat turn).
  // We use the model client's stream method with a single-step expectation.
  const messages = [
    {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: prompt },
        {
          type: 'image_url' as const,
          image_url: { url: `data:${mime};base64,${bytesToBase64(bytes)}` },
        },
      ],
    },
  ];

  let description = '';
  // The client's stream takes a real AbortSignal; ours is structural, so the
  // cast is safe: the only consumer reads `.aborted` and passes it through.
  for await (const chunk of client.stream(
    { messages, model },
    signal as unknown as Parameters<ModelClient['stream']>[1],
  )) {
    if (chunk.kind === 'text') {
      description += chunk.text;
    }
  }

  // Cache the result before returning, so a second call with the same
  // (hash, prompt) hits.
  cache.set(key, { description, model });

  return { description, fromCache: false, model };
}

/**
 * The shape of the description cache the caller owns (see
 * `DescribeImageOptions.cache`).
 */
export type DescriptionCache = {
  get(key: string): CacheEntry | undefined;
  set(key: string, entry: CacheEntry): void;
};

/**
 * A simple in-memory cache for descriptions. The cache is unbounded; in a
 * real deployment the caller might want an LRU or a size cap, but for the
 * stage-3c scope an unbounded map is fine (images are small, descriptions are
 * short, and a restart clears it).
 */
export function createDescriptionCache(): DescriptionCache {
  const map = new Map<string, CacheEntry>();
  return {
    get: (key) => map.get(key),
    set: (key, entry) => {
      map.set(key, entry);
    },
  };
}

/**
 * Convert bytes to a base64 string (RFC 4648). Duplicated from image-parts.ts
 * because this module must be self-contained (the import boundary: vision-describe
 * does not import from image-parts to keep the dependency graph simple).
 */
function bytesToBase64(bytes: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;
    i += 3;

    result += chars[b0 >> 2];
    result += chars[((b0 & 3) << 4) | (b1 >> 4)];
    result += hasB1 ? chars[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    result += hasB2 ? chars[b2 & 63] : '=';
  }
  return result;
}
