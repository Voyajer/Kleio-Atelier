import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@kleio/protocol';
import { formatChatExport, formatChatJson, formatChatMarkdown } from './chat-export.js';

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    role: 'user',
    content: 'hello',
    ...overrides,
  } as ChatMessage;
}

describe('formatChatMarkdown (stage 3b item 8)', () => {
  it('titles the export and labels roles', () => {
    const md = formatChatMarkdown(
      [message({ content: 'question' }), message({ role: 'assistant', content: 'answer' })],
      'My chat',
    );
    expect(md).toContain('# My chat');
    expect(md).toContain('## You');
    expect(md).toContain('question');
    expect(md).toContain('## Kleio');
    expect(md).toContain('answer');
  });

  it('omits the title line when there is no title', () => {
    const md = formatChatMarkdown([message()]);
    // No H1 title; the first heading is the role heading.
    expect(md.startsWith('# ')).toBe(false);
    expect(md.startsWith('## You')).toBe(true);
  });

  it('collapses a tool call into one short line with its argument length', () => {
    const md = formatChatMarkdown([
      message({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'terminal_exec', arguments: '{"cmd":"ls"}' },
          },
        ],
      }),
    ]);
    expect(md).toContain('> 🔧 `terminal_exec` (12 chars)');
    // The raw JSON arguments are not dumped in full.
    expect(md).not.toContain('"cmd"');
  });

  it('collapses a tool result into one short preview line', () => {
    const long = 'x'.repeat(300);
    const md = formatChatMarkdown([message({ role: 'tool', content: long })]);
    expect(md).toContain('## Tool');
    expect(md).toContain('> ↩ result: ');
    // The preview is exactly 120 chars then the ellipsis — nothing longer.
    expect(md).toContain(`> ↩ result: ${'x'.repeat(120)}…`);
    expect(md).not.toContain(`> ↩ result: ${'x'.repeat(121)}`);
  });

  it('flattens newlines in a tool result preview', () => {
    const md = formatChatMarkdown([message({ role: 'tool', content: 'line1\nline2' })]);
    expect(md).toContain('> ↩ result: line1 line2');
  });
});

describe('formatChatJson (stage 3b item 8)', () => {
  it('is lossless: parses back to the same messages', () => {
    const messages = [
      message({ content: 'q' }),
      message({
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{}' } }],
      }),
      message({ role: 'tool', content: 'ok', tool_call_id: 'c1' }),
    ];
    const parsed = JSON.parse(formatChatJson(messages)) as {
      exportedAt: string;
      messages: ChatMessage[];
    };
    expect(typeof parsed.exportedAt).toBe('string');
    expect(parsed.messages).toEqual(messages);
  });

  it('carries the stored structure (reasoning, tool ids) but no secrets', () => {
    const messages = [
      message({ content: 'look at this' }),
      message({ role: 'assistant', content: 'thinking done', reasoning: 'internal thought' }),
    ];
    const parsed = JSON.parse(formatChatJson(messages)) as Record<string, unknown>;
    expect(JSON.stringify(parsed)).toContain('internal thought');
    const flat = JSON.stringify(parsed).toLowerCase();
    for (const secret of ['api-key', 'apikey', 'authorization', 'bearer', 'token']) {
      expect(flat).not.toContain(secret);
    }
  });

  it('includes the title when given', () => {
    const parsed = JSON.parse(formatChatJson([message()], 'Named')) as { title?: string };
    expect(parsed.title).toBe('Named');
  });
});

describe('formatChatExport (stage 3b item 8)', () => {
  it('selects the format', () => {
    const messages = [message()];
    expect(formatChatExport(messages, 'markdown')).toContain('## You');
    expect(() => JSON.parse(formatChatExport(messages, 'json'))).not.toThrow();
  });
});
