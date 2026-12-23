import { createRuleStore, type Rule, type RuleStore } from '../approvals/rules.js';
import type { Database, SqlValue } from './database.js';
import { newUuidv7, type Uuidv7Options } from './ids.js';

/**
 * The DB-backed rule store (stage 3a item 4, decision 033).
 *
 * When the host supplied a database, the Always/Never rules live in the
 * `rules` table instead of a JSON file: same {@link RuleStore} interface, so
 * the rule commands, the check path and the UI are untouched. The store keeps
 * no cached copy — every read is a query, every mutation a write followed by
 * a read-back — so a mutation and a later read always agree.
 *
 * Ids: the file-imported rules keep their original string ids (the UI refers
 * to rules by id); a rule created through the store gets a UUIDv7.
 * `replace()` (the startup load path) replaces every row, which is exactly
 * the import's "the table starts empty, the file wins" semantics.
 *
 * `check` reuses the in-memory store's precedence logic (never beats always,
 * every command in a compound line must match) by seeding a throwaway store
 * with the queried rows — the parser stays in ONE place.
 */

/** Options for {@link createDbRuleStore}. */
export interface DbRuleStoreOptions {
  /** Clock for `created_at`. Injected in tests; defaults to Date.now. */
  now?: () => number;
  /** Id generator for new rules. Injected in tests; defaults to UUIDv7. */
  newId?: Uuidv7Options;
}

const SELECT_RULES = `SELECT id, tool, words_json, decision, created_at FROM rules ORDER BY rowid`;
const BY_ID = `SELECT id, tool, words_json, decision, created_at FROM rules WHERE id = ?`;

function parseWords(raw: SqlValue | undefined): string[] {
  const text = typeof raw === 'string' ? raw : '';
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed) && parsed.every((word) => typeof word === 'string')) {
      return parsed as string[];
    }
  } catch {
    // A corrupt words_json row reads as an empty list: the rule simply
    // matches nothing, which is the safe direction (it asks, never blocks).
  }
  return [];
}

/** One `rules` row, mapped to a {@link Rule}. */
function ruleFromRow(row: Record<string, SqlValue> | undefined): Rule | undefined {
  if (row === undefined) return undefined;
  const id = row['id'];
  const tool = row['tool'];
  const decision = row['decision'];
  const createdAt = row['created_at'];
  if (typeof id !== 'string' || typeof tool !== 'string') return undefined;
  if (decision !== 'always' && decision !== 'never') return undefined;
  if (typeof createdAt !== 'number') return undefined;
  return {
    id,
    words: parseWords(row['words_json']),
    decision,
    tool,
    createdAt,
  };
}

/**
 * Create a {@link RuleStore} over the `rules` table. `db` must already be
 * migrated (the stage-3a item-1 runner). The store keeps NO in-memory copy:
 * every read is a query, every mutation a write followed by a read-back.
 */
export function createDbRuleStore(db: Database, options: DbRuleStoreOptions = {}): RuleStore {
  const now = options.now ?? Date.now;
  // The id generator's clock is the SAME clock as created_at, so an injected
  // test clock makes ids deterministic (otherwise a fixed random source would
  // hand two rules the same id — see the 2026-12-22 duplicate-id probe).
  const makeId = (): string => newUuidv7({ now, ...options.newId });

  const list = (): Rule[] => {
    const rules: Rule[] = [];
    for (const row of db.prepare(SELECT_RULES).all()) {
      const rule = ruleFromRow(row);
      if (rule !== undefined) rules.push(rule);
    }
    return rules;
  };

  const store: RuleStore = {
    list,

    listFor(tool) {
      return list().filter((rule) => rule.tool === tool);
    },

    create(input) {
      // Same refusal rules as the in-memory store (rules.ts): an empty word
      // list would match everything, and a duplicate would make the
      // precedence unclear.
      if (input.words.length === 0) return undefined;
      const duplicate = list().some(
        (rule) =>
          rule.tool === input.tool &&
          rule.decision === input.decision &&
          rule.words.length === input.words.length &&
          rule.words.every((word, i) => word === input.words[i]),
      );
      if (duplicate) return undefined;
      const id = makeId();
      db.prepare(
        `INSERT INTO rules (id, tool, words_json, decision, created_at) VALUES (?, ?, ?, ?, ?)`,
      ).run(id, input.tool, JSON.stringify(input.words), input.decision, now());
      // The read-back uses a dedicated by-id statement: appending WHERE to
      // SELECT_RULES would yield "... ORDER BY rowid WHERE id = ?" — a syntax
      // error in real SQLite (the fake accepted it; node:sqlite did not).
      return ruleFromRow(db.prepare(BY_ID).get(id));
    },

    edit(id, input) {
      const existing = ruleFromRow(db.prepare(BY_ID).get(id));
      if (existing === undefined) return undefined;
      if (input.words !== undefined) {
        if (input.words.length === 0) return undefined;
        db.prepare(`UPDATE rules SET words_json = ? WHERE id = ?`).run(
          JSON.stringify(input.words),
          id,
        );
      }
      if (input.decision !== undefined) {
        db.prepare(`UPDATE rules SET decision = ? WHERE id = ?`).run(input.decision, id);
      }
      return ruleFromRow(db.prepare(BY_ID).get(id));
    },

    remove(id) {
      const result = db.prepare(`DELETE FROM rules WHERE id = ?`).run(id);
      return result.changes > 0;
    },

    check(command, tool) {
      // The precedence logic lives in the in-memory store (rules.ts); the
      // parser stays in ONE place. Seed a throwaway store with the queried
      // rows and run its check over them.
      return createRuleStore({ initial: list() }).check(command, tool);
    },

    replace(next) {
      db.transaction(() => {
        db.exec(`DELETE FROM rules`);
        for (const rule of next) {
          db.prepare(
            `INSERT INTO rules (id, tool, words_json, decision, created_at) VALUES (?, ?, ?, ?, ?)`,
          ).run(rule.id, rule.tool, JSON.stringify(rule.words), rule.decision, rule.createdAt);
        }
      });
    },

    snapshot() {
      return list();
    },
  };

  return store;
}
