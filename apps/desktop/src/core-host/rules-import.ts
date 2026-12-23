import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import type { Database } from '@kleio/core';
import { z } from 'zod';

import type { Rule } from '@kleio/core';

/**
 * The one-time rules.json import (stage 3a item 4, decision 033).
 *
 * Before stage 3a the Always/Never rules lived in `<userData>/rules.json`,
 * owned by the main process. Stage 3a moves them into the database's `rules`
 * table. The import runs ONCE, in the core host (the utility process owns the
 * database seam), BEFORE the agent service is created:
 *
 * 1. Read and validate `rules.json` (the same schema the main process's
 *    `saveRules` writes — kept in sync here; a mismatch fails the import,
 *    never guesses).
 * 2. Write every rule into the `rules` table, keeping the file's ids (the UI
 *    refers to rules by id). The table starts empty for a fresh database, so
 *    this is a plain insert; a table that somehow already holds rows is
 *    replaced (the file wins, once).
 * 3. Rename `rules.json` to `rules.json.migrated` — a copy the user keeps,
 *    never re-imported (the marker is the rename itself: a second run finds
 *    no `rules.json` and does nothing).
 *
 * A missing file is a no-op. A corrupt file is left ALONE (the main process
 * still reports the load problem through `apply-rules`; the file is not
 * renamed, so the problem survives for the user to see).
 */

/** The persisted shape of one rule. Mirrors the main process's `saveRules`. */
const persistedRuleSchema = z.object({
  id: z.string().min(1),
  words: z.array(z.string().min(1)).min(1),
  decision: z.enum(['always', 'never']),
  tool: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
});

const persistedRulesSchema = z.object({
  rules: z.array(persistedRuleSchema),
});

/** What the import did (or did not do). */
export type ImportResult =
  { kind: 'imported'; count: number } | { kind: 'missing' } | { kind: 'problem'; message: string };

/** Where the legacy rules file and its migrated copy live. */
export function legacyRulesPath(userDataDir: string): string {
  return join(userDataDir, 'rules.json');
}

export function migratedRulesPath(userDataDir: string): string {
  return join(userDataDir, 'rules.json.migrated');
}

/**
 * Import the legacy rules file into the `rules` table and retire it. Pure
 * file operations plus SQL through the injected `Database` seam — the same
 * seam the rest of the host uses. Never throws: a problem is a result.
 */
export function importRulesFile(db: Database, userDataDir: string): ImportResult {
  const source = legacyRulesPath(userDataDir);
  if (!existsSync(source)) {
    return { kind: 'missing' };
  }

  let raw: string;
  try {
    raw = readFileSync(source, 'utf8');
  } catch (error) {
    return { kind: 'problem', message: `cannot read the rules file: ${String(error)}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'problem', message: 'the rules file is not valid JSON' };
  }

  const checked = persistedRulesSchema.safeParse(parsed);
  if (!checked.success) {
    return {
      kind: 'problem',
      message: `the rules file failed validation: ${checked.error.issues
        .map((issue) => issue.message)
        .join('; ')}`,
    };
  }

  const rules: Rule[] = checked.data.rules;
  db.transaction(() => {
    db.exec(`DELETE FROM rules`);
    for (const rule of rules) {
      db.prepare(
        `INSERT INTO rules (id, tool, words_json, decision, created_at) VALUES (?, ?, ?, ?, ?)`,
      ).run(rule.id, rule.tool, JSON.stringify(rule.words), rule.decision, rule.createdAt);
    }
  });

  try {
    renameSync(source, migratedRulesPath(userDataDir));
  } catch (error) {
    // The rows are in; the file could not be retired. Report it honestly:
    // the next run would find `rules.json` again and re-import (the rows are
    // replaced, so no duplication — but the user should know).
    return {
      kind: 'problem',
      message: `the rules were imported but the file could not be renamed: ${String(error)}`,
    };
  }

  return { kind: 'imported', count: rules.length };
}
