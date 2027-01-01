import { zipSync } from 'fflate';

import { describe, expect, it } from 'vitest';

import {
  createDocumentExtractor,
  extractDocument,
  parseCsv,
  renderTextTable,
  type ExtractorOptions,
} from './extract.js';

// ---------------------------------------------------------------------------
// Fixtures: ZIP containers built in-test (the same builder the detect tests
// use), so every document kind is exercised end-to-end through the real
// extract pipeline (sniff → zip read → xml/pdf parse → map/parts).
// ---------------------------------------------------------------------------

/** Build a ZIP container (store or deflate) from entries with fflate — the
 *  maintained writer (4C fix item 2). Real CRC-32s: fflate's reader
 *  verifies them, so a fixture must carry the true ones. */
function buildZip(
  entries: Array<{ name: string; data: Uint8Array; deflate?: boolean }>,
): Uint8Array {
  const files: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
  for (const entry of entries) {
    files[entry.name] =
      entry.deflate === true ? [entry.data, { level: 6 as const }] : [entry.data, { level: 0 }];
  }
  return zipSync(files);
}

const encoder = new TextEncoder();

const options: ExtractorOptions = {
  maxDecompressedBytes: 1024 * 1024,
  maxTimeMs: 1000,
  now: () => Date.now(),
};

/** A minimal docx fixture: two headings, body text, a table, a comment. */
function docxBytes(): Uint8Array {
  const documentXml =
    '<?xml version="1.0"?>' +
    '<w:document><w:body>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>First heading</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Body under first.</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Second heading</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Body under second.</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>a1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>b1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
    '</w:body></w:document>';
  const commentsXml =
    '<?xml version="1.0"?>' +
    '<w:comments><w:comment w:author="Ada" w:id="0"><w:p><w:r><w:t>Looks good.</w:t></w:r></w:p></w:comment></w:comments>';
  return buildZip([
    { name: 'word/document.xml', data: encoder.encode(documentXml), deflate: true },
    { name: 'word/comments.xml', data: encoder.encode(commentsXml), deflate: true },
  ]);
}

/** A minimal xlsx fixture: two sheets, shared strings, inline strings. */
function xlsxBytes(): Uint8Array {
  const workbookXml =
    '<?xml version="1.0"?>' +
    '<workbook><sheets>' +
    '<sheet name="Sales" sheetId="1" r:id="rId1"/>' +
    '<sheet name="Costs" sheetId="2" r:id="rId2"/>' +
    '</sheets></workbook>';
  const relsXml =
    '<?xml version="1.0"?>' +
    '<Relationships>' +
    '<Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="x" Target="worksheets/sheet2.xml"/>' +
    '</Relationships>';
  const sharedXml =
    '<?xml version="1.0"?>' + '<sst><si><t>name</t></si><si><t>value</t></si></sst>';
  const sheet1Xml =
    '<?xml version="1.0"?>' +
    '<worksheet><sheetData>' +
    '<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>' +
    '<row><c t="inlineStr"><is><t>apples</t></is></c><c><v>3</v></c></row>' +
    '</sheetData></worksheet>';
  const sheet2Xml =
    '<?xml version="1.0"?>' +
    '<worksheet><sheetData><row><c><v>10</v></c></row></sheetData></worksheet>';
  return buildZip([
    { name: 'xl/workbook.xml', data: encoder.encode(workbookXml), deflate: true },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(relsXml), deflate: true },
    { name: 'xl/sharedStrings.xml', data: encoder.encode(sharedXml), deflate: true },
    { name: 'xl/worksheets/sheet1.xml', data: encoder.encode(sheet1Xml), deflate: true },
    { name: 'xl/worksheets/sheet2.xml', data: encoder.encode(sheet2Xml), deflate: true },
  ]);
}

/** A minimal pptx fixture: two slides, one with notes. */
function pptxBytes(): Uint8Array {
  const presentationXml = '<?xml version="1.0"?><p:presentation/>';
  const presentationRels =
    '<?xml version="1.0"?>' +
    '<Relationships>' +
    '<Relationship Id="rId1" Type="x" Target="slides/slide1.xml"/>' +
    '<Relationship Id="rId2" Type="x" Target="slides/slide2.xml"/>' +
    '</Relationships>';
  const slide1 =
    '<?xml version="1.0"?>' +
    '<p:sld><p:cSld><p:spTree>' +
    '<p:sp><p:nvSpPr><p:cNvPr name="Title 1"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Opening</a:t></a:r></a:p></p:txBody></p:sp>' +
    '</p:spTree></p:cSld></p:sld>';
  const slide2 =
    '<?xml version="1.0"?>' +
    '<p:sld><p:cSld><p:spTree>' +
    '<p:sp><p:nvSpPr><p:cNvPr name="Title 2"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Closing</a:t></a:r></a:p></p:txBody></p:sp>' +
    '</p:spTree></p:cSld></p:sld>';
  const slide1Rels =
    '<?xml version="1.0"?>' +
    '<Relationships><Relationship Id="rId1" Type="x" Target="../notesSlides/notesSlide1.xml"/></Relationships>';
  const notes1 =
    '<?xml version="1.0"?>' +
    '<p:notes><p:cSld><p:spTree>' +
    '<p:sp><p:nvSpPr><p:cNvPr name="Slide Image"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Remember to smile.</a:t></a:r></a:p></p:txBody></p:sp>' +
    '</p:spTree></p:cSld></p:notes>';
  return buildZip([
    { name: 'ppt/presentation.xml', data: encoder.encode(presentationXml), deflate: true },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: encoder.encode(presentationRels),
      deflate: true,
    },
    { name: 'ppt/slides/slide1.xml', data: encoder.encode(slide1), deflate: true },
    { name: 'ppt/slides/slide2.xml', data: encoder.encode(slide2), deflate: true },
    { name: 'ppt/slides/_rels/slide1.xml.rels', data: encoder.encode(slide1Rels), deflate: true },
    { name: 'ppt/notesSlides/notesSlide1.xml', data: encoder.encode(notes1), deflate: true },
  ]);
}

/** A minimal odt fixture: heading, body, annotation. */
function odtBytes(): Uint8Array {
  const contentXml =
    '<?xml version="1.0"?>' +
    '<office:document-content>' +
    '<office:body><office:text>' +
    '<text:h text:style-name="Heading_20_1">Title here</text:h>' +
    '<text:p text:style-name="Standard">Some body text.</text:p>' +
    '<office:annotation dc:creator="Grace"><text:p>A note.</text:p></office:annotation>' +
    '</office:text></office:body>' +
    '</office:document-content>';
  return buildZip([
    { name: 'mimetype', data: encoder.encode('application/vnd.oasis.opendocument.text') },
    { name: 'content.xml', data: encoder.encode(contentXml), deflate: true },
  ]);
}

/** A minimal ods fixture: one sheet with a repeated cell. */
function odsBytes(): Uint8Array {
  const contentXml =
    '<?xml version="1.0"?>' +
    '<office:document-content>' +
    '<office:body><office:spreadsheet>' +
    '<table:table table:name="Data">' +
    '<table:table-row><table:table-cell office:value="x"/><table:table-cell office:value="y" table:number-columns-repeated="2"/></table:table-row>' +
    '</table:table>' +
    '</office:spreadsheet></office:body>' +
    '</office:document-content>';
  return buildZip([
    { name: 'mimetype', data: encoder.encode('application/vnd.oasis.opendocument.spreadsheet') },
    { name: 'content.xml', data: encoder.encode(contentXml), deflate: true },
  ]);
}

/** A minimal odp fixture: one slide with a notes frame. */
function odpBytes(): Uint8Array {
  const contentXml =
    '<?xml version="1.0"?>' +
    '<office:document-content>' +
    '<office:body><office:presentation>' +
    '<draw:page draw:name="page1">' +
    '<draw:title><text:p><text:span>Talk title</text:span></text:p></draw:title>' +
    '<draw:frame draw:name="notes"><text:p><text:span>Speaker note.</text:span></text:p></draw:frame>' +
    '</draw:page>' +
    '</office:presentation></office:body>' +
    '</office:document-content>';
  return buildZip([
    { name: 'mimetype', data: encoder.encode('application/vnd.oasis.opendocument.presentation') },
    { name: 'content.xml', data: encoder.encode(contentXml), deflate: true },
  ]);
}

// ---------------------------------------------------------------------------

describe('extractDocument — plain text and CSV', () => {
  it('returns the whole text for plain text', async () => {
    const result = await extractDocument(encoder.encode('hello world\n'), options);
    expect('kind' in result).toBe(true);
    if ('kind' in result) {
      expect(result.kind).toBe('plain-text');
      expect(result.text).toBe('hello world\n');
    }
  });

  it('returns a text table for CSV and parses quoted fields', async () => {
    const result = await extractDocument(encoder.encode('a,b\n"x,1","say ""hi"""\n'), options);
    expect('kind' in result).toBe(true);
    if ('kind' in result) {
      expect(result.kind).toBe('csv');
      expect(result.tables).toHaveLength(1);
      expect(result.tables[0]?.rows).toEqual([
        ['a', 'b'],
        ['x,1', 'say "hi"'],
      ]);
    }
  });

  it('parses CRLF and empty trailing fields', () => {
    expect(parseCsv('a,b\r\n1,\r\n')).toEqual([
      ['a', 'b'],
      ['1', ''],
    ]);
  });
});

describe('extractDocument — docx', () => {
  it('reads headings as map entries, body as parts, tables and comments', async () => {
    const result = await extractDocument(docxBytes(), options);
    expect('kind' in result).toBe(true);
    if ('kind' in result) {
      expect(result.kind).toBe('docx');
      expect(result.map.map((entry) => entry.label)).toEqual(['First heading', 'Second heading']);
      expect(result.parts).toHaveLength(2);
      expect(result.parts[0]).toContain('Body under first.');
      expect(result.parts[1]).toContain('Body under second.');
      expect(result.tables[0]?.rows).toEqual([['a1', 'b1']]);
      expect(result.comments).toEqual([{ author: 'Ada', text: 'Looks good.' }]);
    }
  });

  it('reports damaged for a docx with a broken document part', async () => {
    // Truly malformed XML: an element that is never closed.
    const bytes = buildZip([
      {
        name: 'word/document.xml',
        data: encoder.encode('<w:document><w:body><w:p><w:t>oops'),
        deflate: true,
      },
    ]);
    const result = await extractDocument(bytes, options);
    expect('kind' in result).toBe(false);
    if (!('kind' in result)) {
      expect(result.reason).toBe('damaged');
    }
  });
});

describe('extractDocument — xlsx', () => {
  it('maps sheet names, reads shared and inline strings, one part per sheet', async () => {
    const result = await extractDocument(xlsxBytes(), options);
    expect('kind' in result).toBe(true);
    if ('kind' in result) {
      expect(result.kind).toBe('xlsx');
      expect(result.map.map((entry) => entry.label)).toEqual(['Sales', 'Costs']);
      expect(result.parts[0]).toBe('name\tvalue\napples\t3');
      expect(result.parts[1]).toBe('10');
      expect(result.tables).toHaveLength(2);
      expect(result.tables[0]?.rows).toEqual([
        ['name', 'value'],
        ['apples', '3'],
      ]);
    }
  });

  it('reports damaged when the workbook has no sheets', async () => {
    const bytes = buildZip([
      {
        name: 'xl/workbook.xml',
        data: encoder.encode('<workbook><sheets/></workbook>'),
        deflate: true,
      },
    ]);
    const result = await extractDocument(bytes, options);
    expect('kind' in result).toBe(false);
    if (!('kind' in result)) expect(result.reason).toBe('damaged');
  });
});

describe('extractDocument — pptx', () => {
  it('maps slide titles, includes slide notes, one part per slide', async () => {
    const result = await extractDocument(pptxBytes(), options);
    expect('kind' in result).toBe(true);
    if ('kind' in result) {
      expect(result.kind).toBe('pptx');
      expect(result.map.map((entry) => entry.label)).toEqual(['Opening', 'Closing']);
      expect(result.parts[0]).toContain('Notes: Remember to smile.');
      expect(result.parts[1]).toBe('Closing');
    }
  });

  it('reports damaged when the presentation has no slides', async () => {
    const bytes = buildZip([
      { name: 'ppt/presentation.xml', data: encoder.encode('<p:presentation/>'), deflate: true },
      {
        name: 'ppt/_rels/presentation.xml.rels',
        data: encoder.encode('<Relationships/>'),
        deflate: true,
      },
    ]);
    const result = await extractDocument(bytes, options);
    expect('kind' in result).toBe(false);
    if (!('kind' in result)) expect(result.reason).toBe('damaged');
  });
});

describe('extractDocument — ODF', () => {
  it('reads an odt: heading map, parts and annotations', async () => {
    const result = await extractDocument(odtBytes(), options);
    expect('kind' in result).toBe(true);
    if ('kind' in result) {
      expect(result.kind).toBe('odt');
      expect(result.map.map((entry) => entry.label)).toEqual(['Title here']);
      expect(result.comments).toEqual([{ author: 'Grace', text: 'A note.' }]);
      expect(result.parts[0]).toContain('Some body text.');
    }
  });

  it('reads an ods: sheet map, rows and repeated cells', async () => {
    const result = await extractDocument(odsBytes(), options);
    expect('kind' in result).toBe(true);
    if ('kind' in result) {
      expect(result.kind).toBe('ods');
      expect(result.map.map((entry) => entry.label)).toEqual(['Data']);
      expect(result.tables[0]?.rows).toEqual([['x', 'y', 'y']]);
    }
  });

  it('reads an odp: slide titles and notes', async () => {
    const result = await extractDocument(odpBytes(), options);
    expect('kind' in result).toBe(true);
    if ('kind' in result) {
      expect(result.kind).toBe('odp');
      expect(result.map.map((entry) => entry.label)).toEqual(['Talk title']);
      expect(result.parts[0]).toContain('Notes: Speaker note.');
    }
  });

  it('refuses a ZIP that is not a known container', async () => {
    const bytes = buildZip([{ name: 'hello.txt', data: encoder.encode('hi') }]);
    const result = await extractDocument(bytes, options);
    expect('kind' in result).toBe(false);
    if (!('kind' in result)) expect(result.reason).toBe('unsupported');
  });
});

describe('createDocumentExtractor — the host-facing rules', () => {
  const host = createDocumentExtractor(options);

  it('reports the limits it enforces', () => {
    expect(host.limits()).toEqual({
      maxFileBytes: 0,
      maxDecompressedBytes: 1024 * 1024,
      maxTimeMs: 1000,
    });
  });

  it('returns the FULL text when it fits the caller cap (small document)', async () => {
    const result = await host.read(encoder.encode('hello world\n'), { maxTextChars: 100 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.complete).toBe(true);
      expect(result.text).toBe('hello world\n');
      expect(result.source).toBe('built-in');
    }
  });

  it('returns the MAP when the text does not fit the cap (big document)', async () => {
    const result = await host.read(docxBytes(), { maxTextChars: 5 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.complete).toBe(false);
      expect(result.text).toBeUndefined();
      expect(result.map?.map((entry) => entry.label)).toEqual(['First heading', 'Second heading']);
    }
  });

  it('reads one part by index and refuses an out-of-range part', async () => {
    const bytes = docxBytes();
    const part = await host.readPart(bytes, 2, { maxTextChars: 1000 });
    expect(part.ok).toBe(true);
    if (part.ok) expect(part.text).toContain('Body under second.');
    const missing = await host.readPart(bytes, 99, { maxTextChars: 1000 });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('damaged');
  });

  it('refuses a part over the per-part cap with the exact size', async () => {
    const result = await host.readPart(docxBytes(), 1, { maxTextChars: 3 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('too-large');
  });

  it('builds the map alone without reading the text', async () => {
    const result = await host.map(xlsxBytes());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.map.map((entry) => entry.label)).toEqual(['Sales', 'Costs']);
  });

  it('classifies a non-document failure exactly', async () => {
    const result = await host.read(new Uint8Array([0x00, 0x01, 0x02]), { maxTextChars: 100 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('unsupported');
  });
});

describe('renderTextTable', () => {
  it('renders an aligned pipe table', () => {
    const rendered = renderTextTable({
      rows: [
        ['name', 'value'],
        ['apples', '3'],
      ],
    });
    expect(rendered).toContain('name');
    expect(rendered).toContain('apples');
    expect(rendered.split('\n')).toHaveLength(2);
  });

  it('renders an empty table as an empty string', () => {
    expect(renderTextTable({ rows: [] })).toBe('');
  });
});
