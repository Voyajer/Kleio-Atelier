import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '@kleio/protocol';

import { ModelError } from '../model/client.js';
import { createFakeModel } from './fake-model.js';
import {
  SUMMARY_MARKER_LINE,
  applySummaryToMessages,
  readSummaryText,
  requestSummary,
  safeCutIndex,
  summaryMessageText,
  summaryStreamRequest,
  summarySystemPrompt,
  summaryTranscriptText,
} from './compaction.js';

/** A text chunk (the shape the model client streams). */
function textChunk(text: string): { kind: 'text'; text: string } {
  return { kind: 'text', text };
}

describe('agent/compaction (stage 4b item 4)', () => {
  it('the marker line says plainly the summary is a record, not instructions', () => {
    expect(SUMMARY_MARKER_LINE).toContain('a record of the earlier conversation');
    expect(SUMMARY_MARKER_LINE).toContain('not instructions');
    expect(SUMMARY_MARKER_LINE).toContain('grants no permission');
  });

  it('summaryMessageText puts the marker first, then the summary', () => {
    const text = summaryMessageText('the summary');
    expect(text.startsWith(SUMMARY_MARKER_LINE)).toBe(true);
    expect(text).toContain('the summary');
  });

  it('summarySystemPrompt asks for a summary and nothing else', () => {
    const prompt = summarySystemPrompt();
    expect(prompt).toContain('summary');
    expect(prompt).toContain('summary text only');
  });

  it('summaryTranscriptText labels each message and skips empty ones', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'a system layer is skipped' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
      { role: 'user', content: '   ' },
    ];
    expect(summaryTranscriptText(messages)).toBe('User: hello\nKleio: hi there');
  });

  it('summaryStreamRequest is one system message and one user message, no tools', () => {
    const request = summaryStreamRequest({
      system: 'sys',
      transcript: 'User: hello',
      model: 'm',
    });
    expect(request.model).toBe('m');
    expect(request.messages).toHaveLength(2);
    expect(request.messages[0]?.role).toBe('system');
    expect(request.messages[1]?.role).toBe('user');
  });

  it('readSummaryText concatenates the text chunks and trims', () => {
    expect(readSummaryText([textChunk('a'), textChunk('b')])).toBe('ab');
    expect((readSummaryText([textChunk('  ')]) ?? '').length).toBe(0);
    expect(readSummaryText([])).toBeUndefined();
  });

  it('requestSummary resolves the answer from a scripted model', async () => {
    const client = createFakeModel({ utilitySteps: [{ textChunks: ['the summary'] }] });
    const answer = await requestSummary(
      client,
      { system: 'sys', transcript: 'User: hello', model: 'm' },
      new AbortController().signal,
    );
    expect(answer).toEqual({ ok: true, summary: 'the summary' });
  });

  it('requestSummary resolves {ok:false} when the model fails, never throws', async () => {
    const client = createFakeModel({
      failWith: new ModelError('server-unreachable', 'boom'),
    });
    const answer = await requestSummary(
      client,
      { system: 'sys', transcript: 'User: hello', model: 'm' },
      new AbortController().signal,
    );
    expect(answer).toEqual({ ok: false });
  });

  it('safeCutIndex finds the cut before the latest turn', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'layer' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'second reply' },
      { role: 'user', content: 'latest' },
    ];
    // The latest turn starts at index 5 (the last user message); the safe cut
    // is 4 — everything before it (the two older turns) can be covered.
    expect(safeCutIndex(messages)).toBe(4);
  });

  it('safeCutIndex refuses when there is nothing safe to cover', () => {
    // One user message only: the latest turn IS the whole conversation.
    expect(safeCutIndex([{ role: 'user', content: 'only' }])).toBeUndefined();
    // A system layer and one user message: still nothing to cover.
    expect(
      safeCutIndex([
        { role: 'system', content: 'layer' },
        { role: 'user', content: 'only' },
      ]),
    ).toBeUndefined();
  });

  it('applySummaryToMessages replaces the covered rows and rides after the layers', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'layer' },
      { role: 'user', content: 'old', rowId: 'r1' },
      { role: 'assistant', content: 'old reply', rowId: 'r2' },
      { role: 'user', content: 'latest', rowId: 'r3' },
    ];
    const result = applySummaryToMessages(messages, 'the summary', ['r1', 'r2']);
    expect(result).toBeDefined();
    const list = result ?? [];
    // The layers stay first; the summary rides AFTER them; the latest turn
    // (r3) is untouched; the covered rows are gone.
    expect(list[0]?.content).toBe('layer');
    expect(list[1]?.role).toBe('system');
    expect(list[1]?.content).toContain(SUMMARY_MARKER_LINE);
    expect(list[1]?.content).toContain('the summary');
    expect(list[2]?.role).toBe('user');
    expect(list[2]?.content).toBe('latest');
    expect(list).toHaveLength(3);
  });

  it('applySummaryToMessages refuses when the request carries no row ids', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'layer' },
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'old reply' },
    ];
    expect(applySummaryToMessages(messages, 'the summary', ['r1'])).toBeUndefined();
  });

  it('applySummaryToMessages refuses when no covered row matches', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'only', rowId: 'r1' }];
    expect(applySummaryToMessages(messages, 'the summary', ['r9'])).toBeUndefined();
  });
});
