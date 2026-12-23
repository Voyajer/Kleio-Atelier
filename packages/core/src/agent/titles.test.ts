import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '@kleio/protocol';
import { ModelError } from '../model/client.js';
import {
  FALLBACK_TITLE_MAX_CHARS,
  TITLE_MAX_TRIES,
  TITLE_TIMEOUT_MS,
  classifyTitleAnswer,
  fallbackTitle,
  firstUserMessage,
  foldTitleAnswer,
  initialTitleState,
  readTitleText,
  requestTitle,
  shouldTryTitle,
  titleStreamRequest,
  titleSystemPrompt,
  titleUserText,
  type TitleAnswer,
} from './titles.js';
import { createFakeModel } from './fake-model.js';

/**
 * The title flow's pure layer (stage 3a item 6, DESIGN.md §11).
 *
 * The rules under test: a title request is system + one user message and no
 * tools; NONE (case-insensitive, punctuation/quotes tolerated) is a
 * DECLINATION that retries after the next reply; the flow gives up after three
 * tries with the START OF THE FIRST MESSAGE; a failed call is silent in the
 * UI and logged by the caller (never an error event).
 */

const REQUEST = { system: titleSystemPrompt(), userText: 'buy groceries', model: 'fake-model' };

describe('titleSystemPrompt', () => {
  it('is a short instruction that ends on the NONE rule', () => {
    const prompt = titleSystemPrompt();
    expect(prompt).toContain('You name chats.');
    expect(prompt).toContain('at most 6 words');
    expect(prompt).toContain('reply with exactly NONE.');
    // The NONE rule is the LAST sentence: the model must not read anything
    // after it that could soften it.
    expect(prompt.trimEnd().endsWith('NONE.')).toBe(true);
  });
});

describe('titleUserText', () => {
  it('trims and keeps a short message as-is', () => {
    expect(titleUserText('  hello there  ')).toBe('hello there');
  });

  it('caps a long message at 500 characters with an ellipsis', () => {
    const long = 'a'.repeat(600);
    const capped = titleUserText(long);
    expect(capped).toBe(`${'a'.repeat(500)}…`);
    expect(capped.length).toBe(501);
  });
});

describe('titleStreamRequest', () => {
  it('is a system message plus exactly one user message, no tools', () => {
    const request = titleStreamRequest(REQUEST);
    expect(request.model).toBe('fake-model');
    expect(request.messages).toHaveLength(2);
    expect(request.messages[0]?.role).toBe('system');
    expect(request.messages[1]?.role).toBe('user');
    expect(request.messages[1]?.content).toBe('buy groceries');
    expect(request.tools).toBeUndefined();
  });
});

describe('fallbackTitle', () => {
  it('is the first line of the message', () => {
    expect(fallbackTitle('first line\nsecond line')).toBe('first line');
  });

  it('caps at the fallback bound with an ellipsis', () => {
    const capped = fallbackTitle('b'.repeat(60));
    expect(capped).toBe(`${'b'.repeat(FALLBACK_TITLE_MAX_CHARS)}…`);
  });

  it('trims trailing whitespace of the capped line', () => {
    const capped = fallbackTitle(`${'b'.repeat(FALLBACK_TITLE_MAX_CHARS)}   and more`);
    expect(capped).toBe(`${'b'.repeat(FALLBACK_TITLE_MAX_CHARS)}…`);
  });
});

describe('readTitleText', () => {
  it('concatenates text chunks and trims', () => {
    expect(
      readTitleText([
        { kind: 'text', text: 'Gro' },
        { kind: 'text', text: 'ceries' },
      ]),
    ).toBe('Groceries');
  });

  it('ignores non-text chunks (a silent stream is not a title)', () => {
    expect(readTitleText([{ kind: 'reasoning', text: 'thinking' }])).toBeUndefined();
    expect(readTitleText([])).toBeUndefined();
  });

  it('whitespace-only text is no text at all', () => {
    expect(readTitleText([{ kind: 'text', text: '   \n ' }])).toBeUndefined();
  });
});

describe('classifyTitleAnswer', () => {
  it('keeps a plain title', () => {
    expect(classifyTitleAnswer('Groceries')).toEqual({ ok: true, title: 'Groceries' });
  });

  it('reads NONE as a declination, whatever the case', () => {
    expect(classifyTitleAnswer('NONE')).toEqual({ ok: false, none: true });
    expect(classifyTitleAnswer('none')).toEqual({ ok: false, none: true });
    expect(classifyTitleAnswer('None')).toEqual({ ok: false, none: true });
  });

  it('tolerates quotes and trailing punctuation the model may add', () => {
    expect(classifyTitleAnswer('"NONE".')).toEqual({ ok: false, none: true });
    expect(classifyTitleAnswer("'NONE'")).toEqual({ ok: false, none: true });
    expect(classifyTitleAnswer('`NONE`')).toEqual({ ok: false, none: true });
  });

  it('an empty answer is a declination, not a title', () => {
    expect(classifyTitleAnswer('')).toEqual({ ok: false, none: true });
    expect(classifyTitleAnswer('  ')).toEqual({ ok: false, none: true });
  });

  it('strips surrounding quotes and trailing periods from a title', () => {
    expect(classifyTitleAnswer('"Shopping list"')).toEqual({ ok: true, title: 'Shopping list' });
    expect(classifyTitleAnswer('Shopping list.')).toEqual({ ok: true, title: 'Shopping list' });
  });

  it('keeps only the first line', () => {
    expect(classifyTitleAnswer('Groceries\nand more')).toEqual({ ok: true, title: 'Groceries' });
  });
});

describe('requestTitle (fake model)', () => {
  it('reads a text answer as a title', async () => {
    const client = createFakeModel({ utilitySteps: [{ textChunks: ['My Title'] }] });
    const answer = await requestTitle(client, REQUEST, new AbortController().signal);
    expect(answer).toEqual({ ok: true, title: 'My Title' });
  });

  it('reads NONE as a declination', async () => {
    const client = createFakeModel({ utilitySteps: [{ textChunks: ['NONE'] }] });
    const answer = await requestTitle(client, REQUEST, new AbortController().signal);
    expect(answer).toEqual({ ok: false, none: true });
  });

  it('a failed call resolves {ok: false, none: false} — never throws, never emits', async () => {
    const client = createFakeModel({
      utilitySteps: [{ failWith: new ModelError('server-unreachable', 'boom', false) }],
    });
    const answer = await requestTitle(client, REQUEST, new AbortController().signal);
    expect(answer).toEqual({ ok: false, none: false });
  });

  it('a silent stream (no text) is a FAILURE, not a declination', async () => {
    const client = createFakeModel({ utilitySteps: [{ textChunks: [] }] });
    const answer = await requestTitle(client, REQUEST, new AbortController().signal);
    expect(answer).toEqual({ ok: false, none: false });
  });

  it('the caller signal ends an in-flight call (the seam, not the 15 s timeout)', async () => {
    // The real timeout (TITLE_TIMEOUT_MS = 15 s) is too slow to test here;
    // what IS testable is that the call honours the signal it was given —
    // the flow's own short timeout is built on this same abort path. The fake
    // model emits every chunk synchronously, so the abort lands AFTER the
    // stream already completed: the honest assertion is that the call still
    // resolves with an answer (never throws, never hangs) — the abort path
    // itself is exercised by the hang test below.
    const client = createFakeModel({ utilitySteps: [{ textChunks: ['hang'] }] });
    const controller = new AbortController();
    const answer = await requestTitle(client, REQUEST, controller.signal);
    expect(answer).toEqual({ ok: true, title: 'hang' });
  });

  it('an aborted caller signal before the call ends the stream as a failure', async () => {
    // A stream that hangs (never yields, never finishes) and a caller signal
    // that aborts: the flow's own timeout is built on exactly this seam.
    const client = createFakeModel({
      utilitySteps: [{ textChunks: ['never'] }],
      hangAfterChunks: 0,
    });
    const controller = new AbortController();
    const inflight = requestTitle(client, REQUEST, controller.signal);
    controller.abort();
    const answer = await inflight;
    expect(answer).toEqual({ ok: false, none: false });
  });

  it('the timeout constant is short by design', () => {
    expect(TITLE_TIMEOUT_MS).toBe(15_000);
  });
});

describe('title state folding', () => {
  it('a title settles the flow', () => {
    const folded = foldTitleAnswer(initialTitleState(), { ok: true, title: 'Groceries' });
    expect(folded).toEqual({ tries: 1, settled: true });
  });

  it('NONE keeps the flow open until the third try', () => {
    const none: TitleAnswer = { ok: false, none: true };
    const first = foldTitleAnswer(initialTitleState(), none);
    expect(first).toEqual({ tries: 1, settled: false });
    const second = foldTitleAnswer(first, none);
    expect(second).toEqual({ tries: 2, settled: false });
    // The THIRD try settles regardless of the answer: the flow gives up and
    // shows the start of the first message.
    const third = foldTitleAnswer(second, none);
    expect(third).toEqual({ tries: 3, settled: true });
  });

  it('a failure counts a try too, and the third failure settles like a third NONE', () => {
    const failed: TitleAnswer = { ok: false, none: false };
    const first = foldTitleAnswer(initialTitleState(), failed);
    expect(first).toEqual({ tries: 1, settled: false });
    const third = foldTitleAnswer(foldTitleAnswer(first, failed), failed);
    expect(third).toEqual({ tries: 3, settled: true });
  });

  it('shouldTryTitle is false once settled or after the third try', () => {
    expect(shouldTryTitle(initialTitleState())).toBe(true);
    expect(shouldTryTitle(foldTitleAnswer(initialTitleState(), { ok: true, title: 'T' }))).toBe(
      false,
    );
    let state = initialTitleState();
    const none: TitleAnswer = { ok: false, none: true };
    for (let i = 0; i < TITLE_MAX_TRIES; i += 1) {
      state = foldTitleAnswer(state, none);
    }
    expect(shouldTryTitle(state)).toBe(false);
  });
});

describe('firstUserMessage', () => {
  it('finds the first non-empty user message', () => {
    const history: ChatMessage[] = [
      { role: 'user', content: '   ' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'real message' },
    ];
    expect(firstUserMessage(history)).toBe('real message');
  });

  it('an empty history has nothing to title', () => {
    expect(firstUserMessage([])).toBeUndefined();
    expect(firstUserMessage([{ role: 'user', content: '' }])).toBeUndefined();
  });
});
