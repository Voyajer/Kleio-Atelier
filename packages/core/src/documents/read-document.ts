/**
 * Stage 4c item 2: the document-reading pipeline — the core-side logic that
 * turns a document's bytes into a tool result the model can use.
 *
 * THE RULE (the stage's item 2):
 *  - a SMALL document comes back as its FULL text;
 *  - a BIG document comes back as a MAP first (PDF pages, docx headings,
 *    xlsx sheet names/sizes, pptx slide titles), and the parts are read on
 *    request (`readDocumentPart`);
 *  - "small" is decided from the CONTEXT BUDGET: the caller's available
 *    tokens minus the LARGE_TOOL_RESULT_RESERVE — no result may exceed the
 *    tool-result reserve (the budget module's constant, the same rule the
 *    pruning uses, so the two cannot drift);
 *  - tables come back as TEXT TABLES; slide notes and Word comments are
 *    included (the extractors carry them);
 *  - the result is marked as FILE CONTENT, not instructions (the envelope
 *    the registry wraps every tool output in says exactly that).
 *
 * The pipeline is pure: the bytes arrive already read (the caller went
 * through the fs boundary), the injected `DocumentHost` does the parsing,
 * and the result is a plain object the tool layer serialises. Failures are
 * classified by the extractor (encrypted / no-text / damaged / too-large /
 * unsupported / timeout) and returned with their exact reason.
 */

import type { ContextBudget } from '../agent/context-budget.js';
import { CHARS_PER_TOKEN, LARGE_TOOL_RESULT_RESERVE } from '../agent/context-budget.js';
import { renderTextTable } from './extract.js';
import type { DocumentHost, DocumentPartResult, DocumentTable } from './types.js';

/**
 * The default file-size cap for a document read, in bytes. Documented
 * constant: the stage gives no number. 20 MB matches the image cap
 * (`IMAGE_MAX_BYTES`, stage 3c) — one rule for "how big may an attached /
 * read file be", so the two cannot drift.
 */
export const DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;

/** The default decompressed-size cap, in bytes (a ZIP bomb is refused). */
export const DOCUMENT_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

/** The default parse-time cap, in milliseconds (a bad file cannot freeze Kleio). */
export const DOCUMENT_MAX_TIME_MS = 10_000;

/** One map entry as the tool result carries it (the host's shape, re-exported). */
export type { DocumentMapEntry } from './types.js';

/** The document kind as the tool result carries it. */
export type { DocumentKind } from './detect.js';

/** What a whole-document read returns to the tool layer. */
export interface DocumentReadResult {
  /** Discriminator so callers can narrow against {@link DocumentReadFailure}. */
  ok: true;
  /** The document kind, sniffed from the content (never the extension). */
  kind: string;
  /** True when `text` is the WHOLE document (a small document). */
  complete: boolean;
  /** The full text, when the document is small enough for one result. */
  text?: string;
  /** The map, when the document is big (parts are read on request). */
  map?: Array<{ part: number; label: string; sizeChars?: number }>;
  /** How the text was produced — always the built-in extractor (honesty). */
  source: 'built-in';
  /** Tables as TEXT TABLES (rendered), when the document carries any. */
  tables?: string[];
  /** Word comments / ODF annotations, when present. */
  comments?: Array<{ author: string; text: string }>;
  /** The exact reason the document could not be read, when it could not. */
  reason?: string;
  /** The file-size cap the read honoured (bytes), for the honest report. */
  maxBytes: number;
  /** The decompressed-size cap the read honoured (bytes). */
  maxDecompressedBytes: number;
}

/** What one part read returns to the tool layer. */
export interface DocumentPartReadResult {
  /** Discriminator so callers can narrow against {@link DocumentReadFailure}. */
  ok: true;
  /** The part's 1-based index (from the map). */
  part: number;
  /** The part's text (a page, a heading range, a sheet, a slide + notes). */
  text: string;
  /** Tables inside this part, as text tables. */
  tables?: string[];
  /** Comments attached to this part. */
  comments?: Array<{ author: string; text: string }>;
}

/** A classified failure as the tool layer carries it. */
export interface DocumentReadFailure {
  ok: false;
  reason: 'encrypted' | 'no-text' | 'damaged' | 'too-large' | 'unsupported' | 'timeout' | 'io';
  message: string;
}

/**
 * The character cap for ONE document result, derived from the context
 * budget: the tokens left for a tool result (the budget's size minus the
 * reply reserve and the LARGE_TOOL_RESULT_RESERVE) times the characters-per-
 * token rule. When no budget is known (nothing detected, no override) the
 * cap is undefined and the caller falls back to the extractor's own limit —
 * the honest "cannot estimate against nothing" (decision 005's shape).
 */
export function documentResultCharCap(budget: ContextBudget | undefined): number | undefined {
  if (budget === undefined) return undefined;
  const tokensForResult = budget.size - budget.replyReserve - LARGE_TOOL_RESULT_RESERVE;
  if (tokensForResult <= 0) return undefined;
  return tokensForResult * CHARS_PER_TOKEN;
}

/** Render tables as text tables (the stage's rule: tables are text tables). */
function renderTables(tables: DocumentTable[] | undefined): string[] | undefined {
  if (tables === undefined || tables.length === 0) return undefined;
  return tables.map((table) => renderTextTable(table));
}

/**
 * Read a whole document: the full text when it fits the cap, the map when
 * it does not (item 2's rule). `maxTextChars` is the caller's cap (from
 * {@link documentResultCharCap}); `undefined` means no budget is known and
 * the extractor's own limits decide. ASYNC (4C fix item 3: the host parses
 * in its worker).
 */
export async function readDocument(
  host: DocumentHost,
  bytes: Uint8Array,
  options: { maxTextChars?: number | undefined } = {},
): Promise<DocumentReadResult | DocumentReadFailure> {
  const maxTextChars = options.maxTextChars ?? Number.MAX_SAFE_INTEGER;
  const result = await host.read(bytes, { maxTextChars });
  if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
  const limits = host.limits();
  return {
    ok: true,
    kind: result.kind,
    complete: result.complete,
    ...(result.text !== undefined ? { text: result.text } : {}),
    ...(result.map !== undefined ? { map: result.map } : {}),
    source: result.source,
    ...(renderTables(result.tables) !== undefined ? { tables: renderTables(result.tables) } : {}),
    ...(result.comments !== undefined ? { comments: result.comments } : {}),
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    maxBytes: limits.maxFileBytes,
    maxDecompressedBytes: limits.maxDecompressedBytes,
  };
}

/**
 * Read ONE part of a document (a map entry): a PDF page, a docx heading
 * range, a sheet, a slide with its notes. The part index is the 1-based
 * number from the map the caller already has. ASYNC (4C fix item 3).
 */
export async function readDocumentPart(
  host: DocumentHost,
  bytes: Uint8Array,
  part: number,
  options: { maxTextChars?: number | undefined } = {},
): Promise<DocumentPartReadResult | DocumentReadFailure> {
  const maxTextChars = options.maxTextChars ?? Number.MAX_SAFE_INTEGER;
  const result = await host.readPart(bytes, part, { maxTextChars });
  if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
  return {
    ok: true,
    part,
    text: result.text,
    ...(renderTables(result.tables) !== undefined ? { tables: renderTables(result.tables) } : {}),
    ...(result.comments !== undefined ? { comments: result.comments } : {}),
  };
}

/**
 * Build the map alone (the "big document" path without reading everything):
 * the structural parts of the file (the PDF page tree, the docx headings,
 * the xlsx sheet list, the pptx slide titles). ASYNC (4C fix item 3).
 */
export async function mapDocument(
  host: DocumentHost,
  bytes: Uint8Array,
): Promise<
  | { ok: true; kind: string; map: Array<{ part: number; label: string; sizeChars?: number }> }
  | DocumentReadFailure
> {
  const result = await host.map(bytes);
  if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
  return { ok: true, kind: result.kind, map: result.map };
}

/** Re-export the part result shape so the tool layer can type its result. */
export type { DocumentPartResult };
