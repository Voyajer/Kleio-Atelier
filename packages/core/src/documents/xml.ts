/**
 * Stage 4c item 1: the built-in OOXML / ODF text extractor.
 *
 * Pure-JavaScript readers over the XML parts of the office formats, with no
 * external library: a small, bounded, non-validating XML walker (the parts
 * are machine-written and small; a full XML parser is not needed to pull
 * text out of `<w:t>`, `<a:t>`, `<text:p>` elements) and the format-specific
 * readers on top.
 *
 * Formats: docx (WordprocessingML), xlsx (SpreadsheetML), pptx
 * (PresentationML), odt, ods, odp (OpenDocument). Documents are only READ:
 * macros, scripts and remote references are never followed (the stage's
 * rule) — the readers pull text and table cells, nothing else.
 *
 * What is included per the stage's rule: Word comments (docx `word/
 * comments.xml`, odt `meta:annotation`/`office:annotation`) and slide notes
 * (pptx notes slides, odp presentation notes). Tables come back as text
 * tables (item 2's rule): docx `<w:tbl>`, xlsx sheets, odp tables.
 */

import type { DocumentComment, DocumentMapEntry, DocumentTable } from './types.js';

/** One XML element, as the walker stores it. */
export interface XmlElement {
  /** The tag name (local name, namespace prefix stripped). */
  name: string;
  /** The attribute map (prefix-stripped names). */
  attributes: Record<string, string>;
  /** The child elements, in order. */
  children: XmlElement[];
  /** The concatenated text of this element's text nodes. */
  text: string;
}

/**
 * Walk an XML document into elements. Bounded by the input size (the caller
 * caps the decompressed size) and by a depth limit — a crafted deeply nested
 * document cannot blow the stack (the stage's "a bad file cannot freeze or
 * crash Kleio" rule). Malformed XML is refused honestly (`damaged`), never
 * guessed.
 */
export function parseXml(
  source: string,
  maxDepth = 200,
): { ok: true; root: XmlElement } | { ok: false; message: string } {
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let depth = 0;
  let i = 0;
  const length = source.length;

  const pushText = (value: string): void => {
    const top = stack[stack.length - 1];
    if (top !== undefined) top.text += value;
  };

  while (i < length) {
    const char = source[i];
    if (char !== '<') {
      // Text node: read until the next `<`.
      let end = source.indexOf('<', i);
      if (end === -1) end = length;
      pushText(decodeXmlEntities(source.slice(i, end)));
      i = end;
      continue;
    }
    // A markup construct.
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i);
      i = end === -1 ? length : end + 3;
      continue;
    }
    if (source.startsWith('<?', i)) {
      const end = source.indexOf('?>', i);
      i = end === -1 ? length : end + 2;
      continue;
    }
    if (source.startsWith('<!', i)) {
      // A DOCTYPE or other declaration: skip to the matching `>`.
      let end = source.indexOf('>', i);
      if (end === -1) end = length;
      i = end + 1;
      continue;
    }
    if (source.startsWith('</', i)) {
      const end = source.indexOf('>', i);
      if (end === -1)
        return { ok: false, message: 'the XML is damaged: an end tag is never closed' };
      const name = localName(source.slice(i + 2, end));
      // Pop until the matching element (a mismatched close is damaged XML).
      let popped = false;
      while (stack.length > 0) {
        const top = stack.pop();
        if (top === undefined) break;
        if (top.name === name) {
          popped = true;
          break;
        }
      }
      if (!popped) {
        return {
          ok: false,
          message: `the XML is damaged: </${name}> closes an element that was never opened`,
        };
      }
      depth -= 1;
      i = end + 1;
      continue;
    }
    // An open tag: read to the matching `>`, honouring quoted attribute values.
    let end = i + 1;
    let quote: string | undefined;
    while (end < length) {
      const current = source[end];
      if (quote !== undefined) {
        if (current === quote) quote = undefined;
      } else if (current === '"' || current === "'") {
        quote = current;
      } else if (current === '>') {
        break;
      }
      end += 1;
    }
    if (end >= length) {
      return { ok: false, message: 'the XML is damaged: a start tag is never closed' };
    }
    const tagText = source.slice(i + 1, end);
    const selfClose = tagText.endsWith('/');
    const attrText = selfClose ? tagText.slice(0, -1) : tagText;
    const nameMatch = /^([^\s/>]+)/.exec(attrText);
    if (nameMatch === null) {
      return { ok: false, message: 'the XML is damaged: a start tag has no name' };
    }
    const name = localName(nameMatch[1] ?? '');
    const attributes: Record<string, string> = {};
    const attrPattern = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    for (const match of attrText.matchAll(attrPattern)) {
      const key = localName(match[1] ?? '');
      const value = match[3] ?? match[4] ?? '';
      attributes[key] = decodeXmlEntities(value);
    }
    const element: XmlElement = { name, attributes, children: [], text: '' };
    if (stack.length === 0) {
      if (root !== undefined) {
        return { ok: false, message: 'the XML is damaged: more than one root element' };
      }
      root = element;
    } else {
      const top = stack[stack.length - 1];
      if (top !== undefined) top.children.push(element);
    }
    if (!selfClose) {
      depth += 1;
      if (depth > maxDepth) {
        return {
          ok: false,
          message: `the XML is too deeply nested (over ${String(maxDepth)} levels) — it is damaged or crafted`,
        };
      }
      stack.push(element);
    }
    i = end + 1;
  }
  if (stack.length > 0) {
    return { ok: false, message: 'the XML is damaged: elements are never closed' };
  }
  if (root === undefined) {
    return { ok: false, message: 'the XML is empty — it has no root element' };
  }
  return { ok: true, root };
}

/** Strip a namespace prefix from a tag or attribute name. */
function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
}

/** Decode the five XML entities plus numeric references. */
function decodeXmlEntities(value: string): string {
  const amp = String.fromCharCode(38);
  const lt = String.fromCharCode(60);
  const gt = String.fromCharCode(62);
  const quot = String.fromCharCode(34);
  const apose = String.fromCharCode(39);
  return value
    .replaceAll(`${amp}lt;`, lt)
    .replaceAll(`${amp}gt;`, gt)
    .replaceAll(`${amp}amp;`, amp)
    .replaceAll(`${amp}quot;`, quot)
    .replaceAll(`${amp}apos;`, apose)
    .replace(/&#(\d+);/g, (_all, code: string) => {
      const parsed = Number.parseInt(code, 10);
      return Number.isFinite(parsed) ? String.fromCodePoint(parsed) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_all, code: string) => {
      const parsed = Number.parseInt(code, 16);
      return Number.isFinite(parsed) ? String.fromCodePoint(parsed) : '';
    });
}

/** Every descendant element with the given local name, in document order. */
export function allElements(root: XmlElement, name: string): XmlElement[] {
  const out: XmlElement[] = [];
  const visit = (element: XmlElement): void => {
    if (element.name === name) out.push(element);
    for (const child of element.children) visit(child);
  };
  visit(root);
  return out;
}

/** The first descendant element with the given local name, or undefined. */
export function findElement(root: XmlElement, name: string): XmlElement | undefined {
  return allElements(root, name)[0];
}

/** The text of every descendant `<w:t>` / `<a:t>` / `<text:p>`-like element, joined. */
export function elementTexts(root: XmlElement, names: readonly string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    for (const element of allElements(root, name)) out.push(element.text);
  }
  return out;
}

// ---------------------------------------------------------------------------
// OOXML readers
// ---------------------------------------------------------------------------

/** One docx paragraph: its style (for headings) and its text. */
export interface DocxParagraph {
  style: string | undefined;
  text: string;
}

/** Read the docx `word/document.xml` body into paragraphs. */
export function readDocxParagraphs(
  documentXml: string,
): { ok: true; paragraphs: DocxParagraph[] } | { ok: false; message: string } {
  const parsed = parseXml(documentXml);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const body = findElement(parsed.root, 'body');
  if (body === undefined)
    return { ok: false, message: 'the docx has no document body — it is damaged' };
  const paragraphs: DocxParagraph[] = [];
  for (const paragraph of allElements(body, 'p')) {
    const style = allElements(paragraph, 'pStyle')[0]?.attributes['val'];
    const text = allElements(paragraph, 't')
      .map((element) => element.text)
      .join('');
    paragraphs.push({ style, text });
  }
  return { ok: true, paragraphs };
}

/** Read the docx comments part (`word/comments.xml`) into comments. */
export function readDocxComments(commentsXml: string): DocumentComment[] {
  const parsed = parseXml(commentsXml);
  if (!parsed.ok) return [];
  const out: DocumentComment[] = [];
  for (const comment of allElements(parsed.root, 'comment')) {
    const author = comment.attributes['author'] ?? 'unknown';
    const text = allElements(comment, 't')
      .map((element) => element.text)
      .join(' ')
      .trim();
    if (text.length > 0) out.push({ author, text });
  }
  return out;
}

/** Read the docx tables (`word/document.xml` `<w:tbl>`) as text tables. */
export function readDocxTables(documentXml: string): DocumentTable[] {
  const parsed = parseXml(documentXml);
  if (!parsed.ok) return [];
  const body = findElement(parsed.root, 'body');
  if (body === undefined) return [];
  const tables: DocumentTable[] = [];
  for (const table of allElements(body, 'tbl')) {
    const rows: string[][] = [];
    for (const row of allElements(table, 'tr')) {
      const cells: string[] = [];
      for (const cell of allElements(row, 'tc')) {
        cells.push(
          allElements(cell, 't')
            .map((element) => element.text)
            .join(''),
        );
      }
      rows.push(cells);
    }
    if (rows.length > 0) tables.push({ rows });
  }
  return tables;
}

/** One xlsx sheet: its name and its rows (as text tables). */
export interface XlsxSheet {
  name: string;
  rows: string[][];
}

/** Read the xlsx `xl/workbook.xml` sheet list: name + r:id per sheet. */
export function readXlsxSheets(
  workbookXml: string,
): Array<{ name: string; rid: string | undefined }> {
  const parsed = parseXml(workbookXml);
  if (!parsed.ok) return [];
  const out: Array<{ name: string; rid: string | undefined }> = [];
  for (const sheet of allElements(parsed.root, 'sheet')) {
    out.push({ name: sheet.attributes['name'] ?? 'Sheet', rid: sheet.attributes['id'] });
  }
  return out;
}

/** Read the xlsx `xl/sharedStrings.xml` into the shared-string table. */
export function readXlsxSharedStrings(xml: string): string[] {
  const parsed = parseXml(xml);
  if (!parsed.ok) return [];
  return allElements(parsed.root, 'si').map((si) =>
    allElements(si, 't')
      .map((element) => element.text)
      .join(''),
  );
}

/** Read one xlsx sheet part (`xl/worksheets/sheetN.xml`) into rows. */
export function readXlsxSheet(xml: string, shared: readonly string[]): string[][] {
  const parsed = parseXml(xml);
  if (!parsed.ok) return [];
  const rows: string[][] = [];
  for (const row of allElements(parsed.root, 'row')) {
    const cells: string[] = [];
    for (const cell of allElements(row, 'c')) {
      const type = cell.attributes['t'];
      const valueElement = allElements(cell, 'v')[0];
      const raw = valueElement?.text ?? '';
      if (type === 's') {
        // A shared-string index.
        const index = Number.parseInt(raw, 10);
        cells.push(Number.isFinite(index) ? (shared[index] ?? '') : '');
      } else if (type === 'inlineStr') {
        cells.push(
          allElements(cell, 't')
            .map((element) => element.text)
            .join(''),
        );
      } else {
        cells.push(raw);
      }
    }
    rows.push(cells);
  }
  return rows;
}

/** One pptx slide: its title and its body text. */
export interface PptxSlide {
  title: string;
  text: string;
  /** The notes text, when the slide has a notes part. */
  notes: string;
}

/** Read one pptx slide part (`ppt/slides/slideN.xml`). */
export function readPptxSlide(xml: string): { title: string; text: string } {
  const parsed = parseXml(xml);
  if (!parsed.ok) return { title: '', text: '' };
  // The title: the first text of a shape whose name says "Title", else the
  // first text of the first shape. The title's own `<a:t>` elements are
  // EXCLUDED from the body text so a slide does not read "Opening\nOpening".
  let title = '';
  const titleTexts = new Set<XmlElement>();
  for (const shape of allElements(parsed.root, 'sp')) {
    const shapeName = findElement(shape, 'cNvPr')?.attributes['name'] ?? '';
    if (/title/i.test(shapeName)) {
      const shapeTextElements = allElements(shape, 't');
      const shapeText = shapeTextElements
        .map((element) => element.text)
        .join(' ')
        .trim();
      if (shapeText.length > 0) {
        title = shapeText;
        for (const element of shapeTextElements) titleTexts.add(element);
        break;
      }
    }
  }
  const bodyTexts = allElements(parsed.root, 't')
    .filter((element) => !titleTexts.has(element))
    .map((element) => element.text);
  if (title.length === 0 && bodyTexts.length > 0) title = (bodyTexts[0] ?? '').trim();
  return { title, text: bodyTexts.join('\n').trim() };
}

/** Read a pptx notes part (`ppt/notesSlides/notesSlideN.xml`). */
export function readPptxNotes(xml: string): string {
  const parsed = parseXml(xml);
  if (!parsed.ok) return '';
  // The notes text: every `<a:t>` that is NOT inside the slide-number
  // placeholder. Simple rule: join all texts, drop pure numbers.
  return elementTexts(parsed.root, ['t'])
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && !/^\d+$/.test(value))
    .join('\n')
    .trim();
}

// ---------------------------------------------------------------------------
// ODF readers
// ---------------------------------------------------------------------------

/** One odt paragraph: its style name (for headings) and its text. */
export interface OdtParagraph {
  styleName: string | undefined;
  text: string;
}

/** Read the odt `content.xml` into paragraphs (headings by style name).
 *  ODF local names: `text:h` → `h`, `text:p` → `p`, `text:span` → `span`;
 *  attributes are prefix-stripped (`text:style-name` → `style:name`). */
export function readOdtParagraphs(
  contentXml: string,
): { ok: true; paragraphs: OdtParagraph[] } | { ok: false; message: string } {
  const parsed = parseXml(contentXml);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const paragraphs: OdtParagraph[] = [];
  for (const heading of allElements(parsed.root, 'h')) {
    paragraphs.push({
      styleName: heading.attributes['style:name'] ?? 'Heading',
      text: odtText(heading),
    });
  }
  for (const paragraph of allElements(parsed.root, 'p')) {
    // Skip paragraphs inside a heading (already captured) and inside tables
    // (captured by readOdtTables) — only top-level body paragraphs here.
    if (findElement(paragraph, 'h') !== undefined) continue;
    paragraphs.push({ styleName: paragraph.attributes['style:name'], text: odtText(paragraph) });
  }
  return { ok: true, paragraphs };
}

/** The text of an ODF element: every descendant `text:span` (local `span`);
 *  when there are none, the element's own direct text plus the text of any
 *  descendant `text:p` (local `p`) — a heading may hold its text directly,
 *  and an annotation holds its text in a paragraph, not a span. */
function odtText(element: XmlElement): string {
  const spans = elementTexts(element, ['span']);
  if (spans.length > 0) return spans.join('');
  const paragraphs = elementTexts(element, ['p']);
  if (paragraphs.length > 0) return paragraphs.join(' ');
  return element.text;
}

/** Read the odt `content.xml` tables as text tables.
 *  ODF local names: `table:table` → `table`, `table:table-row` → `table-row`,
 *  `table:table-cell` → `table-cell`. */
export function readOdtTables(contentXml: string): DocumentTable[] {
  const parsed = parseXml(contentXml);
  if (!parsed.ok) return [];
  const tables: DocumentTable[] = [];
  for (const table of allElements(parsed.root, 'table')) {
    const rows: string[][] = [];
    for (const row of allElements(table, 'table-row')) {
      const cells: string[] = [];
      for (const cell of allElements(row, 'table-cell')) {
        cells.push(odtText(cell).trim());
      }
      rows.push(cells);
    }
    if (rows.length > 0) tables.push({ rows });
  }
  return tables;
}

/** Read the odt annotations (`office:annotation` elements) as comments.
 *  The author attribute is prefix-stripped: `dc:creator` → `creator`. */
export function readOdtComments(contentXml: string): DocumentComment[] {
  const parsed = parseXml(contentXml);
  if (!parsed.ok) return [];
  const out: DocumentComment[] = [];
  for (const annotation of allElements(parsed.root, 'annotation')) {
    const author = annotation.attributes['creator'] ?? 'unknown';
    const text = odtText(annotation).trim();
    if (text.length > 0) out.push({ author, text });
  }
  return out;
}

/** Read one ods sheet (`content.xml` `<table:table>` elements) into rows.
 *  ODF local names: `table:table-row` → `table-row`, `table:table-cell` →
 *  `table-cell`; attributes are prefix-stripped (`table:name` → `name`,
 *  `office:value` → `value`, `table:number-columns-repeated` →
 *  `number-columns-repeated`). */
export function readOdsSheets(contentXml: string): Array<{ name: string; rows: string[][] }> {
  const parsed = parseXml(contentXml);
  if (!parsed.ok) return [];
  const out: Array<{ name: string; rows: string[][] }> = [];
  for (const table of allElements(parsed.root, 'table')) {
    const name = table.attributes['name'] ?? 'Sheet';
    const rows: string[][] = [];
    for (const row of allElements(table, 'table-row')) {
      const cells: string[] = [];
      for (const cell of allElements(row, 'table-cell')) {
        const repeat = Number.parseInt(cell.attributes['number-columns-repeated'] ?? '1', 10);
        const value = cell.attributes['value'] ?? odtText(cell).trim();
        const count = Number.isFinite(repeat) && repeat > 0 ? Math.min(repeat, 1000) : 1;
        for (let i = 0; i < count; i += 1) cells.push(value);
      }
      rows.push(cells);
    }
    out.push({ name, rows });
  }
  return out;
}

/** Read one odp slide (`content.xml` `<draw:page>` elements) with its notes.
 *  ODF local names: `draw:page` → `page`, `draw:title` → `title`,
 *  `draw:frame` → `frame`; the frame name attribute is prefix-stripped
 *  (`draw:name` → `name`). The title's own text is excluded from the body. */
export function readOdpSlides(
  contentXml: string,
): Array<{ title: string; text: string; notes: string }> {
  const parsed = parseXml(contentXml);
  if (!parsed.ok) return [];
  const out: Array<{ title: string; text: string; notes: string }> = [];
  for (const page of allElements(parsed.root, 'page')) {
    const titleElements = new Set<XmlElement>();
    let title = '';
    for (const titleEl of allElements(page, 'title')) {
      const spans = allElements(titleEl, 'span');
      const text = spans
        .map((element) => element.text)
        .join('')
        .trim();
      if (text.length > 0) {
        title = text;
        for (const span of spans) titleElements.add(span);
      }
    }
    const bodyTexts = allElements(page, 'span')
      .filter((element) => !titleElements.has(element))
      .map((element) => element.text);
    const text = bodyTexts.join('\n').trim();
    // Notes: the page's `<draw:frame>` whose name says notes.
    let notes = '';
    for (const frame of allElements(page, 'frame')) {
      const frameName = frame.attributes['name'] ?? '';
      if (/notes/i.test(frameName)) {
        notes = odtText(frame).trim();
        break;
      }
    }
    out.push({ title, text, notes });
  }
  return out;
}

/** The map entries of a document built from its paragraphs (headings). */
export function headingMap(
  paragraphs: Array<{ style: string | undefined; text: string }>,
): DocumentMapEntry[] {
  const entries: DocumentMapEntry[] = [];
  for (const paragraph of paragraphs) {
    if (paragraph.style !== undefined && /^Heading\s*\d/i.test(paragraph.style)) {
      entries.push({
        part: entries.length + 1,
        label: paragraph.text.slice(0, 80) || 'Heading',
        sizeChars: paragraph.text.length,
      });
    }
  }
  return entries;
}
