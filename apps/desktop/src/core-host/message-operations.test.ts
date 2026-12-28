import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  branchChatFromMessageId,
  createDbHistory,
  deleteFromHereById,
  deleteMessageById,
  editMessageById,
  migrate,
  truncateAfterMessageId,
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
 *
 * Decision 043 (fix pass item 1): every operation is addressed by the message's
 * STORED row id (`messages.id`, a UUIDv7 the database mints). Position
 * addressing is gone, so these tests read the row ids back out of the table and
 * address by them — and prove that an id that resolves to no row in this chat
 * changes NOTHING.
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
  id: string;
  role: string;
  partsJson: string;
}

/** Read the stored history back, in transcript order — the stored truth. */
function storedRows(db: Database, chatId: string): StoredRow[] {
  const rows = db
    .prepare(`SELECT id, role, parts_json FROM messages WHERE chat_id = ? ORDER BY seq`)
    .all(chatId);
  return rows.map((row) => ({
    id: String(row['id']),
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

/** The stored row ids of a chat, in transcript order. */
function rowIds(db: Database, chatId: string): string[] {
  return storedRows(db, chatId).map((row) => row.id);
}

/** Seed a chat with a fixed conversation through the real DB history. */
function seed(db: Database, chatId: string): void {
  const history = createDbHistory(db, chatId);
  history.append({ role: 'user', content: 'first question' });
  history.append({ role: 'assistant', content: 'first answer' });
  history.append({ role: 'user', content: 'second question' });
  history.append({ role: 'assistant', content: 'second answer' });
}

describe('message operations (stage 3b items 6, 7, decision 043) against real sqlite', () => {
  it('edit-message by ROW ID replaces the content and discards later messages', () => {
    const db = openDb();
    seed(db, 'chat-1');
    expect(contents(db, 'chat-1')).toEqual([
      'first question',
      'first answer',
      'second question',
      'second answer',
    ]);

    // Decision 043: address by the STORED row id the database minted.
    const firstRowId = rowIds(db, 'chat-1')[0] as string;
    const ok = editMessageById(db, 'chat-1', firstRowId, 'edited question');
    expect(ok).toBe(true);

    // Stored truth: the first message changed, everything after is gone.
    expect(contents(db, 'chat-1')).toEqual(['edited question']);
  });

  it('edit-message on an UNKNOWN id changes nothing and opens no transaction', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const before = contents(db, 'chat-1');
    const ok = editMessageById(db, 'chat-1', '00000000-0000-7000-8000-000000000099', 'nope');
    expect(ok).toBe(false);
    // Byte-identical: an unknown id is an error, never a guess at a neighbour.
    expect(contents(db, 'chat-1')).toEqual(before);
    expect(rowIds(db, 'chat-1')).toHaveLength(4);
  });

  it('delete-message by ROW ID removes ONLY that message (decision 044)', () => {
    const db = openDb();
    seed(db, 'chat-1');
    // The third stored row is "second question".
    const thirdRowId = rowIds(db, 'chat-1')[2] as string;
    const removed = deleteMessageById(db, 'chat-1', thirdRowId);
    expect(removed?.removedIds).toEqual([thirdRowId]);
    // Only it is gone; the first pair AND the answer after it stay.
    expect(contents(db, 'chat-1')).toEqual(['first question', 'first answer', 'second answer']);
  });

  it('delete-message on an UNKNOWN id deletes nothing', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const before = contents(db, 'chat-1');
    const removed = deleteMessageById(db, 'chat-1', 'no-such-row');
    expect(removed).toBeUndefined();
    expect(contents(db, 'chat-1')).toEqual(before);
  });

  it('delete-from-here by ROW ID removes the message and everything after it', () => {
    const db = openDb();
    seed(db, 'chat-1');
    // The third stored row is "second question".
    const thirdRowId = rowIds(db, 'chat-1')[2] as string;
    const ok = deleteFromHereById(db, 'chat-1', thirdRowId);
    expect(ok).toBe(true);
    // It and the answer after it are gone; the first pair stays.
    expect(contents(db, 'chat-1')).toEqual(['first question', 'first answer']);
  });

  it('delete-from-here on an UNKNOWN id deletes nothing', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const before = contents(db, 'chat-1');
    const ok = deleteFromHereById(db, 'chat-1', 'no-such-row');
    expect(ok).toBe(false);
    expect(contents(db, 'chat-1')).toEqual(before);
  });

  it('truncate-after keeps the addressed row and drops later ones', () => {
    const db = openDb();
    seed(db, 'chat-1');
    // The second stored row is "first answer": it is KEPT, the rest goes.
    const secondRowId = rowIds(db, 'chat-1')[1] as string;
    const ok = truncateAfterMessageId(db, 'chat-1', secondRowId);
    expect(ok).toBe(true);
    expect(contents(db, 'chat-1')).toEqual(['first question', 'first answer']);
  });

  it('truncate-after on an UNKNOWN id removes nothing', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const before = contents(db, 'chat-1');
    const ok = truncateAfterMessageId(db, 'chat-1', 'no-such-row');
    expect(ok).toBe(false);
    expect(contents(db, 'chat-1')).toEqual(before);
  });

  it('branch copies messages up to the ROW ID into a new chat with a note', () => {
    const db = openDb();
    seed(db, 'chat-1');
    // Address the SECOND stored row ("first answer").
    const secondRowId = rowIds(db, 'chat-1')[1] as string;
    const copied = branchChatFromMessageId(db, 'chat-1', 'chat-2', secondRowId, () => 1_000_000);
    // The note plus the first two messages.
    expect(copied).toBe(3);

    const branchRows = storedRows(db, 'chat-2');
    expect(branchRows).toHaveLength(3);
    // First row is the "branched from" note.
    expect(textOf(branchRows[0] as StoredRow)).toContain('Branched from chat chat-1');
    // Then the copied conversation.
    expect(contents(db, 'chat-2')).toEqual([
      'Branched from chat chat-1.',
      'first question',
      'first answer',
    ]);
    // Decision 043: the copy gets its OWN fresh row ids — the branch is a new
    // set of rows, not a set of aliases to the source.
    expect(rowIds(db, 'chat-2')).not.toEqual(rowIds(db, 'chat-1'));
    // The source chat is untouched.
    expect(contents(db, 'chat-1')).toHaveLength(4);
  });

  /**
   * Fix pass item 5d: the branch chat is titled "<origin title> (branch)" —
   * the origin's title when it has one, the bare "(branch)" when it has none.
   * Asserted against the REAL database (the stored truth), not a fake.
   */
  it('branch titles the new chat "<origin title> (branch)"', () => {
    const db = openDb();
    seed(db, 'chat-1');
    db.prepare(`UPDATE chats SET title = ? WHERE id = ?`).run('Research notes', 'chat-1');
    const secondRowId = rowIds(db, 'chat-1')[1] as string;
    const copied = branchChatFromMessageId(db, 'chat-1', 'chat-2', secondRowId, () => 1_000_000);
    expect(copied).toBe(3);
    const title = db.prepare(`SELECT title FROM chats WHERE id = ?`).get('chat-2');
    expect(String(title?.['title'])).toBe('Research notes (branch)');
  });

  it('a branch from an untitled origin chat gets the bare "(branch)" title', () => {
    const db = openDb();
    seed(db, 'chat-1');
    // The origin chat row carries the default empty title.
    const secondRowId = rowIds(db, 'chat-1')[1] as string;
    branchChatFromMessageId(db, 'chat-1', 'chat-2', secondRowId, () => 1_000_000);
    const title = db.prepare(`SELECT title FROM chats WHERE id = ?`).get('chat-2');
    expect(String(title?.['title'])).toBe('(branch)');
  });

  it('branch on an UNKNOWN id copies nothing and creates no chat', () => {
    const db = openDb();
    seed(db, 'chat-1');
    const copied = branchChatFromMessageId(
      db,
      'chat-1',
      'chat-2',
      '00000000-0000-7000-8000-000000000099',
      () => 1_000_000,
    );
    expect(copied).toBe(-1);
    expect(storedRows(db, 'chat-2')).toHaveLength(0);
  });

  // Stage 3c (decision 044's consequence): the deletion reports the attachment
  // files it ORPHANED against the REAL database — a file no surviving row
  // references. The CRITICAL half: a file another surviving message still
  // references is NOT reported, so the caller keeps it and the survivor's wire
  // rebuild can still read the bytes.
  it('delete-message reports the attachment file when nothing else references it', () => {
    const db = openDb();
    const history = createDbHistory(db, 'chat-1');
    history.append({
      role: 'user',
      content: 'look at this',
      attachments: [{ name: 'photo.png', mime: 'image/png', size: 68, hash: 'abc' }],
    });
    history.append({ role: 'assistant', content: 'nice image' });

    const firstRowId = rowIds(db, 'chat-1')[0] as string;
    const removed = deleteMessageById(db, 'chat-1', firstRowId);
    expect(removed?.removedAttachmentNames).toEqual(['photo.png']);
  });

  it('delete-message reports NOTHING when another surviving message references the file', () => {
    // The CRITICAL case: two messages carry the same attachment. Deleting ONE
    // must not orphan the file — the survivor's wire rebuild still reads it.
    const db = openDb();
    const history = createDbHistory(db, 'chat-1');
    const ref = { name: 'photo.png', mime: 'image/png' as const, size: 68, hash: 'abc' };
    history.append({ role: 'user', content: 'first', attachments: [ref] });
    history.append({ role: 'assistant', content: 'one' });
    history.append({ role: 'user', content: 'again', attachments: [ref] });
    history.append({ role: 'assistant', content: 'two' });

    const before = storedRows(db, 'chat-1');
    expect(before).toHaveLength(4);
    // Sanity: BOTH carriers stored the reference (the structured form).
    expect(before.filter((row) => row.partsJson.includes('photo.png'))).toHaveLength(2);

    const firstRowId = before[0]?.id as string;
    const removed = deleteMessageById(db, 'chat-1', firstRowId);
    expect(removed?.removedAttachmentNames).toEqual([]);
    // The survivor's row still carries the reference — the stored truth.
    const survivor = storedRows(db, 'chat-1').find((row) => row.id === before[2]?.id);
    expect(survivor?.partsJson).toContain('photo.png');
  });

  it('an id from ANOTHER chat is unknown here: the operation changes nothing', () => {
    // Decision 043's scoping rule: the id must resolve WITHIN the chat the
    // command names. A real row id from a different chat is still an unknown id
    // for this chat, and an operation must not reach across.
    const db = openDb();
    seed(db, 'chat-1');
    seed(db, 'chat-2');
    const otherChatRowId = rowIds(db, 'chat-2')[0] as string;
    const before = contents(db, 'chat-1');

    expect(editMessageById(db, 'chat-1', otherChatRowId, 'nope')).toBe(false);
    expect(deleteMessageById(db, 'chat-1', otherChatRowId)).toBeUndefined();
    expect(deleteFromHereById(db, 'chat-1', otherChatRowId)).toBe(false);
    expect(truncateAfterMessageId(db, 'chat-1', otherChatRowId)).toBe(false);
    expect(branchChatFromMessageId(db, 'chat-1', 'chat-3', otherChatRowId, () => 1_000_000)).toBe(
      -1,
    );

    expect(contents(db, 'chat-1')).toEqual(before);
    expect(storedRows(db, 'chat-3')).toHaveLength(0);
  });
});
