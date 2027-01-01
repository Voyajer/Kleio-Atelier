/**
 * Stage 4c item 1: the document-extraction interface.
 *
 * ONE interface in core, implemented in the host (`apps/desktop/src/core-host/
 * node-document-host.ts`), using built-in JavaScript libraries only
 * (node:zlib for deflate, the hand-written ZIP/PDF readers in core). The
 * interface is injected the same way `FsHost` and `PtyHost` are (decisions
 * 008/011/017): the core owns the LOGIC and the shapes, the host owns the
 * real bytes and the native decompression.
 *
 * Safety rules the implementation must honour (the stage's):
 *  - documents are only READ: no macros, no scripts, no remote fetching;
 *  - file size, decompressed size and time are limited — a bad file can
 *    never freeze or crash Kleio;
 *  - when something cannot be read (encrypted, scanned PDF with no text,
 *    damaged) the reason is said EXACTLY, never guessed.
 */

import type { DocumentKind } from './detect.js';

/** One map entry: a structural unit of a document (a page, a heading, a sheet, a slide). */
export interface DocumentMapEntry {
  /** The part id the caller passes back to `readPart` (1-based index into this list). */
  part: number;
  /** The entry's label: a page number, a heading text, a sheet name, a slide title. */
  label: string;
  /** The entry's approximate size in characters, when known (for the budget). */
  sizeChars?: number;
}

/** A table as returned by an extractor: rows of cells, text only. */
export interface DocumentTable {
  /** The table's caption/label, when the format carries one. */
  label?: string;
  /** The rows; each row is an array of cell strings. */
  rows: string[][];
}

/** A Word comment (author + text), included per the stage's rule. */
export interface DocumentComment {
  author: string;
  text: string;
}

/**
 * What `read` returns for a whole document: either the FULL text (a small
 * document) or a MAP plus a hint that parts can be read (a big one). The
 * caller decides "small" from the context budget (item 2) and may ask for
 * the map even when the text would fit.
 */
export interface DocumentFullResult {
  ok: true;
  /** The document kind, sniffed by the host from the content. */
  kind: DocumentKind;
  /** The full text, when the whole document fits the caller's cap. */
  text?: string;
  /** True when `text` is the whole document (no map needed). */
  complete: boolean;
  /** The map, when the document is too big for one result. */
  map?: DocumentMapEntry[];
  /** How the text was produced (built-in, system tool) — honesty about the source. */
  source: 'built-in';
  /** Tables the document carries (already rendered as text tables). */
  tables?: DocumentTable[];
  /** Word comments (docx) / ODF annotations (odt), when present. */
  comments?: DocumentComment[];
  /** The exact reason the document could not be read, when `complete` is false and there is no text. */
  reason?: string;
}

/** What `readPart` returns for one map entry. */
export interface DocumentPartResult {
  ok: true;
  /** The part's text (a page, a heading range, a sheet, a slide + its notes). */
  text: string;
  /** Tables inside this part, as text tables. */
  tables?: DocumentTable[];
  /** Comments attached to this part (slide notes ride in `text`). */
  comments?: DocumentComment[];
}

/** A classified failure: the reason is said exactly, never guessed. */
export interface DocumentFailure {
  ok: false;
  /** Why it failed, classified for the caller's logic. */
  reason: 'encrypted' | 'no-text' | 'damaged' | 'too-large' | 'unsupported' | 'timeout' | 'io';
  /** The exact, human-readable reason (the stage's rule: say exactly what happened). */
  message: string;
}

/** The limits the host enforces (the stage's safety rules). */
export interface DocumentLimits {
  /** The maximum file size in bytes the host will read. */
  maxFileBytes: number;
  /** The maximum decompressed size in bytes the host will produce. */
  maxDecompressedBytes: number;
  /** The maximum parse time in milliseconds the host allows. */
  maxTimeMs: number;
}

/**
 * The document-extraction interface (one interface in core, implemented in
 * the host). Every method is ASYNC by contract (4C fix item 3: the parsing
 * runs in the host's worker, so a slow or hostile file is killed at the time
 * limit there; the PDF parse is async through pdf.js), and every method
 * honours the limits in `limits` — a bad file returns a classified failure,
 * it never hangs or crashes.
 *
 * `read` extracts a whole document (the caller decides small vs map from
 * the context budget; see `readOptions`). `readPart` extracts ONE map
 * entry. `map` returns only the map (the "big document" path without
 * reading everything).
 */
export interface DocumentHost {
  /** The limits this host enforces (so the caller can report them honestly). */
  limits(): DocumentLimits;
  /**
   * Read a whole document. `bytes` are the file's bytes (the host already
   * read them through the fs boundary — the host never re-reads the path,
   * so the read stays inside the caller's cap). `options.maxTextChars` is
   * the caller's cap on the returned text: when the full text exceeds it,
   * the result carries the MAP instead (item 2's rule, decided by the
   * caller's context budget).
   */
  read(
    bytes: Uint8Array,
    options: { maxTextChars: number; part?: number },
  ): Promise<DocumentFullResult | DocumentFailure>;
  /**
   * Read ONE part (a map entry) of a document: a PDF page, a docx heading
   * range, a sheet, a slide with its notes. `part` is the 1-based index
   * from the map. Returns a classified failure when the part cannot be read.
   */
  readPart(
    bytes: Uint8Array,
    part: number,
    options: { maxTextChars: number },
  ): Promise<DocumentPartResult | DocumentFailure>;
  /**
   * Build the map alone (the "big document" path: the caller wants the
   * structure first, then parts on request). Cheap by contract — it reads
   * only the structural parts of the file (the PDF page tree, the docx
   * headings, the xlsx sheet list, the pptx slide titles).
   */
  map(
    bytes: Uint8Array,
  ): Promise<{ ok: true; kind: DocumentKind; map: DocumentMapEntry[] } | DocumentFailure>;
}
