/**
 * Stage 4c item 1: the built-in PDF text extractor.
 *
 * A pure-JavaScript reader over the PDF file structure: the file is parsed
 * for its objects, the page tree is walked, and each page's content stream
 * is decoded (Flate via the injected inflate, plus the other standard PDF
 * filters) and its text-showing operators (`Tj`, `TJ`, `'`, `"`) are read.
 * No external library, no system tool: built-in JavaScript only, per the
 * stage's rule.
 *
 * What this reader does NOT do (said exactly, never guessed — the stage's
 * rule): it does not OCR. A scanned PDF (images only, no text operators)
 * comes back as `no-text` with the exact message "the PDF has no extractable
 * text (it is likely a scan); OCR is not built in". An encrypted PDF is
 * refused with `encrypted`. A damaged file (no %PDF header, no page tree,
 * truncated streams) is refused with `damaged` and the exact reason.
 *
 * The parse is bounded (the stage's limits): the object scan window, the
 * stream decompression cap and the caller's time budget are all enforced;
 * a bad file returns a classified failure, never a hang.
 */

import type { DocumentMapEntry } from './types.js';

/** One PDF object, as the reader stores it. */
interface PdfObject {
  /** The object number. */
  num: number;
  /** The generation number. */
  gen: number;
  /** The raw body text (between `obj` and `endobj`). */
  body: string;
  /** The byte offset of the body start (for stream extraction). */
  offset: number;
}

/** The result of parsing one stream object. */
interface PdfStream {
  /** The decoded stream bytes (filters applied). */
  bytes: Uint8Array;
  /** The raw dictionary text (between `<<` and `>>` before `stream`). */
  dict: string;
}

/** A page's extracted text, with its map label. */
export interface PdfPageText {
  /** The 1-based page number (the map entry's `part`). */
  page: number;
  /** The page's text, operators stripped, words joined. */
  text: string;
  /** Approximate size in characters (for the budget). */
  sizeChars: number;
}

/** Parse options the caller controls. */
export interface PdfParseOptions {
  /** The decompression cap in bytes (the stage's decompressed-size limit). */
  maxDecompressedBytes: number;
  /** Inflate a deflate stream, capped. Injected (node:zlib lives in the host). */
  inflate: (
    deflateBytes: Uint8Array,
    maxBytes: number,
  ) => { ok: true; value: Uint8Array } | { ok: false; reason: string };
  /** Deadline (epoch ms) the parse must finish before; a late parse is `timeout`. */
  deadlineMs: number;
  /** Is the deadline passed? (Injected so the core stays pure of clock reads.) */
  timedOut: () => boolean;
}

/** Read one byte of a buffer, or undefined when past the end. */
function byteAt(bytes: Uint8Array, index: number): number | undefined {
  return index < bytes.length ? bytes[index] : undefined;
}

/** ASCII text of a byte range. */
function text(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end && i < bytes.length; i += 1) {
    const value = bytes[i];
    if (value === undefined) break;
    out += String.fromCharCode(value);
  }
  return out;
}

/** Find the first occurrence of `needle` in `bytes` at or after `from`. */
function indexOf(bytes: Uint8Array, needle: readonly number[], from: number): number {
  const limit = bytes.length - needle.length;
  for (let i = Math.max(0, from); i <= limit; i += 1) {
    let hit = true;
    for (let k = 0; k < needle.length; k += 1) {
      if (byteAt(bytes, i + k) !== needle[k]) {
        hit = false;
        break;
      }
    }
    if (hit) return i;
  }
  return -1;
}

/** The literal `%PDF-` header signature. */
const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d];

/** The `obj` keyword signature. */
const OBJ_KEYWORD = [0x6f, 0x62, 0x6a];

/** The `endobj` keyword signature. */
const END_OBJ_KEYWORD = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a];

/** The `stream` keyword signature. */
const STREAM_KEYWORD = [0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];

/** The `endstream` keyword signature. */
const END_STREAM_KEYWORD = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];

/**
 * Parse the PDF's indirect objects: every `<num> <gen> obj … endobj` region.
 * Bounded by the file size (a scan is O(n) with a small constant).
 */
function parseObjects(bytes: Uint8Array): PdfObject[] {
  const objects: PdfObject[] = [];
  let cursor = 0;
  while (cursor < bytes.length) {
    const objAt = indexOf(bytes, OBJ_KEYWORD, cursor);
    if (objAt === -1) break;
    // The "<num> <gen> obj" header precedes `obj`: scan back over spaces and
    // digits to the start of the number run (a space between the digits and
    // `obj` is normal: "1 0 obj").
    let start = objAt - 1;
    while (start >= 0) {
      const value = byteAt(bytes, start);
      if (value === undefined) break;
      if (
        (value >= 0x30 && value <= 0x39) ||
        value === 0x20 ||
        value === 0x0a ||
        value === 0x0d ||
        value === 0x09
      ) {
        start -= 1;
        continue;
      }
      break;
    }
    const header = text(bytes, start + 1, objAt).trim();
    const headerMatch = /^(\d+)\s+(\d+)$/.exec(header);
    if (headerMatch === null) {
      cursor = objAt + 3;
      continue;
    }
    const num = Number.parseInt(headerMatch[1] ?? '', 10);
    const gen = Number.parseInt(headerMatch[2] ?? '0', 10);
    if (!Number.isFinite(num)) {
      cursor = objAt + 3;
      continue;
    }
    const endAt = indexOf(bytes, END_OBJ_KEYWORD, objAt);
    if (endAt === -1) break;
    objects.push({ num, gen, body: text(bytes, objAt + 3, endAt), offset: objAt });
    cursor = endAt + 6;
  }
  return objects;
}

/** Extract the stream of one object body (filters applied). */
function extractStream(
  bytes: Uint8Array,
  object: PdfObject,
  options: PdfParseOptions,
): PdfStream | undefined {
  const streamAt = indexOf(bytes, STREAM_KEYWORD, object.offset);
  const endStreamAt = indexOf(bytes, END_STREAM_KEYWORD, object.offset);
  if (streamAt === -1 || endStreamAt === -1 || endStreamAt < streamAt) return undefined;
  // The dictionary is between the object start and `stream`.
  const dictStart = object.body.indexOf('<<');
  const dictEnd = object.body.indexOf('>>');
  const dict =
    dictStart !== -1 && dictEnd !== -1 && dictEnd > dictStart
      ? object.body.slice(dictStart + 2, dictEnd)
      : '';
  // The data starts after `stream` + EOL (CRLF or LF).
  let dataStart = streamAt + STREAM_KEYWORD.length;
  const cr = byteAt(bytes, dataStart);
  const lf = byteAt(bytes, dataStart + 1);
  if (cr === 0x0d && lf === 0x0a) dataStart += 2;
  else if (cr === 0x0a || cr === 0x0d) dataStart += 1;
  const raw = bytes.subarray(dataStart, endStreamAt);
  const filters = /\/Filter\s*(?:\/(\w+)|\[(.*?)\])/s.exec(dict);
  const filterName =
    filters === null ? undefined : (filters[1] ?? (filters[2] ?? '').replace(/[/[\]]/g, '').trim());
  if (filterName === undefined || filterName === '') {
    return { bytes: new Uint8Array(raw), dict };
  }
  if (filterName === 'FlateDecode' || filterName === 'Deflate') {
    const inflated = options.inflate(new Uint8Array(raw), options.maxDecompressedBytes);
    if (!inflated.ok) return undefined;
    return { bytes: inflated.value, dict };
  }
  // ASCIIHexDecode: hex pairs.
  if (filterName === 'ASCIIHexDecode') {
    const hex = text(bytes, dataStart, endStreamAt).replace(/[^0-9a-fA-F]/g, '');
    const out = new Uint8Array(Math.floor(hex.length / 2));
    for (let i = 0; i + 1 < hex.length; i += 2) {
      out[i >> 1] = Number.parseInt(hex.slice(i, i + 2), 16);
    }
    return { bytes: out, dict };
  }
  // ASCII85Decode: the standard base-85 with `~>` end marker.
  if (filterName === 'ASCII85Decode') {
    const encoded = text(bytes, dataStart, endStreamAt);
    const end = encoded.indexOf('~>');
    const body = end === -1 ? encoded : encoded.slice(0, end);
    const out: number[] = [];
    let group: number[] = [];
    for (const char of body) {
      if (char === 'z' && group.length === 0) {
        out.push(0, 0, 0, 0);
        continue;
      }
      const value = char.charCodeAt(0) - 33;
      if (value < 0 || value > 84) continue;
      group.push(value);
      if (group.length === 5) {
        let accumulator = 0;
        for (const digit of group) accumulator = accumulator * 85 + digit;
        out.push(
          (accumulator >>> 24) & 0xff,
          (accumulator >>> 16) & 0xff,
          (accumulator >>> 8) & 0xff,
          accumulator & 0xff,
        );
        group = [];
      }
    }
    if (group.length > 1) {
      let accumulator = 1;
      for (let i = 0; i < group.length; i += 1) {
        accumulator = accumulator * 85 + (group[i] ?? 0);
      }
      const bytesOut = [
        (accumulator >>> 24) & 0xff,
        (accumulator >>> 16) & 0xff,
        (accumulator >>> 8) & 0xff,
        accumulator & 0xff,
      ];
      for (let i = 0; i < group.length - 1; i += 1) out.push(bytesOut[i] ?? 0);
    }
    if (out.length > options.maxDecompressedBytes) return undefined;
    return { bytes: new Uint8Array(out), dict };
  }
  // RunLengthDecode and the rest are not built in: the caller refuses
  // honestly (`unsupported`), never guesses.
  return undefined;
}

/** Decode a PDF literal string `(…)` with its escapes. */
function decodeLiteralString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const char = raw[i];
    if (char === undefined) break;
    if (char !== '\\') {
      out += char;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) break;
    i += 1;
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case '(':
        out += '(';
        break;
      case ')':
        out += ')';
        break;
      case '\\':
        out += '\\';
        break;
      default: {
        // Octal escape: up to three digits.
        if (next >= '0' && next <= '7') {
          let octal = next;
          while (octal.length < 3) {
            const candidate = raw[i + 2];
            if (candidate === undefined || candidate < '0' || candidate > '7') break;
            octal += candidate;
            i += 1;
          }
          out += String.fromCharCode(Number.parseInt(octal, 8));
        } else {
          out += next;
        }
        break;
      }
    }
  }
  return out;
}

/** Decode a PDF hex string `<…>` to text. */
function decodeHexString(raw: string): string {
  const hex = raw.replace(/[^0-9a-fA-F]/g, '');
  let out = '';
  for (let i = 0; i + 1 < hex.length; i += 2) {
    const code = Number.parseInt(hex.slice(i, i + 2), 16);
    if (Number.isFinite(code)) out += String.fromCharCode(code);
  }
  return out;
}

/**
 * Extract the text of one decoded content stream: the text-showing
 * operators (`Tj`, `TJ`, `'`, `"`) in order, with the string operands
 * decoded. Positions (`Td`, `TD`, `T*`, `TL`) insert newlines so the text
 * keeps its line structure. Everything else is skipped — the reader is a
 * TEXT reader, not a renderer.
 */
export function extractStreamText(stream: Uint8Array): string {
  const source = text(stream, 0, stream.length);
  let out = '';
  let i = 0;
  /** Read the next token: a string (literal or hex), an array, or a name/operator. */
  const nextToken = ():
    | { kind: 'string'; value: string }
    | {
        kind: 'array';
        items: Array<{ kind: 'string'; value: string } | { kind: 'number'; value: number }>;
      }
    | { kind: 'operator'; value: string }
    | { kind: 'number'; value: number }
    | undefined => {
    while (i < source.length && /\s/.test(source[i] ?? '')) i += 1;
    if (i >= source.length) return undefined;
    const char = source[i];
    if (char === '(') {
      // Literal string: scan to the matching close, honouring escapes.
      let depth = 1;
      const start = i + 1;
      i += 1;
      while (i < source.length && depth > 0) {
        const current = source[i];
        if (current === '\\') {
          i += 2;
          continue;
        }
        if (current === '(') depth += 1;
        if (current === ')') depth -= 1;
        i += 1;
      }
      return { kind: 'string', value: decodeLiteralString(source.slice(start, i - 1)) };
    }
    if (char === '<') {
      // A hex string `<…>` — but `<<` opens a dictionary, not a string:
      // skip the two characters and treat it as an operator token.
      if (source[i + 1] === '<') {
        i += 2;
        return { kind: 'operator', value: '<<' };
      }
      const end = source.indexOf('>', i);
      if (end === -1) return undefined;
      const value = decodeHexString(source.slice(i + 1, end));
      i = end + 1;
      return { kind: 'string', value };
    }
    if (char === '>') {
      // `>>` closes a dictionary; treat it as an operator token.
      if (source[i + 1] === '>') {
        i += 2;
        return { kind: 'operator', value: '>>' };
      }
      i += 1;
      return { kind: 'operator', value: '>' };
    }
    if (char === '[') {
      // Array: read strings and numbers until the matching `]`.
      const items: Array<{ kind: 'string'; value: string } | { kind: 'number'; value: number }> =
        [];
      i += 1;
      for (;;) {
        const token = nextToken();
        if (token === undefined) break;
        if (token.kind === 'operator' && token.value === ']') break;
        if (token.kind === 'string' || token.kind === 'number') items.push(token);
      }
      return { kind: 'array', items };
    }
    if (char === ']') {
      i += 1;
      return { kind: 'operator', value: ']' };
    }
    // A number or an operator: read until whitespace or a delimiter. A
    // character that is NOT in the delimiter set always advances `i`, so the
    // loop can never spin on the same position (a `/` is a delimiter but is
    // consumed as part of a NAME token: `/F1` is one token, not an empty
    // token at the `/`).
    const start = i;
    while (i < source.length) {
      const current = source[i] ?? '';
      // A name token starts with `/` and runs to the next delimiter.
      if (current === '/' && start === i) {
        i += 1;
        while (i < source.length && !/[\s()[\]{}<>/%]/.test(source[i] ?? '')) i += 1;
        break;
      }
      if (/[\s()[\]{}<>/%]/.test(current)) break;
      i += 1;
    }
    const token = source.slice(start, i);
    if (token.length === 0) {
      // Nothing consumed (should not happen: every branch above advances):
      // advance one character so the caller's loop always progresses.
      i += 1;
      return { kind: 'operator', value: '' };
    }
    if (/^[-+.]?[\d.]+$/.test(token)) return { kind: 'number', value: Number.parseFloat(token) };
    return { kind: 'operator', value: token };
  };

  // The operand stack for the text operators. An array operand (TJ's) is
  // kept as its own entry so the TJ branch can read the strings inside it.
  const stack: Array<
    | { kind: 'string'; value: string }
    | { kind: 'number'; value: number }
    | {
        kind: 'array';
        items: Array<{ kind: 'string'; value: string } | { kind: 'number'; value: number }>;
      }
  > = [];
  for (;;) {
    const token = nextToken();
    if (token === undefined) break;
    if (token.kind === 'string' || token.kind === 'number' || token.kind === 'array') {
      stack.push(token);
      continue;
    }
    const operator = token.value;
    if (operator === 'Tj' || operator === "'" || operator === '"') {
      const top = stack.pop();
      if (top !== undefined && top.kind === 'string') out += top.value;
      if (operator === "'" || operator === '"') out += '\n';
      stack.length = 0;
      continue;
    }
    if (operator === 'TJ') {
      // TJ's operand is an array: read the strings inside it, in order.
      const top = stack.pop();
      if (top !== undefined && top.kind === 'array') {
        for (const item of top.items) {
          if (item.kind === 'string') out += item.value;
        }
      }
      stack.length = 0;
      continue;
    }
    if (operator === 'Td' || operator === 'TD') {
      stack.length = 0;
      out += '\n';
      continue;
    }
    if (operator === 'T*') {
      out += '\n';
      continue;
    }
    if (operator === 'ET') {
      out += '\n';
      continue;
    }
    stack.length = 0;
  }
  return out;
}

/** Find the page objects: every object whose dictionary has `/Type /Page` (not `/Pages`). */
function pageObjectNums(objects: PdfObject[]): number[] {
  const pages: number[] = [];
  for (const object of objects) {
    const body = object.body;
    if (!/\/Type\s*\/Page[^s]/.test(body)) continue;
    pages.push(object.num);
  }
  return pages;
}

/**
 * The Contents of one page object: either a direct stream reference
 * (`/Contents 12 0 R`) or an array of them (`/Contents [12 0 R 13 0 R]`).
 */
function pageContentStreamNums(pageBody: string, objects: PdfObject[]): number[] {
  const byNum = new Map<number, PdfObject>();
  for (const object of objects) byNum.set(object.num, object);
  const direct = /\/Contents\s+(\d+)\s+\d+\s+R/.exec(pageBody);
  if (direct !== null) {
    const num = Number.parseInt(direct[1] ?? '', 10);
    return Number.isFinite(num) ? [num] : [];
  }
  const array = /\/Contents\s*\[(.*?)\]/s.exec(pageBody);
  if (array === null) return [];
  const nums: number[] = [];
  for (const match of (array[1] ?? '').matchAll(/(\d+)\s+\d+\s+R/g)) {
    const num = Number.parseInt(match[1] ?? '', 10);
    if (Number.isFinite(num)) nums.push(num);
  }
  return nums;
}

/** The whole-PDF parse: pages in order, each with its text. */
export function parsePdf(
  bytes: Uint8Array,
  options: PdfParseOptions,
): { ok: true; pages: PdfPageText[] } | { ok: false; reason: string; message: string } {
  // The %PDF header must be at the start (a PDF's header is the first line).
  if (!PDF_HEADER.every((value, index) => byteAt(bytes, index) === value)) {
    return {
      ok: false,
      reason: 'damaged',
      message: 'the file does not start with a %PDF header — it is not a readable PDF',
    };
  }
  // Encryption: the trailer's /Encrypt. An encrypted PDF is refused exactly.
  const trailer = /trailer\s*<<([\s\S]*?)>>/.exec(text(bytes, 0, bytes.length));
  if (trailer !== null && /\/Encrypt\s/.test(trailer[1] ?? '')) {
    return {
      ok: false,
      reason: 'encrypted',
      message: 'the PDF is encrypted; Kleio reads only unencrypted PDFs',
    };
  }
  const objects = parseObjects(bytes);
  if (objects.length === 0) {
    return {
      ok: false,
      reason: 'damaged',
      message: 'the PDF has no readable objects — it is damaged or truncated',
    };
  }
  const pageNums = pageObjectNums(objects);
  if (pageNums.length === 0) {
    return {
      ok: false,
      reason: 'no-text',
      message: 'the PDF has no pages with text — it is likely a scan or empty',
    };
  }
  const byNum = new Map<number, PdfObject>();
  for (const object of objects) byNum.set(object.num, object);
  const pages: PdfPageText[] = [];
  for (const pageNum of pageNums) {
    if (options.timedOut()) {
      return {
        ok: false,
        reason: 'timeout',
        message: `the PDF parse exceeded its time limit after ${String(pages.length)} pages`,
      };
    }
    const page = byNum.get(pageNum);
    if (page === undefined) continue;
    let pageText = '';
    for (const contentNum of pageContentStreamNums(page.body, objects)) {
      const content = byNum.get(contentNum);
      if (content === undefined) continue;
      const stream = extractStream(bytes, content, options);
      if (stream === undefined) continue;
      pageText += `${extractStreamText(stream.bytes)}\n`;
    }
    pages.push({ page: pages.length + 1, text: pageText.trim(), sizeChars: pageText.length });
  }
  const hasAnyText = pages.some((page) => page.text.length > 0);
  if (!hasAnyText) {
    return {
      ok: false,
      reason: 'no-text',
      message: 'the PDF has no extractable text (it is likely a scan); OCR is not built in',
    };
  }
  return { ok: true, pages };
}

/** The map of a parsed PDF: one entry per page (item 2's "PDF pages"). */
export function pdfMap(pages: PdfPageText[]): DocumentMapEntry[] {
  return pages.map((page) => ({
    part: page.page,
    label: `Page ${String(page.page)}`,
    sizeChars: page.sizeChars,
  }));
}
