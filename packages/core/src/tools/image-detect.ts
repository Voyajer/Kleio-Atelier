/**
 * Image sniffing for the file tools (stage 3c item 5).
 *
 * The stage's rule (STAGE-3.md 3c item 2, echoed by item 5): an image is
 * identified by its CONTENT, never by its extension — a file named
 * `notes.txt` that carries PNG bytes is a PNG, and a file named `photo.png`
 * that carries text is not. This module is the core-side copy of the same
 * magic-byte table the main process uses for attachment saves
 * (`apps/desktop/src/main/attachments.ts`); the two MUST stay in sync, so
 * the four accepted formats and their signatures are the single source of
 * truth here and the main process keeps its own copy for the renderer path.
 *
 * The four accepted formats match stage 3c item 2 exactly:
 *  - PNG:  `\x89PNG\r\n\x1a\n`
 *  - JPEG: `\xFF\xD8\xFF`
 *  - WebP: `RIFF` … `WEBP`
 *  - GIF:  `GIF87a` / `GIF89a`
 *
 * Everything else is `undefined` — the caller falls back to the text read.
 */

/** The image types Kleio accepts, by sniffed MIME (same list as stage 3c item 2). */
export const SNIFFED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

/** A sniffed MIME type. */
export type SniffedMime = (typeof SNIFFED_IMAGE_MIMES)[number];

/** Read one byte of a buffer, or undefined when past the end. */
function byteAt(bytes: Uint8Array, index: number): number | undefined {
  return index < bytes.length ? bytes[index] : undefined;
}

/** Does `bytes` carry `signature` at `offset`? */
function matches(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
  return signature.every((value, index) => byteAt(bytes, offset + index) === value);
}

/**
 * Sniff an image type from the first bytes of a file. Returns the MIME, or
 * `undefined` when the content is not one of the four accepted formats.
 * Pure — no I/O; the caller decides what to read (capped, see
 * `FileToolsOptions`).
 */
export function sniffImageMime(bytes: Uint8Array): SniffedMime | undefined {
  // PNG: signature `\x89PNG\r\n\x1a\n`.
  if (matches(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  // JPEG: start-of-image marker `\xFF\xD8\xFF`.
  if (matches(bytes, 0, [0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  // WebP: `RIFF` .... `WEBP` (the fourcc at offset 8).
  if (matches(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && matches(bytes, 8, [0x57, 0x45, 0x42, 0x50])) {
    return 'image/webp';
  }
  // GIF: `GIF87a` or `GIF89a`.
  if (matches(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61])) {
    return 'image/gif';
  }
  if (matches(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) {
    return 'image/gif';
  }
  return undefined;
}
