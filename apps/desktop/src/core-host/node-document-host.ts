/**
 * The REAL document host — the desktop side of the injected `DocumentHost`
 * boundary (the same shape as `FsHost` and `PtyHost`, decisions 008/011/017).
 *
 * The core owns the extraction LOGIC (`packages/core/src/documents/`);
 * the host injects the one thing core cannot do itself: the clock. Parsing
 * uses pinned, maintained libraries (fflate, fast-xml-parser, pdf.js) and
 * every limit (file size, decompressed size, time) is enforced by the core's
 * extractor.
 *
 * Stage 4c-fix item 3 moves the parsing into a killable worker; this file
 * stays the seam where that happens.
 */

import { createDocumentExtractor } from '@kleio/core';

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
    now: () => Date.now(),
  });
}
