import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgentService, createFakeModel, defineTool, migrate } from '@kleio/core';
import type { ChatMessage, Command, CommandResult, CoreEvent } from '@kleio/protocol';
import { ChatStore } from '@kleio/ui';
import type { Connection } from '@kleio/ui';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * Stage 3B fix pass item 4: branch copies only what is visible — no inactive
 * swipe candidates; keeps the markdown toggle and notes. Test by reading the
 * new chat's rows.
 *
 * SAFETY: every database is a temp file inside `mkdtempSync(join(tmpdir(),
 * 'kleio-item4-'))`, removed in the cleanup hook. The fake model is the repo's
 * in-process `createFakeModel`. No real network, no user config or data dirs.
 *
 * Import boundaries (DESIGN.md section 3): `@kleio/core` and `@kleio/protocol`
 * only, plus the `@kleio/ui` store through the in-process `Connection` seam.
 * No Electron.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-item4-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const AGENT_ID = 'main';
const CHAT_ID = 'chat-1';

const CONFIG = {
  provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
  model: 'fake-model',
};

/** A migrated temp database file. Returns the handle and its path. */
function openDb(): { db: ReturnType<typeof createNodeSqliteDatabase>; path: string } {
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
  return { db, path };
}

type Database = ReturnType<typeof createNodeSqliteDatabase>;

/** One stored row of the messages table, read with SQL — the stored truth. */
interface StoredRow {
  id: string;
  seq: number;
  role: string;
  parentId: string | null;
  isActive: number | null;
  status: string;
  markdownToggle: number | null;
  partsJson: string;
}

function storedRows(db: Database, chatId: string): StoredRow[] {
  const rows = db
    .prepare(
      `SELECT id, seq, role, parent_id, is_active, status, markdown_toggle, parts_json
         FROM messages WHERE chat_id = ? ORDER BY seq`,
    )
    .all(chatId);
  return rows.map((row) => ({
    id: String(row['id']),
    seq: typeof row['seq'] === 'number' ? row['seq'] : 0,
    role: String(row['role']),
    parentId:
      row['parent_id'] === null || row['parent_id'] === undefined ? null : String(row['parent_id']),
    isActive: typeof row['is_active'] === 'number' ? row['is_active'] : null,
    status: String(row['status']),
    markdownToggle:
      typeof row['markdown_toggle'] === 'number' ? Number(row['markdown_toggle']) : null,
    partsJson: String(row['parts_json']),
  }));
}

/** Every chat id that has at least one stored message row. */
function newChatIds(db: Database): string[] {
  const rows = db.prepare(`SELECT DISTINCT chat_id FROM messages`).all();
  return rows.map((row) => String(row['chat_id']));
}

/**
 * The no-orphan invariant from `row-id-addressing.test.ts`: every tool_call
 * asked for has exactly one tool row answering it, and vice versa.
 */
function toolCallIdsOf(row: StoredRow): string[] {
  const ids: string[] = [];
  for (const part of JSON.parse(row.partsJson) as Array<Record<string, unknown>>) {
    if (part['kind'] === 'tool_call') ids.push(String(part['callId']));
  }
  return ids;
}

function toolResultIdsOf(row: StoredRow): string[] {
  const ids: string[] = [];
  for (const part of JSON.parse(row.partsJson) as Array<Record<string, unknown>>) {
    if (part['kind'] === 'tool_result') ids.push(String(part['callId']));
  }
  return ids;
}

function assertNoOrphans(db: Database, chatId: string): void {
  const rows = storedRows(db, chatId);
  const askedFor = new Map<string, string>();
  const answered = new Map<string, string>();
  for (const row of rows) {
    if (row.role === 'assistant') {
      for (const callId of toolCallIdsOf(row)) askedFor.set(callId, row.id);
    }
    if (row.role === 'tool') {
      for (const callId of toolResultIdsOf(row)) answered.set(callId, row.id);
    }
  }
  for (const [callId, assistantRowId] of askedFor) {
    expect(answered.has(callId), `orphaned tool_call ${callId} on ${assistantRowId}`).toBe(true);
  }
  for (const [callId] of answered) {
    expect(askedFor.has(callId), `orphaned tool_result ${callId}`).toBe(true);
  }
}

/** The echo tool: the tool turn for the branch test. */
function echoTool() {
  return defineTool({
    name: 'echo',
    description: 'Echo the given text back',
    input: z.object({ text: z.string().min(1) }),
    async run(input: { text: string }) {
      return input.text;
    },
  });
}

interface Harness {
  service: ReturnType<typeof createAgentService>;
  client: ReturnType<typeof createFakeModel>;
  db: Database;
  dbPath: string;
  chatId: string;
  connection: Connection;
  store: ChatStore;
}

/**
 * Build the harness: a real service over a temp database, an in-process
 * connection, and a UI store attached to it.
 */
function harness(options: {
  client?: ReturnType<typeof createFakeModel>;
  tools?: Parameters<typeof createAgentService>[0]['tools'];
}): Harness {
  const { db, path } = openDb();
  const client = options.client ?? createFakeModel({ textChunks: ['reply'] });
  const listeners = new Set<(event: CoreEvent) => void>();
  const service = createAgentService({
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
    createClient: () => client,
    agentId: AGENT_ID,
    database: db,
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
  });
  const connection: Connection = {
    ready: true,
    async send(command: Command): Promise<CommandResult> {
      return service.handle(command);
    },
    onEvent(listener: (event: CoreEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const store = new ChatStore(connection, { agentId: AGENT_ID, chatId: CHAT_ID });
  store.attach();
  return { service, client, db, dbPath: path, chatId: CHAT_ID, connection, store };
}

async function connect(h: Harness): Promise<void> {
  await h.service.handle({
    type: 'set-connection',
    agentId: AGENT_ID,
    chatId: CHAT_ID,
    config: CONFIG,
  });
}

/** Send one message through the UI store (no settle). */
async function sendViaStore(h: Harness, text: string): Promise<CommandResult> {
  return h.store.send(text);
}

/**
 * Answer EVERY pending approval with a note and keep answering until the chat
 * is idle (the `row-id-addressing.test.ts` pattern).
 */
async function answerUntilIdle(h: Harness): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    for (const request of h.service.pendingApprovals()) {
      const answered = await h.service.handle({
        type: 'answer-approval',
        agentId: AGENT_ID,
        chatId: CHAT_ID,
        requestId: request.requestId,
        decision: 'approve',
        note: 'Approved by the item-4 test',
      });
      expect(answered.ok).toBe(true);
    }
    const state = await h.service.handle({
      type: 'get-state',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
    });
    if (state.ok && 'running' in state && !state.running) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the turn never finished');
}

/** Send a message through the store and let the turn finish. */
async function sendAndSettle(h: Harness, text: string): Promise<CommandResult> {
  const sending = sendViaStore(h, text);
  await answerUntilIdle(h);
  const result = await sending;
  await waitForIdle(h);
  return result;
}

async function waitForIdle(h: Harness): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const state = await h.service.handle({
      type: 'get-state',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
    });
    if (state.ok && 'running' in state && !state.running) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the turn never finished');
}

describe('item 4: branch copies only what is visible', () => {
  it('branch does NOT copy inactive swipe candidates, preserves markdown toggle and notes', async () => {
    // Build a chat with: a tool turn, a local_note, a swipe group (ACTIVE +
    // INACTIVE), and a row with markdown_toggle set.
    const h = harness({
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-a', name: 'echo', arguments: '{"text":"a"}' }] },
          { textChunks: ['after the tool'] },
        ],
      }),
      tools: [echoTool()],
    });
    await connect(h);

    // 1. A tool turn.
    await sendAndSettle(h, 'run a tool');

    // 2. A local_note (via /help).
    await sendAndSettle(h, '/help');

    // 3. A normal message so the last row is an assistant reply (the swipe
    //    guard requires the addressed row to BE the last row).
    await sendAndSettle(h, 'a normal question');

    // 4. A swipe group: ACTIVE + one INACTIVE candidate (decision 042).
    const assistantRows = storedRows(h.db, CHAT_ID).filter((row) => row.role === 'assistant');
    const swipeTarget = assistantRows.at(-1)!;
    const swipeResult = await h.store.swipeRegenerate(swipeTarget.id);
    expect(swipeResult.ok).toBe(true);

    // 5. Set a markdown toggle on one row.
    const toggleTarget = storedRows(h.db, CHAT_ID).at(-1)!;
    const toggleResult = await h.store.setMarkdownToggle(toggleTarget.id, true);
    expect(toggleResult.ok).toBe(true);

    // Verify the source chat has all the pieces.
    const sourceRows = storedRows(h.db, CHAT_ID);
    expect(sourceRows.some((row) => row.role === 'tool')).toBe(true);
    expect(sourceRows.some((row) => row.role === 'local_note')).toBe(true);
    expect(sourceRows.some((row) => row.isActive === 0)).toBe(true);
    expect(sourceRows.some((row) => row.markdownToggle === 1)).toBe(true);
    assertNoOrphans(h.db, CHAT_ID);

    // Branch from the LAST row (after all of the above).
    const branchTarget = sourceRows.at(-1)!;
    const branchResult = await h.store.branchFrom(branchTarget.id);
    expect(branchResult.ok).toBe(true);

    // Find the new chat.
    const newChatId = newChatIds(h.db).find((id) => id !== CHAT_ID);
    expect(newChatId).toBeDefined();

    // Read the NEW chat's rows.
    const newRows = storedRows(h.db, newChatId!);

    // ASSERTION 1: NO inactive swipe candidate row was copied.
    const inactiveInNew = newRows.filter((row) => row.isActive === 0);
    expect(inactiveInNew, 'no inactive swipe candidate may be copied').toHaveLength(0);

    // ASSERTION 2: The markdown toggle IS preserved on the copied row.
    const toggleInNew = newRows.find((row) => row.markdownToggle === 1);
    expect(toggleInNew, 'the markdown toggle must be preserved').toBeDefined();

    // ASSERTION 3: The local_note row IS copied and remains a local_note.
    const noteInNew = newRows.find((row) => row.role === 'local_note');
    expect(noteInNew, 'the local_note must be copied').toBeDefined();

    // ASSERTION 4: Tool calls and results are copied as whole groups.
    assertNoOrphans(h.db, newChatId!);

    // ASSERTION 5: The source chat is completely untouched.
    const sourceAfter = storedRows(h.db, CHAT_ID);
    expect(sourceAfter.length).toBe(sourceRows.length);
    for (let i = 0; i < sourceRows.length; i++) {
      expect(sourceAfter[i]?.id).toBe(sourceRows[i]?.id);
      expect(sourceAfter[i]?.seq).toBe(sourceRows[i]?.seq);
      expect(sourceAfter[i]?.role).toBe(sourceRows[i]?.role);
    }

    // ASSERTION 6: The new chat's rows are addressable by row id (fresh
    // UUIDv7 ids, correct seq order, unique (chat_id, seq)).
    const seqs = newRows.map((row) => row.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i)); // 0, 1, 2, ...
    const ids = newRows.map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length); // unique
    // Fresh ids: none of the source ids appear in the new chat.
    for (const id of ids) {
      expect(sourceRows.some((row) => row.id === id)).toBe(false);
    }
  });

  it('the copied note and toggle reach the UI on the NEW chat after a restart', async () => {
    // Build a chat with a note and a toggle, then branch.
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'hello');
    await sendAndSettle(h, '/help');
    await sendAndSettle(h, 'a normal question');

    // Set a toggle on the last row.
    const toggleTarget = storedRows(h.db, CHAT_ID).at(-1)!;
    const toggleResult = await h.store.setMarkdownToggle(toggleTarget.id, true);
    expect(toggleResult.ok).toBe(true);

    // Branch.
    const branchTarget = storedRows(h.db, CHAT_ID).at(-1)!;
    const branchResult = await h.store.branchFrom(branchTarget.id);
    expect(branchResult.ok).toBe(true);

    const newChatId = newChatIds(h.db).find((id) => id !== CHAT_ID);
    expect(newChatId).toBeDefined();

    // The new chat's rows have the note and the toggle.
    const newRows = storedRows(h.db, newChatId!);
    expect(newRows.some((row) => row.role === 'local_note')).toBe(true);
    expect(newRows.some((row) => row.markdownToggle === 1)).toBe(true);

    // RESTART: a fresh service over the SAME database file. The new chat's
    // get-state carries the note (with a rowId) and the toggle keyed by row id.
    const restarted = createAgentService({
      emit: () => {},
      createClient: () => createFakeModel({ textChunks: ['reply'] }),
      agentId: AGENT_ID,
      database: createNodeSqliteDatabase(h.dbPath),
    });
    await restarted.handle({
      type: 'set-connection',
      agentId: AGENT_ID,
      chatId: newChatId!,
      config: CONFIG,
    });
    const state = await restarted.handle({
      type: 'get-state',
      agentId: AGENT_ID,
      chatId: newChatId!,
    });
    expect(state.ok).toBe(true);
    if (!('history' in state)) throw new Error('expected a state result');
    const uiHistory = state.history as ChatMessage[];
    const notes = uiHistory.filter((message) => message.role === 'local_note');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.rowId).toBeDefined();
    // The toggle rides get-state keyed by row id.
    if ('markdownToggles' in state) {
      const toggles = state.markdownToggles ?? {};
      const toggledRowIds = newRows.filter((row) => row.markdownToggle === 1).map((row) => row.id);
      for (const rowId of toggledRowIds) {
        expect(toggles[rowId]).toBe(true);
      }
    }
  });
});
