import type { ChatMessage } from '@kleio/protocol';
import type { WireMessage } from '../model/client.js';

/**
 * Stage 3c item 4: wire format helpers for image parts.
 *
 * When a model has the vision flag, image attachments are sent on the wire as
 * OpenAI `image_url` parts with base64 data URLs. This module provides the pure
 * functions to convert attachments and tool images into wire message content.
 */

/**
 * Convert bytes to a base64 string (RFC 4648). Pure JavaScript implementation
 * so the core can compile without Node types (decision 008).
 */
export function bytesToBase64(bytes: Uint8Array): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;
    i += 3;

    result += chars[b0 >> 2];
    result += chars[((b0 & 3) << 4) | (b1 >> 4)];
    result += hasB1 ? chars[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    result += hasB2 ? chars[b2 & 63] : '=';
  }
  return result;
}

/**
 * Build a data URL from MIME type and bytes.
 */
export function attachmentDataUrl(mime: string, bytes: Uint8Array): string {
  const base64 = bytesToBase64(bytes);
  return `data:${mime};base64,${base64}`;
}

/**
 * Options for converting chat messages to wire messages.
 */
export interface ToWireMessagesOptions {
  /** Whether the model supports vision (stage 3c item 1). */
  vision: boolean;
  /**
   * Function to read attachment bytes by chat id and file name.
   * Returns undefined when the attachment cannot be read (fail-closed).
   */
  readAttachmentBytes?: (chatId: string, fileName: string) => Uint8Array | undefined;
  /** The chat id for reading attachments. */
  chatId?: string;
}

/**
 * Convert a chat message to a wire message, adding image parts when vision is
 * on and the message has attachments.
 *
 * Stage 3c item 4: images go to the model as OpenAI `image_url` parts with a
 * base64 data URL, only when the model has the vision flag. When vision is off,
 * image attachments are NOT sent (the text rides alone).
 */
export function toWireMessage(message: ChatMessage, options: ToWireMessagesOptions): WireMessage {
  const { vision, readAttachmentBytes, chatId } = options;

  // If no attachments or vision is off, pass through as string content
  if (!message.attachments || message.attachments.length === 0 || !vision) {
    return {
      role: message.role,
      content: message.content,
      ...(message.tool_calls !== undefined ? { tool_calls: message.tool_calls } : {}),
      ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}),
      ...(message.name !== undefined ? { name: message.name } : {}),
    };
  }

  // Build multimodal content with text and image parts
  const contentParts: Array<
    { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
  > = [];

  // Add text part if content exists
  if (message.content) {
    contentParts.push({ type: 'text', text: message.content });
  }

  // Add image parts for each attachment
  for (const attachment of message.attachments) {
    if (readAttachmentBytes && chatId) {
      const bytes = readAttachmentBytes(chatId, attachment.name);
      if (bytes) {
        const dataUrl = attachmentDataUrl(attachment.mime, bytes);
        contentParts.push({
          type: 'image_url',
          image_url: { url: dataUrl },
        });
      }
    }
  }

  // If we have image parts, use multimodal content; otherwise fall back to string
  if (contentParts.length > 0 && contentParts.some((p) => p.type === 'image_url')) {
    return {
      role: message.role,
      content: contentParts,
      ...(message.tool_calls !== undefined ? { tool_calls: message.tool_calls } : {}),
      ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}),
      ...(message.name !== undefined ? { name: message.name } : {}),
    };
  }

  // Fallback: text-only message
  return {
    role: message.role,
    content: message.content,
    ...(message.tool_calls !== undefined ? { tool_calls: message.tool_calls } : {}),
    ...(message.tool_call_id !== undefined ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.name !== undefined ? { name: message.name } : {}),
  };
}

/**
 * Convert an array of chat messages to wire messages.
 * This is a 1:1 mapping: one input message becomes one output message.
 * Messages are never merged or reordered.
 */
export function toWireMessages(
  messages: ChatMessage[],
  options: ToWireMessagesOptions,
): WireMessage[] {
  return messages.map((message) => toWireMessage(message, options));
}
