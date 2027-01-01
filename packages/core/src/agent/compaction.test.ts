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

  it('safeCutIndex KEEPS the previous exchange verbatim (stage 4b fix pass item 1)', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'layer' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'second reply' },
      { role: 'user', content: 'latest' },
    ];
    // The previous exchange = the last user message before the current one
    // (index 3) and everything that answered it (index 4). It rides WORD FOR
    // WORD after the summary and is NOT in it — so the cut is AT its start:
    // the covered slice is [0..3) — the layer plus the first exchange only.
    // The old behaviour cut at the latest turn's start (5), swallowing the
    // previous exchange into the summary.
    expect(safeCutIndex(messages)).toBe(3);
    const covered = messages.slice(0, safeCutIndex(messages) ?? 0);
    expect(covered.some((message) => message.content === 'second')).toBe(false);
    expect(covered.some((message) => message.content === 'second reply')).toBe(false);
  });

  it('safeCutIndex never splits a tool call from its result (stage 4b fix pass item 1)', () => {
    // The PREVIOUS EXCHANGE opens with a tool step: the assistant call at
    // index 1 and its result at index 2, then the older reply, then the
    // latest user message at 4. The cut must NEVER land between the call
    // (index 1) and its result (index 2) — the whole step rides on ONE
    // side. The old cut (the latest turn's start, 4) covered the call but
    // left the result behind it on the wire — the orphaned-call bug. The
    // fix grows the kept region BACKWARD over the step, so the cut sits
    // BEFORE the call (index 1) and the covered slice holds NEITHER half;
    // the step stays whole on the kept side.
    const messages: ChatMessage[] = [
      { role: 'system', content: 'layer' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: '{}' } }],
      },
      { role: 'tool', content: 'the result', tool_call_id: 'c1' },
      { role: 'assistant', content: 'first reply' },
      { role: 'user', content: 'latest' },
    ];
    const cut = safeCutIndex(messages);
    // With only the layers before the step, the covered region would be
    // empty — nothing safe to cover, so the cut refuses (undefined). The
    // step is never split: the whole step stays on the kept side.
    expect(cut).toBeUndefined();
    // (The "step is covered whole" case — the step sits in the OLDER region
    // with a real message before it — is asserted by the service-level test
    // "a tool step in the covered region is summarised whole": the cut never
    // lands between a call and its result.)
    const covered = messages.slice(0, cut ?? 0);
    const coveredHasCall = covered.some(
      (message) =>
        message.role === 'assistant' &&
        message.tool_calls !== undefined &&
        message.tool_calls.some((call) => call.id === 'c1'),
    );
    const coveredHasResult = covered.some(
      (message) => message.role === 'tool' && message.tool_call_id === 'c1',
    );
    // The step is NEVER split: neither half is covered alone.
    expect(coveredHasCall).toBe(false);
    expect(coveredHasResult).toBe(false);
    // The step stays whole on the KEPT side: call AND result together.
    const kept = messages.slice(cut ?? 0);
    expect(
      kept.some(
        (message) =>
          message.role === 'assistant' &&
          message.tool_calls !== undefined &&
          message.tool_calls.some((call) => call.id === 'c1'),
      ),
    ).toBe(true);
    expect(kept.some((message) => message.role === 'tool' && message.tool_call_id === 'c1')).toBe(
      true,
    );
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
    // TWO user messages and nothing else: the previous exchange starts at
    // index 1 and IS the whole coverable region — cutting there covers
    // nothing but the layer, and a summary of nothing is no summary.
    expect(
      safeCutIndex([
        { role: 'system', content: 'layer' },
        { role: 'user', content: 'first' },
        { role: 'user', content: 'latest' },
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
