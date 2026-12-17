import { describe, expect, it } from 'vitest';
import type { CoreEvent } from '@kleio/protocol';
import { coreEventSchema } from '@kleio/protocol';

import { createInMemoryHistory } from '../history/in-memory-history.js';
import { createFakeModel } from './fake-model.js';
import { ModelError } from '../model/client.js';
import { runTurn } from './run-turn.js';

const base = { agentId: 'main', chatId: 'chat-1', messageId: 'msg-1' };

function collector(): { events: CoreEvent[]; emit: (event: CoreEvent) => void } {
  const events: CoreEvent[] = [];
  return {
    events,
    emit(event: CoreEvent): void {
      // Every event must be valid protocol data, not just a loose object.
      events.push(coreEventSchema.parse(event));
    },
  };
}

describe('runTurn', () => {
  it('streams text and reasoning deltas, then finishes', async () => {
    const client = createFakeModel({
      reasoningChunks: ['think '],
      textChunks: ['Hello', ', world'],
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
      signal: new AbortController().signal,
    });

    expect(result).toBe('done');

    const kinds = events.map((event) => event.type);
    expect(kinds).toContain('reasoning-delta');
    expect(kinds.filter((kind) => kind === 'text-delta')).toHaveLength(2);
    // A trailing status event closes the turn, so look for the finish itself.
    expect(kinds).toContain('turn-finished');

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('done');
    expect(finished?.type === 'turn-finished' ? finished.usage?.outputTokens : null).toBe(2);

    // The assistant reply is kept in history for the next turn.
    expect(history.snapshot().at(-1)).toEqual({ role: 'assistant', content: 'Hello, world' });
  });

  it('appends the user message before streaming', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const history = createInMemoryHistory();
    history.append({ role: 'user', content: 'question' });

    await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit: () => undefined,
      signal: new AbortController().signal,
    });

    expect(client.requests[0]?.messages).toEqual([{ role: 'user', content: 'question' }]);
  });

  it('sends instructions as a system message only for the request', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const history = createInMemoryHistory([{ role: 'user', content: 'q' }]);

    await runTurn({
      client,
      history,
      model: 'fake-model',
      instructions: 'You are Kleio.',
      ...base,
      emit: () => undefined,
      signal: new AbortController().signal,
    });

    expect(client.requests[0]?.messages[0]).toEqual({ role: 'system', content: 'You are Kleio.' });
    // History itself is untouched by the instruction.
    expect(history.snapshot()).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'ok' },
    ]);
  });

  it('omits temperature when it is not set', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      ...base,
      emit: () => undefined,
      signal: new AbortController().signal,
    });
    expect(client.requests[0]?.temperature).toBeUndefined();
  });

  it('stops mid-reply when the signal aborts', async () => {
    const controller = new AbortController();
    const client = createFakeModel({
      textChunks: ['one', 'two', 'three', 'four'],
      chunkDelayMs: 5,
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'go' }]);
    const { events, emit } = collector();

    const running = runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
      signal: controller.signal,
    });

    // Stop after the first chunk has been delivered.
    await new Promise((resolve) => setTimeout(resolve, 12));
    controller.abort();

    const result = await running;
    expect(result).toBe('stopped');

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
    expect(client.deliveredChunks).toBeLessThan(4);

    // Whatever arrived is kept, so a stopped reply is not lost.
    const last = history.snapshot().at(-1);
    expect(last?.role).toBe('assistant');
    expect(last?.content.length).toBeGreaterThan(0);
  });

  it('reports a server error and keeps the turn from hanging', async () => {
    const client = createFakeModel({
      failWith: new ModelError('server-unreachable', 'Cannot reach the server', true),
    });
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);
    const { events, emit } = collector();

    const result = await runTurn({
      client,
      history,
      model: 'fake-model',
      ...base,
      emit,
      signal: new AbortController().signal,
    });

    expect(result).toBe('error');
    const errorEvent = events.find((event) => event.type === 'error');
    expect(errorEvent?.type === 'error' ? errorEvent.code : null).toBe('server-unreachable');
    expect(errorEvent?.type === 'error' ? errorEvent.retryable : null).toBe(true);
    // No empty assistant message is stored after a failure.
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('returns step-limit shape for a completed single-step turn', async () => {
    const client = createFakeModel({ textChunks: ['x'] });
    const result = await runTurn({
      client,
      history: createInMemoryHistory(),
      model: 'fake-model',
      maxSteps: 1,
      ...base,
      emit: () => undefined,
      signal: new AbortController().signal,
    });
    expect(result).toBe('done');
  });
});
