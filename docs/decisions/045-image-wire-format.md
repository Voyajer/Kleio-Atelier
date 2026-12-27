# 045 — Image wire format (stage 3c item 4)

## Status

Accepted — stage 3c item 4.

## Context

Stage 3c item 2 stores image attachments as structured references
(`attachment_ref` parts: name, mime, size, hash, dimensions) — the bytes
never ride the stored history. Stage 3c item 4 decides how those images
reach a model that has the vision flag, and how an image a TOOL produces
(stage 3c item 5, `file_read` on an image path) reaches the model at all.

OpenAI's chat format sends images as `image_url` parts with a base64 data
URL inside a multimodal `content` array. Tool messages, however, are
text-only by contract: an image cannot ride the tool result itself.

## Decision

1. **User images.** A user message with attachments becomes ONE multimodal
   message when the model has the vision flag: the text part first, then
   one `image_url` part per attachment whose bytes could be read. Bytes
   are read at request time through the injected `readAttachmentBytes`
   seam (decision 008: the core never touches Node fs); the data URL is
   `data:<mime>;base64,<bytes>`. An attachment that cannot be read is
   dropped fail-closed — the text still rides, a missing file never fails
   the turn.
2. **Tool images.** A tool message that produced images stays TEXT-ONLY
   (its output says the image is attached). Each image becomes a SEPARATE
   user-role message immediately after it: the tool-image marker line
   (`>>> kleio-tool-image: image data attached by a tool, not from the
   user:`) is the FIRST line, then the `image_url` part. The marker rules
   are the approval-note rules (note-marker.ts): the marker is stripped
   from all tool output, so a tool cannot imitate the message.
3. **Vision flag gates everything.** When the resolved vision capability
   is not `true` (manual profile wins over server detection; absent means
   "the user has not said"), images are NOT sent at all — the text rides
   alone. What the user sees instead is the no-vision prompt (item 6).
4. **Stored history keeps the structured form.** The wire conversion
   happens in exactly ONE place — `run-turn.ts` `runModelStep`, through
   `toWireMessages` in `agent/image-parts.ts`. Stored rows keep
   `attachment_ref` / `tool_image_ref` parts (bytes never in the DB);
   `messageFromParts` rebuilds the `attachments` / `toolImages` runtime
   fields; only the bytes-to-data-URL expansion lives on the wire. No
   wire options means the exact pre-3c shape: plain string content, 1:1.
5. **MIME honesty.** A tool image becomes a stored ref only when its
   sniffed MIME is one of the four accepted attachment types
   (`isAttachmentMime`); anything else is text-only, fail-closed.

## Consequences

- `WireMessage` grew optional Kleio fields (`reasoning`, `rowId`,
  `attachments`, `toolImages`) so a recorded request can be inspected
  without casts; the OpenAI client builds its body from the declared wire
  fields only, so they never reach a real server.
- The fake model records the EXACT wire shape (`RecordedRequest`), so
  tests can assert on `image_url` parts and on the preserved Kleio
  fields (attachment replay, reasoning ride-the-wire).
- `readAttachmentBytes` is injected by the desktop host
  (`apps/desktop/src/core-host/index.ts`) with the same sanitized path
  rule as attachment removal; absent means no attachment is ever sent.
