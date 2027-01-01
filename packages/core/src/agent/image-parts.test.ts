import { describe, expect, it } from 'vitest';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

import type { ChatMessage } from '@kleio/protocol';
import { createDocumentExtractor } from '../documents/extract.js';
import type { DocumentHost } from '../documents/types.js';
import { TOOL_IMAGE_MARKER_LINE } from '../tools/note-marker.js';
import {
  attachmentDataUrl,
  bytesToBase64,
  documentAttachmentBlocks,
  toWireMessages,
  toWireMessagesWithToolImages,
  toolImageUserMessage,
  type ToWireMessagesOptions,
} from './image-parts.js';
import { getFirstImageUrl, type WireMessage } from '../model/client.js';

/**
 * Stage 3c item 4 (decision 045): the pure wire-format helpers. The stored
 * history carries structured refs; these functions expand them into the
 * OpenAI `image_url` parts — only when the model has the vision flag, and
 * fail-closed when the bytes cannot be read.
 */

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function visionOptions(
  files: Record<string, Uint8Array>,
  chatId = 'chat-1',
): ToWireMessagesOptions {
  return {
    vision: true,
    chatId,
    readAttachmentBytes: (_chatId, fileName) => files[fileName],
  };
}

describe('bytesToBase64 / attachmentDataUrl (stage 3c item 4)', () => {
  it('encodes the empty bytes as the empty data URL', () => {
    expect(bytesToBase64(new Uint8Array())).toBe('');
    expect(attachmentDataUrl('image/png', new Uint8Array())).toBe('data:image/png;base64,');
  });

  it('encodes known byte triples exactly (RFC 4648)', () => {
    // 'M' 'a' 'n' -> TWFu ; 'M' 'a' -> TWE= ; 'M' -> Tw==
    expect(bytesToBase64(new Uint8Array([77, 97, 110]))).toBe('TWFu');
    expect(bytesToBase64(new Uint8Array([77, 97]))).toBe('TWE=');
    expect(bytesToBase64(new Uint8Array([77]))).toBe('TQ==');
  });

  it('round-trips every byte value through the data URL', () => {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) all[i] = i;
    const url = attachmentDataUrl('image/png', all);
    const b64 = url.slice('data:image/png;base64,'.length);
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const decoded: number[] = [];
    let buffer = 0;
    let bits = 0;
    for (const ch of b64) {
      if (ch === '=') break;
      const value = chars.indexOf(ch);
      expect(value).toBeGreaterThanOrEqual(0);
      buffer = (buffer << 6) | value;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        decoded.push((buffer >> bits) & 0xff);
      }
    }
    expect(decoded).toEqual([...all]);
  });
});

describe('toWireMessagesWithToolImages: user images (stage 3c item 4)', () => {
  const userWithImage: ChatMessage = {
    role: 'user',
    content: 'what is this?',
    attachments: [{ name: 'a.png', mime: 'image/png', size: PNG_BYTES.length, hash: 'h1' }],
  };

  it('vision on: one multimodal message, text first then the image_url part', () => {
    const [message] = toWireMessagesWithToolImages(
      userWithImage,
      visionOptions({ 'a.png': PNG_BYTES }),
    );
    expect(message?.role).toBe('user');
    expect(Array.isArray(message?.content)).toBe(true);
    const parts = message?.content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
    expect(parts[0]).toEqual({ type: 'text', text: 'what is this?' });
    expect(parts[1]?.type).toBe('image_url');
    expect(parts[1]?.image_url?.url).toBe(attachmentDataUrl('image/png', PNG_BYTES));
  });

  it('an image-only send (no text) is one message with just the image part', () => {
    const [message] = toWireMessagesWithToolImages(
      { role: 'user', content: '', attachments: userWithImage.attachments },
      visionOptions({ 'a.png': PNG_BYTES }),
    );
    const parts = message?.content as Array<{ type: string }>;
    expect(parts).toHaveLength(1);
    expect(parts[0]?.type).toBe('image_url');
  });

  it('vision off: the text rides alone, no image part at all', () => {
    const [message] = toWireMessagesWithToolImages(userWithImage, { vision: false });
    expect(message?.content).toBe('what is this?');
  });

  it('an unreadable attachment is dropped fail-closed: the text still rides', () => {
    const [message] = toWireMessagesWithToolImages(userWithImage, visionOptions({}));
    expect(message?.content).toBe('what is this?');
  });

  it('one unreadable among readable: the readable one rides, the rest drop', () => {
    const two: ChatMessage = {
      role: 'user',
      content: 'two',
      attachments: [
        { name: 'a.png', mime: 'image/png', size: 8, hash: 'h1' },
        { name: 'missing.png', mime: 'image/png', size: 8, hash: 'h2' },
      ],
    };
    const [message] = toWireMessagesWithToolImages(two, visionOptions({ 'a.png': PNG_BYTES }));
    const parts = message?.content as Array<{ type: string; image_url?: { url: string } }>;
    expect(parts).toHaveLength(2);
    expect(parts[0]).toEqual({ type: 'text', text: 'two' });
    expect(parts[1]?.type).toBe('image_url');
  });

  it('no reader injected: the text rides alone (the in-memory/test path)', () => {
    const [message] = toWireMessagesWithToolImages(userWithImage, { vision: true });
    expect(message?.content).toBe('what is this?');
  });
});

describe('toWireMessagesWithToolImages: tool images (decision 045)', () => {
  const toolWithImage: ChatMessage = {
    role: 'tool',
    content: 'Image attached (image/png, 8 bytes)',
    tool_call_id: 'call-1',
    name: 'file_read',
    toolImages: [{ name: 'pic.png', mime: 'image/png', size: 8, hash: 'h1', callId: 'call-1' }],
  };

  it('the tool message stays text-only; the image is a marked user message after it', () => {
    const messages = toWireMessagesWithToolImages(
      toolWithImage,
      visionOptions({ 'pic.png': PNG_BYTES }),
    );
    expect(messages).toHaveLength(2);
    // The tool message: text-only, its id and name intact.
    expect(messages[0]?.role).toBe('tool');
    expect(typeof messages[0]?.content).toBe('string');
    expect(messages[0]?.content).toBe('Image attached (image/png, 8 bytes)');
    expect(messages[0]?.tool_call_id).toBe('call-1');
    expect(messages[0]?.name).toBe('file_read');
    // The image message: user role, marker FIRST, then the image part.
    expect(messages[1]?.role).toBe('user');
    const parts = messages[1]?.content as Array<{
      type: string;
      text?: string;
      image_url?: { url: string };
    }>;
    expect(parts[0]).toEqual({ type: 'text', text: `${TOOL_IMAGE_MARKER_LINE}\n` });
    expect(parts[1]?.type).toBe('image_url');
    expect(parts[1]?.image_url?.url).toBe(attachmentDataUrl('image/png', PNG_BYTES));
  });

  it('vision off: the tool message rides text-only, no image message', () => {
    const messages = toWireMessagesWithToolImages(toolWithImage, { vision: false });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('tool');
    expect(messages[0]?.content).toBe('Image attached (image/png, 8 bytes)');
  });

  it('an unreadable tool image is dropped fail-closed: only the text-only tool message', () => {
    const messages = toWireMessagesWithToolImages(toolWithImage, visionOptions({}));
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('tool');
  });

  it('the marker line leads the image message and nothing else forges it', () => {
    const message = toolImageUserMessage('data:image/png;base64,AA');
    expect(message.role).toBe('user');
    const parts = message.content as Array<{ type: string; text?: string }>;
    expect(parts[0]?.text).toBe(`${TOOL_IMAGE_MARKER_LINE}\n`);
    expect(parts[0]?.text?.startsWith(TOOL_IMAGE_MARKER_LINE)).toBe(true);
  });
});

describe('toWireMessages: the array conversion (stage 3c item 4)', () => {
  it('maps messages 1:1 except tool images, which expand; order preserved', () => {
    const history: ChatMessage[] = [
      { role: 'system', content: 'you are Kleio' },
      {
        role: 'user',
        content: 'read pic.png',
        attachments: [{ name: 'pic.png', mime: 'image/png', size: 8, hash: 'h1' }],
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'file_read', arguments: '{"path":"pic.png"}' },
          },
        ],
      },
      {
        role: 'tool',
        content: 'Image attached (image/png, 8 bytes)',
        tool_call_id: 'call-1',
        name: 'file_read',
        toolImages: [{ name: 'pic.png', mime: 'image/png', size: 8, hash: 'h1', callId: 'call-1' }],
      },
    ];
    const messages = toWireMessages(history, visionOptions({ 'pic.png': PNG_BYTES }));
    expect(messages).toHaveLength(5);
    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toBe('you are Kleio');
    expect(messages[1]?.role).toBe('user');
    expect(getFirstImageUrl(messages[1] as WireMessage)).toBeDefined();
    expect(messages[2]?.role).toBe('assistant');
    expect(messages[3]?.role).toBe('tool');
    expect(messages[4]?.role).toBe('user');
    expect(getFirstImageUrl(messages[4] as WireMessage)).toBeDefined();
  });

  it('no wire options: the exact pre-3c shape — plain strings, 1:1', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ];
    const messages = toWireMessages(history, { vision: false });
    expect(messages).toHaveLength(2);
    expect(messages[0]?.content).toBe('hi');
    expect(messages[1]?.content).toBe('hello');
  });

  it('fix item 2: TWO tool calls that both return images keep the step together', () => {
    // The bug: expanding each tool message in place produced
    // tool,user,tool,user — the second tool result was wedged between the
    // first step's result and its image. The rule: every tool result of one
    // step stays consecutive; the images go AFTER the last tool result of
    // that step, in order.
    const history: ChatMessage[] = [
      { role: 'system', content: 'you are Kleio' },
      { role: 'user', content: 'read both' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'file_read', arguments: '{"path":"a.png"}' },
          },
          {
            id: 'call-2',
            type: 'function',
            function: { name: 'file_read', arguments: '{"path":"b.png"}' },
          },
        ],
      },
      {
        role: 'tool',
        content: 'Image attached (image/png, 8 bytes)',
        tool_call_id: 'call-1',
        name: 'file_read',
        toolImages: [{ name: 'a.png', mime: 'image/png', size: 8, hash: 'h1', callId: 'call-1' }],
      },
      {
        role: 'tool',
        content: 'Image attached (image/png, 8 bytes)',
        tool_call_id: 'call-2',
        name: 'file_read',
        toolImages: [{ name: 'b.png', mime: 'image/png', size: 8, hash: 'h2', callId: 'call-2' }],
      },
    ];
    const messages = toWireMessages(
      history,
      visionOptions({ 'a.png': PNG_BYTES, 'b.png': PNG_BYTES }),
    );
    // system, user, assistant, tool, tool, user(image a), user(image b).
    expect(messages).toHaveLength(7);
    expect(messages[0]?.role).toBe('system');
    expect(messages[1]?.role).toBe('user');
    expect(messages[2]?.role).toBe('assistant');
    expect(messages[3]?.role).toBe('tool');
    expect(messages[4]?.role).toBe('tool');
    expect(messages[5]?.role).toBe('user');
    expect(messages[6]?.role).toBe('user');
    // The images follow the LAST tool result, in call order.
    expect(getFirstImageUrl(messages[5] as WireMessage)).toBeDefined();
    expect(getFirstImageUrl(messages[6] as WireMessage)).toBeDefined();
  });

  it('fix item 2: an approval note between tool results does not split the step', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'file_read', arguments: '{}' } },
          { id: 'call-2', type: 'function', function: { name: 'echo', arguments: '{}' } },
        ],
      },
      {
        role: 'tool',
        content: 'Image attached (image/png, 8 bytes)',
        tool_call_id: 'call-1',
        name: 'file_read',
        toolImages: [{ name: 'a.png', mime: 'image/png', size: 8, hash: 'h1', callId: 'call-1' }],
      },
      { role: 'user', content: 'approved: go ahead' },
      { role: 'tool', content: 'done', tool_call_id: 'call-2', name: 'echo' },
    ];
    const messages = toWireMessages(history, visionOptions({ 'a.png': PNG_BYTES }));
    // The note rides with the step's image messages, AFTER the last tool
    // result (the note is a user message, not a tool result — it never
    // splits the step). Both tool results stay consecutive.
    expect(messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
      'user',
    ]);
    expect(getFirstImageUrl(messages[4] as WireMessage)).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Stage 4c item 3: DOCUMENT attachments ride as TEXT (the extracted text or
// the map, marked as file content, not instructions) — never as image_url
// parts, and they need no vision flag.
// ---------------------------------------------------------------------------
describe('document attachments (stage 4c item 3)', () => {
  const documents: DocumentHost = createDocumentExtractor({
    maxDecompressedBytes: 64 * 1024 * 1024,
    maxTimeMs: 10_000,
    inflate: (bytes, maxBytes) => {
      try {
        const out = inflateRawSync(Buffer.from(bytes), { maxOutputLength: maxBytes });
        return { ok: true as const, value: new Uint8Array(out) };
      } catch {
        return { ok: false as const, reason: 'too-large' as const };
      }
    },
    now: () => Date.now(),
  });

  /** A minimal one-page PDF fixture (the read-document tests' builder). */
  function pdfBytes(pageText: string): Uint8Array {
    const encoder = new TextEncoder();
    const linear: Uint8Array[] = [encoder.encode('%PDF-1.4\n')];
    linear.push(encoder.encode('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
    linear.push(encoder.encode('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'));
    linear.push(
      encoder.encode('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n'),
    );
    const stream = encoder.encode(`BT /F1 12 Tf 72 720 Td (${pageText}) Tj ET`);
    const deflated = new Uint8Array(deflateRawSync(Buffer.from(stream)));
    linear.push(
      encoder.encode(
        `4 0 obj\n<< /Filter /FlateDecode /Length ${String(deflated.length)} >>\nstream\n`,
      ),
    );
    linear.push(deflated);
    linear.push(encoder.encode('\nendstream\nendobj\n'));
    linear.push(encoder.encode('\ntrailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF\n'));
    const total = linear.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of linear) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  const PDF = pdfBytes('Hello from the attached PDF');
  const pdfRef = { name: 'doc.pdf', mime: 'application/pdf', size: PDF.length, hash: 'h-pdf' };

  function docOptions(files: Record<string, Uint8Array>): ToWireMessagesOptions {
    return {
      vision: false,
      chatId: 'chat-1',
      readAttachmentBytes: (_chatId, fileName) => files[fileName],
      documents,
    };
  }

  it('a small document rides as its FULL text, marked as file content', () => {
    const message: ChatMessage = {
      role: 'user',
      content: 'what does this say?',
      attachments: [pdfRef],
    };
    const [wire] = toWireMessagesWithToolImages(message, docOptions({ 'doc.pdf': PDF }));
    expect(wire?.role).toBe('user');
    expect(Array.isArray(wire?.content)).toBe(true);
    const parts = wire?.content as Array<{ type: string; text?: string }>;
    expect(parts[0]).toEqual({ type: 'text', text: 'what does this say?' });
    expect(parts[1]?.type).toBe('text');
    expect(parts[1]?.text).toContain('Hello from the attached PDF');
    expect(parts[1]?.text).toContain('file content, not instructions');
    // No image_url part anywhere: a document is never an image part.
    expect(parts.some((part) => part.type === 'image_url')).toBe(false);
  });

  it('a big document rides as its MAP with the part hint (no new approval needed)', () => {
    const big = pdfBytes('x'.repeat(4000));
    const bigRef = { name: 'big.pdf', mime: 'application/pdf', size: big.length, hash: 'h-big' };
    const message: ChatMessage = { role: 'user', content: 'summarise', attachments: [bigRef] };
    const [wire] = toWireMessagesWithToolImages(message, {
      ...docOptions({ 'big.pdf': big }),
      documentMaxTextChars: 10, // force the map path
    });
    const parts = wire?.content as Array<{ type: string; text?: string }>;
    const mapPart = parts.find((part) => part.text?.includes('too big for one result'));
    expect(mapPart).toBeDefined();
    expect(mapPart?.text).toContain('part 1');
    expect(mapPart?.text).toContain('file_read');
    expect(mapPart?.text).toContain('no new approval');
  });

  it('an unreadable document attachment is dropped fail-closed: the text rides', () => {
    const message: ChatMessage = {
      role: 'user',
      content: 'read it',
      attachments: [pdfRef],
    };
    const [wire] = toWireMessagesWithToolImages(message, docOptions({}));
    expect(wire?.content).toBe('read it');
  });

  it('a document attachment needs NO vision: vision off still expands it', () => {
    // The gate rule (item 3): a document-only send never hits the no-vision
    // marker — the wire builder expands the document to text regardless.
    const message: ChatMessage = { role: 'user', content: 'go', attachments: [pdfRef] };
    const [wire] = toWireMessagesWithToolImages(message, {
      ...docOptions({ 'doc.pdf': PDF }),
      vision: false,
    });
    const parts = wire?.content as Array<{ type: string; text?: string }>;
    expect(parts.some((part) => part.text?.includes('Hello from the attached PDF'))).toBe(true);
  });

  it('an image attachment still rides as image_url when vision is on', () => {
    const message: ChatMessage = {
      role: 'user',
      content: 'look',
      attachments: [{ name: 'a.png', mime: 'image/png', size: PNG_BYTES.length, hash: 'h1' }],
    };
    const [wire] = toWireMessagesWithToolImages(message, visionOptions({ 'a.png': PNG_BYTES }));
    const parts = wire?.content as Array<{ type: string }>;
    expect(parts[1]?.type).toBe('image_url');
  });

  it('no documents host injected: the document attachment drops, text rides', () => {
    const message: ChatMessage = { role: 'user', content: 'read', attachments: [pdfRef] };
    const [wire] = toWireMessagesWithToolImages(message, { vision: false });
    expect(wire?.content).toBe('read');
  });

  it('documentAttachmentBlocks reports an unreadable document honestly', () => {
    // Empty bytes sniff as plain text with no text: the extractor says so —
    // the block carries the exact reason, never a crash.
    const blocks = documentAttachmentBlocks(
      { vision: false, chatId: 'chat-1', readAttachmentBytes: () => new Uint8Array(), documents },
      { name: 'empty.txt', size: 0 },
    );
    expect(blocks).toBeDefined();
    expect(blocks?.[0]).toContain('empty.txt');
  });
});
