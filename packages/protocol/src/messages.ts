import './zod-env.js';

import { z } from 'zod';

/**
 * Message roles. Only `system`, `user` and `assistant` are needed for stage 1;
 * `tool` is listed so later stages do not need a breaking change.
 * `local_note` is for slash command replies and other local-only messages
 * that should be shown in the UI but NEVER sent to the model.
 */
export const roleSchema = z.enum(['system', 'user', 'assistant', 'tool', 'local_note']);

/**
 * One tool call an assistant message asked for, in the OpenAI wire shape:
 * `{ id, type: 'function', function: { name, arguments } }`.
 *
 * `arguments` is the raw arguments TEXT exactly as the server streamed it
 * (decision 010 keeps it concatenated but unvalidated), so it round-trips
 * unchanged through history and back onto the wire.
 */
export const chatToolCallSchema = z.object({
  id: z.string(),
  type: z.literal('function'),
  function: z.object({
    name: z.string(),
    arguments: z.string(),
  }),
});

/**
 * The message shape on the wire. `content` stays a plain string for every
 * existing caller; the three optional fields are the OPENAI tool-call
 * additions (stage 2b fix): `tool_calls` on an assistant message, and
 * `tool_call_id` + `name` on the `role: "tool"` result messages that answer
 * them. ChatMessage IS the wire shape — the OpenAI client puts `messages`
 * straight into the POST body — so these fields serialize as-is.
 *
 * `reasoning` (stage 3a item 2, flip in fix pass item 3 / decision 046):
 * the model's thinking, stored in the DB history ALWAYS (DESIGN.md storage
 * addendum) and sent back unless the model's profile turns "preserve
 * reasoning in history" off (the default is ON). The field is optional and
 * additive: it rides the wire only when the service puts it there, so a
 * server that has never seen it still gets the exact shape it gets today.
 * llama.cpp and other OpenAI-compatible servers ignore unrecognised fields
 * on a message, so an absent field is invisible to them.
 *
 * `rowId` (decision 043, fix pass item 1): the STORED database row id
 * (`messages.id`, a UUIDv7) of this message — the durable identity the UI
 * addresses edit / delete / regenerate / branch / swipe / markdown-toggle
 * by. It is OPTIONAL and ADDITIVE: present on a message read back from
 * storage, ABSENT on a message that has no row yet (an optimistic or echoed
 * local message) and on the model-request side, where there is no row to
 * point at. A message with no `rowId` is not addressable for server
 * operations, and the UI disables those controls rather than inventing an
 * address. The core strips it before a request goes to the model (see
 * `toModelMessages`), so it never rides the wire to a server.
 */
/**
 * Stage 3c item 2: one attachment reference — the main process saved the file
 * under `<data>/attachments/<chat id>/` and returns exactly this. `name` is
 * the SANITIZED stored file name (never a user-controlled path); `mime` is
 * the type sniffed from the file's CONTENT (never the extension the file
 * arrived with); `hash` is the sha256 of the stored bytes (hex);
 * `width`/`height` are the sniffed dimensions, absent when the format
 * carries none.
 *
 * Stage 4c item 3: the accepted formats widened from images to DOCUMENTS.
 * The image mimes stay a fixed enum; a document mime is any other string the
 * content sniffer produced (`application/pdf`, the OOXML/ODF types,
 * `text/csv`, `text/plain`, …) — the type is still identified by CONTENT,
 * never the extension. `toolImageRefSchema` keeps the image-only enum (a
 * tool image is an image, nothing else).
 *
 * Lives here (not in commands.ts) because the stored history references it
 * too: a user message's `attachments` field and the `attachment_ref` part
 * are the SAME shape, and the wire message carries it so the UI can render
 * the chip again after a restart.
 */
/** The image types stage 3c accepted (the fixed enum, kept for tool images). */
export const IMAGE_ATTACHMENT_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

/**
 * One attachment MIME: an image type, or a document type the sniffer
 * produced. The schema accepts any non-empty string; the UI branches on
 * whether it is one of the four image types.
 */
export const attachmentMimeSchema = z
  .string()
  .min(1)
  .refine(
    (value) => (IMAGE_ATTACHMENT_MIMES as readonly string[]).includes(value) || value.includes('/'),
    {
      message: 'mime must be an image type or a document type (type/subtype)',
    },
  );

export type AttachmentMimeWire = z.infer<typeof attachmentMimeSchema>;

export const attachmentRefSchema = z.object({
  name: z.string().min(1),
  /**
   * Fix item 6: the ORIGINAL file name, before the main process prefixes
   * the stored name with the 12-hex content hash. The chip shows this so
   * the user never sees the hash; absent on an older build's reference
   * (the UI then strips the prefix from `name` as a fallback).
   */
  originalName: z.string().min(1).optional(),
  mime: attachmentMimeSchema,
  size: z.number().int().min(0),
  hash: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

export type AttachmentRef = z.infer<typeof attachmentRefSchema>;

/**
 * Stage 3c item 4: one tool-produced image reference. Same shape as an
 * `AttachmentRef` plus the `callId` of the tool call that produced it.
 * Lives on a tool message's wire shape so the stored history keeps the
 * structured form (the `tool_image_ref` part) and the request builder turns
 * it into the marked user-role image message (decision 045).
 *
 * Stage 4c item 3: a TOOL image stays image-only — the widened mime on
 * `attachmentRefSchema` is for USER attachments (documents), never tool
 * output, so this schema keeps the four-image enum.
 */
export const toolImageRefSchema = z.object({
  name: z.string().min(1),
  mime: z.enum(IMAGE_ATTACHMENT_MIMES),
  size: z.number().int().min(0),
  hash: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  callId: z.string().min(1),
});

export type ToolImageRef = z.infer<typeof toolImageRefSchema>;

export const chatMessageSchema = z.object({
  role: roleSchema,
  content: z.string(),
  tool_calls: z.array(chatToolCallSchema).optional(),
  tool_call_id: z.string().optional(),
  name: z.string().optional(),
  /** The model's thinking, when the service preserved it for this request. */
  reasoning: z.string().optional(),
  /**
   * Decision 043: the stored row id (`messages.id`) of this message — the
   * durable identity every message operation is addressed by. Absent when
   * the message has no row yet (optimistic/echoed local message), which is
   * exactly how the UI knows the message is not yet addressable.
   */
  rowId: z.string().min(1).optional(),
  /**
   * Stage 3c item 2: the attachment references this message carries (a user
   * message sent with images). OPTIONAL and ADDITIVE, like `reasoning`: the
   * stored history keeps the structured form, and the UI renders the inline
   * thumbnail from it. It is a KLEIO field — `toModelMessages` strips it
   * before a request goes to the model (stage 3c item 4 builds the real
   * `image_url` parts from the stored `attachment_ref` parts).
   */
  attachments: z.array(attachmentRefSchema).optional(),
  /**
   * Stage 3c item 4: the images a TOOL produced with this message (a tool
   * role message whose tool returned images). OPTIONAL and ADDITIVE, a
   * KLEIO field like `attachments`: the request builder turns each ref into
   * the marked user-role image message (decision 045) and strips this field
   * before the message rides the wire.
   */
  toolImages: z.array(toolImageRefSchema).optional(),
  /**
   * Fix item 5: this message is a COMPACTION note — the human-facing record
   * of a summary. The stored row carries the flag (the text part's
   * `compaction`), so the UI can render the note as ONE collapsed line with
   * the summary expandable, even after a reopen. OPTIONAL and additive:
   * absent on every other message; a `local_note` the core stores for a
   * compaction carries it.
   */
  compaction: z.boolean().optional(),
});

/**
 * Stage 4b item 5: ONE context pin — an item the user pinned in the context
 * panel so it SURVIVES pruning and summarising. A pin names one of three
 * things (exactly one per entry; the core stores them verbatim in
 * `chats.context_pinned_json`):
 *
 * - `rowId` — a message's stored row id (`messages.id`, decision 043): the
 *   message itself is protected (its image survives pruning, it is not
 *   summarised away).
 * - `callId` — a tool-call id: the assistant `tool_calls` message AND the
 *   `tool` result that answers it are protected together (pruning never
 *   splits a call from its result anyway).
 * - `attachmentName` — an attachment file name: the message carrying it is
 *   protected.
 *
 * The pin is addressed data, not a message: it never rides the model wire
 * (the core reads it from the chat column and builds the request budget from
 * it — see `contextBudgetFor`).
 */
export const contextPinSchema = z.object({
  /** The message row id this pin protects. */
  rowId: z.string().min(1).optional(),
  /** A tool-call id this pin protects (its result rides with it). */
  callId: z.string().min(1).optional(),
  /** An attachment file name this pin protects. */
  attachmentName: z.string().min(1).optional(),
});

export type ContextPin = z.infer<typeof contextPinSchema>;

export type Role = z.infer<typeof roleSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;

/**
 * Decision 043: strip the stored row id from a message before it goes to the
 * model. `rowId` is a KLEIO identity field (the `messages.id` of the stored
 * row) and is not part of the OpenAI wire shape; the core keeps it on the
 * history it hands the UI and removes it from the request body. Returns the
 * SAME object when there is no row id, so the common path allocates nothing.
 *
 * Lives in the protocol so the rule has one home and is testable without the
 * core (the import boundary: protocol imports Zod only).
 */
export function toModelMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    // Stage 3c item 2: `attachments` is a Kleio field too — the real image
    // parts are built from the stored `attachment_ref` parts at request time
    // (stage 3c item 4), so the field never rides the wire as-is.
    // Stage 3c item 4: `toolImages` is the same kind of field (decision
    // 045) — the request builder turns each ref into the marked user-role
    // image message.
    if (
      message.rowId === undefined &&
      message.attachments === undefined &&
      message.toolImages === undefined
    ) {
      return message;
    }
    const { rowId: _rowId, attachments: _attachments, toolImages: _toolImages, ...wire } = message;
    return wire;
  });
}
