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

// 4C fix item 1 (Node version matrix): the parse now runs on the `legacy`
// build. Two real bugs killed the non-legacy build on the Node versions the
// app ships on:
//  - Node 24: its `Uint8Array.prototype.toHex` (a brand-new V8 addition the
//    pdf.js worker's fingerprint getter calls) is NOT a function under the
//    vitest/bundled environment — "hashOriginal.toHex is not a function".
//    The legacy build polyfills `toHex` itself (its core-js block), so the
//    call always resolves.
//  - Node 22: the non-legacy build hit an unhandled rejection ("Promise.try
//    is not a function") during the fake-worker message loop and hung the
//    suite; the legacy build does not (its core-js polyfills include it).
// The legacy build also prints the import-time warning "Please use the
// `legacy` build in Node.js environments" from the NON-legacy entry, so that
// warning is captured (console.warn is saved/restored around the import) and
// re-checked: if ANY other warning appears the failure is reported loudly,
// never swallowed. `types/src/pdf.d.ts` carries the real declarations (the
// package's `types` field); the build folder has no .d.mts.
import { existsSync } from 'node:fs';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
// The desktop's core-host bundle marks `pdfjs-dist` external (vite.config
// .core-host.ts), so the worker build must be required by ABSOLUTE path — a
// bare specifier resolves against the bundle's own module, where the
// dependency is not installed (pnpm keeps it under the DECLARING package's
// node_modules, not the workspace root). `import.meta.url` points at THIS
// module, and the layouts differ:
//  - vitest: packages/core/src/documents/pdf.ts — one level up to
//    packages/core/node_modules (pnpm's symlinked store location).
//  - the tsc build: packages/core/dist/documents/pdf.js — two levels up to
//    the package root, then node_modules.
//  - the CJS bundle: apps/desktop/out/core-host/assets/dist-*.cjs — five
//    levels up to the repo root, then packages/core/node_modules.
//  - a CLI bundle copied to a temp dir (the doctor tests): no node_modules
//    near it at all — the resolution WALKS UP from the module's own
//    directory until the dependency is found (a plain Node resolution from
//    the module's location, exactly what `require('pdfjs-dist')` does when
//    the package IS resolvable).
// The walk-up is the primary rule; the fixed candidates cover the layouts
// the walk-up cannot express (a bundle whose module sits outside the
// workspace entirely).
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
/** Walk up from `start` until `pdfjs-dist/legacy/build/pdf.worker.mjs` exists
 *  under a `node_modules` folder; undefined when nothing is found. */
function findWorkerPath(start: string): string | undefined {
  let dir = start;
  for (;;) {
    const candidate = join(dir, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.mjs');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const workerCandidateRoots = [
  join(here, '..', 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.mjs'),
  join(here, '..', '..', 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.worker.mjs'),
  join(
    here,
    '..',
    '..',
    '..',
    '..',
    '..',
    'packages',
    'core',
    'node_modules',
    'pdfjs-dist',
    'legacy',
    'build',
    'pdf.worker.mjs',
  ),
];
// The worker build is looked up when the FIRST parse needs it (not at
// module load): a bundle copied somewhere with no dependency nearby (the
// doctor tests' temp-dir probe) must still LOAD and run every check that
// does not touch PDF — the pdf.js failure belongs to the parse, where it is
// reported honestly, not to the import.
let workerPath: string | undefined;

/** Resolve the pdf.js worker build by absolute path (see the comment above);
 *  throws the exact classified reason when the dependency is not resolvable
 *  from this module's location. */
function resolveWorkerPath(): string {
  if (workerPath !== undefined) return workerPath;
  const found =
    findWorkerPath(here) ?? workerCandidateRoots.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(
      `pdf.js worker build not found (walked up from ${here}; candidates: ${workerCandidateRoots.join(', ')})`,
    );
  }
  workerPath = found;
  return found;
}
/** The pdf.js entry points this reader uses (typed via the package's `types`
 *  field — see the comment above). */
interface PdfjsModule {
  getDocument(
    src: Parameters<typeof import('pdfjs-dist').getDocument>[0],
  ): ReturnType<typeof import('pdfjs-dist').getDocument>;
}

let pdfjsPromise: Promise<PdfjsModule> | undefined;

/** The pdf.js "fake worker" global its in-process fallback checks first
 *  (`globalThis.pdfjsWorker?.WorkerMessageHandler`): when set, the fallback
 *  never imports `workerSrc` — the fast path this module needs in a
 *  bundled CommonJS host (see loadPdfjs). Typed locally: the pdf.js types
 *  do not declare the global (the runtime does, in pdf.worker.mjs). */
interface PdfjsWorkerGlobal {
  pdfjsWorker?: { WorkerMessageHandler?: unknown };
}

/** Import pdf.js once, capturing its single known Node warning. Any OTHER
 *  warning during import is re-thrown: the host must never silently swallow a
 *  real problem (the import happens before any parse can report failures). */
async function loadPdfjs(): Promise<PdfjsModule> {
  if (pdfjsPromise !== undefined) return pdfjsPromise;
  // 4C fix item 4 (real-window pass): pdf.js's in-process "fake worker"
  // fallback (it runs in-process when no real worker exists) loads the
  // worker code with a DYNAMIC IMPORT of `GlobalWorkerOptions.workerSrc`,
  // which defaults to "./pdf.worker.mjs" — a relative specifier that
  // resolves against the CALLER'S module. Under the desktop's bundled
  // CommonJS host that specifier points at the build output, where the
  // worker file is not, and every PDF parse would fail with
  // "Setting up fake worker failed: Cannot find module ...". The fix is
  // the documented one: put pdf.js's own `WorkerMessageHandler` on
  // `globalThis.pdfjsWorker` so the fallback takes the fast path and never
  // imports anything. `require` (via createRequire, the Node way to load a
  // module from a module) resolves the worker build from the package root
  // exactly where the main entry was resolved from.
  const workerGlobal = (globalThis as PdfjsWorkerGlobal).pdfjsWorker;
  if (workerGlobal?.WorkerMessageHandler === undefined) {
    // The worker build is required by ABSOLUTE path (no bare specifier: the
    // bundled host resolves those against its own module, where the
    // dependency is not installed) — the same file the package's own entry
    // resolves to, so the fast path always works in a bundled CommonJS host.
    require(resolveWorkerPath());
  }
  const savedWarn = console.warn;
  const captured: string[] = [];
  console.warn = (message?: unknown, ...rest: unknown[]): void => {
    captured.push(`${String(message)} ${rest.map(String).join(' ')}`.trim());
  };
  let loaded: PdfjsModule;
  try {
    // The import resolves to `{ default: <module> }` under NodeNext (the
    // package's entry is CommonJS-interop friendly); `default` first, then
    // the namespace itself for the plain-ESM case. Under the bundled
    // CommonJS host the bare specifier is external (vite.config
    // .core-host.ts) and resolves against the BUNDLE's own module — where
    // the dependency is not installed — so the entry is imported by
    // ABSOLUTE path, exactly like the worker build above: the same file
    // the package's own entry resolves to, from the package's own
    // node_modules location.
    // The worker build lives in `legacy/build/`; the package entry sits one
    // level up (`legacy/build/pdf.mjs`), the same folder the worker was
    // resolved from — the legacy build carries the polyfills (Uint8Array
    // .toHex, Promise.try, ...) the non-legacy build lacks on Node 22/24.
    const mod = (await require(join(resolveWorkerPath(), '..', 'pdf.mjs'))) as PdfjsModule & {
      default?: PdfjsModule;
    };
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
