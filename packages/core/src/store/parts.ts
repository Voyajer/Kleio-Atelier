/**
 * Typed message parts (stage 3a item 2).
 *
 * A message row stores exactly what the model conversation contains, as
 * typed JSON parts. This module owns the part shapes and their (de)serialisation;
 * the database layer only moves JSON text.
 *
 * Part kinds:
 * - `text`: user or assistant prose.
 * - `reasoning`: the model's thinking. ALWAYS stored (DESIGN.md storage
 *   addendum); whether it is SENT back is a per-model profile setting
 *   ("preserve reasoning in history", default off) applied at send time.
 * - `tool_call`: the model asked for a tool. Carries the call id, name and
 *   raw arguments text (decision 010 keeps arguments unvalidated).
 * - `tool_result`: the answer to a tool call. Carries the call id, status,
 *   and the note when the user left one.
 * - `approval_note`: the marked user-role note that rides with an approval
 *   decision (DESIGN.md §7). Rendered as a note, never as a user message.
 * - `attachment_ref`: an attachment reference (used in stage 3c).
 */

/** A text part. */
export interface TextPart {
  kind: 'text';
  text: string;
  /**
   * Fix item 5: this text part is a COMPACTION note — the human-facing record
   * of a summary. The stored row carries the flag so the UI can render the
   * note as ONE collapsed line with the summary expandable, even after a
   * reopen (the flag lives on the row, not in the event that introduced it).
   * OPTIONAL: absent on every other text part.
   */
  compaction?: boolean;
}

/** A reasoning part (the model's thinking). */
export interface ReasoningPart {
  kind: 'reasoning';
  text: string;
}

/** A tool-call part: the model asked for `name` with raw `arguments` text. */
export interface ToolCallPart {
  kind: 'tool_call';
  callId: string;
  name: string;
  /** The raw arguments text exactly as streamed (decision 010). */
  arguments: string;
}

/** The status of a tool result. */
export type ToolResultStatus = 'ok' | 'error' | 'stopped' | 'blocked' | 'not-run';

/** A tool-result part: the answer to one tool call. */
export interface ToolResultPart {
  kind: 'tool_result';
  callId: string;
  status: ToolResultStatus;
  /**
   * The tool name, when the wire message carried one (the loop always sets
   * `name` on a tool result). Optional so the part parses rows written by
   * older builds; round-trips exactly when present.
   */
  name?: string;
  /** The output text the model sees (already enveloped/stripped upstream). */
  output: string;
  /** The user's note, when they left one with the decision. */
  note?: string;
}

/**
 * A tool-produced image reference (stage 3c item 4), stored on the tool's
 * result part AFTER the `tool_result` part. The image BYTES are never
 * stored — the reference names the chat's attachment file, exactly like a
 * user attachment — so the stored history keeps the structured form and the
 * wire rebuilds the `image_url` part from the file at request time.
 *
 * The wire rule (decision 045): OpenAI tool messages are text-only, so a
 * tool image is sent as the tool message text ("image attached below")
 * followed by a clearly marked USER-role message carrying the image, with
 * the tool-image marker line leading it — the same marker rules as the
 * approval note (the marker is stripped from all tool output, so a tool
 * cannot imitate it).
 */
export interface ToolImageRefPart {
  kind: 'tool_image_ref';
  /** The image's stored file name under the chat's attachments folder. */
  name: string;
  /** The type sniffed from the file's CONTENT (never the extension). */
  mime: AttachmentMime;
  size: number;
  /** sha256 of the file bytes. */
  hash: string;
  /** The tool call that produced the image. */
  callId: string;
}

/**
 * An approval-note part: the marked user-role note that rides with an
 * approval decision. Stored as such and rendered as a note, not as a user
 * message (stage 3a item 2).
 */
export interface ApprovalNotePart {
  kind: 'approval_note';
  /** The decision the note belongs to. */
  decision: 'approve' | 'deny' | 'dismiss';
  text: string;
  /** The tool call the note belongs to, when there is one. */
  callId?: string;
}

/**
 * The image types Kleio accepted for attachments (stage 3c item 2), by
 * sniffed MIME. Stage 4c item 3 widened USER attachments to documents, so
 * the stored-part parser accepts any non-empty mime with a `/` (the wire
 * schema's rule); this union stays the image set for the tool-image path
 * (`tool_image_ref` keeps its image-only type) and for `isAttachmentMime`.
 */
export const ATTACHMENT_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

export type AttachmentMime = (typeof ATTACHMENT_MIMES)[number];

/** Is `value` one of the four accepted IMAGE attachment MIMEs? */
export function isAttachmentMime(value: unknown): value is AttachmentMime {
  return typeof value === 'string' && (ATTACHMENT_MIMES as readonly string[]).includes(value);
}

/**
 * Is `value` an accepted attachment MIME for a USER attachment (stage 4c
 * item 3: an image type OR a document type the content sniffer produced)?
 * The rule mirrors the protocol's `attachmentMimeSchema`: non-empty with a
 * `/` (a type/subtype), so a stored part can never carry a type the wire
 * schema would reject.
 */
export function isStoredAttachmentMime(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.includes('/');
}

/** An attachment reference (stage 3c item 2; stage 4c item 3 widened it to documents). */
export interface AttachmentRefPart {
  kind: 'attachment_ref';
  /** The attachment's stored file name under the chat's attachments folder. */
  name: string;
  /**
   * Fix item 6: the ORIGINAL file name (pre-hash). The stored `name`
   * carries the 12-hex content-hash prefix; the chip shows this so the
   * user never sees the hash. Absent on an older build's reference.
   */
  originalName?: string;
  /**
   * The type sniffed from the file's CONTENT (never the extension): one of
   * the four image types, or a document type (`application/pdf`, the OOXML/
   * ODF types, `text/csv`, `text/plain`, …) — any `type/subtype`.
   */
  mime: string;
  size: number;
  /** sha256 of the file bytes. */
  hash: string;
  width?: number;
  height?: number;
}

/** Every typed part kind. */
export type MessagePart =
  | TextPart
  | ReasoningPart
  | ToolCallPart
  | ToolResultPart
  | ApprovalNotePart
  | AttachmentRefPart
  | ToolImageRefPart;

/** The part `kind` discriminators, as a const array for validation. */
export const MESSAGE_PART_KINDS = [
  'text',
  'reasoning',
  'tool_call',
  'tool_result',
  'approval_note',
  'attachment_ref',
  'tool_image_ref',
] as const;

/** Is `value` a known part kind? */
export function isMessagePartKind(value: unknown): value is MessagePart['kind'] {
  return typeof value === 'string' && (MESSAGE_PART_KINDS as readonly string[]).includes(value);
}

/**
 * Serialise parts to the JSON text a message row stores. Parts are stored in
 * order; the array IS the order.
 */
export function serialiseParts(parts: MessagePart[]): string {
  return JSON.stringify(parts);
}

/**
 * Parse the JSON text a message row stores. Returns `undefined` when the text
 * is not valid JSON or is not an array of known parts — the caller decides
 * what a malformed row means (stage 3a: treat as empty, never throw).
 */
export function parseParts(json: string): MessagePart[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const parts: MessagePart[] = [];
  for (const entry of parsed) {
    const part = asPart(entry);
    if (part === undefined) return undefined;
    parts.push(part);
  }
  return parts;
}

/** Narrow one unknown JSON value to a {@link MessagePart}, or undefined. */
function asPart(value: unknown): MessagePart | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (!isMessagePartKind(kind)) return undefined;
  switch (kind) {
    case 'text':
    case 'reasoning':
      return asTextPart(kind, record);
    case 'tool_call':
      return asToolCallPart(record);
    case 'tool_result':
      return asToolResultPart(record);
    case 'approval_note':
      return asApprovalNotePart(record);
    case 'attachment_ref':
      return asAttachmentRefPart(record);
    case 'tool_image_ref':
      return asToolImageRefPart(record);
  }
}

/** A `text` or `reasoning` part: one string field, plus the compaction flag on a text part. */
function asTextPart(
  kind: 'text' | 'reasoning',
  record: Record<string, unknown>,
): MessagePart | undefined {
  const text = record.text;
  if (typeof text !== 'string') return undefined;
  if (kind === 'text' && record.compaction === true) return { kind, text, compaction: true };
  return { kind, text };
}

/** A `tool_call` part: callId, name, raw arguments. */
function asToolCallPart(record: Record<string, unknown>): ToolCallPart | undefined {
  const callId = record.callId;
  const name = record.name;
  const args = record.arguments;
  if (typeof callId !== 'string' || typeof name !== 'string' || typeof args !== 'string') {
    return undefined;
  }
  return { kind: 'tool_call', callId, name, arguments: args };
}

/** A `tool_result` part: callId, status, output, optional name and note. */
function asToolResultPart(record: Record<string, unknown>): ToolResultPart | undefined {
  const callId = record.callId;
  const status = record.status;
  const output = record.output;
  if (typeof callId !== 'string' || typeof output !== 'string' || !isToolResultStatus(status)) {
    return undefined;
  }
  const name = record.name;
  const note = record.note;
  const part: ToolResultPart = { kind: 'tool_result', callId, status, output };
  if (typeof name === 'string') part.name = name;
  if (typeof note === 'string') part.note = note;
  return part;
}

/** An `approval_note` part: decision, text, optional callId. */
function asApprovalNotePart(record: Record<string, unknown>): ApprovalNotePart | undefined {
  const decision = record.decision;
  const text = record.text;
  if (
    (decision !== 'approve' && decision !== 'deny' && decision !== 'dismiss') ||
    typeof text !== 'string'
  ) {
    return undefined;
  }
  const callId = record.callId;
  return typeof callId === 'string'
    ? { kind: 'approval_note', decision, text, callId }
    : { kind: 'approval_note', decision, text };
}

/** A `tool_image_ref` part: name, mime, size, hash, callId. */
function asToolImageRefPart(record: Record<string, unknown>): ToolImageRefPart | undefined {
  const name = record.name;
  const mime = record.mime;
  const size = record.size;
  const hash = record.hash;
  const callId = record.callId;
  if (
    typeof name !== 'string' ||
    !isAttachmentMime(mime) ||
    typeof size !== 'number' ||
    typeof hash !== 'string' ||
    typeof callId !== 'string'
  ) {
    return undefined;
  }
  return { kind: 'tool_image_ref', name, mime, size, hash, callId };
}

/** An `attachment_ref` part: name, mime, size, hash, optional dimensions. */
function asAttachmentRefPart(record: Record<string, unknown>): AttachmentRefPart | undefined {
  const name = record.name;
  const mime = record.mime;
  const size = record.size;
  const hash = record.hash;
  if (
    typeof name !== 'string' ||
    !isStoredAttachmentMime(mime) ||
    typeof size !== 'number' ||
    typeof hash !== 'string'
  ) {
    return undefined;
  }
  // Fix item 6: the pre-hash ORIGINAL name, when the reference carried one.
  const originalName = record.originalName;
  const width = record.width;
  const height = record.height;
  const base: AttachmentRefPart = {
    kind: 'attachment_ref',
    name,
    ...(typeof originalName === 'string' && originalName.length > 0 ? { originalName } : {}),
    mime,
    size,
    hash,
  };
  return typeof width === 'number' && typeof height === 'number'
    ? { ...base, width, height }
    : base;
}

/** Is `value` a known tool-result status? */
function isToolResultStatus(value: unknown): value is ToolResultStatus {
  return (
    value === 'ok' ||
    value === 'error' ||
    value === 'stopped' ||
    value === 'blocked' ||
    value === 'not-run'
  );
}
