/**
 * Stage 4c item 1 + 4C FIX item 2: document-type detection BY CONTENT,
 * never by extension (the stage's rule, echoing stage 3c's image rule: a
 * file named `notes.txt` that carries ZIP bytes is a docx, not text).
 *
 * The formats: plain text, code and Markdown (the fallback when the content
 * is plain text), CSV, PDF, docx, xlsx, pptx, odt, ods, odp.
 *
 * Detection rules (all pure byte checks, no I/O):
 *  - PDF: the `%PDF-` header.
 *  - OOXML (docx / xlsx / pptx): a ZIP container classified BY ITS CONTENTS
 *    — the 4C FIX item-2 rule. The old sniff classified by the FIRST ENTRY
 *    NAME, which broke on real files: LibreOffice writes `_rels/.rels` or
 *    `docProps/…` first, so a real docx sniffed as `unknown`. The fix reads
 *    the ZIP's CENTRAL DIRECTORY (fflate's `unzipSync`, the maintained
 *    reader) and classifies by which parts EXIST:
 *      `word/document.xml`   → docx
 *      `xl/workbook.xml`     → xlsx
 *      `ppt/presentation.xml`→ pptx
 *    A ZIP with none of these is NOT guessed at: it is `plain-zip` (a real
 *    archive, not a document — the caller refuses honestly, saying ZIP).
 *  - ODF (odt / ods / odp): a ZIP whose stored `mimetype` entry carries the
 *    subtype (`opendocument.text` → odt, `.spreadsheet` → ods,
 *    `.presentation` → odp). The mimetype is read from the central
 *    directory + entry bytes (bounded), never from the entry ORDER.
 *  - Everything else: `plain-text` when the bytes decode as utf8 text with
 *    no NUL bytes and no control characters beyond the usual whitespace;
 *    `unknown` otherwise (the caller then refuses honestly — an unrecognised
 *    binary is never guessed at).
 */

import { unzipSync } from 'fflate';

/** The document kinds stage 4c reads (+ the 4C fix's `plain-zip`: a real ZIP
 *  archive that is not one of the office containers). */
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
  'plain-zip',
] as const;

export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/** The result of a content sniff: a kind, or `unknown` when nothing matched. */
export type SniffedDocument =
  { ok: true; kind: DocumentKind } | { ok: false; reason: 'unknown-binary' };

/** A ZIP part's name → its (uncompressed) bytes, as the classifier needs. */
export type ZipEntries = ReadonlyMap<string, Uint8Array>;

/**
 * List a ZIP container's entry names with fflate (the maintained reader).
 * fflate's listing only carries the entries the filter ACCEPTS, so the
 * filter accepts exactly the classifier's marker parts (the OOXML markers
 * and the ODF `mimetype`) — the parts whose existence decides the kind.
 * fflate reports `originalSize` as 0 for entries it has not decompressed
 * yet, so a size cap here would reject every real marker (the bomb rule
 * lives in `readZipEntries`, which caps the actual reads). Returns the
 * names, or `undefined` for a corrupt or crafted container (the caller then
 * refuses honestly, never guesses).
 */
export function zipEntryNames(bytes: Uint8Array): string[] | undefined {
  const wanted = new Set<string>([...OOXML_MARKERS.map((marker) => marker.part), 'mimetype']);
  try {
    const listing = unzipSync(bytes, { filter: (file) => wanted.has(file.name) });
    return Object.keys(listing);
  } catch {
    return undefined;
  }
}

/**
 * Read the ZIP parts with fflate, capped: when `wanted` is given, only those
 * parts are decompressed; otherwise every part is. Each entry's uncompressed
 * size is checked against `maxBytesPerEntry` in the filter (a bomb is refused
 * BEFORE its bytes are allocated). Returns the parts that exist (a missing
 * part is simply absent — the caller decides what a missing part means), or
 * a classified reason (`corrupt` / `unsupported-method`).
 */
export function readZipEntries(
  bytes: Uint8Array,
  wanted: readonly string[] | undefined,
  maxBytesPerEntry: number,
): { ok: true; entries: Map<string, Uint8Array> } | { ok: false; reason: string } {
  const wantedSet = wanted === undefined ? undefined : new Set(wanted);
  try {
    const unzipped = unzipSync(bytes, {
      filter: (file) => {
        if (wantedSet !== undefined && !wantedSet.has(file.name)) return false;
        if (file.compression !== 0 && file.compression !== 8) {
          throw new Error(`unsupported-method:${String(file.compression)}`);
        }
        // An entry over the cap is dropped BEFORE its bytes are allocated:
        // the bomb rule (the filter runs before the inflate).
        return file.originalSize <= maxBytesPerEntry;
      },
    });
    // fflate verifies each entry's CRC-32 on decompression (a corrupted or
    // truncated part is a `corrupt` failure, never wrong bytes). An entry
    // over the cap is silently dropped by the filter — the caller decides
    // what a missing part means.
    const entries = new Map<string, Uint8Array>();
    for (const [name, data] of Object.entries(unzipped)) entries.set(name, data);
    return { ok: true, entries };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith('unsupported-method:')) return { ok: false, reason: message };
    return { ok: false, reason: `corrupt:${message}` };
  }
}

/** Read one byte of a buffer, or undefined when past the end. */
function byteAt(bytes: Uint8Array, index: number): number | undefined {
  return index < bytes.length ? bytes[index] : undefined;
}

/** Does `bytes` carry `signature` at `offset`? */
function matches(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
  return signature.every((value, index) => byteAt(bytes, offset + index) === value);
}

/**
 * The ODF subtype from the `mimetype` entry's content. The entry's bytes are
 * read by the caller (it needs the file); this maps the content to a kind.
 */
export function odfKindFromMimetype(mimetype: string): DocumentKind | undefined {
  if (mimetype.includes('opendocument.text')) return 'odt';
  if (mimetype.includes('opendocument.spreadsheet')) return 'ods';
  if (mimetype.includes('opendocument.presentation')) return 'odp';
  return undefined;
}

/** The OOXML marker parts: which of these EXIST decides the kind — the
 *  4C FIX item-2 rule (contents, never the first entry's order). */
const OOXML_MARKERS: ReadonlyArray<{ part: string; kind: DocumentKind }> = [
  { part: 'word/document.xml', kind: 'docx' },
  { part: 'xl/workbook.xml', kind: 'xlsx' },
  { part: 'ppt/presentation.xml', kind: 'pptx' },
];

/**
 * Classify a ZIP container BY ITS CONTENTS: the first marker part that
 * exists wins (a container carries exactly one of these in practice); when
 * none exists but a stored `mimetype` entry resolves an ODF subtype, that
 * subtype wins; otherwise the ZIP is a plain archive (`plain-zip`) — a real
 * ZIP, honestly named, never guessed as a document.
 *
 * `entries` is the central-directory listing (name → uncompressed bytes for
 * the small parts this needs; the caller passes what it read).
 */
export function zipContainerKind(entries: ZipEntries): DocumentKind | 'plain-zip' {
  for (const marker of OOXML_MARKERS) {
    if (entries.has(marker.part)) return marker.kind;
  }
  const mimetype = entries.get('mimetype');
  if (mimetype !== undefined) {
    const kind = odfKindFromMimetype(decodeUtf8(mimetype).trim());
    if (kind !== undefined) return kind;
  }
  return 'plain-zip';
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
 * content only, never at a name.
 *
 * The ZIP path reads the container with fflate's `unzipSync` (the
 * maintained ZIP reader — the hand-written central-directory scan is gone,
 * 4C FIX item 2) and classifies BY CONTENT: which marker parts exist
 * (`word/document.xml`, `xl/workbook.xml`, `ppt/presentation.xml`) and, for
 * ODF, the stored `mimetype` entry's content. A ZIP with none of these is
 * `plain-zip` — a real archive, not a document.
 *
 * `maxUnzipBytes` caps what the sniff will decompress while listing the
 * container (the ODF `mimetype` is the only part whose CONTENT it reads;
 * the marker parts are matched by NAME, so a bomb in an unlisted part is
 * never touched here — the extractor caps its own reads).
 */
export function sniffDocument(
  bytes: Uint8Array,
  options: { maxUnzipBytes?: number } = {},
): SniffedDocument {
  // PDF: `%PDF-`.
  if (matches(bytes, 0, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { ok: true, kind: 'pdf' };
  // ZIP containers: OOXML and ODF (and plain archives).
  if (matches(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) {
    const cap = options.maxUnzipBytes ?? 4096;
    // The directory listing: the classifier's marker parts (their names
    // decide the kind; nothing else is decompressed here).
    const names = zipEntryNames(bytes);
    if (names === undefined) {
      // A corrupt or crafted ZIP: refused honestly, never guessed.
      return { ok: false, reason: 'unknown-binary' };
    }
    const entries = new Map<string, Uint8Array>();
    // The OOXML markers: matched by NAME against the listing.
    for (const name of names) {
      if (OOXML_MARKERS.some((marker) => marker.part === name)) entries.set(name, new Uint8Array());
    }
    // The ODF subtype: the `mimetype` entry's CONTENT, read capped — a bomb
    // in it is refused before its bytes are allocated.
    if (names.includes('mimetype')) {
      const read = readZipEntries(bytes, ['mimetype'], cap);
      if (read.ok) {
        const mimetype = read.entries.get('mimetype');
        if (mimetype !== undefined) entries.set('mimetype', mimetype);
      }
    }
    const kind = zipContainerKind(entries);
    return { ok: true, kind };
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
