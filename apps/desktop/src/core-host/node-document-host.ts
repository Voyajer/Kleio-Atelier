/**
 * Stage 4c item 1: the REAL document host — the desktop side of the
 * injected `DocumentHost` boundary (the same shape as `FsHost` and
 * `PtyHost`, decisions 008/011/017).
 *
 * The core owns the extraction LOGIC (`packages/core/src/documents/`); this
 * host supplies the one thing core cannot do itself: decompression, through
 * `node:zlib`'s `inflateRawSync` (the ZIP deflate method) with the
 * decompressed-size cap enforced INSIDE the zlib call (a decompression bomb
 * is refused before it grows past the cap — the stage's safety rule).
 *
 * Built-in JavaScript libraries only: no external parsing dependency is
 * used. The host injects `now` (the clock) and the capped inflate; every
 * limit (file size, decompressed size, time) is enforced by the core's
 * extractor against these.
 */

import { inflateRawSync } from 'node:zlib';

import { createDocumentExtractor, type InflateFn } from '@kleio/core';

/**
 * The capped raw-deflate inflate: `inflateRawSync` with `maxOutputLength`
 * set to the caller's cap, so a bomb is refused BY ZLIB, before it can grow
 * past the cap. A truncated or corrupt stream throws — the failure is
 * returned as a classified reason, never thrown into the core.
 */
const cappedInflate: InflateFn = (deflateBytes, maxBytes) => {
  try {
    const out = inflateRawSync(Buffer.from(deflateBytes), {
      maxOutputLength: maxBytes,
      finishFlush: 3, // Z_FINISH: a truncated stream is an error, not silent short output
    });
    return { ok: true, value: new Uint8Array(out) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // zlib's "buffer too small" is the cap being hit — the bomb case.
    if (/too small|ENOBUFS|buffer/i.test(message)) {
      return { ok: false, reason: 'too-large' };
    }
    return { ok: false, reason: `corrupt:${message}` };
  }
};

/**
 * Create the real document host. `maxFileBytes` is the file-size cap the
 * CALLER enforces before reading (the fs boundary reads at most this much);
 * the host reports it so the caller can refuse with an honest number.
 */
export function createNodeDocumentHost(options: {
  maxFileBytes: number;
  maxDecompressedBytes: number;
  maxTimeMs: number;
}) {
  return createDocumentExtractor({
    maxDecompressedBytes: options.maxDecompressedBytes,
    maxTimeMs: options.maxTimeMs,
    inflate: cappedInflate,
    now: () => Date.now(),
  });
}
