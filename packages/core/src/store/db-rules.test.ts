import { describe, expect, it } from 'vitest';

import { createDbRuleStore } from './db-rules.js';
import type { Database, SqlRow, SqlStatement, SqlValue } from './database.js';

/**
 * The DB-backed rule store (stage 3a item 4, decision 033).
 *
 * A tiny in-memory fake Database with just enough SQL for the `rules` table:
 * INSERT / SELECT (all + by id) / UPDATE / DELETE / the replace transaction.
 * The REAL `node:sqlite` counterpart is tested in
 * apps/desktop/src/core-host/db-history.test.ts (the stage spec: tests use
 * the real implementation against temp files).
 */
class FakeDatabase implements Database {
  readonly rows: SqlRow[] = [];
  /** Statements that ran, for the "nothing cached" assertions. */
  readonly statements: string[] = [];
  private transactionDepth = 0;

  prepare(sql: string): SqlStatement {
    this.statements.push(sql);
    const normalised = sql.trim().replace(/\s+/g, ' ');
    if (/^INSERT INTO rules/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [id, tool, wordsJson, decision, createdAt] = params;
          this.rows.push({
            id: id ?? '',
            tool: tool ?? '',
            words_json: wordsJson ?? '',
            decision: decision ?? '',
            created_at: createdAt ?? 0,
          });
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (
      /^SELECT id, tool, words_json, decision, created_at FROM rules WHERE id = \?$/.test(
        normalised,
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [id] = params;
          return this.rows.find((row) => row['id'] === id);
        },
        all: () => [],
      };
    }
    if (
      /^SELECT id, tool, words_json, decision, created_at FROM rules ORDER BY rowid$/.test(
        normalised,
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: () => [...this.rows],
      };
    }
    if (/^UPDATE rules SET words_json/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [wordsJson, id] = params;
          const row = this.rows.find((candidate) => candidate['id'] === id);
          if (row !== undefined) row['words_json'] = wordsJson ?? '';
          return { changes: row === undefined ? 0 : 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE rules SET decision/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [decision, id] = params;
          const row = this.rows.find((candidate) => candidate['id'] === id);
          if (row !== undefined) row['decision'] = decision ?? '';
          return { changes: row === undefined ? 0 : 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^DELETE FROM rules WHERE id = \?/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [id] = params;
          const index = this.rows.findIndex((row) => row['id'] === id);
          if (index === -1) return { changes: 0, lastInsertRowid: 0 };
          this.rows.splice(index, 1);
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^DELETE FROM rules$/.test(normalised)) {
      return {
        run: () => {
          const count = this.rows.length;
          this.rows.length = 0;
          return { changes: count, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    throw new Error(`unexpected statement: ${sql}`);
  }

  exec(sql: string): void {
    this.statements.push(sql);
    if (/^DELETE FROM rules$/.test(sql.trim())) {
      this.rows.length = 0;
    }
  }

  transaction<T>(body: () => T): T {
    this.transactionDepth += 1;
    try {
      return body();
    } finally {
      this.transactionDepth -= 1;
    }
  }

  close(): void {
    // Nothing to close.
  }
}

function store(): { db: FakeDatabase; rules: ReturnType<typeof createDbRuleStore> } {
  const db = new FakeDatabase();
  // The id generator needs its own clock: with a fixed random source AND a
  // shared clock, two rules created in the same millisecond would collide on
  // id (a real bug the probe caught). A counter keeps ids unique.
  let idCounter = 0;
  const nextId = (): number => {
    idCounter += 1;
    return 1_000_000 + idCounter;
  };
  return {
    db,
    rules: createDbRuleStore(db, {
      now: () => 1_000_000,
      newId: { random: () => 0.5, now: nextId },
    }),
  };
}

describe('the DB rule store (stage 3a item 4)', () => {
  it('starts empty and lists nothing', () => {
    const { rules } = store();
    expect(rules.list()).toEqual([]);
  });

  it('creates a rule, stores it as a row and reads it back', () => {
    const { db, rules } = store();
    const created = rules.create({
      words: ['pacman', '-Syu'],
      decision: 'always',
      tool: 'terminal',
    });
    expect(created).toBeDefined();
    expect(created?.words).toEqual(['pacman', '-Syu']);
    expect(created?.decision).toBe('always');
    // The ROW is the truth: one row, the words as JSON, the id assigned.
    expect(db.rows).toHaveLength(1);
    expect(String(db.rows[0]?.['words_json'])).toBe('["pacman","-Syu"]');
    expect(db.rows[0]?.['id']).toBe(created?.id);
    expect(rules.list()).toHaveLength(1);
  });

  it('refuses an empty word list and a duplicate (the same rules as the file store)', () => {
    const { rules } = store();
    expect(rules.create({ words: [], decision: 'always', tool: 'terminal' })).toBeUndefined();
    rules.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    expect(rules.create({ words: ['ls'], decision: 'always', tool: 'terminal' })).toBeUndefined();
    expect(rules.list()).toHaveLength(1);
  });

  it('edits a rule in place and refuses an empty edit', () => {
    const { db, rules } = store();
    const created = rules.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const edited = rules.edit(String(created?.['id']), { decision: 'never' });
    expect(edited?.decision).toBe('never');
    expect(String(db.rows[0]?.['decision'])).toBe('never');
    expect(rules.edit(String(created?.['id']), { words: [] })).toBeUndefined();
    expect(rules.edit('nope', { decision: 'never' })).toBeUndefined();
  });

  it('deletes a rule and reports whether it existed', () => {
    const { db, rules } = store();
    const created = rules.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    expect(rules.remove(String(created?.['id']))).toBe(true);
    expect(rules.remove(String(created?.['id']))).toBe(false);
    expect(db.rows).toHaveLength(0);
  });

  it('checks with the in-memory precedence: never beats always, compound lines need every command', () => {
    const { rules } = store();
    rules.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    rules.create({ words: ['rm'], decision: 'never', tool: 'terminal' });

    // A single-command line covered by an Always rule runs under it.
    const covered = rules.check('ls', 'terminal');
    expect(covered.outcome.kind).toBe('always');

    // Never beats everything (DESIGN.md §7). A Never rule on ANY command of
    // a compound line blocks the WHOLE line — even the part an Always rule
    // covers — because one blocked command makes the line unsafe.
    const blocked = rules.check('ls && rm x', 'terminal');
    expect(blocked.outcome.kind).toBe('never-blocked');

    // The compound-line safety property, WITHOUT a Never rule in play:
    // `ls && rm x` is NOT covered by a rule for `ls` — the `rm` command has
    // no Always rule of its own, so the whole line asks.
    const compoundOnly = store();
    compoundOnly.rules.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const compound = compoundOnly.rules.check('ls && rm x', 'terminal');
    expect(compound.outcome.kind).toBe('ask');

    // Rules are per tool: a terminal rule never covers another tool.
    const otherTool = rules.check('ls', 'file');
    expect(otherTool.outcome.kind).toBe('ask');

    // An unparseable command asks, and says why.
    const unparseable = rules.check('', 'terminal');
    expect(unparseable.outcome.kind).toBe('unparseable');
  });

  it('replace() swaps the whole set (the import path) and keeps the ids', () => {
    const { db, rules } = store();
    rules.replace([
      { id: 'rule-1', words: ['echo', 'hi'], decision: 'always', tool: 'terminal', createdAt: 1 },
      { id: 'rule-2', words: ['rm', '-rf'], decision: 'never', tool: 'terminal', createdAt: 2 },
    ]);
    expect(rules.list().map((rule) => rule.id)).toEqual(['rule-1', 'rule-2']);
    expect(db.rows).toHaveLength(2);
    // A second replace replaces, never duplicates.
    rules.replace([
      { id: 'rule-3', words: ['git'], decision: 'always', tool: 'terminal', createdAt: 3 },
    ]);
    expect(rules.list().map((rule) => rule.id)).toEqual(['rule-3']);
    expect(db.rows).toHaveLength(1);
  });

  it('snapshot() is a deep copy of the rows', () => {
    const { rules } = store();
    rules.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const snapshot = rules.snapshot();
    const first = snapshot[0];
    expect(first).toBeDefined();
    first?.words.push('mutated');
    expect(rules.list()[0]?.words).toEqual(['ls']);
  });

  it('listFor filters by tool', () => {
    const { rules } = store();
    rules.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    rules.create({ words: ['read'], decision: 'always', tool: 'file_read' });
    expect(rules.listFor('terminal')).toHaveLength(1);
    expect(rules.listFor('file_read')).toHaveLength(1);
    expect(rules.listFor('nope')).toHaveLength(0);
  });

  it('a corrupt words_json row reads as an empty list (the rule matches nothing)', () => {
    const db = new FakeDatabase();
    db.rows.push({
      id: 'bad',
      tool: 'terminal',
      words_json: 'not json',
      decision: 'always',
      created_at: 1,
    });
    const rules = createDbRuleStore(db);
    // The row survives as a rule with NO words: it can never match, so the
    // check asks — the safe direction (a corrupt row never blocks a command).
    expect(rules.list()).toHaveLength(1);
    expect(rules.list()[0]?.words).toEqual([]);
    expect(rules.check('ls', 'terminal').outcome.kind).toBe('ask');
  });
});
