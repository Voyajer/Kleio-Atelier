import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  branchChatAtPosition,
  createDbHistory,
  deleteMessageAtPosition,
  editMessageAtPosition,
  migrate,
  truncateAfterPosition,
  type Database,
  type SqlValue,
} from '@kleio/core';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * Stage 3b items 6 and 7: the REAL end-to-end proof for the message
 * operations, against `node:sqlite` on TEMP FILES only (the stage safety
 * rule). Every assertion reads the STORED history back out of the `messages`
 * table after the operation — the spec's "Tests read the stored history after
 * each operation" — never an in-memory mirror.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-msgops-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A migrated temp database. */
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

interface StoredRow {
  role: string;
  partsJson: string;
}

/** Read the stored history back, in transcript order — the stored truth. */
function storedRows(db: Database, chatId: string): StoredRow[] {
  const rows = db
    .prepare(`SELECT role, parts_json FROM messages WHERE chat_id = ? ORDER BY seq`)
    .all(chatId);
  return rows.map((row) => ({
    role: String(row['role']),
    partsJson: String(row['parts_json']),
  }));
}

function textOf(row: StoredRow): string {
  const parts = JSON.parse(row.partsJson) as Array<Record<string, SqlValue>>;
  const text = parts.find((part) => part['kind'] === 'text');
  return text === undefined ? '' : String(text['text'] ?? '');
}

function contents(db: Database, chatId: string): string[] {
  return storedRows(db, chatId).map(textOf);
}

/** Seed a chat with a fixed conversation through the real DB history. */
function seed(db: Database, chatId: string): void {
  const history = createDbHistory(db, chatId);
  history.append({ role: 'user', content: 'first question' });
  history.append({ role: 'assistant', content: 'first answer' });
  history.append({ role: 'user', content: 'second question' });
  history.append({ role: 'assistant', content: 'second answer' });
}

describe('message operations (stage 3b items 6, 7) against real sqlite', () => {
  it('edit-message replaces the content and discards later messages', () => {
    const db = openDb();
    seed(db, 'chat-1');
    expect(contents(db, 'chat-1')).toEqual([
      'first question',
      'first answer',
      'second question',
      'second answer',
    ]);

    // Edit position 1 (the first user message).
    const ok = editMessageAtPosition(db, 'chat-1', 1, 'edited question');
    expect(ok).toBe(true);

    // Stored truth: the first message changed, everything after is gone.
    expect(contents(db, 'chat-1')).toEqual(['edited question']);
  });

  it('edit-message on an out-of-range position changes nothing', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const ok = editMessageAtPosition(db, 'chat-1', 99, 'nope');
    expect(ok).toBe(false);
    expect(contents(db, 'chat-1')).toHaveLength(4);
  });

  it('delete-message removes the message and everything after it', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const ok = deleteMessageAtPosition(db, 'chat-1', 3);
    expect(ok).toBe(true);
    // Position 3 is "second question"; it and the answer after it are gone.
    expect(contents(db, 'chat-1')).toEqual(['first question', 'first answer']);
  });

  it('truncate-after keeps the addressed message and drops later ones', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const ok = truncateAfterPosition(db, 'chat-1', 2);
    expect(ok).toBe(true);
    // Position 2 ("first answer") is kept; everything after is discarded.
    expect(contents(db, 'chat-1')).toEqual(['first question', 'first answer']);
  });

  it('branch copies messages up to the position into a new chat with a note', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const copied = branchChatAtPosition(db, 'chat-1', 'chat-2', 2, () => 1_000_000);
    // The note plus the first two messages.
    expect(copied).toBe(3);

    const branchRows = storedRows(db, 'chat-2');
    expect(branchRows).toHaveLength(3);
    // First row is the "branched from" note.
    expect(textOf(branchRows[0]!)).toContain('Branched from chat chat-1');
    // Then the copied conversation.
    expect(contents(db, 'chat-2')).toEqual([
      'Branched from chat chat-1.',
      'first question',
      'first answer',
    ]);
    // The source chat is untouched.
    expect(contents(db, 'chat-1')).toHaveLength(4);
  });

  it('branch on an out-of-range position copies nothing', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const copied = branchChatAtPosition(db, 'chat-1', 'chat-2', 99, () => 1_000_000);
    expect(copied).toBe(-1);
    expect(storedRows(db, 'chat-2')).toHaveLength(0);
  });
});
