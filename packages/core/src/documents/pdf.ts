/**
 * Stage 4C FIX item 2: the PDF text extractor, now built on `pdfjs-dist`
 * (the maintained Mozilla PDF reader) instead of the hand-written parser.
 *
 * The hand-written reader failed on real files: every PDF produced by
 * LibreOffice or ReportLab came back as `no-text` (its content streams use
 * object streams, cross-reference streams and filter chains the hand-written
 * scan did not implement). `pdfjs-dist` is the established, maintained
 * implementation of the format; it is pinned in the lockfile.
 *
 * What this reader does NOT do (said exactly, never guessed — the stage's
 * rule): it does not OCR. A scanned PDF (images only, no text) comes back as
 * `no-text` with the exact message "the PDF has no extractable text (it is
 * likely a scan); OCR is not built in". An encrypted PDF is refused with
 * `encrypted` (pdf.js raises a PasswordException — no password is ever
 * supplied). A damaged file is refused with `damaged` and the exact reason.
 *
 * The parse runs inside the HOST's worker (stage 4C fix item 3): a slow or
 * hostile file is killed at the time limit there. The time budget is still
 * checked between pages, so a multi-page parse that overruns reports
 * `timeout` even inside a worker that outlives the budget.
 */

// The non-legacy build extracts the same text in Node as the legacy one and
// has no canvas-polyfill block, but it prints one import-time warning ("Please
// use the `legacy` build in Node.js environments") — a host must stay silent,
// so the warning is captured (console.warn is saved/restored around the
// dynamic import) and re-checked: if ANY other warning appears the failure is
// reported loudly, never swallowed. `types/src/pdf.d.ts` carries the real
// declarations (the package's `types` field); the build folder has no .d.mts.
import type { PDFDocumentProxy } from 'pdfjs-dist';

/** The pdf.js entry points this reader uses (typed via the package's `types`
 *  field — see the comment above). */
interface PdfjsModule {
  getDocument(
    src: Parameters<typeof import('pdfjs-dist').getDocument>[0],
  ): ReturnType<typeof import('pdfjs-dist').getDocument>;
}

let pdfjsPromise: Promise<PdfjsModule> | undefined;

/** Import pdf.js once, capturing its single known Node warning. Any OTHER
 *  warning during import is re-thrown: the host must never silently swallow a
 *  real problem (the import happens before any parse can report failures). */
async function loadPdfjs(): Promise<PdfjsModule> {
  if (pdfjsPromise !== undefined) return pdfjsPromise;
  const savedWarn = console.warn;
  const captured: string[] = [];
  console.warn = (message?: unknown, ...rest: unknown[]): void => {
    captured.push(`${String(message)} ${rest.map(String).join(' ')}`.trim());
  };
  let loaded: PdfjsModule;
  try {
    // The dynamic import resolves to `{ default: <module> }` under NodeNext
    // (the package's entry is CommonJS-interop friendly); `default` first,
    // then the namespace itself for the plain-ESM case.
    const mod = (await import('pdfjs-dist')) as PdfjsModule & { default?: PdfjsModule };
    loaded = mod.default ?? mod;
  } finally {
    console.warn = savedWarn;
  }
  const unexpected = captured.filter(
    (line) => !line.includes('Please use the `legacy` build in Node.js environments'),
  );
  if (unexpected.length > 0) {
    throw new Error(`pdf.js import warned unexpectedly: ${unexpected.join(' | ')}`);
  }
  pdfjsPromise = Promise.resolve(loaded);
  return loaded;
}

/** One text item of a page's content (pdf.js's `TextItem`, narrowed to the
 *  fields this reader uses — the library's own type carries `any` fields). */
interface PdfTextItem {
  str: string;
  transform?: readonly unknown[];
}

import type { DocumentMapEntry } from './types.js';

/** A page's extracted text, with its map label. */
export interface PdfPageText {
  /** The 1-based page number (the map entry's `part`). */
  page: number;
  /** The page's text, items joined in reading order. */
  text: string;
  /** Approximate size in characters (for the budget). */
  sizeChars: number;
}

/** Parse options the caller controls. */
export interface PdfParseOptions {
  /** Is the deadline passed? (Injected so the core stays pure of clock reads;
   *  the parse checks it between pages.) */
  timedOut: () => boolean;
}

/** Is this error pdf.js's "wrong password" signal? */
function isPasswordError(error: unknown): boolean {
  return error instanceof Error && error.name === 'PasswordException';
}

/** Is this error pdf.js's "not a PDF / damaged" signal? */
function isInvalidPdfError(error: unknown): boolean {
  return error instanceof Error && error.name === 'InvalidPDFException';
}

/** One page's text: the text items joined in order (a space between items on
 *  the same line, a newline when the item's y position drops). */
function pageText(items: readonly PdfTextItem[]): string {
  const lines: string[] = [];
  let lastTop: number | undefined;
  for (const item of items) {
    const transform = item.transform;
    // The transform matrix's y component (index 5) is the item's baseline.
    const top =
      Array.isArray(transform) && typeof transform[5] === 'number' ? transform[5] : undefined;
    if (lastTop !== undefined && top !== undefined && lastTop - top > 1) {
      lines.push('\n');
    } else if (lines.length > 0 && !lines[lines.length - 1]?.endsWith('\n')) {
      lines.push(' ');
    }
    lines.push(item.str);
    lastTop = top;
  }
  return lines
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

/** Read one page's text items through pdf.js (typed locally: the library's
 *  own item type carries `any` fields this reader never touches). */
async function readPageText(pdf: PDFDocumentProxy, pageNumber: number): Promise<string> {
  const page = await pdf.getPage(pageNumber);
  const content = await page.getTextContent();
  const items = (content.items as readonly unknown[]).filter(
    (item): item is PdfTextItem =>
      typeof item === 'object' &&
      item !== null &&
      'str' in item &&
      typeof (item as PdfTextItem).str === 'string',
  );
  const text = pageText(items);
  void page.cleanup();
  return text;
}

/**
 * The whole-PDF parse: pages in order, each with its text. Returns the pages
 * or a classified failure (`encrypted`, `no-text`, `damaged`, `timeout`).
 */
export async function parsePdf(
  bytes: Uint8Array,
  options: PdfParseOptions,
): Promise<{ ok: true; pages: PdfPageText[] } | { ok: false; reason: string; message: string }> {
  // The import happens lazily (once, cached) so merely importing this module
  // never prints pdf.js's import-time warning into a host's stderr.
  const { getDocument } = await loadPdfjs();
  // A copy: pdf.js transfers/retains the input buffer.
  const data = new Uint8Array(bytes);
  // `getDocument` returns the loading task; `.promise` resolves to the
  // document proxy. The task is kept so the finally can destroy it.
  const task = getDocument({
    data,
    // No password is ever supplied: an encrypted PDF raises here, and the
    // refusal is exact (the stage's rule).
    verbosity: 0,
    useWorkerFetch: false,
    disableFontFace: true,
  });
  let pdf: PDFDocumentProxy;
  try {
    pdf = await task.promise;
    await pdf.getMetadata();
  } catch (error) {
    if (isPasswordError(error)) {
      return {
        ok: false,
        reason: 'encrypted',
        message: 'the PDF is encrypted; Kleio reads only unencrypted PDFs',
      };
    }
    if (isInvalidPdfError(error)) {
      return {
        ok: false,
        reason: 'damaged',
        message: 'the file is not a readable PDF (it is damaged or truncated)',
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: 'damaged', message: `the PDF could not be opened: ${message}` };
  }
  const pages: PdfPageText[] = [];
  try {
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      if (options.timedOut()) {
        return {
          ok: false,
          reason: 'timeout',
          message: `the PDF parse exceeded its time limit after ${String(pages.length)} pages`,
        };
      }
      const text = await readPageText(pdf, pageNumber);
      pages.push({ page: pageNumber, text, sizeChars: text.length });
    }
  } finally {
    await task.destroy();
  }
  const hasAnyText = pages.some((page) => page.text.length > 0);
  if (!hasAnyText) {
    return {
      ok: false,
      reason: 'no-text',
      message: 'the PDF has no extractable text (it is likely a scan); OCR is not built in',
    };
  }
  return { ok: true, pages };
}

/** The map of a parsed PDF: one entry per page (item 2's "PDF pages"). */
export function pdfMap(pages: PdfPageText[]): DocumentMapEntry[] {
  return pages.map((page) => ({
    part: page.page,
    label: `Page ${String(page.page)}`,
    sizeChars: page.sizeChars,
  }));
}
