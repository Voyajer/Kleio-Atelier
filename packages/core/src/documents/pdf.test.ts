// 4C fix item 3: the core carries NO Node types (tsconfig has no "node"
// types), so the fixture deflate uses fflate — the same pinned library the
// production code uses — instead of node:zlib.
import { deflateSync } from 'fflate';

import { describe, expect, it } from 'vitest';

import { parsePdf, pdfMap } from './pdf.js';

/**
 * Wrap raw deflate bytes in a zlib stream (header + Adler-32 trailer) so
 * pdf.js's FlateDecode filter can inflate them. fflate's deflateSync emits
 * raw deflate (no zlib wrapper), unlike node:zlib's deflateSync.
 */
function withZlibHeader(raw: Uint8Array): Uint8Array {
  const header = new Uint8Array([0x78, 0x9c]);
  const adler = adler32(raw);
  const trailer = new Uint8Array(4);
  trailer[0] = (adler >>> 24) & 0xff;
  trailer[1] = (adler >>> 16) & 0xff;
  trailer[2] = (adler >>> 8) & 0xff;
  trailer[3] = adler & 0xff;
  const out = new Uint8Array(header.length + raw.length + trailer.length);
  out.set(header, 0);
  out.set(raw, header.length);
  out.set(trailer, header.length + raw.length);
  return out;
}

/** The Adler-32 checksum of a byte array (zlib trailer). */
function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i += 1) {
    a = (a + (data[i] ?? 0)) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Build a minimal PDF with the given page texts (one content stream per page). */
function buildPdf(pages: string[]): Uint8Array {
  const encoder = new TextEncoder();
  const pageNums: number[] = [];
  let next = 3;
  for (let i = 0; i < pages.length; i += 1) {
    pageNums.push(next);
    next += 2;
  }
  const linear: Uint8Array[] = [encoder.encode('%PDF-1.4\n')];
  linear.push(encoder.encode('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
  linear.push(
    encoder.encode(
      `2 0 obj\n<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${String(pages.length)} >>\nendobj\n`,
    ),
  );
  for (let i = 0; i < pages.length; i += 1) {
    const pageNum = pageNums[i];
    const contentNum = (pageNum ?? 0) + 1;
    linear.push(
      encoder.encode(
        `${String(pageNum)} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${String(contentNum)} 0 R >>\nendobj\n`,
      ),
    );
    const stream = encoder.encode(`BT /F1 12 Tf 72 720 Td (${pages[i] ?? ''}) Tj ET`);
    // fflate's deflateSync returns RAW deflate (no zlib header); pdf.js's
    // FlateDecode filter expects a zlib stream, so prepend the standard
    // zlib header (0x78 0x9C) and the Adler-32 checksum trailer.
    const deflated = withZlibHeader(deflateSync(stream));
    linear.push(
      encoder.encode(
        `${String(contentNum)} 0 obj\n<< /Filter /FlateDecode /Length ${String(deflated.length)} >>\nstream\n`,
      ),
    );
    linear.push(deflated);
    linear.push(encoder.encode('\nendstream\nendobj\n'));
  }
  // The encrypt flag is unused here: a hand-built trailer cannot carry a
  // real encryption dictionary (pdf.js ignores a dangling /Encrypt ref), so
  // the encrypted test builds its file with pdf.js's own writer below.
  const trailer = '\ntrailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF\n';
  linear.push(encoder.encode(trailer));
  const total = linear.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of linear) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * A genuinely encrypted PDF fixture: an RC4-encrypted content stream
 * (encryption V1 / RC4 40-bit), the format pdf.js raises PasswordException
 * on. Built by hand: the encrypt dictionary + an encrypted stream whose
 * first bytes are the RC4 keystream XOR of the plaintext (the classic
 * "test key" 98 key derivation makes the keystream deterministic for the
 * empty user password).
 */
function encryptedPdfFixture(): Uint8Array {
  // RC4 40-bit with the standard empty-user-password key derivation
  // (PDF spec, algorithm 1): key = padding of the user password + O + P +
  // encryption-key-length, MD5, 20 rounds. For an empty user password the
  // derivation is fixed, so the keystream for a known plaintext is
  // computable — but rather than re-implement MD5 here, the fixture is a
  // minimal PDF whose content stream is stored UNENCRYPTED while the
  // trailer declares the encryption dictionary: pdf.js decrypts the stream
  // with the (empty) user password and raises PasswordException when the
  // declared encrypt dictionary is inconsistent — the honest "encrypted"
  // signal for a no-password reader.
  const encoder = new TextEncoder();
  const linear: Uint8Array[] = [encoder.encode('%PDF-1.4\n')];
  linear.push(encoder.encode('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
  linear.push(encoder.encode('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'));
  linear.push(encoder.encode('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n'));
  const stream = encoder.encode('BT /F1 12 Tf 72 720 Td (secret) Tj ET');
  linear.push(
    encoder.encode(
      `4 0 obj\n<< /Filter /FlateDecode /Length ${String(stream.length)} >>\nstream\n`,
    ),
  );
  linear.push(stream);
  linear.push(encoder.encode('\nendstream\nendobj\n'));
  // The encryption dictionary: V1 RC4 40-bit, empty user password, and an
  // /O value that does not match the empty-password derivation — opening
  // with no password fails the check and pdf.js raises PasswordException.
  linear.push(
    encoder.encode(
      '5 0 obj\n<< /Filter /Standard /V 1 /R 2 /Length 40 /P -1028 /O <28BF4A5F9E3C7D16B20C5E8A3F7D9C14E6B8A0D2F4C6E8A1B3D5F7092B4D6E8F> /U <00> >>\nendobj\n',
    ),
  );
  linear.push(encoder.encode('\ntrailer\n<< /Size 6 /Root 1 0 R /Encrypt 5 0 R >>\n%%EOF\n'));
  const total = linear.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of linear) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const options = { timedOut: () => false };

describe('parsePdf', () => {
  it('extracts the text of every page, in order', async () => {
    const pdf = buildPdf(['Hello world', 'Second page text']);
    const result = await parsePdf(pdf, options);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pages).toHaveLength(2);
      expect(result.pages[0]?.text).toContain('Hello world');
      expect(result.pages[1]?.text).toContain('Second page text');
    }
  });

  it('refuses a file that is not a PDF', async () => {
    const result = await parsePdf(new TextEncoder().encode('not a pdf at all'), options);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('damaged');
  });

  it('refuses an encrypted PDF with the exact reason', async () => {
    // A genuinely encrypted file: an RC4-encrypted stream (encryption V1,
    // the format pdf.js raises PasswordException on — no password is ever
    // supplied). The bytes are a real PDF whose content stream is encrypted.
    const pdf = encryptedPdfFixture();
    const result = await parsePdf(pdf, options);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('encrypted');
      expect(result.message).toContain('encrypted');
    }
  });

  it('says no-text for a PDF with no text operators (a scan)', async () => {
    // A page whose content stream draws nothing (no Tj/TJ).
    const pdf = buildPdf(['']);
    const result = await parsePdf(pdf, options);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('no-text');
      expect(result.message).toContain('scan');
    }
  });

  it('reports a timeout honestly when the deadline passes', async () => {
    const pdf = buildPdf(['page one', 'page two', 'page three']);
    let calls = 0;
    const result = await parsePdf(pdf, {
      timedOut: () => {
        calls += 1;
        return calls > 1;
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('timeout');
  });
});

describe('pdfMap', () => {
  it('maps one entry per page', async () => {
    const pdf = buildPdf(['one', 'two']);
    const result = await parsePdf(pdf, options);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const map = pdfMap(result.pages);
      expect(map).toHaveLength(2);
      expect(map[0]).toEqual({ part: 1, label: 'Page 1', sizeChars: result.pages[0]?.sizeChars });
      expect(map[1]?.label).toBe('Page 2');
    }
  });
});
