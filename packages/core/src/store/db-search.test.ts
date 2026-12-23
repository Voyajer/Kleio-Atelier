import { describe, expect, it } from 'vitest';

import { sanitiseQuery } from './db-search.js';

/**
 * The pure part of the search store (stage 3a item 7): query sanitisation.
 *
 * The FTS5 index, its triggers and the search SQL need the real
 * `node:sqlite` driver, which lives in apps/desktop (decision 008/011: core
 * has no Node types). The end-to-end search test — a real migrated temp
 * database, real FTS5 hits — is in
 * apps/desktop/src/core-host/db-search.test.ts. This file pins the one pure
 * function: a user's search text becomes a safe FTS5 phrase, never a query
 * expression.
 */
describe('sanitiseQuery (stage 3a item 7)', () => {
  it('wraps the text as a phrase', () => {
    expect(sanitiseQuery('groceries')).toBe('"groceries"');
  });

  it('trims the surrounding whitespace', () => {
    expect(sanitiseQuery('  spaced  ')).toBe('"spaced"');
  });

  it('escapes an embedded quote (FTS5 doubles it inside a phrase)', () => {
    expect(sanitiseQuery('say "hi"')).toBe('"say ""hi"""');
  });

  it('an empty or blank query is the empty phrase (matches nothing)', () => {
    expect(sanitiseQuery('')).toBe('');
    expect(sanitiseQuery('   ')).toBe('');
  });

  it('FTS5 syntax characters are defused by the phrase wrapping', () => {
    // A colon, a NEAR and a star: all become literal phrase text, never query
    // operators. The result is still a valid phrase (the quotes balance).
    const result = sanitiseQuery('NEAR(a b) col:*');
    expect(result.startsWith('"')).toBe(true);
    expect(result.endsWith('"')).toBe(true);
    expect(result).toBe('"NEAR(a b) col:*"');
  });
});
