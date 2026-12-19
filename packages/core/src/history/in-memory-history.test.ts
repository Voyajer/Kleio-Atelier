import { describe, expect, it } from 'vitest';

import { createInMemoryHistory } from './in-memory-history.js';

/**
 * Stage 1.6 item 6 — the history-identity mechanism.
 *
 * The store has no message ids, so "the message for this turn" is identified
 * POSITIONALLY: the caller knows it just appended the assistant reply, and
 * `popLastAssistant()` removes at most one trailing assistant message. These
 * tests pin the two properties that make that safe — it never eats the user's
 * message, and it is a no-op when there is nothing to roll back.
 */
describe('in-memory history', () => {
  it('popLastAssistant removes the trailing assistant reply', () => {
    const history = createInMemoryHistory([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'half a reply' },
    ]);

    expect(history.popLastAssistant()).toBe(true);
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('refuses to remove the user message when no reply follows it', () => {
    // The safety property: a mistaken rollback must never eat what the user
    // said, because the retry invariant depends on that message surviving.
    const history = createInMemoryHistory([{ role: 'user', content: 'hi' }]);

    expect(history.popLastAssistant()).toBe(false);
    expect(history.snapshot()).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('is a no-op on an empty history', () => {
    const history = createInMemoryHistory();
    expect(history.popLastAssistant()).toBe(false);
    expect(history.length).toBe(0);
  });

  it('removes at most ONE message, so a turn boundary is never crossed', () => {
    // Two assistant replies in a row (a reasoning-only turn followed by a real
    // one) must not both disappear: the rollback is about the LAST turn only.
    const history = createInMemoryHistory([
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'first' },
      { role: 'user', content: 'b' },
      { role: 'assistant', content: 'second' },
    ]);

    expect(history.popLastAssistant()).toBe(true);
    expect(history.snapshot()).toEqual([
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'first' },
      { role: 'user', content: 'b' },
    ]);
  });

  it('a system message at the end is not treated as a reply', () => {
    const history = createInMemoryHistory([
      { role: 'user', content: 'hi' },
      { role: 'system', content: 'note' },
    ]);
    expect(history.popLastAssistant()).toBe(false);
    expect(history.length).toBe(2);
  });
});
