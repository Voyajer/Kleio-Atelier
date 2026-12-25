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
 * The four scenarios the fix report demands, each with its own proof:
 *  1. set: the command writes the `markdown_toggle` column;
 *  2. restart: a fresh service on the SAME database reads the toggle back;
 *  3. backup: the backup database carries the column;
 *  4. get-state: the toggles ride the state result, keyed by position.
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

function asState(result: CommandResult): {
  history: unknown[];
  markdownToggles?: Record<string, boolean>;
} {
  if (!result.ok || !('history' in result)) {
    throw new Error(`expected a state result, got ${JSON.stringify(result)}`);
  }
  return result as { history: unknown[]; markdownToggles?: Record<string, boolean> };
}

describe('markdown toggle (stage 3b fix pass item 3)', () => {
  it('the command writes the markdown_toggle column (the stored truth)', async () => {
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

    // Position 2 is the assistant reply. Set its toggle to raw.
    const setResult = await service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: '2',
      showRaw: true,
    });
    expect(setResult.ok).toBe(true);

    // The column now carries 1 for the assistant row (position 2).
    expect(toggleColumn(db)).toEqual([null, 1]);
  });

  it('a restart on the SAME database reads the toggle back', async () => {
    const { db, path } = openDb();
    const first = harness({ db, dbPath: path });
    await connect(first);
    await runOneTurn(first);
    await first.service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: '2',
      showRaw: true,
    });

    // A FRESH service on the SAME database (the "restart").
    const second = harness({ db, dbPath: path });
    await connect(second);
    const state = asState(await second.service.handle({ ...base, type: 'get-state' }));
    expect(state.markdownToggles).toEqual({ 2: true });
  });

  it('the backup database carries the toggle column', async () => {
    const { db, dir, path } = openDb();
    const service = harness({ db, dbPath: path });
    await connect(service);
    await runOneTurn(service);
    await service.service.handle({
      ...base,
      type: 'set-markdown-toggle',
      messageId: '2',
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

  it('the toggles ride the get-state result, keyed by position', async () => {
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
    await service.handle({ ...base, type: 'set-markdown-toggle', messageId: '2', showRaw: false });

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    // Position 2 (the assistant) has showRaw=false → markdownToggles['2'] === false.
    expect(state.markdownToggles).toEqual({ 2: false });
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
      messageId: '1',
      showRaw: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('bad-request');
    }
  });
});
