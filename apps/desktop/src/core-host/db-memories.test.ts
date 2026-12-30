import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDbMemoriesStore, migrate, MIGRATIONS, type Database } from '@kleio/core';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * The memories store (stage 4a items 1–5) over a REAL migrated temp database.
 *
 * The bugs this file pins are the stage-4a review findings: a store fake can
 * match its own fakes, so every behaviour that depends on the REAL schema —
 * the agent id on agent-scope saves, the FTS5 word search, the core set — is
 * proven here against the real `node:sqlite` driver (the stage's own rule:
 * tests use the real implementation against temp files). The fake-store unit
 * tests in packages/core stay for the service-level shapes.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-db-memories-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function openDb(): Database {
  const dir = tempDir();
  const path = join(dir, 'kleio.db');
  const db = createNodeSqliteDatabase(path);
  const result = migrate(db, {
    databasePath: path,
    backup: (target) => {
      backupDatabase(path, target);
    },
  });
  if (!result.ok) throw new Error(`migration failed: ${result.failure.code}`);
  return db;
}

interface Harness {
  db: Database;
  memories: ReturnType<typeof createDbMemoriesStore>;
}

function harness(): Harness {
  const db = openDb();
  return { db, memories: createDbMemoriesStore(db) };
}

/** Insert a memory row with raw SQL (the migration-backfill test needs it). */
function insertRaw(
  db: Database,
  row: { id: string; agent_id: string | null; scope: string },
): void {
  db.prepare(
    `INSERT INTO memories (id, content, subject, scope, agent_id, core, source_chat_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, NULL, 1, 1)`,
  ).run(row.id, `content of ${row.id}`, `subject-${row.id}`, row.scope, row.agent_id);
}

describe('the memories store over a real database (stage 4a bug fix 1)', () => {
  it('an agent-scope save with no agent id stores the agent id (the default scope)', () => {
    const h = harness();
    const saved = h.memories.save({ content: 'works at Acme', subject: 'job' });
    // The default scope is agent, so the row MUST carry an agent id — otherwise
    // listCore (WHERE core = 1 AND (scope = 'global' OR agent_id = ?)) never
    // returns it for the agent that saved it.
    const row = h.db.prepare('SELECT agent_id, scope FROM memories WHERE id = ?').get(saved.id) as {
      agent_id: unknown;
      scope: unknown;
    };
    expect(row.scope).toBe('agent');
    expect(typeof row.agent_id).toBe('string');
    expect((row.agent_id as string).length).toBeGreaterThan(0);
    h.db.close();
  });

  it('an agent-scope save with an explicit agent id stores that id', () => {
    const h = harness();
    const saved = h.memories.save({
      content: 'x',
      subject: 'y',
      scope: 'agent',
      agent_id: 'worker-1',
    });
    const row = h.db.prepare('SELECT agent_id FROM memories WHERE id = ?').get(saved.id) as {
      agent_id: unknown;
    };
    expect(row.agent_id).toBe('worker-1');
    h.db.close();
  });

  it('a global save never carries an agent id', () => {
    const h = harness();
    const saved = h.memories.save({ content: 'x', subject: 'y', scope: 'global' });
    const row = h.db.prepare('SELECT agent_id FROM memories WHERE id = ?').get(saved.id) as {
      agent_id: unknown;
    };
    expect(row.agent_id).toBeNull();
    h.db.close();
  });

  it('listCore returns the agent-scope core memory of the agent that saved it', () => {
    const h = harness();
    h.memories.save({ content: 'works at Acme', subject: 'job', core: true, agentId: 'worker-1' });
    const core = h.memories.listCore('worker-1');
    // The saved row carries the agent id (the bug fix), so listCore('worker-1')
    // — global core + the agent's own core — returns it.
    expect(core).toHaveLength(1);
    expect(core[0]?.content).toBe('works at Acme');
    h.db.close();
  });

  it("listCore does NOT return another agent's agent-scope memory", () => {
    const h = harness();
    h.memories.save({ content: 'works at Acme', subject: 'job', core: true, agent_id: 'worker-1' });
    expect(h.memories.listCore('worker-2')).toHaveLength(0);
    expect(h.memories.listCore('worker-1')).toHaveLength(1);
    h.db.close();
  });
});

describe('the agent-id backfill migration (stage 4a bug fix 1)', () => {
  it('gives existing agent-scope rows with no agent id the id "main"', () => {
    // The database is built by running the REAL migration list up to version
    // 11 (the version right after the backfill, before the index rebuild),
    // then the pre-fix rows the bug left behind are inserted, then migrate()
    // runs the real pending migrations — migration 11's UPDATE is re-applied
    // over them. No schema is hand-created: every table comes from MIGRATIONS
    // itself.
    const dir = tempDir();
    const path = join(dir, 'kleio.db');
    const db = createNodeSqliteDatabase(path);
    try {
      // Version 11 is the backfill; everything up to AND including it runs
      // first, then the rows, then migrate() re-runs the pending 12.
      const throughBackfill = MIGRATIONS.filter((migration) => migration.version <= 11);
      expect(throughBackfill.length).toBeGreaterThan(0);
      expect(throughBackfill.some((migration) => migration.version === 11)).toBe(true);
      db.transaction(() => {
        for (const migration of throughBackfill) migration.up(db);
        // The meta table must exist before the version is written (the real
        // runner creates it the same way).
        db.exec(
          `CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
        );
        db.prepare(
          `INSERT INTO schema_meta (key, value) VALUES ('user_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(11);
      });

      // The pre-fix rows: agent scope with no agent id (the bug), a global row
      // (stays NULL), and an agent-scope row that already carries an id (kept).
      // They land AFTER migration 11 already ran, so the backfill UPDATE has
      // to catch them — the same rows a pre-fix database would carry.
      insertRaw(db, { id: 'm-orphan', agent_id: null, scope: 'agent' });
      insertRaw(db, { id: 'm-global', agent_id: null, scope: 'global' });
      insertRaw(db, { id: 'm-kept', agent_id: 'worker-1', scope: 'agent' });

      // Reset the version so migrate() runs the PENDING migrations (12) and,
      // crucially, migration 11's own UPDATE is re-applied over the seeded
      // rows: the honest shape of a pre-fix database being migrated.
      db.prepare(
        `INSERT INTO schema_meta (key, value) VALUES ('user_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(10);

      const result = migrate(db, {
        databasePath: path,
        backup: (target) => {
          backupDatabase(path, target);
        },
      });
      expect(result.ok).toBe(true);

      const rows = db
        .prepare('SELECT id, agent_id, scope FROM memories ORDER BY id')
        .all() as Array<{ id: string; agent_id: unknown; scope: string }>;
      const byId = new Map(rows.map((row) => [row.id, row]));
      // The orphan agent-scope row got "main"; the global row stayed NULL;
      // the row that already had an id kept it.
      expect(byId.get('m-orphan')?.agent_id).toBe('main');
      expect(byId.get('m-global')?.agent_id).toBeNull();
      expect(byId.get('m-kept')?.agent_id).toBe('worker-1');
    } finally {
      db.close();
    }
  });
});

describe('the memories search over a real database (stage 4a bug fix 2)', () => {
  function seedWords(h: Harness): void {
    h.memories.save({ content: 'the user prefers dark mode', subject: 'preference' });
    h.memories.save({ content: 'the user works at Acme in Berlin', subject: 'job' });
    h.memories.save({ content: 'the user likes tea with milk', subject: 'drink' });
  }

  it('matches words in any order (not just the exact phrase)', () => {
    const h = harness();
    seedWords(h);
    // "mode prefers" is the phrase REVERSED: the old phrase search matched
    // nothing; word search must find it.
    const hits = h.memories.search('mode prefers');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.memory.content).toBe('the user prefers dark mode');
    h.db.close();
  });

  it('ranks the best matches first', () => {
    const h = harness();
    // One memory mentions "milk" once; another mentions it three times.
    h.memories.save({ content: 'tea with milk', subject: 'drink' });
    h.memories.save({ content: 'milk and milk again, milk', subject: 'milk' });
    const hits = h.memories.search('milk');
    expect(hits.length).toBe(2);
    // More occurrences of the query = the better match, first.
    expect(hits[0]?.memory.subject).toBe('milk');
    h.db.close();
  });

  it('searches the subject as well as the content', () => {
    const h = harness();
    h.memories.save({ content: 'the user likes tea with milk', subject: 'drink' });
    // The word "drink" is ONLY in the subject.
    const hits = h.memories.search('drink');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.memory.subject).toBe('drink');
    h.db.close();
  });

  it('special characters never cause a query error', () => {
    const h = harness();
    seedWords(h);
    // FTS5 syntax characters, a colon, a star, a NEAR: all must be searched
    // as text, never as a query expression — and must not throw.
    expect(() => h.memories.search('NEAR(dark mode) "quoted" col:*')).not.toThrow();
    expect(() => h.memories.search('user:admin*')).not.toThrow();
    expect(() => h.memories.search('"unclosed')).not.toThrow();
    expect(() => h.memories.search('a - b')).not.toThrow();
    h.db.close();
  });

  it('an empty or blank query finds nothing (the honest nothing)', () => {
    const h = harness();
    seedWords(h);
    expect(h.memories.search('')).toEqual([]);
    expect(h.memories.search('   ')).toEqual([]);
    h.db.close();
  });

  it('the snippet marks the matched word', () => {
    const h = harness();
    seedWords(h);
    const hits = h.memories.search('dark');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.snippet).toContain('[dark]');
    h.db.close();
  });
});
describe('the memories store FTS5 triggers (stage 4a bug fix 3)', () => {
  function harness(): Harness {
    const h = openDb();
    return { db: h, memories: createDbMemoriesStore(h) };
  }

  it('editing content updates the index (old words gone, new words found)', () => {
    const h = harness();
    const saved = h.memories.save({ content: 'the user prefers dark mode', subject: 'preference' });
    
    // Before edit: old words findable
    expect(h.memories.search('dark')).toHaveLength(1);
    expect(h.memories.search('light')).toHaveLength(0);
    
    // Edit: change content to new words
    const updated = h.memories.update(saved.id, { content: 'the user prefers light mode', subject: 'preference' });
    expect(updated?.content).toBe('the user prefers light mode');
    
    // After edit: new words findable, old words NOT findable
    expect(h.memories.search('light')).toHaveLength(1);
    expect(h.memories.search('dark')).toHaveLength(0);
    h.db.close();
  });

  it('editing subject updates the index (old subject gone, new subject found)', () => {
    const h = harness();
    const saved = h.memories.save({ content: 'works at Acme', subject: 'job' });
    
    // Before edit: old subject findable
    expect(h.memories.search('job')).toHaveLength(1);
    expect(h.memories.search('career')).toHaveLength(0);
    
    // Edit: change subject
    const updated = h.memories.update(saved.id, { subject: 'career' });
    expect(updated?.subject).toBe('career');
    
    // After edit: new subject findable, old subject NOT findable
    expect(h.memories.search('career')).toHaveLength(1);
    expect(h.memories.search('job')).toHaveLength(0);
    h.db.close();
  });

  it('marking core does not break search (core flag change leaves index correct)', () => {
    const h = harness();
    const saved = h.memories.save({ content: 'prefers coffee', subject: 'drink' });
    
    // Before mark: searchable
    expect(h.memories.search('coffee')).toHaveLength(1);
    
    // Mark core
    const marked = h.memories.update(saved.id, { core: true });
    expect(marked?.core).toBe(true);
    
    // After mark: still searchable with correct content
    expect(h.memories.search('coffee')).toHaveLength(1);
    expect(h.memories.search('coffee')[0]?.memory.core).toBe(true);
    h.db.close();
  });

  it('making global does not break search (scope change leaves index correct)', () => {
    const h = harness();
    const saved = h.memories.save({ content: 'lives in Berlin', subject: 'location' });
    
    // Before make global: searchable
    expect(h.memories.search('Berlin')).toHaveLength(1);
    
    // Make global: explicitly clear agent_id
    const madeGlobal = h.memories.update(saved.id, { scope: 'global', agent_id: null });
    expect(madeGlobal?.scope).toBe('global');
    expect(madeGlobal?.agent_id).toBeUndefined();
    
    // After make global: still searchable with correct content
    expect(h.memories.search('Berlin')).toHaveLength(1);
    expect(h.memories.search('Berlin')[0]?.memory.scope).toBe('global');
    h.db.close();
  });

  it('deleting removes from index (words no longer found)', () => {
    const h = harness();
    const saved = h.memories.save({ content: 'likes tea with milk', subject: 'drink' });
    
    // Before delete: searchable
    expect(h.memories.search('tea')).toHaveLength(1);
    expect(h.memories.search('milk')).toHaveLength(1);
    
    // Delete
    const deleted = h.memories.delete(saved.id);
    expect(deleted).toBe(true);
    
    // After delete: words NOT found
    expect(h.memories.search('tea')).toHaveLength(0);
    expect(h.memories.search('milk')).toHaveLength(0);
    h.db.close();
  });
});
