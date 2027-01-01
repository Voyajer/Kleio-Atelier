/**
 * Stage 4c item 1 + 4C FIX item 2: the OOXML / ODF text readers, now built
 * on `fast-xml-parser` (the maintained XML parser) instead of the
 * hand-written walker.
 *
 * The hand-written walker failed on real files: LibreOffice and python-docx
 * write parts the walker's assumptions did not cover (attribute namespaces,
 * self-closing tags with prefixes, CDATA). `fast-xml-parser` is the
 * established, maintained implementation; it is pinned in the lockfile.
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
 *
 * The local-name convention is kept: tag and attribute names are stored
 * WITHOUT their namespace prefix (`w:t` → `t`, `text:style-name` →
 * `style:name`), which is what every reader below matches on.
 */

import { XMLParser } from 'fast-xml-parser';

import type { DocumentComment, DocumentMapEntry, DocumentTable } from './types.js';

/** One XML element, as the reader stores it. */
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

/** fast-xml-parser's node shape (preserveOrder mode), narrowed. */
interface FxpNode {
  [key: string]: unknown;
}

/**
 * A well-formedness check over the raw text: `undefined` when the document
 * is well-formed, the damage reason otherwise. The tag stack: `<name>`
 * pushes, `</name>` pops the same name, `<name/>` is self-closing, and
 * `<?…?>`, `<!…>` (comment / DOCTYPE / CDATA) are skipped. The check is
 * bounded by the input size (the caller caps the decompressed size).
 */
function malformedXml(source: string): string | undefined {
  const stack: string[] = [];
  let i = 0;
  while (i < source.length) {
    const open = source.indexOf('<', i);
    if (open === -1) break;
    // Text before the tag: fine.
    i = open;
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end === -1) return 'a comment is not closed';
      i = end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      if (end === -1) return 'a CDATA section is not closed';
      i = end + 3;
      continue;
    }
    if (source.startsWith('<?', i)) {
      const end = source.indexOf('?>', i + 2);
      if (end === -1) return 'a processing instruction is not closed';
      i = end + 2;
      continue;
    }
    if (source.startsWith('<!', i)) {
      // DOCTYPE (possibly with an internal subset): skip to its `>`.
      let depth = 1;
      let j = i + 2;
      while (j < source.length && depth > 0) {
        if (source[j] === '<') depth += 1;
        if (source[j] === '>') depth -= 1;
        j += 1;
      }
      if (depth > 0) return 'a declaration is not closed';
      i = j;
      continue;
    }
    // An element tag: read its name and whether it closes with `/>`.
    const tagEnd = source.indexOf('>', i);
    if (tagEnd === -1) return 'a tag is not closed';
    const tag = source.slice(i + 1, tagEnd);
    const selfClosing = tag.endsWith('/');
    const nameMatch = /^\/?([A-Za-z_][\w.:-]*)/.exec(tag);
    const name = nameMatch?.[1];
    if (name === undefined) return 'a tag has an invalid name';
    if (tag.startsWith('/')) {
      // A closing tag.
      const expected = stack.pop();
      if (expected !== name) {
        return expected === undefined
          ? `the closing tag </${name}> has no matching open tag`
          : `</${name}> does not match the open tag <${expected}>`;
      }
    } else if (!selfClosing) {
      stack.push(name);
    }
    i = tagEnd + 1;
  }
  if (stack.length > 0) {
    return `<${stack[stack.length - 1] ?? '?'}> is never closed`;
  }
  return undefined;
}

/**
 * Walk an XML document into elements, using fast-xml-parser's preserveOrder
 * mode (the maintained parser; the hand-written walker is gone, 4C fix
 * item 2). Bounded by the input size (the caller caps the decompressed size)
 * and by a depth limit — a crafted deeply nested document cannot blow the
 * stack (the stage's "a bad file cannot freeze or crash Kleio" rule).
 * Malformed XML is refused honestly (`damaged`), never guessed.
 */
export function parseXml(
  source: string,
  maxDepth = 200,
): { ok: true; root: XmlElement } | { ok: false; message: string } {
  // Well-formedness check BEFORE the parse: fast-xml-parser tolerates an
  // unclosed tag (it reads what it can), and a damaged part must be refused
  // honestly, never guessed at. The check is a tag-name stack over the raw
  // text: every `<name>` pushes, every `</name>` must pop the SAME name,
  // self-closing `<name/>` and declarations/comments/PIs/CDATA/DOCTYPE are
  // skipped, and the stack must be empty at the end.
  const malformed = malformedXml(source);
  if (malformed !== undefined) return { ok: false, message: `the XML is damaged: ${malformed}` };
  let parsed: FxpNode[];
  try {
    const parser = new XMLParser({
      preserveOrder: true,
      ignoreAttributes: false,
      // Values are read as written: a spreadsheet cell's `1` must stay
      // `"1"`, never become the number 1 (the readers compare strings).
      parseTagValue: false,
      parseAttributeValue: false,
      trimValues: false,
      // A DOCTYPE with an external entity is never fetched (read-only rule).
      processEntities: false,
      maxNestedTags: maxDepth,
    });
    parsed = parser.parse(source) as FxpNode[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `the XML is damaged: ${message}` };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, message: 'the XML is empty — it has no root element' };
  }
  // The first node is the root element.
  const rootEntry = parsed[0];
  if (rootEntry === undefined || typeof rootEntry !== 'object') {
    return { ok: false, message: 'the XML is damaged: the root is not an element' };
  }
  const rootName = Object.keys(rootEntry)[0];
  if (rootName === undefined || rootName === ':?xml' || rootName.startsWith('?xml')) {
    // An XML declaration node: the root is the next element node.
    const second = parsed[1];
    if (second === undefined || typeof second !== 'object') {
      return { ok: false, message: 'the XML is empty — it has no root element' };
    }
    const secondName = Object.keys(second)[0];
    if (secondName === undefined) {
      return { ok: false, message: 'the XML is damaged: the root is not an element' };
    }
    return { ok: true, root: convertNode(secondName, second[secondName]) };
  }
  return { ok: true, root: convertNode(rootName, rootEntry[rootName]) };
}

/** Convert one fast-xml-parser preserveOrder node into an XmlElement. */
function convertNode(name: string, value: unknown): XmlElement {
  const element: XmlElement = { name: localName(name), attributes: {}, children: [], text: '' };
  if (!Array.isArray(value)) {
    // A text-only node (should not happen in preserveOrder mode).
    if (typeof value === 'string') element.text = value;
    return element;
  }
  for (const item of value) {
    if (item === null || typeof item !== 'object') continue;
    // One item can carry the element name AND the `:@` attribute map
    // (e.g. `{"w:pStyle": [], ":@": {"@_w:val": "Heading1"}}`). The `:@`
    // map belongs to the element the OTHER key names, so the item is
    // split: the attribute map is collected FIRST, then the child element
    // is created with it.
    const attrs = item[':@'];
    const attrMap: Record<string, string> = {};
    if (attrs !== null && typeof attrs === 'object' && !Array.isArray(attrs)) {
      // fast-xml-parser prefixes every attribute key with `@_`
      // (e.g. `@_w:val` for `w:val`): strip it, then the namespace prefix,
      // so `w:val` → `val` (the readers' convention).
      for (const [attrName, attrValue] of Object.entries(attrs as Record<string, unknown>)) {
        const bare = attrName.startsWith('@_') ? attrName.slice(2) : attrName;
        attrMap[localName(bare)] = typeof attrValue === 'string' ? attrValue : String(attrValue);
      }
    }
    for (const key of Object.keys(item)) {
      if (key === ':@') continue; // collected above
      if (key === '#text') {
        // A text node.
        const text = item[key];
        if (typeof text === 'string') element.text += text;
        continue;
      }
      if (key.startsWith(':?')) continue; // an XML declaration / PI
      if (key.startsWith(':!')) continue; // a comment / CDATA / DOCTYPE
      // A child element: it carries this item's attribute map.
      const child = convertNode(key, item[key]);
      for (const [attrName, attrValue] of Object.entries(attrMap)) {
        child.attributes[attrName] = attrValue;
      }
      element.children.push(child);
    }
  }
  return element;
}

/** Strip a namespace prefix from a tag or attribute name. */
function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon === -1 ? name : name.slice(colon + 1);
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

/**
 * Read one xlsx sheet part (`xl/worksheets/sheetN.xml`) into rows. The cell
 * text rule (value / inline string / shared string / formula-without-saved-
 * result shows the formula) is injected by the caller (`xlsxCellText` in
 * extract.ts) so this module stays a pure reader.
 */
export function readXlsxSheet(
  xml: string,
  shared: readonly string[],
  cellText: (cell: XmlElement, shared: readonly string[]) => string,
): string[][] {
  const parsed = parseXml(xml);
  if (!parsed.ok) return [];
  const rows: string[][] = [];
  for (const row of allElements(parsed.root, 'row')) {
    const cells: string[] = [];
    for (const cell of allElements(row, 'c')) {
      cells.push(cellText(cell, shared));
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
