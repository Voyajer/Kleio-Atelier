import { deflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { decodeUtf8, odfKindFromMimetype, sniffDocument, zipReadEntry } from './detect.js';

/** Build a ZIP container (store or deflate) from entries — a test fixture. */
function buildZip(
  entries: Array<{ name: string; data: Uint8Array; deflate?: boolean }>,
): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = new TextEncoder().encode(entry.name);
    const data =
      entry.deflate === true ? new Uint8Array(deflateRawSync(Buffer.from(entry.data))) : entry.data;
    const method = entry.deflate === true ? 8 : 0;
    // Local file header.
    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true); // version needed
    localView.setUint16(6, 0, true); // flags
    localView.setUint16(8, method, true);
    localView.setUint16(10, 0, true); // time
    localView.setUint16(12, 0, true); // date
    // crc32: not verified by the reader; a fixed value keeps the fixture small.
    localView.setUint32(14, 0, true);
    localView.setUint32(18, data.length, true); // compressed size
    localView.setUint32(22, data.length, true); // uncompressed size
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true); // extra length
    local.set(nameBytes, 30);
    chunks.push(local, data);
    // Central directory header.
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0, true);
    centralView.setUint16(10, method, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, 0, true); // crc
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    central.push(centralHeader);
    offset += local.length + data.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);
  return concatBytes([...chunks, ...central, eocd]);
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/** A real deflate for the inflate callback (node:zlib in tests). */
const testInflate = (bytes: Uint8Array, maxBytes: number) => {
  try {
    const { inflateRawSync } = require('node:zlib') as typeof import('node:zlib');
    const out = inflateRawSync(Buffer.from(bytes), { maxOutputLength: maxBytes, finishFlush: 3 });
    return { ok: true as const, value: new Uint8Array(out) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false as const,
      reason: /too small|ENOBUFS|buffer/i.test(message) ? 'too-large' : `corrupt:${message}`,
    };
  }
};

describe('sniffDocument', () => {
  it('detects PDF by the %PDF- header', () => {
    const bytes = new TextEncoder().encode('%PDF-1.4\nfoo');
    expect(sniffDocument(bytes)).toEqual({ ok: true, kind: 'pdf' });
  });

  it('detects docx by the first ZIP entry (word/)', () => {
    const zip = buildZip([{ name: 'word/document.xml', data: new TextEncoder().encode('<x/>') }]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'docx' });
  });

  it('detects xlsx by the first ZIP entry (xl/)', () => {
    const zip = buildZip([{ name: 'xl/workbook.xml', data: new TextEncoder().encode('<x/>') }]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'xlsx' });
  });

  it('detects pptx by the first ZIP entry (ppt/)', () => {
    const zip = buildZip([
      { name: 'ppt/presentation.xml', data: new TextEncoder().encode('<x/>') },
    ]);
    expect(sniffDocument(zip)).toEqual({ ok: true, kind: 'pptx' });
  });

  it('does not classify a mimetype-only ZIP (ODF subtype needs the content)', () => {
    const zip = buildZip([
      {
        name: 'mimetype',
        data: new TextEncoder().encode('application/vnd.oasis.opendocument.text'),
      },
    ]);
    expect(sniffDocument(zip)).toEqual({ ok: false, reason: 'unknown-binary' });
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

describe('zipReadEntry', () => {
  it('reads a stored entry', () => {
    const zip = buildZip([
      { name: 'a.txt', data: new TextEncoder().encode('hello') },
      { name: 'b.txt', data: new TextEncoder().encode('world') },
    ]);
    const result = zipReadEntry(zip, 'b.txt', testInflate, 1024);
    expect(result.ok).toBe(true);
    if (result.ok) expect(new TextDecoder().decode(result.value)).toBe('world');
  });

  it('reads a deflated entry', () => {
    const zip = buildZip([
      { name: 'big.txt', data: new TextEncoder().encode('x'.repeat(5000)), deflate: true },
    ]);
    const result = zipReadEntry(zip, 'big.txt', testInflate, 1024 * 1024);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.length).toBe(5000);
  });

  it('refuses an entry over the decompressed cap', () => {
    const zip = buildZip([
      { name: 'bomb.txt', data: new TextEncoder().encode('y'.repeat(100_000)), deflate: true },
    ]);
    const result = zipReadEntry(zip, 'bomb.txt', testInflate, 1024);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('too-large');
  });

  it('returns not-found for a missing entry', () => {
    const zip = buildZip([{ name: 'a.txt', data: new TextEncoder().encode('x') }]);
    const result = zipReadEntry(zip, 'missing.txt', testInflate, 1024);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('not-found');
  });

  it('does not hang on a crafted file with the signature buried deep', () => {
    // A file with no valid central directory and a PK\x03\x04 far inside:
    // the bounded scan gives up quickly instead of scanning megabytes.
    const bytes = new Uint8Array(200_000);
    bytes.set([0x50, 0x4b, 0x03, 0x04], 150_000);
    const result = zipReadEntry(bytes, 'x', testInflate, 1024);
    expect(result.ok).toBe(false);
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
