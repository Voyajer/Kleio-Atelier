import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentService,
  createFakeModel,
  migrate,
  type AgentService,
  type Database,
  type FakeModel,
} from '@kleio/core';
import type { CommandResult, CoreEvent } from '@kleio/protocol';
import { afterEach, describe, expect, it } from 'vitest';

import {
  backupDatabase,
  checkpointForBackup,
  createNodeSqliteDatabase,
} from './node-sqlite-host.js';

/**
 * Stage 3b fix pass item 3: the REAL end-to-end proof for the per-message
 * markdown/raw toggle, against `node:sqlite` on TEMP FILES only (the stage
 * safety rule). Every assertion reads the STORED column back out of the
 * `messages` table after the operation — the spec's "the toggle survives a
 * restart and appears in the backup" — never an in-memory mirror.
 *
 * Decision 043 (fix pass item 1): the toggle is addressed by the message's
 * STORED row id (`messages.id`) and the state result's map is keyed by that
 * same id. Position addressing is gone, so every command here reads a row id
 * out of the table first — the way the UI does.
 *
 * The four scenarios the fix report demands, each with its own proof:
 *  1. set: the command writes the `markdown_toggle` column;
 *  2. restart: a fresh service on the SAME database reads the toggle back;
 *  3. backup: the backup database carries the column;
 *  4. get-state: the toggles ride the state result, keyed by ROW ID.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-md-toggle-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const base = { agentId: 'main', chatId: 'chat-1' };

const CONFIG = {
  provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
  model: 'fake-model',
};

/** A migrated temp database at a known path. */
function openDb(): { db: Database; dir: string; path: string } {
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
  return { db, dir, path };
}

interface Harness {
  service: AgentService;
  client: FakeModel;
  events: CoreEvent[];
  db: Database;
  dbPath: string;
}

function harness(options: { client?: FakeModel; db?: Database; dbPath?: string }): Harness {
  const { db, path } =
    options.db !== undefined
      ? { db: options.db, path: options.dbPath ?? join(tempDir(), 'kleio.db') }
      : openDb();
  const client = options.client ?? createFakeModel({ textChunks: ['first reply'] });
  const events: CoreEvent[] = [];
  const service = createAgentService({
    emit: (event) => events.push(event),
    createClient: () => client,
    agentId: 'main',
    database: db,
  });
  return { service, client, events, db, dbPath: path };
}

async function connect(harness: Harness): Promise<void> {
  await harness.service.handle({ ...base, type: 'set-connection', config: CONFIG });
}

/** Run one plain turn so the chat has stored rows (a user + an assistant). */
async function runOneTurn(harness: Harness): Promise<void> {
  await harness.service.handle({ ...base, type: 'send-message', text: 'hello' });
}

/** The `markdown_toggle` column of every stored row, read with SQL — the truth. */
function toggleColumn(db: Database, chatId = 'chat-1'): Array<number | null> {
  const rows = db
    .prepare(`SELECT markdown_toggle FROM messages WHERE chat_id = ? ORDER BY seq`)
    .all(chatId);
  return rows.map((row) =>
    typeof row['markdown_toggle'] === 'number' ? row['markdown_toggle'] : null,
  );
}

/**
 * Decision 043: the stored row ids, in transcript order, read with SQL. The UI
 * addresses a message by one of these, so a test must address by one too.
 */
function rowIds(db: Database, chatId = 'chat-1'): string[] {
  const rows = db.prepare(`SELECT id FROM messages WHERE chat_id = ? ORDER BY seq`).all(chatId);
  return rows.map((row) => {
    const id = row['id'];
    if (typeof id !== 'string') throw new Error('a stored row carries no id');
    return id;
  });
}

/** The assistant reply's row id — the row a markdown toggle is set on. */
function assistantRowId(db: Database): string {
  const rows = rowIds(db);
  const id = rows[1];
  if (id === undefined) throw new Error('expected a user row and an assistant row');
  return id;
}

function asState(result: CommandResult): {
  history: unknown[];
  markdownToggles?: Record<string, boolean>;
} {
  if (!result.ok || !('history' in result)) {
    throw new Error(`expected a state result, got ${JSON.stringify(result)}`);
  }
  return result as { history: unknown[]; markdownToggles?: Record<string, boolean> };
}

describe('markdown toggle (stage 3b fix pass item 3, decision 043)', () => {
  it('the command writes the markdown_toggle column for the ROW ID it names', async () => {
    const { service, db } = harness({});
    await connect({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });
    await runOneTurn({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });

    // Decision 043: address the assistant reply by its STORED row id.
    const setResult = await service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: assistantRowId(db),
      showRaw: true,
    });
    expect(setResult.ok).toBe(true);

    // The column now carries 1 for the assistant row, and NOTHING else.
    expect(toggleColumn(db)).toEqual([null, 1]);
  });

  it('an UNKNOWN row id is an error and writes nothing', async () => {
    const { service, db } = harness({});
    await connect({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });
    await runOneTurn({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });

    const result = await service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: '00000000-0000-7000-8000-000000000099',
      showRaw: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('bad-request');
    // Byte-identical: an unknown id never reaches a neighbour's column.
    expect(toggleColumn(db)).toEqual([null, null]);
  });

  it('an id from ANOTHER chat is unknown here: the column is untouched', async () => {
    const { service, db } = harness({});
    await connect({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });
    await runOneTurn({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });
    // A second chat gets its own rows and its own toggle.
    await service.handle({ ...base, chatId: 'chat-2', type: 'send-message', text: 'hello too' });
    const otherChatRow = rowIds(db, 'chat-2')[1] as string;
    await service.handle({
      ...base,
      chatId: 'chat-2',
      type: 'set-markdown-toggle',
      messageId: otherChatRow,
      showRaw: true,
    });

    // The same id under chat-1 is NOT chat-1's row: refused, nothing written.
    const result = await service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: otherChatRow,
      showRaw: true,
    });
    expect(result.ok).toBe(false);
    expect(toggleColumn(db, 'chat-1')).toEqual([null, null]);
    expect(toggleColumn(db, 'chat-2')).toEqual([null, 1]);
  });

  it('a restart on the SAME database reads the toggle back, keyed by ROW ID', async () => {
    const { db, path } = openDb();
    const first = harness({ db, dbPath: path });
    await connect(first);
    await runOneTurn(first);
    const assistant = assistantRowId(db);
    await first.service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: assistant,
      showRaw: true,
    });

    // A FRESH service on the SAME database (the "restart").
    const second = harness({ db, dbPath: path });
    await connect(second);
    const state = asState(await second.service.handle({ ...base, type: 'get-state' }));
    // Decision 043: the key is the stored row id, NOT a position.
    expect(state.markdownToggles).toEqual({ [assistant]: true });
  });

  it('the backup database carries the toggle column', async () => {
    const { db, dir, path } = openDb();
    const service = harness({ db, dbPath: path });
    await connect(service);
    await runOneTurn(service);
    await service.service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: assistantRowId(db),
      showRaw: true,
    });

    // Make a backup (with a checkpoint so the copy is complete) and read the
    // column from the BACKUP file.
    const backupPath = join(dir, 'backup.db');
    checkpointForBackup(db);
    backupDatabase(path, backupPath);
    const backupDb = createNodeSqliteDatabase(backupPath);
    expect(toggleColumn(backupDb)).toEqual([null, 1]);
  });

  it('the toggles ride the get-state result, keyed by ROW ID', async () => {
    const { service, db } = harness({});
    await connect({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });
    await runOneTurn({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });
    const assistant = assistantRowId(db);
    await service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: assistant,
      showRaw: false,
    });

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    // The assistant row's stored id is the key; the positional key is gone.
    expect(state.markdownToggles).toEqual({ [assistant]: false });
    expect(Object.keys(state.markdownToggles ?? {})).toEqual([assistant]);
  });

  it('the hydrated history carries the same row id the toggle is keyed by', async () => {
    const { service, db } = harness({});
    await connect({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });
    await runOneTurn({
      service,
      client: createFakeModel({ textChunks: ['first reply'] }),
      events: [],
      db,
      dbPath: '',
    });
    const assistant = assistantRowId(db);
    await service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: assistant,
      showRaw: true,
    });

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    // The UI's whole lookup is `toggles[message.rowId]`, so the history's ids
    // and the toggles' keys must be the SAME ids. This is the end-to-end proof.
    const historyIds = (state.history as Array<{ rowId?: string }>)
      .map((message) => message.rowId)
      .filter((id): id is string => id !== undefined);
    expect(historyIds).toEqual(rowIds(db));
    expect(Object.keys(state.markdownToggles ?? {})).toContain(assistant);
    expect(historyIds).toContain(assistant);
  });

  it('a refused toggle (no database) surfaces the honest error', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ textChunks: ['x'] }),
      agentId: 'main',
      // NO database option.
    });
    const result = await service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: '01940000-0000-7000-8000-000000000001',
      showRaw: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('bad-request');
    }
  });
});
