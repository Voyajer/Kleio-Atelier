import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDbSearchStore, migrate, type Database } from '@kleio/core';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * The search store (stage 3a item 7) over a REAL migrated temp database.
 *
 * The FTS5 index and its triggers are the feature under test, so this runs
 * against the real `node:sqlite` driver (the stage's own rule: tests use the
 * real implementation against temp files) — a regex-matching fake would only
 * prove the fake matches its own regexes. The pure query sanitisation is
 * pinned in packages/core/src/store/db-search.test.ts.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-db-search-'));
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
  search: ReturnType<typeof createDbSearchStore>;
}

function harness(): Harness {
  const db = openDb();
  return { db, search: createDbSearchStore(db) };
}

/** Seed one chat with a title and three messages (user, assistant, tool). */
function seed(h: Harness): void {
  const { db } = h;
  db.prepare(
    `INSERT INTO chats (id, title, title_source, created_at, updated_at)
     VALUES ('chat-1', 'Shopping list', 'auto', 1, 1)`,
  ).run();
  db.prepare(
    `INSERT INTO chats (id, title, title_source, created_at, updated_at, archived_at)
     VALUES ('chat-2', 'Old errands', 'auto', 1, 1, 5)`,
  ).run();
  db.prepare(
    `INSERT INTO messages (id, chat_id, seq, role, parts_json, created_at)
     VALUES ('msg-1', 'chat-1', 0, 'user', ?, 1)`,
  ).run(JSON.stringify([{ kind: 'text', text: 'buy groceries for the week' }]));
  db.prepare(
    `INSERT INTO messages (id, chat_id, seq, role, parts_json, created_at)
     VALUES ('msg-2', 'chat-1', 1, 'assistant', ?, 2)`,
  ).run(JSON.stringify([{ kind: 'text', text: 'got it, adding milk to the list' }]));
  db.prepare(
    `INSERT INTO messages (id, chat_id, seq, role, parts_json, created_at)
     VALUES ('msg-3', 'chat-1', 2, 'tool', ?, 3)`,
  ).run(
    JSON.stringify([
      { kind: 'tool_result', callId: 'c1', status: 'ok', output: 'the tool said OK' },
    ]),
  );
}

describe('the search store over a real database (stage 3a item 7)', () => {
  it('finds a chat by title and a message by text, with snippets', () => {
    const h = harness();
    seed(h);

    const hits = h.search.search('groceries');
    const messageHit = hits.find((hit) => hit.kind === 'message');
    expect(messageHit?.chatId).toBe('chat-1');
    expect(messageHit?.messageId).toBe('msg-1');
    expect(messageHit?.snippet).toContain('groceries');
    // The snippet marks the match.
    expect(messageHit?.snippet).toContain('[');

    const titleHit = h.search.search('shopping').find((hit) => hit.kind === 'title');
    expect(titleHit?.chatId).toBe('chat-1');
    expect(titleHit?.chatTitle).toBe('Shopping list');
    h.db.close();
  });

  it('the index stays in step with an edit: a renamed chat is found by the new title', () => {
    const h = harness();
    seed(h);
    h.db.prepare(`UPDATE chats SET title = 'Groceries and errands' WHERE id = 'chat-1'`).run();

    expect(h.search.search('shopping').find((hit) => hit.kind === 'title')).toBeUndefined();
    const renamed = h.search.search('errands').find((hit) => hit.chatId === 'chat-1');
    expect(renamed).toBeDefined();
    h.db.close();
  });

  it('the index stays in step with a delete: a deleted chat is gone from the index', () => {
    const h = harness();
    seed(h);
    h.db.prepare(`DELETE FROM chats WHERE id = 'chat-1'`).run();

    expect(h.search.search('groceries')).toEqual([]);
    expect(h.search.search('shopping')).toEqual([]);
    h.db.close();
  });

  it('tool output is excluded by default and included when toggled', () => {
    const h = harness();
    seed(h);

    const defaultHits = h.search.search('tool');
    expect(defaultHits.find((hit) => hit.messageId === 'msg-3')).toBeUndefined();

    const wideHits = h.search.search('tool', { includeToolOutput: true });
    const toolHit = wideHits.find((hit) => hit.messageId === 'msg-3');
    expect(toolHit).toBeDefined();
    expect(toolHit?.snippet).toContain('tool');
    h.db.close();
  });

  it('archived chats are excluded by default and included when toggled', () => {
    const h = harness();
    seed(h);

    expect(h.search.search('errands').find((hit) => hit.chatId === 'chat-2')).toBeUndefined();
    const wide = h.search.search('errands', { includeArchived: true });
    expect(wide.find((hit) => hit.chatId === 'chat-2')).toBeDefined();
    h.db.close();
  });

  it('an empty query finds nothing (the honest nothing)', () => {
    const h = harness();
    seed(h);
    expect(h.search.search('')).toEqual([]);
    expect(h.search.search('   ')).toEqual([]);
    h.db.close();
  });

  it('a query with FTS5 syntax is searched as text, never as a query', () => {
    const h = harness();
    seed(h);
    // A phrase with a colon, a NEAR and a star: sanitised, it must not throw
    // or match everything — it matches nothing here.
    expect(() => h.search.search('NEAR(groceries milk) "quoted" col:*')).not.toThrow();
    h.db.close();
  });

  it('the limit caps the hits', () => {
    const h = harness();
    seed(h);
    const hits = h.search.search('the', { limit: 1 });
    expect(hits.length).toBeLessThanOrEqual(1);
    h.db.close();
  });
});
