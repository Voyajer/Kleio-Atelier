/**
 * Stage 4c item 1 + 4C FIX item 2: the document extractor — the core-side
 * LOGIC that turns bytes into text, a map, tables and comments.
 *
 * The parsing itself now runs on ESTABLISHED, MAINTAINED LIBRARIES (the
 * 4C fix item-2 rule): `fflate` for the ZIP containers (the hand-written
 * central-directory walk is gone), `pdfjs-dist` for PDF (the hand-written
 * object scan is gone — it failed on every real PDF), `fast-xml-parser` for
 * the office XML (the hand-written walker is gone). All three are pinned in
 * the lockfile. The hand-written code that remains is the FORMAT LOGIC on
 * top of those libraries: which parts a kind needs, the map/parts rules,
 * the table rendering, the caps.
 *
 * The extractors are READ-ONLY by construction: no macro is run, no script
 * is executed, no remote reference is fetched (the stage's rule). Tables
 * come back as text tables; Word comments and slide notes are included.
 *
 * Limits (the stage's safety rules) are enforced here: the caller passes the
 * file-size cap, the decompressed-size cap and the time budget; every read
 * is bounded, and a bad file returns a classified failure with the exact
 * reason — encrypted, no text, damaged, too large, unsupported, timeout.
 *
 * The PDF parse is ASYNC (pdf.js is async by contract); everything else is
 * sync. `extractDocument` returns the sync result or a Promise for PDF —
 * the host (and the worker seam, item 3) awaits it.
 */

import { decodeUtf8, readZipEntries, sniffDocument, type DocumentKind } from './detect.js';
import { parsePdf, pdfMap, type PdfPageText } from './pdf.js';
import {
  allElements,
  findElement,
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
  type XmlElement,
} from './xml.js';
import type {
  DocumentComment,
  DocumentFailure,
  DocumentHost,
  DocumentMapEntry,
  DocumentTable,
} from './types.js';

/** The extractor's options: the limits (the decompression is fflate's, in
 *  the host's worker — the injected-inflate seam is gone, 4C fix item 2). */
export interface ExtractorOptions {
  /** The maximum decompressed size in bytes (the stage's limit). */
  maxDecompressedBytes: number;
  /** The maximum parse time in milliseconds (the stage's limit). */
  maxTimeMs: number;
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

/**
 * The whole ZIP container's parts, read ONCE per extract call with fflate
 * (the maintained reader — the hand-written central-directory walk is gone,
 * 4C fix item 2). Every part is decompressed with the decompressed-size cap
 * enforced through fflate's filter (an entry over the cap is refused BEFORE
 * its bytes are allocated — the bomb rule). A corrupt or crafted container
 * is a classified failure, never a hang.
 */
function readContainer(
  bytes: Uint8Array,
  options: ExtractorOptions,
): { ok: true; entries: Map<string, Uint8Array> } | DocumentFailure {
  // The whole container's parts, not just the classifier's markers: the
  // extractors read comments, rels, sheet parts and notes beyond the
  // markers. fflate's listing carries only the entries the filter accepts,
  // so the listing accepts every part under the cap — a bomb is dropped
  // BEFORE its bytes are allocated, and every other part is listed and read.
  const read = readZipEntries(bytes, undefined, options.maxDecompressedBytes);
  if (!read.ok) {
    if (read.reason.startsWith('unsupported-method')) {
      return {
        ok: false,
        reason: 'unsupported',
        message: `the file uses a compression method Kleio does not support (${read.reason})`,
      };
    }
    return {
      ok: false,
      reason: 'damaged',
      message: `the ZIP container is damaged or truncated (${read.reason})`,
    };
  }
  return { ok: true, entries: read.entries };
}

/** The text of a zip entry, or a failure. */
function readEntryText(
  entries: Map<string, Uint8Array>,
  name: string,
  kind: DocumentKind,
): { ok: true; value: string } | DocumentFailure {
  const entry = entries.get(name);
  if (entry === undefined) {
    return {
      ok: false,
      reason: 'damaged',
      message: `the ${kind} file is damaged: its part ${name} is missing`,
    };
  }
  return { ok: true, value: decodeUtf8(entry) };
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
 * cannot be read (the reason is said exactly). The PDF branch is ASYNC
 * (pdf.js is async by contract); every other branch is sync.
 */
export function extractDocument(
  bytes: Uint8Array,
  options: ExtractorOptions,
): ExtractedDocument | DocumentFailure | Promise<ExtractedDocument | DocumentFailure> {
  const sniffed = sniffDocument(bytes);

  // A plain ZIP archive (the 4C fix's `plain-zip`): not a document — said
  // exactly, never guessed at.
  if (sniffed.ok && sniffed.kind === 'plain-zip') {
    return {
      ok: false,
      reason: 'unsupported',
      message:
        'the file is a ZIP archive, not a document Kleio reads (Kleio does not read plain ZIP archives yet)',
    };
  }

  if (!sniffed.ok) {
    return {
      ok: false,
      reason: 'unsupported',
      message:
        'the file is not a document Kleio can read (it is not plain text, CSV, PDF, docx, xlsx, pptx, odt, ods or odp — identified by content, not extension)',
    };
  }

  // The PDF branch: async (pdf.js).
  if (sniffed.kind === 'pdf') {
    return extractPdf(bytes, timedOutFactory(options));
  }

  // Plain text and CSV are NOT containers: the bytes ARE the document.
  if (sniffed.kind === 'plain-text' || sniffed.kind === 'csv') {
    const text = decodeUtf8(bytes);
    return {
      kind: sniffed.kind,
      text,
      map: [],
      tables: sniffed.kind === 'csv' ? [{ rows: parseCsv(text) }] : [],
      comments: [],
      parts: [text],
    };
  }

  // The container branches: the ZIP is read ONCE (fflate), then the parts.
  const container = readContainer(bytes, options);
  if (!container.ok) return container;
  const kind = sniffed.kind;
  return extractByKind(kind, container.entries, timedOutFactory(options));
}

/** The time-budget factory: a fresh deadline per extract call. */
function timedOutFactory(options: ExtractorOptions): () => boolean {
  const started = options.now();
  return () => options.now() - started > options.maxTimeMs;
}

/** Dispatch one resolved kind to its extractor (the PDF branch is async). */
function extractByKind(
  kind: DocumentKind,
  entries: Map<string, Uint8Array>,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure | Promise<ExtractedDocument | DocumentFailure> {
  switch (kind) {
    case 'pdf':
      // Unreachable through `extractDocument` (the PDF branch returns above);
      // kept honest: the PDF extractor takes bytes, not entries.
      return {
        ok: false,
        reason: 'damaged',
        message: 'the PDF branch does not read a ZIP container',
      };
    case 'docx':
      return extractDocx(entries, timedOut);
    case 'xlsx':
      return extractXlsx(entries, timedOut);
    case 'pptx':
      return extractPptx(entries, timedOut);
    case 'odt':
      return extractOdt(entries, timedOut);
    case 'ods':
      return extractOds(entries, timedOut);
    case 'odp':
      return extractOdp(entries, timedOut);
    case 'csv':
    case 'plain-text':
    case 'plain-zip': {
      // `plain-zip` never reaches here (refused above); the others decode.
      const text = decodeUtf8(entries.get('') ?? new Uint8Array());
      return {
        kind: kind === 'plain-zip' ? 'plain-text' : kind,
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

/** The PDF branch: parse (async, pdf.js), map, per-page parts. */
async function extractPdf(
  bytes: Uint8Array,
  timedOut: () => boolean,
): Promise<ExtractedDocument | DocumentFailure> {
  const parsed = await parsePdf(bytes, { timedOut });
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
  entries: Map<string, Uint8Array>,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const document = readEntryText(entries, 'word/document.xml', 'docx');
  if (!document.ok) return document;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the docx parse exceeded its time limit' };
  const paragraphs = readDocxParagraphs(document.value);
  if (!paragraphs.ok) {
    return { ok: false, reason: 'damaged', message: `the docx is damaged: ${paragraphs.message}` };
  }
  // Comments: optional part.
  let comments: DocumentComment[] = [];
  const commentsEntry = entries.get('word/comments.xml');
  if (commentsEntry !== undefined) comments = readDocxComments(decodeUtf8(commentsEntry));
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

/**
 * Trim a sheet's rows: empty trailing cells of every row are dropped, and
 * columns that are empty in EVERY row are dropped (the 4C fix item-2 rule —
 * real spreadsheets carry styled-but-empty cells and whole empty columns).
 */
export function trimSheet(rows: string[][]): string[][] {
  // Drop trailing empty cells per row.
  const trimmed = rows.map((row) => {
    const out = [...row];
    while (out.length > 0 && (out[out.length - 1] ?? '').trim().length === 0) out.pop();
    return out;
  });
  // Drop columns empty in every row.
  const width = Math.max(0, ...trimmed.map((row) => row.length));
  const keep: number[] = [];
  for (let column = 0; column < width; column += 1) {
    const used = trimmed.some((row) => (row[column] ?? '').trim().length > 0);
    if (used) keep.push(column);
  }
  return trimmed.map((row) => keep.map((column) => row[column] ?? ''));
}

/**
 * A cell's text from an xlsx `<c>` element: the saved value when there is
 * one; a FORMULA with no saved result shows the FORMULA (the 4C fix
 * item-2 rule — openpyxl and friends write `<f>B3*C3</f><v></v>` with an
 * empty `<v>`, and a blank there is a lie).
 */
function xlsxCellText(cell: XmlElement, shared: readonly string[]): string {
  const type = cell.attributes['t'];
  const valueElement = findElement(cell, 'v');
  const raw = valueElement?.text ?? '';
  if (type === 's') {
    // A shared-string index.
    const index = Number.parseInt(raw, 10);
    return Number.isFinite(index) ? (shared[index] ?? '') : '';
  }
  if (type === 'inlineStr') {
    return allElements(cell, 't')
      .map((element) => element.text)
      .join('');
  }
  if (raw.length > 0) return raw;
  // No saved value: a formula shows itself, never a blank.
  const formula = findElement(cell, 'f');
  if (formula !== undefined && formula.text.trim().length > 0) return `=${formula.text.trim()}`;
  return '';
}

/** The xlsx branch: one part per sheet (the map lists sheet names and sizes). */
function extractXlsx(
  entries: Map<string, Uint8Array>,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const workbook = readEntryText(entries, 'xl/workbook.xml', 'xlsx');
  if (!workbook.ok) return workbook;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the xlsx parse exceeded its time limit' };
  const sheets = readXlsxSheets(workbook.value);
  if (sheets.length === 0) {
    return { ok: false, reason: 'damaged', message: 'the xlsx has no sheets — it is damaged' };
  }
  // The shared strings (optional part).
  let shared: string[] = [];
  const sharedEntry = entries.get('xl/sharedStrings.xml');
  if (sharedEntry !== undefined) shared = readXlsxSharedStrings(decodeUtf8(sharedEntry));
  // The workbook rels map r:id → sheet part (optional; fall back to order).
  const relTargets = new Map<string, string>();
  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  if (relsEntry !== undefined) {
    const parsed = parseXml(decodeUtf8(relsEntry));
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
    const sheetEntry = readEntryText(entries, partName, 'xlsx');
    if (!sheetEntry.ok) return sheetEntry;
    const rows = trimSheet(readXlsxSheet(sheetEntry.value, shared, xlsxCellText));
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
  entries: Map<string, Uint8Array>,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const presentation = readEntryText(entries, 'ppt/presentation.xml', 'pptx');
  if (!presentation.ok) return presentation;
  if (timedOut())
    return { ok: false, reason: 'timeout', message: 'the pptx parse exceeded its time limit' };
  // The slide list: the rels of the presentation part, in order.
  const relsEntry = entries.get('ppt/_rels/presentation.xml.rels');
  if (relsEntry === undefined) {
    return {
      ok: false,
      reason: 'damaged',
      message: 'the pptx is damaged: its relationship part is missing',
    };
  }
  const rels = parseXml(decodeUtf8(relsEntry));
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
    const slideEntry = readEntryText(entries, partName, 'pptx');
    if (!slideEntry.ok) return slideEntry;
    const slide = readPptxSlide(slideEntry.value);
    // The notes: the slide's rels point at the notes part, with a target
    // RELATIVE to the slide's directory (e.g. `../notesSlides/notesSlide1.xml`
    // from `ppt/slides/` resolves to `ppt/notesSlides/notesSlide1.xml`).
    let notes = '';
    const slideRels = entries.get(`ppt/slides/_rels/${partName.split('/').pop() ?? ''}.rels`);
    if (slideRels !== undefined) {
      const parsed = parseXml(decodeUtf8(slideRels));
      if (parsed.ok) {
        for (const rel of allElements(parsed.root, 'Relationship')) {
          const target2 = rel.attributes['Target'] ?? '';
          if (/notesSlides\/notesSlide\d+\.xml$/.test(target2)) {
            const notesEntry = readEntryText(
              entries,
              resolveZipPath('ppt/slides', target2),
              'pptx',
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
  entries: Map<string, Uint8Array>,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const content = readEntryText(entries, 'content.xml', 'odt');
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

/** The ods branch: one part per sheet (empty cells and columns trimmed). */
function extractOds(
  entries: Map<string, Uint8Array>,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const content = readEntryText(entries, 'content.xml', 'ods');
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
    const rows = trimSheet(sheet.rows);
    const text = rows.map((row) => row.join('\t')).join('\n');
    parts.push(text);
    map.push({ part: index, label: sheet.name, sizeChars: text.length });
    tables.push({ label: sheet.name, rows });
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
  entries: Map<string, Uint8Array>,
  timedOut: () => boolean,
): ExtractedDocument | DocumentFailure {
  const content = readEntryText(entries, 'content.xml', 'odp');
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

/** Await an extract result that may be a Promise (the PDF branch). */
async function awaitExtracted(
  result: ExtractedDocument | DocumentFailure | Promise<ExtractedDocument | DocumentFailure>,
): Promise<ExtractedDocument | DocumentFailure> {
  return await result;
}

/**
 * Build the core-side `DocumentHost` from the limits and clock. The host
 * (desktop) calls this inside its worker; unit tests call it directly.
 */
export function createDocumentExtractor(options: ExtractorOptions): DocumentHost {
  const limits = {
    maxFileBytes: 0,
    maxDecompressedBytes: options.maxDecompressedBytes,
    maxTimeMs: options.maxTimeMs,
  };
  return {
    limits: () => limits,
    async read(bytes, readOptions) {
      const extracted = await awaitExtracted(extractDocument(bytes, options));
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
    async readPart(bytes, part, partOptions) {
      const extracted = await awaitExtracted(extractDocument(bytes, options));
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
    async map(bytes) {
      const extracted = await awaitExtracted(extractDocument(bytes, options));
      if (!('kind' in extracted)) return extracted;
      return { ok: true, kind: extracted.kind, map: extracted.map };
    },
  };
}

/** Re-export the kind list so the host can validate a sniffed kind. */
export { sniffDocument };
export type { DocumentKind };
export type { DocumentHost };
