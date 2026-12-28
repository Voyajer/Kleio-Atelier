import { describe, expect, it } from 'vitest';

import {
  branchChatFromMessageId,
  deleteFromHereById,
  deleteMessageById,
  editMessageById,
  truncateAfterMessageId,
} from './message-operations.js';
import type { Database, SqlStatement, SqlValue } from './database.js';
import { parseParts } from './parts.js';

/**
 * Decision 043 (fix pass item 1): the row-id-addressed message operations,
 * unit-tested against a fake Database (the same shape as swipe-candidates.test.ts
 * — the core cannot import `node:sqlite`, decisions 008/011). The REAL
 * end-to-end proof (stored rows read back with SQL from a temp database) lives
 * in apps/desktop/src/core-host/message-operations.test.ts.
 *
 * The property under test is the one decision 039's positional addressing could
 * not have: WHICH row an operation acts on is decided by its id alone, so the
 * row population around it — tool rows, local notes, inactive swipe candidates —
 * cannot move the target. And an unknown id changes NOTHING.
 */

interface StoredRow {
  id: string;
  chat_id: string;
  seq: number;
  role: string;
  parts_json: string;
  /**
   * Stage 3B fix pass item 4: the swipe-candidate and toggle columns. NULL for
   * a row that is not a swipe candidate / has no toggle preference. Optional in
   * the fixtures so existing tests do not have to spell it out.
   */
  is_active?: number | null;
  /** Decision 044: a swipe candidate's group id, when it is one. */
  parent_id?: string | null;
  markdown_toggle?: number | null;
}

/**
 * A fake Database that stores message rows in memory and implements exactly the
 * statements the message operations issue. Anything else throws, so a test can
 * never pass by accident.
 */
class FakeStoreDatabase implements Database {
  readonly rows: StoredRow[] = [];
  /** Every statement issued, normalised — asserted on by tests. */
  readonly statements: string[] = [];
  /** How many transactions were opened — asserted on by the unknown-id tests. */
  transactions = 0;
  /** Fix pass item 5d: the chats the branch INSERT created, with their titles. */
  readonly chatInserts: Array<{ id: string; title: string }> = [];
  /** Fix pass item 5d: the origin chats a branch title was derived from. */
  readonly chats: Array<{ id: string; title: string }> = [];

  constructor(rows: Array<Omit<StoredRow, 'id'>> = []) {
    rows.forEach((row, index) => {
      this.rows.push({ ...row, id: `row-${index + 1}` });
    });
  }

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    this.statements.push(normalised);

    if (
      normalised.startsWith(
        'SELECT id, seq, role, parts_json FROM messages WHERE id = ? AND chat_id = ?',
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [id, chatId] = params;
          const row = this.rows.find(
            (candidate) => candidate.id === id && candidate.chat_id === chatId,
          );
          return row === undefined
            ? undefined
            : { id: row.id, seq: row.seq, role: row.role, parts_json: row.parts_json };
        },
        all: () => [],
      };
    }

    if (
      normalised.startsWith(
        'SELECT id, seq, role, parts_json, is_active, parent_id, markdown_toggle FROM messages WHERE chat_id = ? ORDER BY seq',
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const [chatId] = params;
          return this.rows
            .filter((row) => row.chat_id === chatId)
            .sort((a, b) => a.seq - b.seq)
            .map((row) => ({
              id: row.id,
              seq: row.seq,
              role: row.role,
              parts_json: row.parts_json,
              is_active: row.is_active ?? null,
              parent_id: row.parent_id ?? null,
              markdown_toggle: row.markdown_toggle ?? null,
            }));
        },
      };
    }

    if (
      normalised.startsWith(
        'SELECT id, seq, role, parts_json, is_active, markdown_toggle FROM messages WHERE chat_id = ? ORDER BY seq',
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const [chatId] = params;
          return this.rows
            .filter((row) => row.chat_id === chatId)
            .sort((a, b) => a.seq - b.seq)
            .map((row) => ({
              id: row.id,
              seq: row.seq,
              role: row.role,
              parts_json: row.parts_json,
              is_active: row.is_active ?? null,
              markdown_toggle: row.markdown_toggle ?? null,
            }));
        },
      };
    }

    if (normalised.startsWith('UPDATE messages SET parts_json = ? WHERE id = ?')) {
      return {
        run: (...params: SqlValue[]) => {
          const [partsJson, id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row.parts_json = typeof partsJson === 'string' ? partsJson : '';
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('DELETE FROM messages WHERE chat_id = ? AND seq > ?')) {
      return {
        run: (...params: SqlValue[]) => {
          const [chatId, seq] = params;
          const before = this.rows.length;
          for (let index = this.rows.length - 1; index >= 0; index -= 1) {
            const row = this.rows[index];
            if (
              row !== undefined &&
              row.chat_id === chatId &&
              typeof seq === 'number' &&
              row.seq > seq
            ) {
              this.rows.splice(index, 1);
            }
          }
          return { changes: before - this.rows.length, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('DELETE FROM messages WHERE id = ? AND chat_id = ?')) {
      return {
        run: (...params: SqlValue[]) => {
          const [id, chatId] = params;
          const index = this.rows.findIndex((row) => row.id === id && row.chat_id === chatId);
          if (index < 0) return { changes: 0, lastInsertRowid: 0 };
          this.rows.splice(index, 1);
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('INSERT INTO messages')) {
      return {
        run: (...params: SqlValue[]) => {
          this.nextId += 1;
          // The branch INSERT carries 14 columns (id, chat_id, seq, role,
          // agent_id, turn_id, step, status, usage_json, parts_json,
          // parent_id, is_active, markdown_toggle, created_at); the other
          // insert paths carry 11. Read the columns by position, tolerating
          // both shapes.
          const isColumnCount14 = params.length >= 14;
          this.rows.push({
            id: `new-${this.nextId}`,
            chat_id: typeof params[1] === 'string' ? params[1] : '',
            seq: typeof params[2] === 'number' ? params[2] : 0,
            role: typeof params[3] === 'string' ? params[3] : '',
            parts_json: typeof params[9] === 'string' ? params[9] : '',
            is_active: isColumnCount14 && typeof params[11] === 'number' ? params[11] : null,
            markdown_toggle: isColumnCount14 && typeof params[12] === 'number' ? params[12] : null,
          });
          return { changes: 1, lastInsertRowid: this.rows.length };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('INSERT INTO chats')) {
      return {
        run: (...params: SqlValue[]) => {
          // Fix pass item 5d: the branch INSERT now carries the title —
          // (id, title, created_at, updated_at). Record it so a test can read
          // the title the branch chat was created with.
          this.chatInserts.push({
            id: typeof params[0] === 'string' ? params[0] : '',
            title: typeof params[1] === 'string' ? params[1] : '',
          });
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('SELECT title FROM chats WHERE id = ?')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [id] = params;
          const row = this.chats.find((chat) => chat.id === id);
          return row === undefined ? undefined : { title: row.title };
        },
        all: () => [],
      };
    }

    throw new Error(`unexpected statement: ${normalised}`);
  }

  private nextId = 0;

  exec(): void {
    throw new Error('unexpected exec');
  }

  transaction<T>(body: () => T): T {
    this.transactions += 1;
    return body();
  }

  close(): void {
    // Nothing to close.
  }
}

const CHAT = 'chat-1';
const TEXT = (text: string): string => JSON.stringify([{ kind: 'text', text }]);
const toolCall = (callId: string): string =>
  JSON.stringify([
    { kind: 'text', text: 'calling' },
    { kind: 'tool_call', callId, name: 'terminal', arguments: '{}' },
  ]);
const toolResult = (callId: string): string =>
  JSON.stringify([{ kind: 'tool_result', callId, status: 'ok', output: 'done' }]);
/** Stage 3c: a user message carrying one attachment reference. */
const withAttachment = (text: string, name: string): string =>
  JSON.stringify([
    { kind: 'text', text },
    { kind: 'attachment_ref', name, mime: 'image/png', size: 68, hash: 'abc' },
  ]);
/** Stage 3c: a tool result part carrying one tool-image reference. */
const toolImageResult = (callId: string, name: string): string =>
  JSON.stringify([
    { kind: 'tool_result', callId, status: 'ok', output: 'image attached below' },
    { kind: 'tool_image_ref', name, mime: 'image/png', size: 68, hash: 'abc', callId },
  ]);

describe('row-id addressed message operations (decision 043)', () => {
  it('edits the row the id names, ignoring every other row in the chat', () => {
    // The bug decision 039 allowed: a positional index resolved against a
    // different row population and edited the WRONG message. With an id there is
    // nothing to mis-resolve — the local note and the tool row between the
    // target and the start cannot shift what this acts on.
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'local_note', parts_json: TEXT('/help reply') },
      { chat_id: CHAT, seq: 2, role: 'assistant', parts_json: TEXT('answer') },
      { chat_id: CHAT, seq: 3, role: 'tool', parts_json: toolResult('call-1') },
      { chat_id: CHAT, seq: 4, role: 'user', parts_json: TEXT('second') },
    ]);
    const ok = editMessageById(db, CHAT, 'row-5', 'edited');
    expect(ok).toBe(true);
    // Row 5 is the LAST user message ("second"), not whatever sat at some index.
    const edited = db.rows.find((row) => row.id === 'row-5');
    expect(textOf(edited)).toBe('edited');
    // Everything after it is discarded (039's rule, unchanged).
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
  });

  it('deletes ONLY the row the id names — everything before and after stays', () => {
    // Decision 044 (Part A item A1): "Delete" removes only the chosen message.
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'local_note', parts_json: TEXT('/help reply') },
      { chat_id: CHAT, seq: 2, role: 'user', parts_json: TEXT('second') },
      { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('answer') },
    ]);
    const removed = deleteMessageById(db, CHAT, 'row-3');
    expect(removed?.removedIds).toEqual(['row-3']);
    expect(removed?.removedToolCalls).toBe(false);
    // The middle message went; the note before it and the reply after it stay.
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-2', 'row-4']);
  });

  it('deletes at the START, the MIDDLE and the END without touching neighbours', () => {
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      { chat_id: CHAT, seq: 2, role: 'user', parts_json: TEXT('second') },
      { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('answer 2') },
    ]);
    // Start (row-1): row-2..row-4 stay.
    expect(deleteMessageById(db, CHAT, 'row-1')?.removedIds).toEqual(['row-1']);
    expect(db.rows.map((row) => row.id)).toEqual(['row-2', 'row-3', 'row-4']);
    // End (row-4): row-2..row-3 stay.
    expect(deleteMessageById(db, CHAT, 'row-4')?.removedIds).toEqual(['row-4']);
    expect(db.rows.map((row) => row.id)).toEqual(['row-2', 'row-3']);
    // Middle (row-2): row-3 stays, row-1 is already gone.
    expect(deleteMessageById(db, CHAT, 'row-2')?.removedIds).toEqual(['row-2']);
    expect(db.rows.map((row) => row.id)).toEqual(['row-3']);
  });

  it('removes the WHOLE tool step when the addressed row is part of one', () => {
    // Decision 044: a tool step (call + result) goes together, and nothing
    // else. No call or result is orphaned.
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('run it') },
      { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: toolCall('call-9') },
      { chat_id: CHAT, seq: 2, role: 'tool', parts_json: toolResult('call-9') },
      { chat_id: CHAT, seq: 3, role: 'user', parts_json: TEXT('after') },
      { chat_id: CHAT, seq: 4, role: 'assistant', parts_json: TEXT('done') },
    ]);
    const removed = deleteMessageById(db, CHAT, 'row-2');
    expect(removed?.removedIds.sort()).toEqual(['row-2', 'row-3'].sort());
    // The CALL row (row-2's counterpart) went with it; the user message and
    // the final reply stay. Nothing orphaned.
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-4', 'row-5']);
  });

  it('reports removedToolCalls when the deleted step ran tools', () => {
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('run it') },
      { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: toolCall('call-9') },
      { chat_id: CHAT, seq: 2, role: 'tool', parts_json: toolResult('call-9') },
    ]);
    const removed = deleteMessageById(db, CHAT, 'row-2');
    expect(removed?.removedToolCalls).toBe(true);
  });

  // Stage 3c (decision 044's consequence): the deletion reports the attachment
  // files it ORPHANED — referenced by a removed row and by no surviving row —
  // so the caller can remove them and the image can never ride the context
  // window again. A file another surviving message still references is NOT
  // reported and stays.
  describe('removedAttachmentNames (stage 3c: attachment cleanup on delete)', () => {
    it('reports the attachment file when nothing else references it', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: withAttachment('look', 'photo.png') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('nice image') },
      ]);
      const removed = deleteMessageById(db, CHAT, 'row-1');
      expect(removed?.removedAttachmentNames).toEqual(['photo.png']);
    });

    it('reports NOTHING when another surviving message references the same file', () => {
      // The CRITICAL case: two messages carry the same attachment (the user
      // sent it twice, or a paste was replayed). Deleting ONE must not orphan
      // the file — the survivor's wire rebuild still reads it.
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: withAttachment('first', 'photo.png') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('one') },
        { chat_id: CHAT, seq: 2, role: 'user', parts_json: withAttachment('again', 'photo.png') },
        { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('two') },
      ]);
      const removed = deleteMessageById(db, CHAT, 'row-1');
      expect(removed?.removedAttachmentNames).toEqual([]);
      // And symmetrically: deleting the SECOND carrier keeps the file too.
      const db2 = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: withAttachment('first', 'photo.png') },
        { chat_id: CHAT, seq: 1, role: 'user', parts_json: withAttachment('again', 'photo.png') },
      ]);
      const removed2 = deleteMessageById(db2, CHAT, 'row-2');
      expect(removed2?.removedAttachmentNames).toEqual([]);
    });

    it('reports only the orphaned files when one deletion carries several', () => {
      const db = new FakeStoreDatabase([
        {
          chat_id: CHAT,
          seq: 0,
          role: 'user',
          parts_json: JSON.stringify([
            { kind: 'text', text: 'two images' },
            { kind: 'attachment_ref', name: 'a.png', mime: 'image/png', size: 1, hash: 'h1' },
            { kind: 'attachment_ref', name: 'b.png', mime: 'image/png', size: 2, hash: 'h2' },
          ]),
        },
        { chat_id: CHAT, seq: 1, role: 'user', parts_json: withAttachment('shared', 'b.png') },
        { chat_id: CHAT, seq: 2, role: 'assistant', parts_json: TEXT('ok') },
      ]);
      const removed = deleteMessageById(db, CHAT, 'row-1');
      // a.png went with the deleted row and nothing else references it;
      // b.png survives through row-3.
      expect(removed?.removedAttachmentNames).toEqual(['a.png']);
    });

    it('reports a tool image the deleted tool step produced', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('read the image') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: toolCall('call-1') },
        { chat_id: CHAT, seq: 2, role: 'tool', parts_json: toolImageResult('call-1', 'shot.png') },
        { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('done') },
      ]);
      // Deleting the tool RESULT row pulls the call row with it (decision
      // 044's step rule); the image file the step produced is orphaned.
      const removed = deleteMessageById(db, CHAT, 'row-3');
      expect(removed?.removedIds.sort()).toEqual(['row-2', 'row-3'].sort());
      expect(removed?.removedAttachmentNames).toEqual(['shot.png']);
    });

    it('reports NOTHING for a plain text deletion (the exact shape today)', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      ]);
      const removed = deleteMessageById(db, CHAT, 'row-2');
      expect(removed?.removedAttachmentNames).toEqual([]);
    });
  });

  it('deleting a swiped reply removes ALL of its candidates', () => {
    // Decision 044: a swipe candidate's whole group goes — no orphan candidate.
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('hi') },
      {
        chat_id: CHAT,
        seq: 1,
        role: 'assistant',
        parts_json: TEXT('candidate 1'),
        parent_id: 'group-1',
        is_active: 0,
      },
      {
        chat_id: CHAT,
        seq: 2,
        role: 'assistant',
        parts_json: TEXT('candidate 2'),
        parent_id: 'group-1',
        is_active: 1,
      },
      { chat_id: CHAT, seq: 3, role: 'user', parts_json: TEXT('next') },
    ]);
    const removed = deleteMessageById(db, CHAT, 'row-3');
    expect(removed?.removedIds.sort()).toEqual(['row-2', 'row-3']);
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-4']);
  });

  it('delete-from-here removes the row and everything after it (the old behaviour)', () => {
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'local_note', parts_json: TEXT('/help reply') },
      { chat_id: CHAT, seq: 2, role: 'user', parts_json: TEXT('second') },
      { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('answer') },
    ]);
    const ok = deleteFromHereById(db, CHAT, 'row-3');
    expect(ok).toBe(true);
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-2']);
  });

  it('delete-from-here keeps a tool-call group whole when the cut sits inside it', () => {
    // 039's group semantics survive: a tool row is never orphaned from its
    // call. Cutting at the CALL row pulls the RESULT row along.
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('run it') },
      { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: toolCall('call-9') },
      { chat_id: CHAT, seq: 2, role: 'tool', parts_json: toolResult('call-9') },
    ]);
    const ok = deleteFromHereById(db, CHAT, 'row-2');
    expect(ok).toBe(true);
    // Both halves of the group went; nothing orphaned, nothing extra.
    expect(db.rows.map((row) => row.id)).toEqual(['row-1']);
  });

  it('truncates after the row the id names, keeping that row', () => {
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      { chat_id: CHAT, seq: 2, role: 'user', parts_json: TEXT('second') },
      { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('answer 2') },
    ]);
    const removed = truncateAfterMessageId(db, CHAT, 'row-3');
    expect(removed).toBe(true);
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-2', 'row-3']);
  });

  it('copies rows up to and including the row the id names when branching', () => {
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'local_note', parts_json: TEXT('note') },
      { chat_id: CHAT, seq: 2, role: 'user', parts_json: TEXT('second') },
      { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('answer') },
    ]);
    const copied = branchChatFromMessageId(db, CHAT, 'chat-2', 'row-3', () => 1_000);
    // The note row is included (it is a real stored row up to that point), plus
    // the "branched from" note: 3 copied + 1 note.
    expect(copied).toBe(4);
    const branch = db.rows.filter((row) => row.chat_id === 'chat-2');
    expect(branch).toHaveLength(4);
  });

  // Fix pass item 5d: the branch chat is titled "<origin title> (branch)".
  describe('fix item 5d: the branch chat carries the origin title', () => {
    it('a titled origin becomes "<title> (branch)"', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      ]);
      db.chats.push({ id: CHAT, title: 'Research notes' });
      const copied = branchChatFromMessageId(db, CHAT, 'chat-2', 'row-1', () => 1_000);
      expect(copied).toBe(2);
      expect(db.chatInserts).toEqual([{ id: 'chat-2', title: 'Research notes (branch)' }]);
    });

    it('an origin with no title gets the bare "(branch)"', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      ]);
      db.chats.push({ id: CHAT, title: '' });
      branchChatFromMessageId(db, CHAT, 'chat-2', 'row-1', () => 1_000);
      expect(db.chatInserts).toEqual([{ id: 'chat-2', title: '(branch)' }]);
    });

    it('a branch from a chat row that does not exist yet still titles "(branch)"', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      ]);
      // No chats row for the origin at all (the SELECT finds nothing).
      branchChatFromMessageId(db, CHAT, 'chat-2', 'row-1', () => 1_000);
      expect(db.chatInserts).toEqual([{ id: 'chat-2', title: '(branch)' }]);
    });
  });

  // Fix pass item 4: the branch must be able to READ its images, so the
  // attachment FILES the copied rows reference are copied into the new chat's
  // folder through the injected `copyAttachmentFile` callback. A missing file
  // is skipped, never fatal.
  describe('fix item 4: branch copies attachment files through the callback', () => {
    it('copies every referenced file (user attachment_ref AND tool_image_ref)', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: withAttachment('look', 'photo.png') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: toolCall('call-a') },
        {
          chat_id: CHAT,
          seq: 2,
          role: 'tool',
          parts_json: toolImageResult('call-a', 'tool-shot.png'),
        },
      ]);
      const copied: string[] = [];
      const copyAttachmentFile = (
        fromChatId: string,
        toChatId: string,
        fileName: string,
      ): boolean => {
        copied.push(`${fromChatId}->${toChatId}:${fileName}`);
        return true;
      };
      const result = branchChatFromMessageId(
        db,
        CHAT,
        'chat-2',
        'row-3',
        () => 1_000,
        {},
        copyAttachmentFile,
      );
      // 3 copied rows + the "branched from" note.
      expect(result).toBe(4);
      // Both referenced files were copied, with the right folder pair.
      expect(copied.sort()).toEqual([`${CHAT}->chat-2:photo.png`, `${CHAT}->chat-2:tool-shot.png`]);
    });

    it('a file that cannot be read is skipped, never fatal', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: withAttachment('look', 'ghost.png') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      ]);
      // The callback reports the source missing (false) — the branch continues.
      const result = branchChatFromMessageId(
        db,
        CHAT,
        'chat-2',
        'row-2',
        () => 1_000,
        {},
        () => false,
      );
      // 2 copied rows + the note.
      expect(result).toBe(3);
      // The rows were copied as usual.
      expect(db.rows.filter((row) => row.chat_id === 'chat-2')).toHaveLength(3);
    });

    it('a callback that THROWS is treated as a missing file, never fatal', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: withAttachment('look', 'boom.png') },
      ]);
      const result = branchChatFromMessageId(
        db,
        CHAT,
        'chat-2',
        'row-1',
        () => 1_000,
        {},
        () => {
          throw new Error('disk on fire');
        },
      );
      // 1 copied row + the note.
      expect(result).toBe(2);
      expect(db.rows.filter((row) => row.chat_id === 'chat-2')).toHaveLength(2);
    });

    it('no callback injected: nothing is copied, the branch still works', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: withAttachment('look', 'photo.png') },
      ]);
      const result = branchChatFromMessageId(db, CHAT, 'chat-2', 'row-1', () => 1_000);
      // 1 copied row + the note.
      expect(result).toBe(2);
    });
  });

  describe('an unknown id is an error and changes nothing', () => {
    it('edit: writes nothing and opens no transaction', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(editMessageById(db, CHAT, 'no-such-row', 'edited')).toBe(false);
      expect(db.rows).toEqual(before);
      expect(db.transactions).toBe(0);
    });

    it('delete: deletes nothing and opens no transaction', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(deleteMessageById(db, CHAT, 'no-such-row')).toBeUndefined();
      expect(db.rows).toEqual(before);
      expect(db.transactions).toBe(0);
    });

    it('truncate: removes nothing', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(truncateAfterMessageId(db, CHAT, 'no-such-row')).toBe(false);
      expect(db.rows).toEqual(before);
    });

    it('branch: creates no chat row and copies nothing', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(branchChatFromMessageId(db, CHAT, 'chat-2', 'no-such-row', () => 1_000)).toBe(-1);
      expect(db.rows).toEqual(before);
      expect(db.rows.filter((row) => row.chat_id === 'chat-2')).toHaveLength(0);
    });

    it('a row in ANOTHER chat is unknown here, never a target', () => {
      // The command is scoped to the chatId on the request. An id that exists in
      // the table but belongs to a different chat must not be addressable — the
      // lookup is `WHERE id = ? AND chat_id = ?`, and this pins that scoping.
      const db = new FakeStoreDatabase([
        { chat_id: 'other-chat', seq: 0, role: 'user', parts_json: TEXT('theirs') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(deleteMessageById(db, CHAT, 'row-1')).toBeUndefined();
      expect(editMessageById(db, CHAT, 'row-1', 'mine')).toBe(false);
      expect(db.rows).toEqual(before);
    });
  });
});

/** The text part of a row, for the assertions above. */
function textOf(row: StoredRow | undefined): string {
  if (row === undefined) return '';
  const parts = parseParts(row.parts_json);
  const text = parts?.find((part) => part.kind === 'text');
  return text !== undefined && text.kind === 'text' ? text.text : '';
}
