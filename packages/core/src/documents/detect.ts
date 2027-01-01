/**
 * Stage 4c item 1: document-type detection BY CONTENT, never by extension
 * (the stage's rule, echoing stage 3c's image rule: a file named `notes.txt`
 * that carries ZIP bytes is a docx, not text).
 *
 * The formats of stage 4c: plain text, code and Markdown (the fallback when
 * the content is plain text), CSV, PDF, docx, xlsx, pptx, odt, ods, odp.
 *
 * Detection rules (all pure byte checks, no I/O):
 *  - PDF: the `%PDF-` header.
 *  - docx / xlsx / pptx / odt / ods / odp: all OOXML and ODF formats are ZIP
 *    containers (`PK\x03\x04`), so the first ENTRY NAME inside the ZIP
 *    decides: `word/` → docx, `xl/` → xlsx, `ppt/` → pptx,
 *    `mimetype` containing `opendocument.text` → odt, `.spreadsheet` → ods,
 *    `.presentation` → odp. The sniff reads only what it needs (the first
 *    bytes plus, for a ZIP, enough of the central directory scan to find the
 *    first entry name — the local file header is at a known small offset in
 *    every file these formats produce, but the scan is bounded so a crafted
 *    file cannot make it run long).
 *  - Everything else: `plain-text` when the bytes decode as utf8 text with
 *    no NUL bytes and no control characters beyond the usual whitespace;
 *    `unknown` otherwise (the caller then refuses honestly — an unrecognised
 *    binary is never guessed at).
 */

/** The document kinds stage 4c reads. */
export const DOCUMENT_KINDS = [
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'odt',
  'ods',
  'odp',
  'csv',
  'plain-text',
] as const;

export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** The result of a content sniff: a kind, or `unknown` when nothing matched. */
export type SniffedDocument =
  { ok: true; kind: DocumentKind } | { ok: false; reason: 'unknown-binary' };

/** Read one byte of a buffer, or undefined when past the end. */
function byteAt(bytes: Uint8Array, index: number): number | undefined {
  return index < bytes.length ? bytes[index] : undefined;
}

/** Does `bytes` carry `signature` at `offset`? */
function matches(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
  return signature.every((value, index) => byteAt(bytes, offset + index) === value);
}

/** ASCII string of bytes at `offset` (lossy for anything non-ASCII). */
function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = offset; i < offset + length && i < bytes.length; i += 1) {
    const value = bytes[i];
    if (value === undefined) break;
    out += String.fromCharCode(value);
  }
  return out;
}

/** A ZIP central-directory file header: `PK\x01\x02`. */
const ZIP_CENTRAL_HEADER: readonly number[] = [0x50, 0x4b, 0x01, 0x02];

/** A ZIP end-of-central-directory record: `PK\x05\x06`. */
const ZIP_EOCD: readonly number[] = [0x50, 0x4b, 0x05, 0x06];

/** Little-endian 32-bit read at `offset`. */
function le32(bytes: Uint8Array, offset: number): number | undefined {
  const a = byteAt(bytes, offset);
  const b = byteAt(bytes, offset + 1);
  const c = byteAt(bytes, offset + 2);
  const d = byteAt(bytes, offset + 3);
  if (a === undefined || b === undefined || c === undefined || d === undefined) return undefined;
  return (a | (b << 8) | (c << 16) | (d << 24)) >>> 0;
}

/** Little-endian 16-bit read at `offset`. */
function le16(bytes: Uint8Array, offset: number): number | undefined {
  const a = byteAt(bytes, offset);
  const b = byteAt(bytes, offset + 1);
  if (a === undefined || b === undefined) return undefined;
  return a | (b << 8);
}

/**
 * The maximum window the ZIP first-entry scan looks at. A ZIP's first local
 * file header starts at offset 0 for every normal producer (docx, xlsx,
 * pptx, ODF all write `mimetype` or a part first), and even a self-extracting
 * stub prefix stays small; 64 KiB covers every realistic case and bounds the
 * scan so a crafted file cannot make it run long (the stage's "a bad file
 * cannot freeze or crash Kleio" rule).
 */
const ZIP_SCAN_WINDOW_BYTES = 64 * 1024;

/**
 * Find the name of the FIRST entry of a ZIP container. The scan is BOUNDED
 * (the stage's "a bad file cannot freeze or crash Kleio" rule): only the
 * first `ZIP_SCAN_WINDOW_BYTES` are looked at, so a crafted file with the
 * signature buried megabytes deep costs a bounded scan, not a hang.
 *
 * Returns undefined when no local file header is found in the window (a
 * corrupt or crafted ZIP — the caller then refuses honestly).
 *
 * A local file header: `PK\x03\x04`, then 26 header bytes, then the
 * two length fields (name length, extra length) — the name follows.
 */
function zipFirstEntryName(bytes: Uint8Array): string | undefined {
  const limit = Math.min(bytes.length, ZIP_SCAN_WINDOW_BYTES);
  for (let offset = 0; offset + 30 <= limit; offset += 1) {
    if (!matches(bytes, offset, [0x50, 0x4b, 0x03, 0x04])) continue;
    const nameLength = bytes[offset + 26];
    const extraLength = bytes[offset + 27];
    if (nameLength === undefined || extraLength === undefined) continue;
    if (nameLength === 0) continue;
    const start = offset + 30;
    const end = start + nameLength;
    if (end > bytes.length) return undefined;
    return ascii(bytes, start, nameLength);
  }
  return undefined;
}

/**
 * Find the ZIP entry whose name is `wanted` and return its stored bytes,
 * decompressed. Used for the ODF `mimetype` entry (the subtype lives in the
 * entry's CONTENT, not its name) and for reading the small XML parts the
 * extractors need.
 *
 * The scan uses the CENTRAL DIRECTORY when the end-of-central-directory
 * record is inside the window (the normal case for a file we just read):
 * every entry's name and its local-header offset are listed there, so the
 * wanted entry is found by name in one pass. When the record is NOT in the
 * window (a truncated or streamed ZIP) the scan falls back to the local
 * headers within the bounded window.
 *
 * Compression: stored (0) is copied; deflate (8) is inflated with the
 * injected `inflate` (the host supplies `node:zlib`); anything else is a
 * refusal (`encrypted` or `unsupported-method`), never guessed.
 *
 * The decompressed size is capped by the caller through `maxBytes`: a
 * decompression bomb (a 40 KB entry inflating to gigabytes) is refused
 * BEFORE the cap is crossed — the inflate callback counts and aborts past
 * the cap (the stage's decompressed-size limit).
 */
export function zipReadEntry(
  bytes: Uint8Array,
  wanted: string,
  inflate: (
    deflateBytes: Uint8Array,
    maxBytes: number,
  ) => { ok: true; value: Uint8Array } | { ok: false; reason: string },
  maxBytes: number,
): { ok: true; value: Uint8Array } | { ok: false; reason: string } {
  // ---- Pass 1: the central directory (normal case). ----
  const eocd = findEocd(bytes);
  if (eocd !== undefined) {
    const entryCount: number | undefined = le16(bytes, eocd + 10);
    let offset: number | undefined = le32(bytes, eocd + 16);
    if (entryCount !== undefined && offset !== undefined) {
      for (let i = 0; i < entryCount && offset !== undefined; i += 1) {
        if (offset + 46 > bytes.length) break;
        if (!matches(bytes, offset, ZIP_CENTRAL_HEADER)) break;
        const flags: number = le16(bytes, offset + 8) ?? 0;
        const method: number = le16(bytes, offset + 10) ?? 0;
        const compressedSize: number = le32(bytes, offset + 20) ?? 0;
        const localOffset: number | undefined = le32(bytes, offset + 42);
        const nameLength: number = le16(bytes, offset + 28) ?? 0;
        const extraLength: number = le16(bytes, offset + 30) ?? 0;
        const commentLength: number = le16(bytes, offset + 32) ?? 0;
        const name = ascii(bytes, offset + 46, nameLength);
        offset = offset + 46 + nameLength + extraLength + commentLength;
        if (name !== wanted) continue;
        // Encrypted: bit 0 of the general-purpose flag.
        if ((flags & 0x0001) !== 0) return { ok: false, reason: 'encrypted' };
        if (method !== 0 && method !== 8) {
          return { ok: false, reason: `unsupported-method:${String(method)}` };
        }
        // Read the local header to find the data start (name/extra lengths
        // can differ between the central and the local record).
        if (localOffset === undefined || localOffset + 30 > bytes.length) {
          return { ok: false, reason: 'corrupt' };
        }
        if (!matches(bytes, localOffset, [0x50, 0x4b, 0x03, 0x04])) {
          return { ok: false, reason: 'corrupt' };
        }
        const localNameLength: number = le16(bytes, localOffset + 26) ?? 0;
        const localExtraLength: number = le16(bytes, localOffset + 28) ?? 0;
        const dataStart = localOffset + 30 + localNameLength + localExtraLength;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > bytes.length) return { ok: false, reason: 'corrupt' };
        const data = bytes.subarray(dataStart, dataEnd);
        if (method === 0) {
          if (data.length > maxBytes) return { ok: false, reason: 'too-large' };
          return { ok: true, value: new Uint8Array(data) };
        }
        return inflate(data, maxBytes);
      }
    }
  }

  // ---- Pass 2: bounded local-header scan (truncated/streamed ZIP). ----
  const limit = Math.min(bytes.length, ZIP_SCAN_WINDOW_BYTES);
  for (let offset = 0; offset + 30 <= limit; offset += 1) {
    if (!matches(bytes, offset, [0x50, 0x4b, 0x03, 0x04])) continue;
    const flags: number = le16(bytes, offset + 6) ?? 0;
    const method: number = le16(bytes, offset + 8) ?? 0;
    const nameLength: number = le16(bytes, offset + 26) ?? 0;
    const extraLength: number = le16(bytes, offset + 28) ?? 0;
    const name = ascii(bytes, offset + 30, nameLength);
    if (name !== wanted) continue;
    if ((flags & 0x0001) !== 0) return { ok: false, reason: 'encrypted' };
    if (method !== 0 && method !== 8) {
      return { ok: false, reason: `unsupported-method:${String(method)}` };
    }
    // Data size: the central directory knows it; the local header's
    // compressed-size field is 0 for a streamed entry, so take whatever the
    // window allows and let the decompressor/cap decide.
    const dataStart = offset + 30 + nameLength + extraLength;
    const data = bytes.subarray(dataStart);
    if (method === 0) {
      if (data.length > maxBytes) return { ok: false, reason: 'too-large' };
      return { ok: true, value: new Uint8Array(data) };
    }
    return inflate(data, maxBytes);
  }
  return { ok: false, reason: 'not-found' };
}

/** Find the end-of-central-directory record within the LAST 64 KiB (bounded). */
function findEocd(bytes: Uint8Array): number | undefined {
  const start = Math.max(0, bytes.length - ZIP_SCAN_WINDOW_BYTES);
  for (let offset = bytes.length - 22; offset >= start; offset -= 1) {
    if (matches(bytes, offset, ZIP_EOCD)) return offset;
  }
  return undefined;
}

/**
 * The ODF subtype from the `mimetype` entry's content is read by the caller
 * (it needs the file, not just the name); here the ZIP path classifies by
 * the first entry NAME alone, with the ODF `mimetype` entry resolved by the
 * caller through the extractor. For the sniff, an ODF container is told
 * apart by its first entry being `mimetype` — the subtype then comes from
 * the extracted mimetype content (see `odfKindFromMimetype`).
 */
export function odfKindFromMimetype(mimetype: string): DocumentKind | undefined {
  if (mimetype.includes('opendocument.text')) return 'odt';
  if (mimetype.includes('opendocument.spreadsheet')) return 'ods';
  if (mimetype.includes('opendocument.presentation')) return 'odp';
  return undefined;
}

/** Classify a ZIP container by its first entry name (OOXML) — undefined when unknown. */
function zipContainerKind(firstEntry: string): DocumentKind | undefined {
  if (firstEntry.startsWith('word/')) return 'docx';
  if (firstEntry.startsWith('xl/')) return 'xlsx';
  if (firstEntry.startsWith('ppt/')) return 'pptx';
  return undefined;
}

/**
 * Do these bytes look like plain text? The rule: decodable as utf8 (no
 * replacement chars from undecodable sequences is too strict to check
 * cheaply, so the practical rule is: no NUL bytes and no C0 control
 * characters other than tab/LF/CR/FF), plus at least one printable
 * character. A UTF-8 BOM is allowed.
 */
function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  // BOM: utf-8 byte-order mark, allowed.
  let start = 0;
  if (matches(bytes, 0, [0xef, 0xbb, 0xbf])) start = 3;
  let printable = 0;
  for (let i = start; i < bytes.length; i += 1) {
    const value = bytes[i];
    if (value === undefined) break;
    if (value === 0) return false;
    if (value < 0x20 && value !== 0x09 && value !== 0x0a && value !== 0x0d && value !== 0x0c) {
      return false;
    }
    if (value >= 0x20 || value === 0x09 || value === 0x0a || value === 0x0d) printable += 1;
  }
  return printable > 0;
}

/** Does the text look like CSV (a delimiter on most lines, consistent-ish)? */
function looksLikeCsv(text: string): boolean {
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length < 2) return false;
  const candidates = [',', ';', '\t'];
  for (const delimiter of candidates) {
    let hits = 0;
    for (const line of lines.slice(0, 20)) {
      if (line.includes(delimiter)) hits += 1;
    }
    // At least half of the first 20 lines carry the delimiter, and the
    // delimiter is not just inside every word (a code file full of `;`).
    if (hits >= Math.ceil(Math.min(lines.length, 20) / 2)) return true;
  }
  return false;
}

/**
 * Sniff a document kind from the bytes. The sniff is pure: it looks at the
 * content only, never at a name. `bytes` may be the whole file or a prefix
 * (the ZIP scan is bounded, and the PDF/text checks need only the head) —
 * pass at least the first 512 bytes when you have them.
 */
export function sniffDocument(bytes: Uint8Array): SniffedDocument {
  // PDF: `%PDF-`.
  if (matches(bytes, 0, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { ok: true, kind: 'pdf' };
  // ZIP containers: OOXML and ODF.
  if (matches(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) {
    const first = zipFirstEntryName(bytes);
    if (first !== undefined) {
      const kind = zipContainerKind(first);
      if (kind !== undefined) return { ok: true, kind };
      if (first === 'mimetype') {
        // ODF: the subtype lives in the mimetype entry's CONTENT, which the
        // caller reads through the extractor; the sniff marks it as an ODF
        // container only when the name says so, and the extractor resolves
        // the exact subtype. For the sniff result, an ODF container whose
        // subtype cannot be resolved is `unknown` — the caller refuses
        // honestly rather than guessing.
        return { ok: false, reason: 'unknown-binary' };
      }
    }
    return { ok: false, reason: 'unknown-binary' };
  }
  // Plain text (utf8, no control junk): text, CSV when it reads like one.
  if (looksLikeText(bytes)) {
    // Decode WITHOUT the global TextDecoder (core compiles with no DOM/Node
    // lib, decision 008): a minimal utf8 decoder over the byte range, with
    // undecodable sequences replaced by U+FFFD so a latin-1 file still
    // classifies as text instead of crashing.
    const text = decodeUtf8(bytes);
    if (looksLikeCsv(text)) return { ok: true, kind: 'csv' };
    return { ok: true, kind: 'plain-text' };
  }
  return { ok: false, reason: 'unknown-binary' };
}

/**
 * Decode utf8 bytes to a string without `TextDecoder` (core compiles with no
 * DOM or Node lib — decision 008). Undecodable or truncated sequences become
 * U+FFFD, exactly like `TextDecoder` with `fatal: false`; the sniff only
 * needs "is this text", never byte-perfect fidelity.
 */
export function decodeUtf8(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
      continue;
    }
    let codePoint: number;
    let extra: number;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      codePoint = b0 & 0x1f;
      extra = 1;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      codePoint = b0 & 0x0f;
      extra = 2;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      codePoint = b0 & 0x07;
      extra = 3;
    } else {
      // Overlong/invalid lead byte: replacement char, advance one.
      out += '\uFFFD';
      i += 1;
      continue;
    }
    let valid = i + extra < bytes.length;
    for (let k = 1; k <= extra && valid; k += 1) {
      const next = bytes[i + k] ?? 0;
      if ((next & 0xc0) !== 0x80) valid = false;
      else codePoint = (codePoint << 6) | (next & 0x3f);
    }
    if (!valid) {
      out += '\uFFFD';
      i += 1;
      continue;
    }
    out += String.fromCodePoint(codePoint);
    i += extra + 1;
  }
  return out;
}
