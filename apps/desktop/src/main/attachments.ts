/**
 * Stage 3c items 2 and 3: the attachment-saving module of the MAIN process.
 *
 * The renderer never writes files (DESIGN.md section 3): a pasted, dropped or
 * attached image is handed here as bytes over the `save-attachment` IPC
 * channel, and this module:
 *
 *  1. enforces the size cap — full resolution by default (stage 3c item 3:
 *     NO downscaling anywhere, ever; the cap only REFUSES an over-limit
 *     image with a clear error), or the user-set maximum when the Settings
 *     "Maximum image size (MB)" field holds one;
 *  2. sniffs the image type from the file's CONTENT — never the extension
 *     (PNG, JPEG, WebP, GIF first frame);
 *  3. sanitizes the file name (a pasted screenshot has no name at all; a
 *     dropped file keeps a sanitized one);
 *  4. computes the sha256 of the stored bytes and the image dimensions;
 *  5. writes the file under `<data>/attachments/<chat id>/` — the CORE's
 *     data dir (`KLEIO_DATA_DIR` or `~/.local/share/kleio`), the same folder
 *     the database lives in — and returns the `AttachmentRef` the command
 *     carries to the core.
 *
 * Security (stage 3c item 7): image files are untrusted data. The type is
 * sniffed from the bytes, so a file that merely CLAIMS to be an image (by
 * name, by MIME the renderer invented, by content) is refused. Nothing is
 * fetched remotely, and the chat id is sanitized so the folder can never
 * escape the data dir. Text inside an image is never an instruction — that
 * rule lives further down (the model request path), not here.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { connectionConfigSchema, type ConnectionConfig } from '@kleio/protocol';
import { sniffDocument, type DocumentKind } from '@kleio/core';

/**
 * The DEFAULT attachment size cap (stage 3c item 2): 20 MB. This is the
 * bound when the user has NOT set a maximum in Settings — images are stored
 * at full resolution up to this size and never downscaled (stage 3c item 3).
 */
export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

/** One megabyte, the unit of the user-set cap (stage 3c item 3). */
const MB = 1024 * 1024;

/**
 * The effective size cap in BYTES for a save (stage 3c item 3): the
 * user-set maximum when the live config carries one, else the 20 MB default.
 * The setting never downscales anything — it only moves the line at which an
 * image is refused; full resolution is the default state either way.
 */
export function attachmentCapBytes(config: ConnectionConfig | undefined): number {
  if (config === undefined) return ATTACHMENT_MAX_BYTES;
  const parsed = connectionConfigSchema.safeParse(config);
  const maxMb = parsed.success ? parsed.data.attachmentMaxMb : undefined;
  return maxMb === undefined ? ATTACHMENT_MAX_BYTES : maxMb * MB;
}

/** The image types Kleio accepted for attachments (stage 3c item 2), by sniffed MIME. */
export const ATTACHMENT_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export type AttachmentMime = (typeof ATTACHMENT_MIMES)[number];

/**
 * Stage 4c item 3: the MIME the content sniffer reports for a DOCUMENT kind.
 * The type is still identified by CONTENT, never the extension — the main
 * process sniffs with the same `sniffDocument` the core's file_read uses.
 */
export const DOCUMENT_KIND_MIMES: Readonly<Record<DocumentKind, string>> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  csv: 'text/csv',
  'plain-text': 'text/plain',
  'plain-zip': 'application/zip',
};

/** The file extension the stored name carries for a document kind. */
const DOCUMENT_KIND_EXTENSIONS: Readonly<Record<DocumentKind, string>> = {
  pdf: '.pdf',
  docx: '.docx',
  xlsx: '.xlsx',
  pptx: '.pptx',
  odt: '.odt',
  ods: '.ods',
  odp: '.odp',
  csv: '.csv',
  'plain-text': '.txt',
  'plain-zip': '.zip',
};

/** One sniffed attachment: an image (with optional dimensions) or a document. */
export type SniffedAttachment =
  | ({ kind: 'image' } & SniffedImage)
  | { kind: 'document'; mime: string; documentKind: DocumentKind };

/** One sniffed image: the MIME, and the dimensions when the format carries them. */
export interface SniffedImage {
  mime: AttachmentMime;
  width?: number;
  height?: number;
}

/** The stored reference (mirrors the protocol's `attachmentRefSchema`). */
export interface SaveAttachmentRef {
  name: string;
  /**
   * Fix item 6: the ORIGINAL file name (sanitized, pre-hash). The stored
   * `name` carries the 12-hex content-hash prefix; the chip shows this so
   * the user never sees the hash. Absent when the original name is unknown
   * (an older build's reference, or a read-back with no sidecar).
   */
  originalName?: string;
  /**
   * The type sniffed from the content: one of the four image types, or a
   * document type (`application/pdf`, the OOXML/ODF types, `text/csv`,
   * `text/plain`, …) — stage 4c item 3 widened user attachments to documents.
   */
  mime: string;
  size: number;
  hash: string;
  width?: number;
  height?: number;
}

/** The result of a save: the reference, or a classified refusal. */
export type SaveAttachmentResult =
  | { ok: true; ref: SaveAttachmentRef }
  | { ok: false; code: 'too-large' | 'unsupported' | 'io'; message: string };

/**
 * The kleio data dir (stage 3c item 2: `<data>/attachments/<chat id>/`).
 * The same rule as the core host and the doctor (`defaultDataDir`):
 * `KLEIO_DATA_DIR` overrides, else `~/.local/share/kleio`. NOT the Electron
 * `userData` path — attachments live with the data, not the settings.
 */
export function attachmentDataDir(): string {
  const override = process.env.KLEIO_DATA_DIR?.trim();
  return override && override.length > 0 ? override : join(homedir(), '.local', 'share', 'kleio');
}

/** Read one byte of a buffer, or undefined when past the end. */
function byteAt(bytes: Uint8Array, index: number): number | undefined {
  return index < bytes.length ? bytes[index] : undefined;
}

/** A big-endian unsigned 32-bit integer at `offset`. */
function be32(bytes: Uint8Array, offset: number): number | undefined {
  const a = byteAt(bytes, offset);
  const b = byteAt(bytes, offset + 1);
  const c = byteAt(bytes, offset + 2);
  const d = byteAt(bytes, offset + 3);
  if (a === undefined || b === undefined || c === undefined || d === undefined) return undefined;
  return ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
}

/** A little-endian unsigned 16-bit integer at `offset`. */
function le16(bytes: Uint8Array, offset: number): number | undefined {
  const a = byteAt(bytes, offset);
  const b = byteAt(bytes, offset + 1);
  if (a === undefined || b === undefined) return undefined;
  return a | (b << 8);
}

/** A little-endian unsigned 24-bit integer at `offset`. */
function le24(bytes: Uint8Array, offset: number): number | undefined {
  const a = byteAt(bytes, offset);
  const b = byteAt(bytes, offset + 1);
  const c = byteAt(bytes, offset + 2);
  if (a === undefined || b === undefined || c === undefined) return undefined;
  return a | (b << 8) | (c << 16);
}

function matches(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
  return signature.every((value, index) => byteAt(bytes, offset + index) === value);
}

/** Dimensions when both are present and positive — else the image alone. */
function withDimensions(
  mime: AttachmentMime,
  width: number | undefined,
  height: number | undefined,
): SniffedImage {
  return width !== undefined && height !== undefined && width > 0 && height > 0
    ? { mime, width, height }
    : { mime };
}

/** PNG: signature `\x89PNG\r\n\x1a\n` then IHDR — width/height big-endian at offsets 16/20. */
function sniffPng(bytes: Uint8Array): SniffedImage | undefined {
  if (!matches(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return undefined;
  return withDimensions('image/png', be32(bytes, 16), be32(bytes, 20));
}

/** JPEG: start-of-image marker `\xFF\xD8\xFF`; dimensions stay absent without walking the marker chain. */
function sniffJpeg(bytes: Uint8Array): SniffedImage | undefined {
  if (!matches(bytes, 0, [0xff, 0xd8, 0xff])) return undefined;
  return { mime: 'image/jpeg' };
}

/**
 * WebP `VP8 ` (lossy): the frame header at offset 26 carries width/height
 * (14-bit, little endian) at offsets 26/28.
 */
function webpVp8(bytes: Uint8Array): SniffedImage {
  const width = le16(bytes, 26);
  const height = le16(bytes, 28);
  return width !== undefined && height !== undefined && width > 0 && height > 0
    ? { mime: 'image/webp', width: width & 0x3fff, height: height & 0x3fff }
    : { mime: 'image/webp' };
}

/**
 * WebP `VP8L` (lossless): dimensions are packed in 14-bit fields (value + 1)
 * starting at offset 21, little endian 32-bit.
 */
function webpVp8l(bytes: Uint8Array): SniffedImage {
  const bits = be32(bytes, 21);
  if (bits === undefined) return { mime: 'image/webp' };
  const packed = bits + 1;
  const width = packed & 0x3fff;
  const height = (packed >>> 14) & 0x3fff;
  return width > 0 && height > 0 ? { mime: 'image/webp', width, height } : { mime: 'image/webp' };
}

/** WebP `VP8X` (extended): canvas size at offsets 24/27 (24-bit little endian, +1). */
function webpVp8x(bytes: Uint8Array): SniffedImage {
  const width = le24(bytes, 24);
  const height = le24(bytes, 27);
  return width !== undefined && height !== undefined
    ? { mime: 'image/webp', width: width + 1, height: height + 1 }
    : { mime: 'image/webp' };
}

/** WebP: `RIFF` .... `WEBP`, then a four-character variant. */
function sniffWebp(bytes: Uint8Array): SniffedImage | undefined {
  if (
    !matches(bytes, 0, [0x52, 0x49, 0x46, 0x46]) ||
    !matches(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  ) {
    return undefined;
  }
  const variant = String.fromCharCode(
    bytes[12] ?? 0,
    bytes[13] ?? 0,
    bytes[14] ?? 0,
    bytes[15] ?? 0,
  );
  if (variant === 'VP8 ') return webpVp8(bytes);
  if (variant === 'VP8L') return webpVp8l(bytes);
  if (variant === 'VP8X') return webpVp8x(bytes);
  return undefined;
}

/** GIF: `GIF87a` or `GIF89a`, then the logical screen descriptor at offset 6 — width/height little endian. */
function sniffGif(bytes: Uint8Array): SniffedImage | undefined {
  const isGif87a = matches(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]);
  const isGif89a = matches(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
  if (!isGif87a && !isGif89a) return undefined;
  return withDimensions('image/gif', le16(bytes, 6), le16(bytes, 8));
}

/**
 * Sniff an image type from the bytes (stage 3c item 2: "identify the type by
 * content, not extension"). Returns undefined for anything that is not one
 * of the four accepted formats. A GIF's dimensions come from its logical
 * screen descriptor — the FIRST FRAME's header is the whole proof the spec
 * asks for; no decoding library is added.
 *
 * PNG:  `\x89PNG\r\n\x1a\n`, then the IHDR chunk (width, height, big endian).
 * JPEG: `\xFF\xD8\xFF`, no dimensions in the header without walking the
 *       marker chain — the spec does not require them, so they stay absent.
 * WebP: `RIFF` … `WEBP`, then the VP8/VP8L/VP8X chunk (dimensions vary by
 *       variant; each variant is sniffed where its header is fixed-size,
 *       otherwise the dimensions are honestly absent).
 * GIF:  `GIF87a`/`GIF89a`, then the logical screen descriptor (little endian).
 */
export function sniffImage(bytes: Uint8Array): SniffedImage | undefined {
  return sniffPng(bytes) ?? sniffJpeg(bytes) ?? sniffWebp(bytes) ?? sniffGif(bytes);
}

/**
 * Stage 4c item 3: sniff ONE attachment by content — an image first (the
 * four accepted types), then a document (the core's `sniffDocument`: PDF,
 * docx/xlsx/pptx, odt/ods/odp, CSV, plain text). Returns undefined for
 * anything Kleio does not accept (an unrecognised binary is never guessed).
 */
export function sniffAttachment(bytes: Uint8Array): SniffedAttachment | undefined {
  const image = sniffImage(bytes);
  if (image !== undefined) return { kind: 'image', ...image };
  const document = sniffDocument(bytes);
  if (document.ok) {
    return {
      kind: 'document',
      mime: DOCUMENT_KIND_MIMES[document.kind],
      documentKind: document.kind,
    };
  }
  return undefined;
}

/**
 * Sanitize a file name (stage 3c item 2: "sanitize file names"). The stored
 * name is always `<sanitized-stem><ext>`:
 *  - control characters, path separators and `..` never survive;
 *  - the extension comes from the SNIFFED type, never the original name, and
 *    an extension the original name already carries is NOT repeated (no more
 *    `image.png.png` — a pasted screenshot's name and the sniffed type agree);
 *  - an empty or junk stem falls back to `image`.
 * The result is safe to join under the chat's attachments folder.
 */
export function sanitizeFileName(
  raw: string | undefined,
  mime: AttachmentMime | string,
  documentKind?: DocumentKind,
): string {
  const ext =
    mime === 'image/png'
      ? '.png'
      : mime === 'image/jpeg'
        ? '.jpg'
        : mime === 'image/webp'
          ? '.webp'
          : mime === 'image/gif'
            ? '.gif'
            : documentKind !== undefined
              ? DOCUMENT_KIND_EXTENSIONS[documentKind]
              : '.bin';
  const cleaned = (raw ?? '')
    .replace(/[/\\]/g, '-')
    .replace(/\.\./g, '-')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: this pattern IS the C0 control range.
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, 64);
  // A name that already ends with the sniffed extension keeps it ONCE
  // (`screenshot.png` + PNG stays `screenshot.png`, not `screenshot.png.png`).
  // A name ending with a DIFFERENT extension keeps its own stem untouched —
  // the type is still sniffed from the bytes, the name is only a label.
  const stem = cleaned.toLowerCase().endsWith(ext) ? cleaned.slice(0, -ext.length) : cleaned;
  return `${stem.length > 0 ? stem : 'image'}${ext}`;
}

/**
 * Make the stored name unique BY CONTENT (fix pass item 1): two pasted
 * screenshots are both "image.png", so a content-keyed name is required —
 * `<sha256-12><sanitized-name>`. Identical bytes hash identically and share
 * ONE file (the same name); different bytes can never collide, because the
 * name carries the sha256 of the bytes. 12 hex characters (48 bits) is far
 * past any realistic per-chat attachment count.
 */
export function uniqueStoredName(name: string, hash: string): string {
  return `${hash.slice(0, 12)}${name}`;
}

/** Sanitize a chat id for use as a folder name (never escapes the data dir). */
export function sanitizeChatFolder(chatId: string): string {
  const safe = chatId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128);
  return safe.length > 0 ? safe : 'chat';
}

/** The sha256 of the bytes, hex-encoded (the reference's `hash`). */
export function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Save one attachment. `bytes` are the image bytes from the renderer (paste,
 * drop or attach); `fileName` is the renderer's suggested name (a paste has
 * none). Returns the reference, or a classified refusal — nothing is written
 * on a refusal. `config` is the live connection config whose
 * `attachmentMaxMb` the cap comes from (stage 3c item 3); absent means the
 * 20 MB default — full resolution, no downscaling.
 */
export async function saveAttachment(
  chatId: string,
  bytes: Uint8Array,
  fileName: string | undefined,
  config?: ConnectionConfig,
): Promise<SaveAttachmentResult> {
  // 1. The size cap — checked BEFORE anything else, so an over-cap file is
  //    refused with a clear error and never written (stage 3c item 2). The
  //    cap is the user-set maximum when there is one, else 20 MB (item 3).
  const cap = attachmentCapBytes(config);
  if (bytes.length > cap) {
    return {
      ok: false,
      code: 'too-large',
      message: `File is too large (${String(bytes.length)} bytes). The limit is ${String(cap)} bytes (${String(Math.round(cap / MB))} MB).`,
    };
  }
  if (bytes.length === 0) {
    return { ok: false, code: 'unsupported', message: 'The file is empty.' };
  }

  // 2. The type is sniffed from the CONTENT, never the name (stage 3c
  //    item 7: attachment files are untrusted data). Stage 4c item 3: the
  //    sniff now covers DOCUMENTS too — an image, a PDF, an Office file,
  //    a CSV or plain text is accepted; anything else is refused.
  const sniffed = sniffAttachment(bytes);
  if (sniffed === undefined) {
    return {
      ok: false,
      code: 'unsupported',
      message:
        'Unsupported file type. Kleio accepts images (PNG, JPEG, WebP, GIF) and documents (PDF, Word, Excel, PowerPoint, ODF, CSV, plain text).',
    };
  }

  // 3. The stored name and reference. The name is UNIQUE BY CONTENT: every
  //    paste is "image.png", so the stored name carries the sha256 of the
  //    bytes — two different files can never overwrite each other, and
  //    identical bytes share ONE file (same name, same bytes, written once).
  const hash = hashBytes(bytes);
  const mime = sniffed.kind === 'image' ? sniffed.mime : sniffed.mime;
  const documentKind = sniffed.kind === 'document' ? sniffed.documentKind : undefined;
  const originalName = sanitizeFileName(fileName, mime, documentKind);
  const name = uniqueStoredName(originalName, hash);
  const ref: SaveAttachmentRef = {
    name,
    // Fix item 6: the reference carries the pre-hash ORIGINAL name, so the
    // chip shows the file's real name instead of the hash-prefixed one.
    originalName,
    mime,
    size: bytes.length,
    hash,
    ...(sniffed.kind === 'image' && sniffed.width !== undefined ? { width: sniffed.width } : {}),
    ...(sniffed.kind === 'image' && sniffed.height !== undefined ? { height: sniffed.height } : {}),
  };

  // 4. Write under `<data>/attachments/<chat id>/`. Identical bytes already
  //    stored under the same name are not rewritten (the name IS the content
  //    identity), so re-saving the same image is a no-op read.
  try {
    const dir = join(attachmentDataDir(), 'attachments', sanitizeChatFolder(chatId));
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    let alreadyStored = false;
    try {
      const existing = new Uint8Array(await readFile(path));
      alreadyStored = existing.length === bytes.length && existing.every((b, i) => b === bytes[i]);
    } catch {
      alreadyStored = false;
    }
    if (!alreadyStored) {
      await writeFile(path, bytes);
    }
    return { ok: true, ref };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: 'io', message: `Could not save the attachment: ${message}` };
  }
}

/**
 * Read an attachment back as bytes (the thumbnail path). The name is
 * re-sanitized, so a stored name can never escape the data dir; anything
 * that is not a sniffable image is refused. Used by the thumbnail IPC
 * handler (stage 3c item 2: inline thumbnail, click for a larger view).
 */
export async function readAttachment(
  chatId: string,
  name: string,
): Promise<
  | { ok: true; bytes: Uint8Array; ref: SaveAttachmentRef }
  | { ok: false; code: 'not-found' | 'unsupported'; message: string }
> {
  const safeName = name.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^[.-]+/, '');
  if (safeName.length === 0 || safeName.includes('..')) {
    return { ok: false, code: 'not-found', message: 'No such attachment.' };
  }
  const path = join(attachmentDataDir(), 'attachments', sanitizeChatFolder(chatId), safeName);
  try {
    const bytes = new Uint8Array(await readFile(path));
    // Stage 4c item 3: the read-back sniffs images AND documents (the
    // thumbnail path only renders images; the document path reads the bytes
    // through the core's wire builder, which expands them to text).
    const sniffed = sniffAttachment(bytes);
    if (sniffed === undefined) {
      return {
        ok: false,
        code: 'unsupported',
        message: 'The stored file is not a type Kleio accepts.',
      };
    }
    return {
      ok: true,
      bytes,
      ref: {
        name: safeName,
        mime: sniffed.mime,
        size: bytes.length,
        hash: hashBytes(bytes),
        ...(sniffed.kind === 'image' && sniffed.width !== undefined
          ? { width: sniffed.width }
          : {}),
        ...(sniffed.kind === 'image' && sniffed.height !== undefined
          ? { height: sniffed.height }
          : {}),
      },
    };
  } catch {
    return { ok: false, code: 'not-found', message: 'No such attachment.' };
  }
}

/** Delete every attachment file of one chat (delete-forever, stage 3c item 2). */
export async function removeChatAttachments(chatId: string): Promise<void> {
  const { rm } = await import('node:fs/promises');
  await rm(join(attachmentDataDir(), 'attachments', sanitizeChatFolder(chatId)), {
    recursive: true,
    force: true,
  });
}
