import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { extractStreamText, parsePdf, pdfMap } from './pdf.js';

/** Build a minimal PDF with the given page texts (one content stream per page). */
function buildPdf(pages: string[], options: { encrypt?: boolean } = {}): Uint8Array {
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
    const deflated = new Uint8Array(deflateRawSync(Buffer.from(stream)));
    linear.push(
      encoder.encode(
        `${String(contentNum)} 0 obj\n<< /Filter /FlateDecode /Length ${String(deflated.length)} >>\nstream\n`,
      ),
    );
    linear.push(deflated);
    linear.push(encoder.encode('\nendstream\nendobj\n'));
  }
  const trailer =
    options.encrypt === true
      ? '\ntrailer\n<< /Size 5 /Root 1 0 R /Encrypt 99 0 R >>\n%%EOF\n'
      : '\ntrailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF\n';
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

const testInflate = (bytes: Uint8Array, maxBytes: number) => {
  try {
    const result = inflateRawSync(Buffer.from(bytes), {
      maxOutputLength: maxBytes,
      finishFlush: 3,
    });
    return { ok: true as const, value: new Uint8Array(result) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false as const,
      reason: /too small|ENOBUFS|buffer/i.test(message) ? 'too-large' : `corrupt:${message}`,
    };
  }
};

const options = {
  maxDecompressedBytes: 1024 * 1024,
  inflate: testInflate,
  deadlineMs: 0,
  timedOut: () => false,
};

describe('parsePdf', () => {
  it('extracts the text of every page, in order', () => {
    const pdf = buildPdf(['Hello world', 'Second page text']);
    const result = parsePdf(pdf, options);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.pages).toHaveLength(2);
      expect(result.pages[0]?.text).toContain('Hello world');
      expect(result.pages[1]?.text).toContain('Second page text');
    }
  });

  it('refuses a file that is not a PDF', () => {
    const result = parsePdf(new TextEncoder().encode('not a pdf at all'), options);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('damaged');
  });

  it('refuses an encrypted PDF with the exact reason', () => {
    const pdf = buildPdf(['secret'], { encrypt: true });
    const result = parsePdf(pdf, options);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('encrypted');
      expect(result.message).toContain('encrypted');
    }
  });

  it('says no-text for a PDF with no text operators (a scan)', () => {
    // A page whose content stream draws nothing (no Tj/TJ).
    const pdf = buildPdf(['']);
    const result = parsePdf(pdf, options);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('no-text');
      expect(result.message).toContain('scan');
    }
  });

  it('reports a timeout honestly when the deadline passes', () => {
    const pdf = buildPdf(['page one', 'page two', 'page three']);
    let calls = 0;
    const result = parsePdf(pdf, {
      ...options,
      timedOut: () => {
        calls += 1;
        return calls > 1;
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('timeout');
  });
});

describe('extractStreamText', () => {
  it('reads Tj, TJ and line operators', () => {
    // TJ takes an ARRAY operand: [(Hello ) -10 (world)] TJ. A bare string
    // before TJ is not its operand (the stack holds it, TJ pops the array).
    const stream = new TextEncoder().encode('BT [(Hello ) -10 (world)] TJ (next line) Tj T* ET');
    const text = extractStreamText(stream);
    expect(text).toContain('Hello ');
    expect(text).toContain('world');
    expect(text).toContain('next line');
  });

  it('decodes literal-string escapes and hex strings', () => {
    const stream = new TextEncoder().encode('BT (a\\nb) Tj <6869> Tj ET');
    const text = extractStreamText(stream);
    expect(text).toContain('a\nb');
    expect(text).toContain('hi');
  });
});

describe('pdfMap', () => {
  it('maps one entry per page', () => {
    const pdf = buildPdf(['one', 'two']);
    const result = parsePdf(pdf, options);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const map = pdfMap(result.pages);
      expect(map).toHaveLength(2);
      expect(map[0]).toEqual({ part: 1, label: 'Page 1', sizeChars: result.pages[0]?.sizeChars });
      expect(map[1]?.label).toBe('Page 2');
    }
  });
});
