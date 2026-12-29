import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentService,
  createFakeModel,
  defineTool,
  migrate,
  type AgentService,
  type FakeModel,
  type ModelClient,
  type ToolDefinition,
} from '@kleio/core';
import type { ConnectionConfig, CoreEvent } from '@kleio/protocol';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * Stage 3e item 7, the REAL end-to-end proof over `node:sqlite` and temp
 * files: a temporary chat runs a full conversation (including a tool call
 * and an away approval), and the database file shows NO rows for it;
 * `keep-chat` promotes it and the rows appear; a fresh service over the
 * same file finds nothing that was not stored. The stage safety rule holds:
 * temp folders and fake models only, never the user's real database.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-temp-chats-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const base = { agentId: 'main', chatId: 'chat-1' };

const CONFIG: ConnectionConfig = {
  provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
  model: 'fake-model',
};

/** A migrated temp database, ready for a service. */
function openDb(): { db: ReturnType<typeof createNodeSqliteDatabase>; dir: string } {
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
  return { db, dir };
}

interface Harness {
  service: AgentService;
  client: FakeModel | ModelClient;
  events: CoreEvent[];
  db: ReturnType<typeof createNodeSqliteDatabase>;
  dir: string;
}

function harness(options: {
  client?: FakeModel | ModelClient;
  tools?: Parameters<typeof createAgentService>[0]['tools'];
  db?: ReturnType<typeof createNodeSqliteDatabase>;
  dir?: string;
  onAttachmentsRemoved?: (chatId: string) => void;
}): Harness {
  const opened = options.db === undefined ? openDb() : { db: options.db, dir: options.dir ?? '' };
  const client = options.client ?? createFakeModel({ textChunks: ['Hello there.'] });
  const events: CoreEvent[] = [];
  const service = createAgentService({
    emit: (event) => events.push(event),
    createClient: () => client,
    agentId: 'main',
    database: opened.db,
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
    ...(options.onAttachmentsRemoved !== undefined
      ? { onAttachmentsRemoved: options.onAttachmentsRemoved }
      : {}),
  });
  return { service, client, events, db: opened.db, dir: opened.dir };
}

async function connect(harness: Harness): Promise<void> {
  await harness.service.handle({
    ...base,
    type: 'set-connection',
    config: CONFIG,
  });
}
/** Count rows in a table for a chat — the stored truth. The chats table
 * keys on `id`; messages and approvals key on `chat_id`. */
function rowCount(db: Harness['db'], table: string, chatId: string): number {
  const column = table === 'chats' ? 'id' : 'chat_id';
  const rows = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).all(chatId);
  return Number(rows[0]?.['n'] ?? 0);
}

function fakeRequests(h: Harness): Array<{ messages: unknown[] }> {
  const client = h.client as FakeModel;
  if (client.requests === undefined) {
    throw new Error('expected a fake model client to read requests from');
  }
  return client.requests as unknown as Array<{ messages: unknown[] }>;
}

/** A tool that asks for approval (the default trust), like every tool. */
function queueTool(): ToolDefinition {
  return defineTool({
    name: 'queue-tool',
    description: 'A tool that asks for approval',
    input: z.object({ text: z.string().min(1) }),
    async run(input) {
      return input.text;
    },
  });
}

describe('temporary chats (stage 3e item 7, real database)', () => {
  it('a temporary chat runs a full conversation with a tool call and an away approval; the db shows NO rows', async () => {
    const { db, dir } = openDb();
    const removed: string[] = [];
    const h = harness({
      db,
      dir,
      tools: [queueTool()],
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-1', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
      onAttachmentsRemoved: (chatId) => {
        removed.push(chatId);
      },
    });
    await connect(h);
    // Create the temporary chat through the command.
    const created = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-1',
      type: 'create-chat',
      newChatId: 'temp-1',
      temporary: true,
    });
    expect(created.ok).toBe(true);
    expect(created.ok && 'temporary' in created && created.temporary).toBe(true);
    // Set it away through the slash command, then send a plain message.
    const awayResult = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-1',
      type: 'send-message',
      text: '/away',
    });
    expect(awayResult.ok).toBe(true);
    const sendResult = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-1',
      type: 'send-message',
      text: 'do the thing',
    });
    expect(sendResult.ok).toBe(true);
    // The tool call was queued (the away path), not asked.
    expect(h.events.filter((event) => event.type === 'approval-queued')).toHaveLength(1);
    // The conversation ran: the model was called at least twice.
    expect(fakeRequests(h).length).toBeGreaterThan(1);
    // THE PROOF: the database file shows no rows for the temp chat.
    expect(rowCount(db, 'messages', 'temp-1')).toBe(0);
    expect(rowCount(db, 'approvals', 'temp-1')).toBe(0);
    expect(rowCount(db, 'chats', 'temp-1')).toBe(0);
    // The chat is not in the list (it was never stored).
    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listed.ok && 'chats' in listed && listed.chats.some((c) => c.id === 'temp-1')).toBe(
      false,
    );
    db.close();
  });

  it('a temporary chat keeps its state in memory (set-chat-state, get-chat-state)', async () => {
    const h = harness({});
    await connect(h);
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-2',
      type: 'create-chat',
      newChatId: 'temp-2',
      temporary: true,
    });
    const setResult = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-2',
      type: 'set-chat-state',
      state: { attendance: 'present', readOnly: true, careful: false, memoryOff: false },
    });
    expect(setResult.ok).toBe(true);
    expect(setResult.ok && 'chatState' in setResult && setResult.chatState.readOnly).toBe(true);
    // memoryOff is forced on for a temporary chat.
    expect(setResult.ok && 'chatState' in setResult && setResult.chatState.memoryOff).toBe(true);
    const getResult = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-2',
      type: 'get-chat-state',
    });
    expect(getResult.ok && 'chatState' in getResult && getResult.chatState.readOnly).toBe(true);
    // No row was created for the state (the chat stays row-free).
    expect(rowCount(h.db, 'chats', 'temp-2')).toBe(0);
    h.db.close();
  });

  it('the away queue of a temporary chat is in memory only (no approvals rows)', async () => {
    const h = harness({
      tools: [queueTool()],
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-1', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
    });
    await connect(h);
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-3',
      type: 'create-chat',
      newChatId: 'temp-3',
      temporary: true,
    });
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-3',
      type: 'send-message',
      text: '/away',
    });
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-3',
      type: 'send-message',
      text: 'do the thing',
    });
    // The queue lists the entry (in memory).
    const listed = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-3',
      type: 'list-queued-approvals',
    });
    expect(listed.ok && 'queued' in listed && listed.queued).toHaveLength(1);
    // THE PROOF: no approvals rows for the temp chat.
    expect(rowCount(h.db, 'approvals', 'temp-3')).toBe(0);
    // Dismiss works from the in-memory queue.
    const requestId = listed.ok && 'queued' in listed ? listed.queued[0]?.requestId : '';
    const dismissed = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-3',
      type: 'dismiss-queued-approval',
      requestId: requestId ?? '',
    });
    expect(dismissed.ok).toBe(true);
    const after = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-3',
      type: 'list-queued-approvals',
    });
    expect(after.ok && 'queued' in after && after.queued).toHaveLength(0);
    h.db.close();
  });

  it('keep-chat promotes a temporary chat: the rows appear and the chat is stored', async () => {
    const h = harness({
      client: createFakeModel({ textChunks: ['Hello there.'] }),
    });
    await connect(h);
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-4',
      type: 'create-chat',
      newChatId: 'temp-4',
      temporary: true,
    });
    // Open the chat so its history exists (a turn would store messages; we
    // send a plain message first so there is something to promote).
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-4',
      type: 'send-message',
      text: 'hello',
    });
    // Before promotion: no rows.
    expect(rowCount(h.db, 'messages', 'temp-4')).toBe(0);
    expect(rowCount(h.db, 'chats', 'temp-4')).toBe(0);
    // Promote.
    const kept = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-4',
      type: 'keep-chat',
    });
    expect(kept.ok).toBe(true);
    expect(kept.ok && 'chatId' in kept && kept.chatId).toBe('temp-4');
    // THE PROOF: the rows are there now.
    expect(rowCount(h.db, 'chats', 'temp-4')).toBe(1);
    expect(rowCount(h.db, 'messages', 'temp-4')).toBeGreaterThan(0);
    // The chat is in the list now.
    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listed.ok && 'chats' in listed && listed.chats.some((c) => c.id === 'temp-4')).toBe(
      true,
    );
    h.db.close();
  });

  it('stage 3e fix pass item 4: keep-chat carries the queued approvals into the database', async () => {
    const { db } = openDb();
    const h = harness({
      db,
      tools: [queueTool()],
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-1', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
    });
    await connect(h);
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-queue',
      type: 'create-chat',
      newChatId: 'temp-queue',
      temporary: true,
    });
    // Away, then a message: the tool call queues in memory (no rows).
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-queue',
      type: 'send-message',
      text: '/away',
    });
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-queue',
      type: 'send-message',
      text: 'do the thing',
    });
    expect(rowCount(db, 'approvals', 'temp-queue')).toBe(0);
    const before = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-queue',
      type: 'list-queued-approvals',
    });
    expect(before.ok && 'queued' in before && before.queued).toHaveLength(1);
    // Promote: the queue travels with the chat.
    const kept = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-queue',
      type: 'keep-chat',
    });
    expect(kept.ok).toBe(true);
    // THE PROOF: the queued entry is now a stored row, with the exact action.
    expect(rowCount(db, 'approvals', 'temp-queue')).toBe(1);
    const row = db
      .prepare(
        `SELECT tool, summary, exact_action, status FROM approvals WHERE chat_id = ? AND status = 'queued'`,
      )
      .all('temp-queue') as Array<Record<string, unknown>>;
    expect(row).toHaveLength(1);
    expect(String(row[0]?.['tool'])).toBe('queue-tool');
    expect(String(row[0]?.['exact_action'])).toContain('run it');
    // And the promoted chat still lists it through the command.
    const after = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-queue',
      type: 'list-queued-approvals',
    });
    expect(after.ok && 'queued' in after && after.queued).toHaveLength(1);
    // The queue SURVIVES a restart: a fresh service over the file reads it.
    const restarted = createAgentService({
      emit: () => undefined,
      createClient: () => createFakeModel({ textChunks: ['x'] }),
      agentId: 'main',
      database: db,
    });
    const again = await restarted.handle({
      agentId: 'main',
      chatId: 'temp-queue',
      type: 'list-queued-approvals',
    });
    expect(again.ok && 'queued' in again && again.queued).toHaveLength(1);
    db.close();
  });

  it('keep-chat refuses a chat that is not temporary', async () => {
    const h = harness({});
    await connect(h);
    const kept = await h.service.handle({
      agentId: 'main',
      chatId: 'chat-1',
      type: 'keep-chat',
    });
    expect(kept.ok).toBe(false);
    h.db.close();
  });

  it('closing a temporary chat wipes its attachments and leaves no trace', async () => {
    const attachmentsDir = join(tempDir(), 'attachments');
    mkdirSync(attachmentsDir, { recursive: true });
    const removed: string[] = [];
    const h = harness({
      onAttachmentsRemoved: (chatId) => {
        removed.push(chatId);
        rmSync(join(attachmentsDir, chatId), { recursive: true, force: true });
      },
    });
    await connect(h);
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-5',
      type: 'create-chat',
      newChatId: 'temp-5',
      temporary: true,
    });
    // Simulate an attachment file for the chat.
    const chatDir = join(attachmentsDir, 'temp-5');
    mkdirSync(chatDir, { recursive: true });
    const file = join(chatDir, 'note.txt');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(file, 'secret');
    expect(existsSync(file)).toBe(true);
    // Close the chat.
    const deleted = await h.service.handle({
      agentId: 'main',
      chatId: 'temp-5',
      type: 'delete-chat',
    });
    expect(deleted.ok).toBe(true);
    expect(removed).toContain('temp-5');
    expect(existsSync(chatDir)).toBe(false);
    // No rows, no trace.
    expect(rowCount(h.db, 'chats', 'temp-5')).toBe(0);
    h.db.close();
  });

  it('a fresh service over the same file finds NOTHING of an unclosed temporary chat (kill the app)', async () => {
    const { db, dir } = openDb();
    const h = harness({
      db,
      dir,
      tools: [queueTool()],
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-1', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
    });
    await connect(h);
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-6',
      type: 'create-chat',
      newChatId: 'temp-6',
      temporary: true,
    });
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-6',
      type: 'send-message',
      text: '/away',
    });
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-6',
      type: 'send-message',
      text: 'do the thing',
    });
    // The first service is "killed": drop its handle, keep the file.
    h.db.close();
    // A fresh service over the SAME file.
    const db2 = createNodeSqliteDatabase(join(dir, 'kleio.db'));
    const h2 = harness({ db: db2, dir });
    await connect(h2);
    // The temp chat is gone: no rows, not in the list, no queue.
    expect(rowCount(db2, 'messages', 'temp-6')).toBe(0);
    expect(rowCount(db2, 'approvals', 'temp-6')).toBe(0);
    expect(rowCount(db2, 'chats', 'temp-6')).toBe(0);
    const listed = await h2.service.handle({ ...base, type: 'list-chats' });
    expect(listed.ok && 'chats' in listed && listed.chats.some((c) => c.id === 'temp-6')).toBe(
      false,
    );
    const queued = await h2.service.handle({
      agentId: 'main',
      chatId: 'temp-6',
      type: 'list-queued-approvals',
    });
    expect(queued.ok && 'queued' in queued && queued.queued).toHaveLength(0);
    db2.close();
  });

  it('a promoted chat survives a restart: the second service reads the stored rows', async () => {
    const { db, dir } = openDb();
    const h = harness({
      db,
      dir,
      client: createFakeModel({ textChunks: ['Hello there.'] }),
    });
    await connect(h);
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-7',
      type: 'create-chat',
      newChatId: 'temp-7',
      temporary: true,
    });
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-7',
      type: 'send-message',
      text: 'hello',
    });
    await h.service.handle({
      agentId: 'main',
      chatId: 'temp-7',
      type: 'keep-chat',
    });
    // "Restart": a second service over the same file.
    const h2 = harness({ db, dir });
    await connect(h2);
    const listed = await h2.service.handle({ ...base, type: 'list-chats' });
    expect(listed.ok && 'chats' in listed && listed.chats.some((c) => c.id === 'temp-7')).toBe(
      true,
    );
    const opened = await h2.service.handle({
      agentId: 'main',
      chatId: 'temp-7',
      type: 'open-chat',
    });
    expect(opened.ok && 'history' in opened && opened.history.length).toBeGreaterThan(0);
    db.close();
  });
});
