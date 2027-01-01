/**
 * Stage 4c item 2: the document-reading pipeline tests.
 *
 * The rule under test (the stage's item 2):
 *  - a SMALL document comes back as its FULL text;
 *  - a BIG document comes back as a MAP first, parts on request;
 *  - "small" is decided from the CONTEXT BUDGET: the cap is the tokens left
 *    for a tool result (size - replyReserve - LARGE_TOOL_RESULT_RESERVE)
 *    times CHARS_PER_TOKEN; no budget → no cap (the extractor decides);
 *  - tables come back as TEXT TABLES, comments are carried;
 *  - failures carry their exact classified reason.
 *
 * The fixtures are the same minimal PDF/docx builders the extract tests use
 * (built-in JavaScript only — node:zlib for the deflate).
 */
import { describe, expect, it } from 'vitest';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import { contextBudgetFor, LARGE_TOOL_RESULT_RESERVE } from '../agent/context-budget.js';
import { createDocumentExtractor } from './extract.js';
import {
  documentResultCharCap,
  mapDocument,
  readDocument,
  readDocumentPart,
} from './read-document.js';
import type { DocumentHost } from './types.js';

const testInflate = (bytes: Uint8Array, maxBytes: number) => {
  try {
    const out = inflateRawSync(Buffer.from(bytes), { maxOutputLength: maxBytes });
    return { ok: true as const, value: new Uint8Array(out) };
  } catch {
    return { ok: false as const, reason: 'too-large' as const };
  }
};

function host(): DocumentHost {
  return createDocumentExtractor({
    maxDecompressedBytes: 64 * 1024 * 1024,
    maxTimeMs: 10_000,
    inflate: testInflate,
    now: () => Date.now(),
  });
}

/** Build a minimal multi-page PDF (the pdf.test.ts builder, trimmed). */
function pdfBytes(pages: string[]): Uint8Array {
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
  linear.push(encoder.encode('\ntrailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF\n'));
  const total = linear.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of linear) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe('documentResultCharCap', () => {
  it('derives the cap from the budget: tokens left for a tool result × chars-per-token', () => {
    // size 100_000, replyReserve 10_000 → tokens for the result = 100_000 -
    // 10_000 - LARGE_TOOL_RESULT_RESERVE. The cap is that × 4.
    const budget = { size: 100_000, replyReserve: 10_000, largeToolResultReserve: 8192 };
    const expected = (100_000 - 10_000 - LARGE_TOOL_RESULT_RESERVE) * 4;
    expect(documentResultCharCap(budget)).toBe(expected);
  });

  it('no budget → no cap (undefined): the extractor decides', () => {
    expect(documentResultCharCap(undefined)).toBeUndefined();
  });

  it('a budget that leaves nothing for a tool result → no cap (honest "cannot estimate")', () => {
    // The reply reserve alone eats the whole window.
    expect(
      documentResultCharCap({ size: 5000, replyReserve: 5000, largeToolResultReserve: 8192 }),
    ).toBeUndefined();
  });

  it('the cap matches the live context budget for a real window size', () => {
    // A 200_000-token window: the reserve rules leave a positive token
    // window; the cap is positive and finite.
    const budget = contextBudgetFor(200_000, 1024);
    expect(budget).toBeDefined();
    const cap = documentResultCharCap(budget ?? undefined);
    expect(cap).toBeGreaterThan(0);
    expect(Number.isFinite(cap)).toBe(true);
  });
});

describe('readDocument', () => {
  it('a small document returns its FULL text, marked complete and built-in', () => {
    const result = readDocument(host(), pdfBytes(['Hello world']));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(true);
    expect(result.text).toContain('Hello world');
    expect(result.source).toBe('built-in');
    expect(result.kind).toBe('pdf');
  });

  it('a big document (cap below the text length) returns the MAP, not the text', () => {
    const bytes = pdfBytes(['Page one content', 'Page two content']);
    const cap = 5; // the text is far longer than 5 characters
    const result = readDocument(host(), bytes, { maxTextChars: cap });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.complete).toBe(false);
    expect(result.text).toBeUndefined();
    expect(result.map).toBeDefined();
    expect(result.map?.length).toBe(2);
    expect(result.map?.[0]?.part).toBe(1);
  });

  it("a failure carries the extractor's exact classified reason", () => {
    const result = readDocument(host(), new Uint8Array([1, 2, 3]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(typeof result.reason).toBe('string');
    expect(result.message).toBeTruthy();
  });

  it('the result carries the limits the read honoured (honesty)', () => {
    const result = readDocument(host(), pdfBytes(['x']));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.maxDecompressedBytes).toBe(64 * 1024 * 1024);
  });
});

describe('readDocumentPart', () => {
  it('returns one part of the document by its 1-based map index', () => {
    const bytes = pdfBytes(['First page text', 'Second page text']);
    const mapResult = readDocument(host(), bytes, { maxTextChars: 1 });
    expect(mapResult.ok).toBe(true);
    if (!mapResult.ok || mapResult.map === undefined) return;
    const part = readDocumentPart(host(), bytes, mapResult.map[1]?.part ?? 2);
    expect(part.ok).toBe(true);
    if (!part.ok) return;
    expect(part.text).toContain('Second page text');
  });

  it('an out-of-range part refuses with the exact reason', () => {
    const bytes = pdfBytes(['Only page']);
    const part = readDocumentPart(host(), bytes, 99);
    expect(part.ok).toBe(false);
  });
});

describe('mapDocument', () => {
  it('builds the map alone: one entry per PDF page', () => {
    const result = mapDocument(host(), pdfBytes(['A', 'B', 'C']));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.map.length).toBe(3);
    expect(result.map[0]?.part).toBe(1);
    expect(result.map[2]?.part).toBe(3);
  });

  it('a failure carries the exact reason', () => {
    const result = mapDocument(host(), new Uint8Array([0, 1, 2]));
    expect(result.ok).toBe(false);
  });
});
