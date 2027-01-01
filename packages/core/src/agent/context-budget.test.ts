import { describe, expect, it } from 'vitest';

import type { AttachmentRef, ChatMessage, ToolImageRef } from '@kleio/protocol';

import {
  contextBudgetFor,
  estimateRequestTokens,
  pruneToFit,
  DEFAULT_REPLY_RESERVE,
  LARGE_TOOL_RESULT_RESERVE,
  TRIMMED_TOOL_OUTPUT_MARKER,
  type ContextBudget,
} from './context-budget.js';

/**
 * Stage 4b item 3: the context budget prunes a request that does not fit —
 * FIRST drop old images, THEN shorten old tool output — and NEVER splits a
 * call from its result, NEVER touches system layers, core facts (system
 * layers), pinned items or the latest turn. These are the pure-function unit
 * tests; the end-to-end proof (a tiny manual context size against the fake
 * model server) lives in item 6's real-window checks.
 */

const user = (content: string, attachments?: AttachmentRef[]): ChatMessage =>
  attachments === undefined ? { role: 'user', content } : { role: 'user', content, attachments };
const assistant = (content: string): ChatMessage => ({ role: 'assistant', content });
const system = (content: string): ChatMessage => ({ role: 'system', content });
const toolCallMessage = (id: string): ChatMessage => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ id, type: 'function', function: { name: 'echo', arguments: '{}' } }],
});
const toolResult = (callId: string, content: string): ChatMessage => ({
  role: 'tool',
  content,
  tool_call_id: callId,
  name: 'echo',
});

const attachment = (name: string): AttachmentRef => ({
  name,
  mime: 'image/png',
  size: 1024,
  hash: 'abc123',
});

const toolImage = (name: string, callId: string): ToolImageRef => ({
  name,
  mime: 'image/png',
  size: 1024,
  hash: 'abc123',
  callId,
});
void toolImage;

const budget = (overrides: Partial<ContextBudget> = {}): ContextBudget => ({
  size: 100_000,
  replyReserve: DEFAULT_REPLY_RESERVE,
  largeToolResultReserve: LARGE_TOOL_RESULT_RESERVE,
  ...overrides,
});

describe('contextBudgetFor (stage 4b item 3)', () => {
  it('builds a budget from the effective size and the reply reserve', () => {
    const built = contextBudgetFor(8192, 1024);
    expect(built).toBeDefined();
    expect(built?.size).toBe(8192);
    expect(built?.replyReserve).toBe(1024);
    expect(built?.largeToolResultReserve).toBe(LARGE_TOOL_RESULT_RESERVE);
  });

  it('falls back to the default reply reserve when the config has none', () => {
    const built = contextBudgetFor(8192, undefined);
    expect(built?.replyReserve).toBe(DEFAULT_REPLY_RESERVE);
  });

  it('has nothing to estimate against when no size is known (no pruning)', () => {
    expect(contextBudgetFor(undefined, 1024)).toBeUndefined();
  });

  it('carries the pins only when there are some', () => {
    expect(contextBudgetFor(8192, undefined)?.pinned).toBeUndefined();
    const built = contextBudgetFor(8192, undefined, [{ rowId: 'row-1' }]);
    expect(built?.pinned).toEqual([{ rowId: 'row-1' }]);
  });
});

describe('estimateRequestTokens (stage 4b item 3)', () => {
  it('estimates text at roughly 4 characters per token', () => {
    expect(estimateRequestTokens([user('abcd')])).toBe(1);
    expect(estimateRequestTokens([user('abcdefgh')])).toBe(2);
  });

  it('counts each image as the flat constant', () => {
    const oneImage = estimateRequestTokens([user('x', [attachment('a.png')])]);
    const noImage = estimateRequestTokens([user('x')]);
    expect(oneImage - noImage).toBe(765);
  });
});

describe('pruneToFit (stage 4b item 3)', () => {
  it('leaves a request that fits untouched', () => {
    const input = [system('sys'), user('hello'), assistant('hi')];
    const result = pruneToFit(input, budget());
    expect(result.messages).toEqual(input);
    expect(result.droppedImages).toBe(0);
    expect(result.shortenedToolOutputs).toBe(0);
    expect(result.stillOverBudget).toBe(false);
  });

  it('drops an OLD image first, before touching any tool output', () => {
    const input = [
      system('sys'),
      user('old', [attachment('old.png')]),
      assistant('ok'),
      user('new'),
      assistant('latest'),
    ];
    // One image (765) + text (~10). A limit of 20 forces the image drop;
    // the text (~10) still fits after.
    const result = pruneToFit(
      input,
      budget({ size: 20, replyReserve: 0, largeToolResultReserve: 0 }),
    );
    expect(result.droppedImages).toBeGreaterThan(0);
    // The old user message keeps its TEXT; only the image refs are gone.
    const oldUser = result.messages.find(
      (message) => message.role === 'user' && message.content === 'old',
    );
    expect(oldUser?.attachments).toBeUndefined();
    // The latest turn is untouched.
    const latestUser = result.messages[result.messages.length - 2];
    expect(latestUser?.content).toBe('new');
  });

  it('shortens an OLD tool output when dropping images is not enough', () => {
    const longOutput = 'x'.repeat(4000);
    // Text-only: no images to drop. The step-drop pass would remove the WHOLE
    // step (assistant + result) when it does not fit — that is correct, but
    // this test wants the SHORTENING pass to be the one that acts. Pin the
    // assistant message by rowId so the step can never be dropped whole; the
    // result then has to be shortened instead.
    const pinnedAssistant: ChatMessage = {
      role: 'assistant',
      content: '',
      rowId: 'assistant-row',
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{}' } }],
    };
    const result = pruneToFit(
      [
        system('sys'),
        user('q'),
        pinnedAssistant,
        toolResult('call-1', longOutput),
        assistant('done'),
        user('latest'),
        assistant('latest reply'),
      ],
      budget({
        size: 100,
        replyReserve: 0,
        largeToolResultReserve: 0,
        pinned: [{ rowId: 'assistant-row' }],
      }),
    );
    expect(result.shortenedToolOutputs).toBeGreaterThan(0);
    const trimmed = result.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call-1',
    );
    expect(trimmed?.content).toContain(TRIMMED_TOOL_OUTPUT_MARKER);
    expect((trimmed?.content ?? '').length).toBeLessThan(longOutput.length);
  });

  it('NEVER splits a call from its result: the whole old tool step is dropped together', () => {
    const input = [
      system('sys'),
      user('q'),
      toolCallMessage('call-1'),
      toolResult('call-1', 'result one'),
      toolResult('call-2', 'result two'),
      assistant('done'),
      user('latest'),
      assistant('latest reply'),
    ];
    // One assistant message with TWO calls, two results. The step must be
    // dropped WHOLE (both results + the assistant message) or kept whole.
    // The two-call assistant message (the input's assistant message with TWO
    // calls). Built explicitly — no non-null assertion, no optional spread.
    const result = pruneToFit(
      [
        ...input.slice(0, 2),
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{}' } },
            { id: 'call-2', type: 'function', function: { name: 'echo', arguments: '{}' } },
          ],
        },
        ...input.slice(3),
      ],
      budget({ size: 300, replyReserve: 0, largeToolResultReserve: 0 }),
    );
    // No orphan: every remaining tool result must be answered by a remaining
    // assistant tool_calls message, and vice versa.
    const assistantIds = new Set<string>();
    for (const message of result.messages) {
      if (message.role === 'assistant' && message.tool_calls !== undefined) {
        for (const call of message.tool_calls) assistantIds.add(call.id);
      }
    }
    for (const message of result.messages) {
      if (message.role === 'tool' && message.tool_call_id !== undefined) {
        expect(assistantIds.has(message.tool_call_id)).toBe(true);
      }
    }
    for (const id of assistantIds) {
      const answered = result.messages.some(
        (message) => message.role === 'tool' && message.tool_call_id === id,
      );
      expect(answered).toBe(true);
    }
  });

  it('never touches the system layers', () => {
    const input = [system('the global layer'), system('the core facts'), user('q'), assistant('a')];
    const result = pruneToFit(
      input,
      budget({ size: 10, replyReserve: 0, largeToolResultReserve: 0 }),
    );
    expect(result.messages[0]).toEqual(system('the global layer'));
    expect(result.messages[1]).toEqual(system('the core facts'));
  });

  it('never touches the latest turn', () => {
    const input = [
      system('sys'),
      user('old', [attachment('old.png')]),
      assistant('old reply'),
      user('latest question'),
      assistant('latest answer'),
    ];
    const result = pruneToFit(
      input,
      budget({ size: 200, replyReserve: 0, largeToolResultReserve: 0 }),
    );
    const latestUser = result.messages[result.messages.length - 2];
    const latestAssistant = result.messages[result.messages.length - 1];
    expect(latestUser?.content).toBe('latest question');
    expect(latestAssistant?.content).toBe('latest answer');
  });

  it('protects a pinned message by rowId: its image survives pruning', () => {
    const pinnedMessage: ChatMessage = {
      role: 'user',
      content: 'pinned question',
      rowId: 'row-1',
      attachments: [attachment('pinned.png')],
    };
    const input = [
      system('sys'),
      pinnedMessage,
      assistant('old reply'),
      user('latest'),
      assistant('latest reply'),
    ];
    // A limit so small that the pinned image alone would force a drop — but
    // the pin protects it, so the image survives and the result is over budget.
    const result = pruneToFit(
      input,
      budget({
        size: 20,
        replyReserve: 0,
        largeToolResultReserve: 0,
        pinned: [{ rowId: 'row-1' }],
      }),
    );
    const pinned = result.messages.find((message) => message.rowId === 'row-1');
    expect(pinned?.attachments).toBeDefined();
    expect(pinned?.attachments?.length).toBe(1);
    expect(result.droppedImages).toBe(0);
  });

  it('protects a pinned tool result by callId: the result and its step survive', () => {
    const input = [
      system('sys'),
      user('q'),
      toolCallMessage('call-1'),
      toolResult('call-1', 'a long result '.repeat(200)),
      assistant('done'),
      user('latest'),
      assistant('latest reply'),
    ];
    // Pin the tool result's callId: even a tight budget cannot drop the step,
    // because the result is pinned (and the step is never split).
    const result = pruneToFit(
      input,
      budget({
        size: 100,
        replyReserve: 0,
        largeToolResultReserve: 0,
        pinned: [{ callId: 'call-1' }],
      }),
    );
    const kept = result.messages.some(
      (message) => message.role === 'tool' && message.tool_call_id === 'call-1',
    );
    expect(kept).toBe(true);
  });

  it('protects a pinned attachment by name', () => {
    const input = [
      system('sys'),
      user('old', [attachment('keep.png')]),
      assistant('old reply'),
      user('latest'),
      assistant('latest reply'),
    ];
    const result = pruneToFit(
      input,
      budget({
        size: 20,
        replyReserve: 0,
        largeToolResultReserve: 0,
        pinned: [{ attachmentName: 'keep.png' }],
      }),
    );
    const oldUser = result.messages.find(
      (message) => message.role === 'user' && message.content === 'old',
    );
    expect(oldUser?.attachments?.some((ref) => ref.name === 'keep.png')).toBe(true);
  });

  it('never mutates the input array or its messages', () => {
    const input = [
      system('sys'),
      user('old', [attachment('old.png')]),
      assistant('old reply'),
      user('latest'),
    ];
    const snapshot = JSON.parse(JSON.stringify(input));
    pruneToFit(input, budget({ size: 100, replyReserve: 0, largeToolResultReserve: 0 }));
    expect(JSON.parse(JSON.stringify(input))).toEqual(snapshot);
  });

  it('reports stillOverBudget when pruning is exhausted', () => {
    const input = [system('sys'), user('a'.repeat(10_000)), assistant('b'.repeat(10_000))];
    const result = pruneToFit(
      input,
      budget({ size: 50, replyReserve: 0, largeToolResultReserve: 0 }),
    );
    expect(result.stillOverBudget).toBe(true);
  });
});
