/**
 * Image sniffing tests (stage 3c item 5).
 *
 * The rule under test: an image is identified by its CONTENT (magic bytes),
 * never by its extension. The four accepted formats are PNG, JPEG, WebP and
 * GIF; anything else is `undefined` so the caller falls back to the text
 * path.
 */

import { describe, expect, it } from 'vitest';

import { sniffImageMime } from './image-detect.js';

/** A minimal PNG: signature plus a few bytes (the sniff needs only the 8-byte signature). */
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
/** A minimal JPEG: SOI + APP0 marker. */
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
/** A minimal WebP: RIFF container with the WEBP fourcc at offset 8. */
const webp = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
/** A minimal GIF89a header. */
const gif89 = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
/** A minimal GIF87a header. */
const gif87 = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00]);

describe('sniffImageMime (stage 3c item 5: content, never extension)', () => {
  it('recognises PNG', () => {
    expect(sniffImageMime(png)).toBe('image/png');
  });

  it('recognises JPEG', () => {
    expect(sniffImageMime(jpeg)).toBe('image/jpeg');
  });

  it('recognises WebP', () => {
    expect(sniffImageMime(webp)).toBe('image/webp');
  });

  it('recognises GIF89a and GIF87a', () => {
    expect(sniffImageMime(gif89)).toBe('image/gif');
    expect(sniffImageMime(gif87)).toBe('image/gif');
  });

  it('refuses text content', () => {
    expect(sniffImageMime(new TextEncoder().encode('hello world\n'))).toBeUndefined();
  });

  it('refuses an empty or truncated buffer', () => {
    expect(sniffImageMime(new Uint8Array())).toBeUndefined();
    expect(sniffImageMime(new Uint8Array([0x89, 0x50]))).toBeUndefined();
  });

  it('refuses a file that only LOOKS like a signature (wrong bytes after it)', () => {
    // A RIFF file that is not WEBP (e.g. an AVI) is not an image.
    const riffNotWebp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20,
    ]);
    expect(sniffImageMime(riffNotWebp)).toBeUndefined();
  });
});
