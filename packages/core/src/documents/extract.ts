/**
 * Stage 4c item 1: the built-in document extractor — the core-side logic
 * that turns bytes into text, a map, tables and comments.
 *
 * The HOST (`apps/desktop/src/core-host/node-document-host.ts`) injects the
 * one thing core cannot do itself: decompression (`node:zlib`). Everything
 * else — the ZIP container walk, the PDF parse, the XML readers — is pure
 * JavaScript in core (decision 008: no Node lib in core).
 *
 * The extractors are READ-ONLY by construction: no macro is run, no script
 * is executed, no remote reference is fetched (the stage's rule). Tables
 * come back as text tables; Word comments and slide notes are included.
 *
 * Limits (the stage's safety rules) are enforced here: the caller passes the
 * file-size cap, the decompressed-size cap and the time budget; every read
 * is bounded, and a bad file returns a classified failure with the exact
 * reason — encrypted, no text, damaged, too large, unsupported, timeout.
 */

import {
  decodeUtf8,
  odfKindFromMimetype,
  sniffDocument,
  zipReadEntry,
  type DocumentKind,
} from './detect.js';
import { parsePdf, pdfMap, type PdfPageText } from './pdf.js';
import {
  allElements,
  headingMap,
  parseXml,
  readDocxComments,
  readDocxParagraphs,
  readDocxTables,
  readOdpSlides,
  readOdsSheets,
  readOdtComments,
  readOdtParagraphs,
  readOdtTables,
  readPptxNotes,
  readPptxSlide,
  readXlsxSheet,
  readXlsxSheets,
  readXlsxSharedStrings,
} from './xml.js';
import type {
  DocumentComment,
  DocumentFailure,
  DocumentHost,
  DocumentMapEntry,
  DocumentTable,
} from './types.js';

/** The inflate the host injects (node:zlib), capped by the caller. */
export type InflateFn = (
  deflateBytes: Uint8Array,
  maxBytes: number,
) => { ok: true; value: Uint8Array } | { ok: false; reason: string };

/** The extractor's options: the limits and the injected decompressor. */
export interface ExtractorOptions {
  /** The maximum decompressed size in bytes (the stage's limit). */
  maxDecompressedBytes: number;
  /** The maximum parse time in milliseconds (the stage's limit). */
  maxTimeMs: number;
  /** The injected inflate (node:zlib lives in the host). */
  inflate: InflateFn;
  /** Read the clock (injected so core stays pure of Node APIs). */
  now: () => number;
}

/** One extracted document: everything the item-2 decision needs. */
export interface ExtractedDocument {
  kind: DocumentKind;
  /** The full text, when the whole document was extracted. */
  text: string;
  /** The map entries (PDF pages, headings, sheet names, slide titles). */
  map: DocumentMapEntry[];
  /** Tables, as text tables. */
  tables: DocumentTable[];
  /** Word comments / ODF annotations. */
  comments: DocumentComment[];
  /** The per-part texts (for `readPart`): index = part number - 1. */
  parts: string[];
}

/**
 * Resolve a ZIP part target (which may be relative, e.g. `../notesSlides/x.xml`
 * from `ppt/slides/`) against its base directory into a canonical ZIP path.
 * Absolute targets (starting with `/`) are treated as relative to the ZIP
 * root; `..` segments pop the base. The result is normalised (no `./`, no
 * trailing slash) so it can be looked up in the container directly.
 */
function resolveZipPath(baseDir: string, target: string): string {
  const trimmed = target.startsWith('/') ? target.slice(1) : target;
  const segments = trimmed.split('/').filter((segment) => segment.length > 0 && segment !== '.');
  const stack = baseDir.split('/').filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.join('/');
}

/** Classify a zip read failure into a document failure. */
function zipFailure(reason: string, kind: DocumentKind): DocumentFailure {
  if (reason === 'encrypted') {
    return {
      ok: false,
      reason: 'encrypted',
      message: `the ${kind} file is encrypted (password-protected); Kleio reads only unencrypted documents`,
    };
  }
  if (reason === 'too-large') {
    return {
      ok: false,
      reason: 'too-large',
      message: `a part of the ${kind} file decompresses past the size limit; it is refused`,
    };
  }
  if (reason.startsWith('unsupported-method')) {
    return {
      ok: false,
      reason: 'unsupported',
      message: `the ${kind} file uses a compression method Kleio does not built in (${reason})`,
    };
  }
  return {
    ok: false,
    reason: 'damaged',
    message: `the ${kind} file is damaged or truncated (ZIP read failed: ${reason})`,
  };
}

/** Read the ODF mimetype entry and resolve the exact ODF kind. */
function odfKind(bytes: Uint8Array, options: ExtractorOptions): DocumentKind | undefined {
  const entry = zipReadEntry(bytes, 'mimetype', options.inflate, 4096);
  if (!entry.ok) return undefined;
  return odfKindFromMimetype(decodeUtf8(entry.value).trim());
}

/** The text of a zip entry, or a failure. */
function readEntryText(
  bytes: Uint8Array,
  name: string,
  kind: DocumentKind,
  options: ExtractorOptions,
): { ok: true; value: string } | DocumentFailure {
  const entry = zipReadEntry(bytes, name, options.inflate, options.maxDecompressedBytes);
  if (!entry.ok) return zipFailure(entry.reason, kind);
  return { ok: true, value: decodeUtf8(entry.value) };
}

/** Render one table as a text table (aligned columns, pipe separators). */
export function renderTextTable(table: DocumentTable): string {
  if (table.rows.length === 0) return '';
  const columns = Math.max(...table.rows.map((row) => row.length));
  const widths: number[] = [];
  for (let column = 0; column < columns; column += 1) {
    let width = 0;
    for (const row of table.rows) width = Math.max(width, (row[column] ?? '').length);
    widths.push(Math.min(width, 40));
  }
  const lines: string[] = [];
  for (const row of table.rows) {
    const cells: string[] = [];
    for (let column = 0; column < columns; column += 1) {
      const value = (row[column] ?? '').slice(0, 40);
      cells.push(value.padEnd(widths[column] ?? 0));
    }
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

/**
 * Extract a whole document. Returns the text, the map, the tables, the
 * comments and the per-part texts; a classified failure when the document
 * cannot be read (the reason is said exactly).
 */
export function extractDocument(
  bytes: Uint8Array,
  options: ExtractorOptions,
): ExtractedDocument | DocumentFailure {
  const sniffed = sniffDocument(bytes);
  const isZip =
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04;

  // An ODF container: the sniff marks it `unknown-binary` because the subtype
  // lives in the `mimetype` entry's CONTENT, not its name. Resolve it here
  // (before refusing) so odt/ods/odp are read instead of refused.
  if (
    isZip &&
    (!sniffed.ok || (sniffed.kind !== 'docx' && sniffed.kind !== 'xlsx' && sniffed.kind !== 'pptx'))
  ) {
    const resolved = odfKind(bytes, options);
    if (resolved !== undefined) {
      return extractByKind(resolved, bytes, options, timedOutFactory(options));
    }
    if (!sniffed.ok) {
      return {
        ok: false,
        reason: 'unsupported',
        message:
          'the file is a ZIP container Kleio does not recognise as docx, xlsx, pptx, odt, ods or odp',
      };
    }
  }

  if (!sniffed.ok) {
    return {
      ok: false,
      reason: 'unsupported',
      message:
        'the file is not a document Kleio can read (it is not plain text, CSV, PDF, docx, xlsx, pptx, odt, ods or odp — identified by content, not extension)',
    };
  }
  return extractByKind(sniffed.kind, bytes, options, timedOutFactory(options));
}

/** The time-budget factory: a fresh deadline per extract call. */
function timedOutFactory(options: ExtractorOptions): () => boolean {
  const started = options.now();
  return () => options.now() - started > options.maxTimeMs;
}

/** Dispatch one resolved kind to its extractor. */
function extractByKind(
  kind: DocumentKind,
  bytes: Uint8Array,
  options: ExtractorOptions,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  switch (kind) {
    case 'pdf':
      return extractPdf(bytes, options, timedOut);
    case 'docx':
      return extractDocx(bytes, options, timedOut);
    case 'xlsx':
      return extractXlsx(bytes, options, timedOut);
    case 'pptx':
      return extractPptx(bytes, options, timedOut);
    case 'odt':
      return extractOdt(bytes, options, timedOut);
    case 'ods':
      return extractOds(bytes, options, timedOut);
    case 'odp':
      return extractOdp(bytes, options, timedOut);
    case 'csv':
    case 'plain-text': {
      const text = decodeUtf8(bytes);
      return {
        kind,
        text,
        map: [],
        tables: kind === 'csv' ? [{ rows: parseCsv(text) }] : [],
        comments: [],
        parts: [text],
      };
    }
  }
}

/** A crude CSV parser: quoted fields, embedded quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const pushField = (): void => {
    row.push(field);
    field = '';
  };
  const pushRow = (): void => {
    pushField();
    rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const char = text[i];
    if (char === undefined) break;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }
    if (char === '"') {
      quoted = true;
      i += 1;
      continue;
    }
    if (char === ',') {
      pushField();
      i += 1;
      continue;
    }
    if (char === '\r') {
      if (text[i + 1] === '\n') i += 1;
      pushRow();
      i += 1;
      continue;
    }
    if (char === '\n') {
      pushRow();
      i += 1;
      continue;
    }
    field += char;
    i += 1;
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return rows;
}

/** The PDF branch: parse, map, per-page parts. */
function extractPdf(
  bytes: Uint8Array,
  options: ExtractorOptions,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const parsed = parsePdf(bytes, {
    maxDecompressedBytes: options.maxDecompressedBytes,
    inflate: options.inflate,
    deadlineMs: 0,
    timedOut,
  });
  if (!parsed.ok)
    return {
      ok: false,
      reason: parsed.reason as DocumentFailure['reason'],
      message: parsed.message,
    };
  const pages: PdfPageText[] = parsed.pages;
  return {
    kind: 'pdf',
    text: pages.map((page) => page.text).join('\n\n'),
    map: pdfMap(pages),
    tables: [],
    comments: [],
    parts: pages.map((page) => page.text),
  };
}

/** The docx branch: paragraphs (headings map), tables, comments. */
function extractDocx(
  bytes: Uint8Array,
  options: ExtractorOptions,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const document = readEntryText(bytes, 'word/document.xml', 'docx', options);
  if (!document.ok) return document;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the docx parse exceeded its time limit' };
  const paragraphs = readDocxParagraphs(document.value);
  if (!paragraphs.ok) {
    return { ok: false, reason: 'damaged', message: `the docx is damaged: ${paragraphs.message}` };
  }
  // Comments: optional part.
  let comments: DocumentComment[] = [];
  const commentsEntry = zipReadEntry(
    bytes,
    'word/comments.xml',
    options.inflate,
    options.maxDecompressedBytes,
  );
  if (commentsEntry.ok) comments = readDocxComments(decodeUtf8(commentsEntry.value));
  const tables = readDocxTables(document.value);
  // The map: headings (item 2's "headings").
  const map = headingMap(paragraphs.paragraphs);
  // The parts: one per heading section (the text from this heading to the
  // next), so `readPart` returns a section, not the whole document.
  const parts: string[] = [];
  let current: string[] = [];
  let partIndex = 0;
  for (const paragraph of paragraphs.paragraphs) {
    const isHeading = paragraph.style !== undefined && /^Heading\s*\d/i.test(paragraph.style);
    if (isHeading && current.length > 0) {
      parts[partIndex] = current.join('\n');
      partIndex += 1;
      current = [];
    }
    current.push(paragraph.text);
  }
  if (current.length > 0) parts[partIndex] = current.join('\n');
  // A document with no headings: one part, the whole text.
  if (parts.length === 0) parts.push(paragraphs.paragraphs.map((p) => p.text).join('\n'));
  return {
    kind: 'docx',
    text: paragraphs.paragraphs.map((paragraph) => paragraph.text).join('\n'),
    map,
    tables,
    comments,
    parts,
  };
}

/** The xlsx branch: one part per sheet (the map lists sheet names and sizes). */
function extractXlsx(
  bytes: Uint8Array,
  options: ExtractorOptions,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const workbook = readEntryText(bytes, 'xl/workbook.xml', 'xlsx', options);
  if (!workbook.ok) return workbook;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the xlsx parse exceeded its time limit' };
  const sheets = readXlsxSheets(workbook.value);
  if (sheets.length === 0) {
    return { ok: false, reason: 'damaged', message: 'the xlsx has no sheets — it is damaged' };
  }
  // The shared strings (optional part).
  let shared: string[] = [];
  const sharedEntry = zipReadEntry(
    bytes,
    'xl/sharedStrings.xml',
    options.inflate,
    options.maxDecompressedBytes,
  );
  if (sharedEntry.ok) shared = readXlsxSharedStrings(decodeUtf8(sharedEntry.value));
  // The workbook rels map r:id → sheet part (optional; fall back to order).
  const relsEntry = zipReadEntry(
    bytes,
    'xl/_rels/workbook.xml.rels',
    options.inflate,
    options.maxDecompressedBytes,
  );
  const relTargets = new Map<string, string>();
  if (relsEntry.ok) {
    const parsed = parseXml(decodeUtf8(relsEntry.value));
    if (parsed.ok) {
      for (const rel of allElements(parsed.root, 'Relationship')) {
        const id = rel.attributes['Id'];
        const target = rel.attributes['Target'];
        if (id !== undefined && target !== undefined) relTargets.set(id, target);
      }
    }
  }
  const parts: string[] = [];
  const map: DocumentMapEntry[] = [];
  const tables: DocumentTable[] = [];
  let index = 0;
  for (const sheet of sheets) {
    index += 1;
    if (timedOut())
      return {
        ok: false,
        reason: 'timeout',
        message: `the xlsx parse exceeded its time limit after ${String(index - 1)} sheets`,
      };
    const target = sheet.rid !== undefined ? relTargets.get(sheet.rid) : undefined;
    const partName =
      target !== undefined
        ? `xl/${target.replace(/^\/?xl\//, '').replace(/^\/+/, '')}`
        : `xl/worksheets/sheet${String(index)}.xml`;
    const sheetEntry = readEntryText(bytes, partName, 'xlsx', options);
    if (!sheetEntry.ok) return sheetEntry;
    const rows = readXlsxSheet(sheetEntry.value, shared);
    const text = rows.map((row) => row.join('\t')).join('\n');
    parts.push(text);
    map.push({ part: index, label: sheet.name, sizeChars: text.length });
    tables.push({ label: sheet.name, rows });
  }
  return {
    kind: 'xlsx',
    text: parts.join('\n\n'),
    map,
    tables,
    comments: [],
    parts,
  };
}

/** The pptx branch: one part per slide (title + text + notes). */
function extractPptx(
  bytes: Uint8Array,
  options: ExtractorOptions,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const presentation = readEntryText(bytes, 'ppt/presentation.xml', 'pptx', options);
  if (!presentation.ok) return presentation;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the pptx parse exceeded its time limit' };
  // The slide list: the rels of the presentation part, in order.
  const relsEntry = zipReadEntry(
    bytes,
    'ppt/_rels/presentation.xml.rels',
    options.inflate,
    options.maxDecompressedBytes,
  );
  if (!relsEntry.ok) return zipFailure(relsEntry.reason, 'pptx');
  const rels = parseXml(decodeUtf8(relsEntry.value));
  if (!rels.ok)
    return { ok: false, reason: 'damaged', message: `the pptx is damaged: ${rels.message}` };
  const slideTargets: string[] = [];
  for (const rel of allElements(rels.root, 'Relationship')) {
    const target = rel.attributes['Target'] ?? '';
    if (/slides\/slide\d+\.xml$/.test(target)) slideTargets.push(target);
  }
  if (slideTargets.length === 0) {
    return {
      ok: false,
      reason: 'damaged',
      message: 'the pptx has no slides — it is damaged or empty',
    };
  }
  const parts: string[] = [];
  const map: DocumentMapEntry[] = [];
  let index = 0;
  for (const target of slideTargets) {
    index += 1;
    if (timedOut())
      return {
        ok: false,
        reason: 'timeout',
        message: `the pptx parse exceeded its time limit after ${String(index - 1)} slides`,
      };
    const partName = `ppt/${target.replace(/^\/?ppt\//, '').replace(/^\/+/, '')}`;
    const slideEntry = readEntryText(bytes, partName, 'pptx', options);
    if (!slideEntry.ok) return slideEntry;
    const slide = readPptxSlide(slideEntry.value);
    // The notes: the slide's rels point at the notes part, with a target
    // RELATIVE to the slide's directory (e.g. `../notesSlides/notesSlide1.xml`
    // from `ppt/slides/` resolves to `ppt/notesSlides/notesSlide1.xml`).
    let notes = '';
    const slideRels = zipReadEntry(
      bytes,
      `ppt/slides/_rels/${partName.split('/').pop() ?? ''}.rels`,
      options.inflate,
      options.maxDecompressedBytes,
    );
    if (slideRels.ok) {
      const parsed = parseXml(decodeUtf8(slideRels.value));
      if (parsed.ok) {
        for (const rel of allElements(parsed.root, 'Relationship')) {
          const target2 = rel.attributes['Target'] ?? '';
          if (/notesSlides\/notesSlide\d+\.xml$/.test(target2)) {
            const notesEntry = readEntryText(
              bytes,
              resolveZipPath('ppt/slides', target2),
              'pptx',
              options,
            );
            if (notesEntry.ok) notes = readPptxNotes(notesEntry.value);
            break;
          }
        }
      }
    }
    const text = [slide.title, slide.text, notes.length > 0 ? `Notes: ${notes}` : '']
      .filter((part) => part.length > 0)
      .join('\n');
    parts.push(text);
    map.push({
      part: index,
      label: slide.title || `Slide ${String(index)}`,
      sizeChars: text.length,
    });
  }
  return {
    kind: 'pptx',
    text: parts.join('\n\n'),
    map,
    tables: [],
    comments: [],
    parts,
  };
}

/** The odt branch: paragraphs (headings map), tables, annotations. */
function extractOdt(
  bytes: Uint8Array,
  options: ExtractorOptions,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const content = readEntryText(bytes, 'content.xml', 'odt', options);
  if (!content.ok) return content;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the odt parse exceeded its time limit' };
  const paragraphs = readOdtParagraphs(content.value);
  if (!paragraphs.ok)
    return { ok: false, reason: 'damaged', message: `the odt is damaged: ${paragraphs.message}` };
  const comments = readOdtComments(content.value);
  const tables = readOdtTables(content.value);
  const map: DocumentMapEntry[] = [];
  for (const paragraph of paragraphs.paragraphs) {
    if (paragraph.styleName !== undefined && /Heading/i.test(paragraph.styleName)) {
      map.push({
        part: map.length + 1,
        label: paragraph.text.slice(0, 80) || 'Heading',
        sizeChars: paragraph.text.length,
      });
    }
  }
  // Parts: one per heading section, like docx.
  const parts: string[] = [];
  let current: string[] = [];
  let partIndex = 0;
  for (const paragraph of paragraphs.paragraphs) {
    const isHeading = paragraph.styleName !== undefined && /Heading/i.test(paragraph.styleName);
    if (isHeading && current.length > 0) {
      parts[partIndex] = current.join('\n');
      partIndex += 1;
      current = [];
    }
    current.push(paragraph.text);
  }
  if (current.length > 0) parts[partIndex] = current.join('\n');
  if (parts.length === 0) parts.push(paragraphs.paragraphs.map((p) => p.text).join('\n'));
  return {
    kind: 'odt',
    text: paragraphs.paragraphs.map((paragraph) => paragraph.text).join('\n'),
    map,
    tables,
    comments,
    parts,
  };
}

/** The ods branch: one part per sheet. */
function extractOds(
  bytes: Uint8Array,
  options: ExtractorOptions,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const content = readEntryText(bytes, 'content.xml', 'ods', options);
  if (!content.ok) return content;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the ods parse exceeded its time limit' };
  const sheets = readOdsSheets(content.value);
  if (sheets.length === 0) {
    return { ok: false, reason: 'damaged', message: 'the ods has no sheets — it is damaged' };
  }
  const parts: string[] = [];
  const map: DocumentMapEntry[] = [];
  const tables: DocumentTable[] = [];
  let index = 0;
  for (const sheet of sheets) {
    index += 1;
    if (timedOut())
      return {
        ok: false,
        reason: 'timeout',
        message: `the ods parse exceeded its time limit after ${String(index - 1)} sheets`,
      };
    const text = sheet.rows.map((row) => row.join('\t')).join('\n');
    parts.push(text);
    map.push({ part: index, label: sheet.name, sizeChars: text.length });
    tables.push({ label: sheet.name, rows: sheet.rows });
  }
  return {
    kind: 'ods',
    text: parts.join('\n\n'),
    map,
    tables,
    comments: [],
    parts,
  };
}

/** The odp branch: one part per slide (title + text + notes). */
function extractOdp(
  bytes: Uint8Array,
  options: ExtractorOptions,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const content = readEntryText(bytes, 'content.xml', 'odp', options);
  if (!content.ok) return content;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the odp parse exceeded its time limit' };
  const slides = readOdpSlides(content.value);
  if (slides.length === 0) {
    return {
      ok: false,
      reason: 'damaged',
      message: 'the odp has no slides — it is damaged or empty',
    };
  }
  const parts: string[] = [];
  const map: DocumentMapEntry[] = [];
  let index = 0;
  for (const slide of slides) {
    index += 1;
    if (timedOut())
      return {
        ok: false,
        reason: 'timeout',
        message: `the odp parse exceeded its time limit after ${String(index - 1)} slides`,
      };
    const text = [slide.title, slide.text, slide.notes.length > 0 ? `Notes: ${slide.notes}` : '']
      .filter((part) => part.length > 0)
      .join('\n');
    parts.push(text);
    map.push({
      part: index,
      label: slide.title || `Slide ${String(index)}`,
      sizeChars: text.length,
    });
  }
  return {
    kind: 'odp',
    text: parts.join('\n\n'),
    map,
    tables: [],
    comments: [],
    parts,
  };
}

/**
 * Build the core-side `DocumentHost` from the injected inflate and clock.
 * The host (desktop) calls this with `node:zlib`'s inflate; unit tests call
 * it with a fixture inflate.
 */
export function createDocumentExtractor(options: ExtractorOptions): DocumentHost {
  const limits = {
    maxFileBytes: 0,
    maxDecompressedBytes: options.maxDecompressedBytes,
    maxTimeMs: options.maxTimeMs,
  };
  return {
    limits: () => limits,
    read(bytes, readOptions) {
      const extracted = extractDocument(bytes, options);
      if (!('kind' in extracted)) return extracted;
      // Item 2's rule, decided by the CALLER's cap: the full text fits the
      // cap → the whole document; it does not → the map, parts on request.
      if (readOptions.part === undefined && extracted.text.length <= readOptions.maxTextChars) {
        return {
          ok: true,
          kind: extracted.kind,
          text: extracted.text,
          complete: true,
          source: 'built-in',
          ...(extracted.tables.length > 0 ? { tables: extracted.tables } : {}),
          ...(extracted.comments.length > 0 ? { comments: extracted.comments } : {}),
        };
      }
      return {
        ok: true,
        kind: extracted.kind,
        complete: false,
        map: extracted.map,
        source: 'built-in',
        ...(extracted.tables.length > 0 ? { tables: extracted.tables } : {}),
        ...(extracted.comments.length > 0 ? { comments: extracted.comments } : {}),
      };
    },
    readPart(bytes, part, partOptions) {
      const extracted = extractDocument(bytes, options);
      if (!('kind' in extracted)) return extracted;
      const index = part - 1;
      const text = extracted.parts[index];
      if (text === undefined) {
        return {
          ok: false,
          reason: 'damaged',
          message: `the document has no part ${String(part)} (it has ${String(extracted.parts.length)} parts)`,
        };
      }
      if (text.length > partOptions.maxTextChars) {
        return {
          ok: false,
          reason: 'too-large',
          message: `part ${String(part)} is ${String(text.length)} characters, over the ${String(partOptions.maxTextChars)}-character limit`,
        };
      }
      return { ok: true, text };
    },
    map(bytes) {
      const extracted = extractDocument(bytes, options);
      if (!('kind' in extracted)) return extracted;
      return { ok: true, kind: extracted.kind, map: extracted.map };
    },
  };
}

/** Re-export the kind list so the host can validate a sniffed kind. */
export { sniffDocument };
export type { DocumentKind };
export type { DocumentHost };
