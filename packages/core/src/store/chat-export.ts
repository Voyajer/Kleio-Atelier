/**
 * Stage 3b item 8: export a chat to Markdown or JSON.
 *
 * This is PURE string formatting — the core owns it, but the core has no
 * filesystem (decision 008), so it never writes. The desktop host calls these
 * with the history it read from the core (`get-state`), shows a save dialog in
 * the MAIN process, and writes the file there. Keeping the formatting in the
 * core means the CLI and the app export identically.
 *
 * Spec (STAGE-3.md item 8): "Markdown is readable (roles, tool calls and
 * results collapsed into a short form); JSON is the full stored structure with
 * attachment references and no secrets."
 *
 * No secrets: an export carries only conversation content. API keys, the
 * connection baseUrl credentials and the keyring never appear — the history
 * messages carry none of those, and nothing here adds them.
 */
import type { ChatMessage } from '@kleio/protocol';

/** One message in the export, as the wire carries it. */
export type ExportMessage = ChatMessage;

/**
 * Render the conversation as readable Markdown. Roles are headings; a tool call
 * and its result are collapsed into a short one-line form so a long tool turn
 * stays scannable.
 */
export function formatChatMarkdown(messages: readonly ExportMessage[], title?: string): string {
  const lines: string[] = [];
  if (title !== undefined && title.length > 0) {
    lines.push(`# ${title}`, '');
  }
  for (const message of messages) {
    const role =
      message.role === 'user'
        ? 'You'
        : message.role === 'assistant'
          ? 'Kleio'
          : message.role === 'local_note'
            ? 'Note (local only)'
            : 'Tool';
    lines.push(`## ${role}`, '');
    if (message.content.length > 0) {
      lines.push(message.content, '');
    }
    // Tool calls collapsed to a short form: one line per call.
    for (const call of message.tool_calls ?? []) {
      lines.push(`> 🔧 \`${call.function.name}\` (${call.function.arguments.length} chars)`, '');
    }
    // A tool result collapsed to a short form.
    if (message.role === 'tool') {
      const preview =
        message.content.length > 120 ? `${message.content.slice(0, 120)}…` : message.content;
      lines.push(`> ↩ result: ${preview.replace(/\n/g, ' ')}`, '');
    }
  }
  return lines.join('\n');
}

/**
 * The full stored structure as JSON. Attachment references ride along (they are
 * part of the message); no secrets are added. This is the lossless machine
 * format; the Markdown form is the readable one.
 */
export function formatChatJson(messages: readonly ExportMessage[], title?: string): string {
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      ...(title === undefined ? {} : { title }),
      messages,
    },
    null,
    2,
  );
}

/**
 * Format a chat for export. `format` selects Markdown or JSON.
 */
export function formatChatExport(
  messages: readonly ExportMessage[],
  format: 'markdown' | 'json',
  title?: string,
): string {
  return format === 'markdown'
    ? formatChatMarkdown(messages, title)
    : formatChatJson(messages, title);
}
