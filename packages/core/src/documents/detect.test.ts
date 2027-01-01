import { zipSync } from 'fflate';

import { describe, expect, it } from 'vitest';

import {
  decodeUtf8,
  odfKindFromMimetype,
  readZipEntries,
  sniffDocument,
  zipContainerKind,
  zipEntryNames,
} from './detect.js';

/** Build a ZIP container (store or deflate) from entries with fflate — the
 *  maintained writer (4C fix item 2). Real CRC-32s: the reader verifies
 *  them, so a fixture must carry the true ones. */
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

describe('sniffDocument', () => {
  it('detects PDF by the %PDF- header', () => {
    const bytes = new TextEncoder().encode('%PDF-1.4\nfoo');
    expect(sniffDocument(bytes)).toEqual({ ok: true, kind: 'pdf' });
  });

  it('detects docx by its CONTENT (the marker part exists), not the entry order', () => {
    // The 4C fix's rule: LibreOffice writes _rels/.rels first, so the FIRST
    // entry is NOT word/document.xml — the marker part must still classify.
    const zip = buildZip([
      { name: '_rels/.rels', data: new TextEncoder().encode('<x/>') },
      { name: 'word/document.xml', data: new TextEncoder().encode('<x/>') },
    ]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'docx' });
  });

  it('detects xlsx by the xl/workbook.xml marker part', () => {
    const zip = buildZip([
      { name: 'docProps/app.xml', data: new TextEncoder().encode('<x/>') },
      { name: 'xl/workbook.xml', data: new TextEncoder().encode('<x/>') },
    ]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'xlsx' });
  });

  it('detects pptx by the ppt/presentation.xml marker part', () => {
    const zip = buildZip([
      { name: 'docProps/core.xml', data: new TextEncoder().encode('<x/>') },
      { name: 'ppt/presentation.xml', data: new TextEncoder().encode('<x/>') },
    ]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'pptx' });
  });

  it('classifies an ODF ZIP by the stored mimetype entry content', () => {
    const zip = buildZip([
      {
        name: 'mimetype',
        data: new TextEncoder().encode('application/vnd.oasis.opendocument.text'),
      },
      { name: 'content.xml', data: new TextEncoder().encode('<x/>') },
    ]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'odt' });
  });

  it('a ZIP with no marker part and no mimetype is a plain-zip, never guessed', () => {
    const zip = buildZip([
      { name: 'notes.txt', data: new TextEncoder().encode('hello') },
      { name: 'data.bin', data: new Uint8Array([1, 2, 3]) },
    ]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'plain-zip' });
  });

  it('classifies plain text and CSV by content', () => {
    expect(sniffDocument(new TextEncoder().encode('hello world\n'))).toEqual({
      ok: true,
      kind: 'plain-text',
    });
    expect(sniffDocument(new TextEncoder().encode('a,b,c\n1,2,3\n'))).toEqual({
      ok: true,
      kind: 'csv',
    });
  });

  it('refuses a binary that is not a known container', () => {
    const bytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
    expect(sniffDocument(bytes)).toEqual({ ok: false, reason: 'unknown-binary' });
  });

  it('identifies by content, not extension: a .txt file with ZIP bytes is a docx', () => {
    const zip = buildZip([{ name: 'word/document.xml', data: new TextEncoder().encode('<x/>') }]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'docx' });
  });
});

describe('odfKindFromMimetype', () => {
  it('maps the three ODF subtypes', () => {
    expect(odfKindFromMimetype('application/vnd.oasis.opendocument.text')).toBe('odt');
    expect(odfKindFromMimetype('application/vnd.oasis.opendocument.spreadsheet')).toBe('ods');
    expect(odfKindFromMimetype('application/vnd.oasis.opendocument.presentation')).toBe('odp');
    expect(odfKindFromMimetype('application/zip')).toBeUndefined();
  });
});

describe('zipEntryNames + readZipEntries + zipContainerKind (the fflate container path)', () => {
  it('lists the marker parts of a container', () => {
    const zip = buildZip([
      { name: 'a.txt', data: new TextEncoder().encode('hello') },
      { name: 'word/document.xml', data: new TextEncoder().encode('<x/>') },
    ]);
    expect(zipEntryNames(zip)).toEqual(['word/document.xml']);
  });

  it('returns undefined for a corrupt container', () => {
    // PK header, then nothing a ZIP reader can use.
    const bytes = new TextEncoder().encode('PK\x03\x04' + 'x'.repeat(500));
    expect(zipEntryNames(bytes)).toBeUndefined();
  });

  it('reads a stored entry and a deflated entry, capped per entry', () => {
    const zip = buildZip([
      { name: 'a.txt', data: new TextEncoder().encode('hello') },
      { name: 'big.txt', data: new TextEncoder().encode('x'.repeat(5000)), deflate: true },
    ]);
    const result = readZipEntries(zip, ['a.txt', 'big.txt'], 1024 * 1024);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new TextDecoder().decode(result.entries.get('a.txt') ?? new Uint8Array())).toBe(
        'hello',
      );
      expect(result.entries.get('big.txt')?.length).toBe(5000);
    }
  });

  it('a missing part is simply absent from the result', () => {
    const zip = buildZip([{ name: 'a.txt', data: new TextEncoder().encode('x') }]);
    const result = readZipEntries(zip, ['missing.txt'], 1024);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries.size).toBe(0);
  });

  it('an entry over the cap is refused before its bytes are allocated', () => {
    const zip = buildZip([
      { name: 'bomb.txt', data: new TextEncoder().encode('y'.repeat(100_000)), deflate: true },
    ]);
    const result = readZipEntries(zip, ['bomb.txt'], 1024);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.entries.has('bomb.txt')).toBe(false);
  });

  it('zipContainerKind prefers the OOXML markers, then the mimetype, else plain-zip', () => {
    expect(zipContainerKind(new Map([['word/document.xml', new Uint8Array()]]))).toBe('docx');
    expect(
      zipContainerKind(
        new Map([
          ['mimetype', new TextEncoder().encode('application/vnd.oasis.opendocument.text')],
        ]),
      ),
    ).toBe('odt');
    expect(zipContainerKind(new Map([['notes.txt', new Uint8Array()]]))).toBe('plain-zip');
  });

  it('an unsupported compression method is reported honestly', () => {
    const zip = buildZip([{ name: 'a.txt', data: new TextEncoder().encode('x') }]);
    // Corrupt the method byte in both headers to 99 (unsupported): the read
    // must classify, not crash.
    const corrupted = new Uint8Array(zip);
    for (let i = 0; i + 8 < corrupted.length; i += 1) {
      // local header method is at offset 8 after a PK\x03\x04 signature.
      if (corrupted[i] === 0x50 && corrupted[i + 1] === 0x4b && corrupted[i + 2] === 0x03) {
        corrupted[i + 8] = 99;
      }
      if (corrupted[i] === 0x50 && corrupted[i + 1] === 0x4b && corrupted[i + 2] === 0x01) {
        corrupted[i + 10] = 99;
      }
    }
    const result = readZipEntries(corrupted, ['a.txt'], 1024);
    expect(result.ok).toBe(false);
  });

  it('does not hang on a crafted file with the signature buried deep', () => {
    // A file with no valid central directory and a PK\x03\x04 far inside:
    // the reader gives up quickly instead of scanning megabytes.
    const bytes = new Uint8Array(200_000);
    bytes.set([0x50, 0x4b, 0x03, 0x04], 150_000);
    expect(zipEntryNames(bytes)).toBeUndefined();
  });
});

describe('decodeUtf8', () => {
  it('decodes ASCII and multi-byte sequences', () => {
    expect(decodeUtf8(new TextEncoder().encode('hello'))).toBe('hello');
    expect(decodeUtf8(new TextEncoder().encode('héllo — utf8 ✓'))).toBe('héllo — utf8 ✓');
  });

  it('replaces undecodable bytes with U+FFFD instead of throwing', () => {
    expect(decodeUtf8(new Uint8Array([0xc3, 0x28]))).toBe('\uFFFD(');
  });
});
