/**
 * Fix pass item 1: the UNIQUE-BY-CONTENT stored name for attachment files.
 *
 * The bug this fixes: every pasted screenshot is called "image.png", so
 * saving two different screenshots under that name OVERWROTE each other —
 * the second paste clobbered the first, and the transcript's reference to
 * the first now read the second's bytes. The stored name must therefore be
 * unique by CONTENT, in BOTH writers (the main process's `attachments.ts`
 * and this utility process's tool-image save): `<sha256-12><name>`.
 *
 * Both writers must agree on the rule or a stored reference would not
 * resolve, so the rule is small and pinned here:
 *  - the extension comes from the SNIFFED type and appears EXACTLY ONCE —
 *    a name that already ends with it keeps it (`screenshot.png` stays
 *    `screenshot.png`, no `screenshot.png.png`);
 *  - a name that ends with a DIFFERENT extension keeps its stem untouched —
 *    the type is still sniffed from the bytes, the name is only a label;
 *  - 12 hex characters (48 bits) of the bytes' sha256 prefix the name: far
 *    past any realistic per-chat attachment count, and identical bytes hash
 *    identically so they share ONE file.
 */
import { createHash } from 'node:crypto';

/** Does `bytes` start with the exact signature? */
function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((value, index) => (bytes[index] ?? 0) === value);
}

/** The extension the stored name carries, derived from the SNIFFED bytes. */
function extensionFor(bytes: Uint8Array): string {
  // PNG: `\x89PNG\r\n\x1a\n` (the same signature `sniffImage` checks).
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return '.png';
  // JPEG: start-of-image `\xFF\xD8\xFF`.
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return '.jpg';
  // WebP: `RIFF` … `WEBP`.
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes.slice(8), [0x57, 0x45, 0x42, 0x50])
  ) {
    return '.webp';
  }
  // GIF: `GIF87a` / `GIF89a`.
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61])) return '.gif';
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return '.gif';
  return '.bin';
}

/**
 * Sanitize a suggested file name so it is safe to join under the chat's
 * attachments folder, WITHOUT repeating the sniffed extension: control
 * characters, path separators and `..` never survive, a name that already
 * ends with `ext` keeps it exactly once, and an empty or junk stem falls
 * back to `image`.
 */
export function sanitizeBaseName(raw: string | undefined, ext: string): string {
  const cleaned = (raw ?? '')
    .replace(/[/\\]/g, '-')
    .replace(/\.\./g, '-')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this pattern IS the C0 control range.
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, 64);
  const stem = cleaned.toLowerCase().endsWith(ext.toLowerCase())
    ? cleaned.slice(0, -ext.length)
    : cleaned;
  return `${stem.length > 0 ? stem : 'image'}${ext}`;
}

/** The sha256 of the bytes, hex-encoded (the reference's `hash`). */
export function hashOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The unique-by-content stored name: `<sha256-12><sanitized name>`. The
 * same bytes always produce the same name (identical content shares one
 * file); different bytes get different names (no overwrite).
 */
export function uniqueStoredName(sanitizedName: string, hash: string): string {
  return `${hash.slice(0, 12)}${sanitizedName}`;
}

/**
 * Build the stored name for bytes saved under a chat's attachments folder:
 * sniff the type, sanitize the name, prefix the content hash. `undefined`
 * when the bytes are not one of the accepted image formats (the caller
 * falls back to an honest text note — the writer never writes junk).
 */
export function storedNameFor(
  bytes: Uint8Array,
  suggestedName: string | undefined,
): string | undefined {
  const ext = extensionFor(bytes);
  if (ext === '.bin') return undefined;
  return uniqueStoredName(sanitizeBaseName(suggestedName, ext), hashOf(bytes));
}
