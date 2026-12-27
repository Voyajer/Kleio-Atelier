/**
 * The approval-note marker convention (STAGE-2.md 2a item 7 / DESIGN.md §7).
 *
 * DESIGN.md §7: "On deny the note returns with the refusal. On approve the
 * action runs exactly as shown and the note is read after ... Core adds the
 * note in a marked section and strips that marker from all tool output, so
 * output can't imitate the user."
 *
 * The convention, stated precisely:
 *
 * - A user note is delivered to the model as a SEPARATE user-role message
 *   whose content is exactly `noteMessageBody(note)`: the marker line, then
 *   the note text. The marker line is the FIRST line of the message.
 * - The marker is a single line that begins with `>>> ` and names itself:
 *   `>>> kleio-approval-note: response text from the user, delivered with the decision:`
 *   It is deliberately verbose and self-describing: a note is human text,
 *   and a human (or a model) reading the history must be able to tell that
 *   this message came from the core's note-delivery path and not from the
 *   user typing in the chat box.
 * - BEFORE any tool output is sent to the model, `stripNoteMarker()` removes
 *   every occurrence of the marker line from it. Tool output can therefore
 *   contain the marker's TEXT — even the whole forged line — and it will
 *   never survive as a marker: stripping neutralises it, and the forged
 *   content is delivered only inside the untrusted tool-result envelope
 *   (see envelope.ts), where it is marked as data, not as a user note.
 *
 * Why stripping instead of escaping: the envelope already tells the model
 * the content is untrusted; the marker strip is the second, independent
 * guarantee that no tool output can ever BECOME a user-role note, whatever
 * the model or the tool says. The two mechanisms never overlap: stripping
 * happens to tool output before it is wrapped; the envelope wraps what is
 * left.
 */

/**
 * The marker line, exactly. A user note message starts with this line;
 * tool output must never keep it (see stripNoteMarker).
 */
export const NOTE_MARKER_LINE =
  '>>> kleio-approval-note: response text from the user, delivered with the decision:';

/**
 * The marker line for a tool image (stage 3c item 4). When a tool returns an
 * image, the loop sends a user-role message carrying the image data, and this
 * marker makes it clear that the message came from the tool path, not from the
 * user typing in the chat box. Like the approval-note marker, this line is
 * stripped from any tool output before it is sent to the model, so a tool
 * cannot forge it.
 */
export const TOOL_IMAGE_MARKER_LINE =
  '>>> kleio-tool-image: image data attached by a tool, not from the user:';

/**
 * Build the user-role message content that carries a decision note.
 *
 * The marker line is the first line; the note itself follows, verbatim, on
 * the next line(s). A note that itself begins with the marker line gets an
 * extra newline so the marker stays the FIRST line — the structure of the
 * message is the contract, and a forged leading marker inside the note body
 * is neutralised by the same strip that protects tool output.
 */
export function noteMessageBody(note: string): string {
  const body = note.startsWith(NOTE_MARKER_LINE) ? `\n${note}` : note;
  return `${NOTE_MARKER_LINE}\n${body}`;
}
/**
 * Remove every occurrence of the marker line from text that is about to be
 * sent to the model as tool output (DESIGN.md §7).
 *
 * Whole-line matching only: the marker is a LINE, and stripping it means
 * removing the line itself (and its trailing newline), not substring-
 * mangling a note's prose. A line that merely CONTAINS the marker text is
 * not a marker line and is left alone — it is forged content inside the
 * untrusted envelope, which is exactly where the envelope says it belongs.
 *
 * Stage 3c item 4: both markers (approval-note and tool-image) are stripped
 * from tool output, so a tool cannot imitate either kind of message.
 */
export function stripNoteMarker(text: string): string {
  const hasApproval = text.includes(NOTE_MARKER_LINE);
  const hasImage = text.includes(TOOL_IMAGE_MARKER_LINE);
  if (!hasApproval && !hasImage) return text;
  return (
    text
      .split('\n')
      .filter(
        (line) => line.trimEnd() !== NOTE_MARKER_LINE && line.trimEnd() !== TOOL_IMAGE_MARKER_LINE,
      )
      .join('\n')
      // A stripped marker line can leave a double newline where it sat between
      // two content lines; collapse only that case, never prose newlines.
      .replace(/\n{3,}/g, '\n\n')
  );
}

/**
 * Build the user-role message content that carries a tool image (stage 3c item 4).
 *
 * The marker line is the first line; the image data follows as base64. This is
 * similar to `noteMessageBody` but for images instead of text notes.
 */
export function toolImageMessageBody(base64Data: string): string {
  const data = base64Data.startsWith(TOOL_IMAGE_MARKER_LINE) ? `\n${base64Data}` : base64Data;
  return `${TOOL_IMAGE_MARKER_LINE}\n${data}`;
}
