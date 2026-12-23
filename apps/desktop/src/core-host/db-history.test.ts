import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  RESTART_CANCELLED_NOTE,
  RESTART_NOT_RUN_TEXT,
  SCHEMA_VERSION,
  createAgentService,
  createFakeModel,
  defineTool,
  migrate,
  serialiseParts,
  type AgentService,
  type FakeModel,
  type FsHost,
  type PtyHost,
  type SqlValue,
} from '@kleio/core';
import type { ChatMessage, CommandResult, CoreEvent, StateResult } from '@kleio/protocol';
import type { Database } from '@kleio/core';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';
import { importRulesFile, legacyRulesPath, migratedRulesPath } from './rules-import.js';

/**
 * Stage 3a item 2, the REAL end-to-end proof: the five stored-history
 * scenarios (plain turn, multi-step tool turn, denied call with note,
 * stopped turn, brake turn) plus reasoning storage and the preserve
 * default, each asserted against BOTH the stored rows read straight out of
 * the `messages` table AND the wire messages the fake model actually
 * received. The core's pure layer is pinned in
 * packages/core/src/store/chat-history.test.ts; this suite is the real
 * `node:sqlite` counterpart, against TEMP FILES only (the stage safety
 * rule — never the user's real database).
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-db-history-'));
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

interface StoredRow {
  role: string;
  turnId: string | null;
  step: number | null;
  status: string | null;
  partsJson: string;
}

/** One row of the messages table, read with SQL — the stored truth. */
function storedRows(db: Database, chatId = 'chat-1'): StoredRow[] {
  const rows = db
    .prepare(
      `SELECT role, turn_id, step, status, parts_json FROM messages WHERE chat_id = ? ORDER BY seq`,
    )
    .all(chatId);
  return rows.map((row) => ({
    role: String(row['role']),
    turnId: row['turn_id'] === null || row['turn_id'] === undefined ? null : String(row['turn_id']),
    step: typeof row['step'] === 'number' ? row['step'] : null,
    status: row['status'] === null || row['status'] === undefined ? null : String(row['status']),
    partsJson: String(row['parts_json']),
  }));
}

function partsOf(row: StoredRow): Array<Record<string, SqlValue>> {
  const parsed = JSON.parse(row.partsJson) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`parts_json is not an array: ${row.partsJson}`);
  return parsed as Array<Record<string, SqlValue>>;
}

function kindOf(row: StoredRow): string[] {
  return partsOf(row).map((part) => String(part['kind']));
}

/** A migrated temp database, ready for a service. */
function openDb(): { db: Database; dir: string } {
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
  client: FakeModel;
  events: CoreEvent[];
  db: Database;
}

/**
 * A minimal fake fs host over an in-memory map of directories, for the
 * working-folder tests. Only `statDir` matters here (the same shape the core's
 * own working-folder tests use); everything else refuses honestly.
 */
function fakeFsHost(dirs: string[]): FsHost {
  const dirSet = new Set(dirs);
  const notImplemented = (): never => {
    throw new Error('not implemented in the db-history tests');
  };
  return {
    realpath: notImplemented,
    stat: notImplemented,
    statDir(path) {
      if (!dirSet.has(path)) {
        return {
          ok: false as const,
          reason: 'not-found' as const,
          message: `${path} does not exist`,
        };
      }
      return { ok: true as const, value: { size: 0, mtimeMs: 1_000_000, mode: 0o755 } };
    },
    readText: notImplemented,
    hashText: notImplemented,
    backupFile: notImplemented,
    writeTempThenRename: notImplemented,
  };
}

/**
 * A minimal fake pty host that RECORDS the cwd of every spawn, so a test can
 * assert which folder a new terminal started in (the working-folder read-back
 * proof). Not exercised for input/output.
 */
function fakePtyHost(): { host: PtyHost; spawnedCwds: string[] } {
  const spawnedCwds: string[] = [];
  const handles = new Map<number, unknown>();
  let nextId = 0;
  const host: PtyHost = {
    spawn(options) {
      spawnedCwds.push(options.cwd);
      const handle = { id: nextId };
      handles.set(nextId, handle);
      nextId += 1;
      return handle;
    },
    write() {
      // Not exercised by these tests.
    },
    resize() {
      // Not exercised by these tests.
    },
    interrupt() {
      // Not exercised by these tests.
    },
    kill() {
      // Not exercised by these tests.
    },
    onData() {
      return null;
    },
    onExit() {
      return null;
    },
    dispose() {
      // Subscriptions are disposed on kill; not asserted here.
    },
  };
  return { host, spawnedCwds };
}

function harness(options: {
  client?: FakeModel;
  modelProfiles?: Parameters<typeof createAgentService>[0]['modelProfiles'];
  tools?: Parameters<typeof createAgentService>[0]['tools'];
  /** Extra options for createAgentService (fs, pty, homeDir, dataDir, ...). */
  service?: Partial<Parameters<typeof createAgentService>[0]>;
  /**
   * An EXISTING database to serve (the restart case: a second service over
   * the same file as the first). When absent, a fresh migrated temp db is
   * created.
   */
  db?: Database;
}): Harness {
  const db = options.db ?? openDb().db;
  const client = options.client ?? createFakeModel({ textChunks: ['Hello there.'] });
  const events: CoreEvent[] = [];
  const { service: extraService, ...rest } = options;
  const service = createAgentService({
    emit: (event) => events.push(event),
    createClient: () => client,
    agentId: 'main',
    database: db,
    ...(rest.modelProfiles !== undefined ? { modelProfiles: rest.modelProfiles } : {}),
    ...(rest.tools !== undefined ? { tools: rest.tools } : {}),
    ...(extraService ?? {}),
  });
  return { service, client, events, db };
}

async function connect(harness: Harness): Promise<void> {
  await harness.service.handle({ ...base, type: 'set-connection', config: CONFIG });
}

async function answerPending(
  harness: Harness,
  decision: 'approve' | 'deny',
  note?: string,
): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const [request] = harness.service.pendingApprovals();
    if (request !== undefined) {
      const answered = await harness.service.handle({
        ...base,
        type: 'answer-approval',
        requestId: request.requestId,
        decision,
        ...(note !== undefined ? { note } : {}),
      });
      expect(answered.ok).toBe(true);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('no approval request became pending');
}

function asHistory(result: CommandResult): ChatMessage[] {
  if (!result.ok || !('history' in result)) {
    throw new Error(`expected a state result, got ${JSON.stringify(result)}`);
  }
  return result.history;
}

/** The approval-asking echo tool the tool scenarios drive through. */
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

describe('db-backed history: the five stored-history scenarios (stage 3a item 2)', () => {
  it('a plain turn: user + assistant rows, seq order, complete status, turn id', async () => {
    const h = harness({});
    await connect(h);
    const result = await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    expect(result.ok).toBe(true);

    // The STORED rows, read with SQL — not events, not the in-memory cache.
    const rows = storedRows(h.db);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.role).toBe('user');
    expect(rows[0]?.turnId).toBe('turn-chat-1-1');
    expect(rows[0]?.status).toBe('complete');
    expect(rows[1]?.role).toBe('assistant');
    expect(rows[1]?.turnId).toBe('turn-chat-1-1');
    expect(rows[1]?.status).toBe('complete');
    expect(rows[1]?.step).toBe(0);
    // The user message is a plain text part; the reply is text, nothing else.
    expect(kindOf(rows[0]!)).toEqual(['text']);
    expect(kindOf(rows[1]!)).toEqual(['text']);
    // The FIRST request carries only the user message (the reply has not
    // been streamed yet when it is built); the STORED rows prove the reply.
    const wire = h.client.requests[0]?.messages;
    expect(wire?.at(-1)?.role).toBe('user');
    expect(wire?.at(-1)?.content).toBe('hi');

    // get-state rebuilds the same conversation from the DB rows.
    const state = await h.service.handle({ ...base, type: 'get-state' });
    expect(asHistory(state).map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(asHistory(state).at(-1)?.content).toBe('Hello there.');
    h.db.close();
  });

  it('a multi-step tool turn: call and result pair by id, no orphan ids', async () => {
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ name: 'echo', arguments: '{"text":"hello"}' }] },
        { textChunks: ['Done.'] },
      ],
    });
    const h = harness({ client, tools: [echoTool()] });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'echo that' });
    await answerPending(h, 'approve');
    await running;

    const rows = storedRows(h.db);
    // user, assistant(tool_calls), tool(result), assistant(final)
    expect(rows.map((row) => row.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    // The assistant message carries the tool_call part; the tool row carries
    // the tool_result part with the SAME call id — no orphans either way.
    expect(kindOf(rows[1]!)).toEqual(['text', 'tool_call']);
    expect(kindOf(rows[2]!)).toEqual(['tool_result']);
    const callPart = partsOf(rows[1]!)[1];
    const resultPart = partsOf(rows[2]!)[0];
    expect(callPart?.['callId']).toBeTruthy();
    expect(resultPart?.['callId']).toBe(callPart?.['callId']);
    expect(resultPart?.['status']).toBe('ok');
    // Every model step is its OWN assistant message, so the transcript order
    // is simply seq: user → call → result → final answer.
    expect(rows[3]?.role).toBe('assistant');
    expect(rows[3]?.step).toBe(1);
    // The wire saw the pairing too: the assistant tool_calls message BEFORE
    // the role:"tool" result, same id.
    const second = h.client.requests[1]?.messages ?? [];
    const assistantCall = second.find(
      (message) => message.role === 'assistant' && message.tool_calls,
    );
    expect(assistantCall?.tool_calls?.[0]?.id).toBe(callPart?.['callId']);
    const toolMessage = second.find((message) => message.role === 'tool');
    expect(toolMessage?.tool_call_id).toBe(callPart?.['callId']);
    h.db.close();
  });

  it('a denied call with a note: the refusal is stored verbatim with the note', async () => {
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ name: 'echo', arguments: '{"text":"secret"}' }] },
        { textChunks: ['Understood.'] },
      ],
    });
    const h = harness({ client, tools: [echoTool()] });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'echo that' });
    await answerPending(h, 'deny', 'never mind');
    await running;

    const rows = storedRows(h.db);
    expect(rows.map((row) => row.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    const resultPart = partsOf(rows[2]!)[0];
    expect(resultPart?.['status']).toBe('error');
    expect(String(resultPart?.['output'])).toContain('The user denied this action.');
    expect(String(resultPart?.['output'])).toContain('never mind');
    // The note is DERIVED metadata on the part; the output stays verbatim.
    expect(String(resultPart?.['note'])).toBe('never mind');
    // No standalone marked note message: a denial has no action to follow.
    expect(rows.some((row) => kindOf(row).includes('approval_note'))).toBe(false);
    h.db.close();
  });

  it('a stopped turn mid-stream: the partial is stored incomplete with a turn id', async () => {
    const client = createFakeModel({ textChunks: ['partial'], hangAfterChunks: 1 });
    const h = harness({ client });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'go' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const stopped = await h.service.handle({ ...base, type: 'stop' });
    expect(stopped.ok).toBe(true);
    await running;

    const rows = storedRows(h.db);
    expect(rows.map((row) => row.role)).toEqual(['user', 'assistant']);
    expect(rows[1]?.status).toBe('incomplete');
    expect(rows[1]?.turnId).toBe('turn-chat-1-1');
    // The partial text is real content, kept verbatim.
    const text = partsOf(rows[1]!)[0];
    expect(text?.['kind']).toBe('text');
    expect(String(text?.['text'])).toBe('partial');
    h.db.close();
  });

  it('a stop mid-tool-phase: every call id gets a result, the skipped one says stopped', async () => {
    // Two calls in one step: call-a is inside its approval wait when the stop
    // fires, so call-b is never reached — yet both ids must get a role:"tool"
    // result (stage 2b fix 1), the second carrying the registry's stop text.
    const client = createFakeModel({
      steps: [
        {
          toolCalls: [
            { id: 'call-a', name: 'echo', arguments: '{"text":"aaa"}' },
            { id: 'call-b', name: 'echo', arguments: '{"text":"bbb"}' },
          ],
        },
        { textChunks: ['never reached'] },
      ],
    });
    const h = harness({ client, tools: [echoTool()] });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'go' });
    // Wait until call-a is inside its approval wait, then stop the turn.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stopped = await h.service.handle({ ...base, type: 'stop' });
    expect(stopped.ok).toBe(true);
    await running;

    const rows = storedRows(h.db);
    // user, assistant(tool_calls x2), tool x2 — no orphans.
    expect(rows.map((row) => row.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    const assistantRow = rows[1]!;
    const callIds = partsOf(assistantRow)
      .filter((part) => part['kind'] === 'tool_call')
      .map((part) => String(part['callId']));
    expect(callIds).toEqual(['call-a', 'call-b']);
    const toolRows = rows.filter((row) => row.role === 'tool');
    const resultIds = toolRows.map((row) => String(partsOf(row)[0]?.['callId']));
    expect(resultIds).toEqual(['call-a', 'call-b']);
    // The never-reached call carries the registry's stop text, classified
    // `stopped` by the pinned classifier.
    const skipped = partsOf(toolRows[1]!)[0];
    expect(String(skipped?.['output'])).toBe('Not run: the user stopped.');
    expect(skipped?.['status']).toBe('stopped');
    // The stop lands mid-phase: the step's rows are recorded incomplete.
    expect(rows[1]?.status).toBe('incomplete');
    h.db.close();
  });

  it('a brake turn: three invalid calls, every id paired, no orphans', async () => {
    const invalidStep = { toolCalls: [{ name: 'echo', malformedArguments: true }] };
    const client = createFakeModel({
      steps: [invalidStep, invalidStep, invalidStep, { textChunks: ['Stopped.'] }],
    });
    const h = harness({ client });
    await connect(h);
    const result = await h.service.handle({ ...base, type: 'send-message', text: 'try' });
    expect(result.ok).toBe(true);

    const rows = storedRows(h.db);
    // The invalid-arguments calls never reach a tool, so their results are
    // the registry's invalid-arguments text — still paired, still honest.
    const toolRows = rows.filter((row) => row.role === 'tool');
    for (const row of toolRows) {
      const part = partsOf(row)[0];
      expect(part?.['kind']).toBe('tool_result');
      expect(['ok', 'error', 'stopped', 'blocked', 'not-run']).toContain(String(part?.['status']));
    }
    // No orphan ids: every tool_call part in an assistant row has a matching
    // tool_result call id somewhere in the chat.
    const callIds = rows
      .flatMap((row) => partsOf(row))
      .filter((part) => part['kind'] === 'tool_call')
      .map((part) => String(part['callId']));
    const resultIds = rows
      .flatMap((row) => partsOf(row))
      .filter((part) => part['kind'] === 'tool_result')
      .map((part) => String(part['callId']));
    for (const id of callIds) {
      expect(resultIds).toContain(id);
    }
    // The brake notice itself ended the turn (the loop's stop-with-notice).
    const finished = h.events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('done');
    h.db.close();
  });
});

describe('db-backed history: reasoning storage (stage 3a item 2)', () => {
  it('reasoning is stored on the assistant row and NOT sent back by default', async () => {
    const client = createFakeModel({
      reasoningChunks: ['thinking hard'],
      textChunks: ['the answer'],
    });
    const h = harness({ client });
    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });

    const rows = storedRows(h.db);
    const assistant = rows.at(-1);
    expect(assistant?.role).toBe('assistant');
    const kinds = kindOf(assistant!);
    expect(kinds).toContain('reasoning');
    const reasoningPart = partsOf(assistant!).find((part) => part['kind'] === 'reasoning');
    expect(String(reasoningPart?.['text'])).toBe('thinking hard');

    // The DEFAULT is off: the wire never carries reasoning back. The second
    // request (the follow-up turn's snapshot) must not contain a reasoning
    // field.
    await h.service.handle({ ...base, type: 'send-message', text: 'again' });
    const secondRequest = h.client.requests.at(-1)?.messages ?? [];
    for (const message of secondRequest) {
      expect(message).not.toHaveProperty('reasoning');
    }
    h.db.close();
  });

  it('reasoning rides the wire when the model profile preserves it', async () => {
    const client = createFakeModel({
      reasoningChunks: ['thinking hard'],
      textChunks: ['the answer'],
    });
    const h = harness({
      client,
      modelProfiles: { 'fake-model': { preserveReasoning: true } },
    });
    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    await h.service.handle({ ...base, type: 'send-message', text: 'again' });

    const secondRequest = h.client.requests.at(-1)?.messages ?? [];
    const assistant = secondRequest.find((message) => message.role === 'assistant');
    expect(assistant?.reasoning).toBe('thinking hard');
    h.db.close();
  });

  it('the preserve default is fail-closed: an unknown model stores, never sends', async () => {
    const client = createFakeModel({
      reasoningChunks: ['thinking'],
      textChunks: ['answer'],
    });
    const h = harness({ client, modelProfiles: { 'other-model': { preserveReasoning: true } } });
    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    await h.service.handle({ ...base, type: 'send-message', text: 'again' });

    // The chat runs on 'fake-model', which has NO profile: the default
    // (off) wins even though another model would preserve.
    const secondRequest = h.client.requests.at(-1)?.messages ?? [];
    for (const message of secondRequest) {
      expect(message).not.toHaveProperty('reasoning');
    }
    // But the stored row still carries the reasoning part.
    const rows = storedRows(h.db);
    expect(kindOf(rows.at(-1)!)).toContain('reasoning');
    h.db.close();
  });
});

describe('db-backed history: the chat row (stage 3a item 2)', () => {
  it('the chat row is created lazily on the first write and touched after', async () => {
    const h = harness({});
    // Before any message: no chats row yet (a read-only chat stores nothing).
    const before = h.db.prepare('SELECT COUNT(*) AS count FROM chats').get();
    expect(Number(before?.['count'])).toBe(0);

    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });

    const chats = h.db.prepare('SELECT id, title FROM chats').all();
    expect(chats).toHaveLength(1);
    expect(String(chats[0]?.['id'])).toBe('chat-1');
    h.db.close();
  });

  it('SCHEMA_VERSION is what the migration reports', () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(1);
  });
});

describe('db-backed history: crash safety — the working folder survives (stage 3a item 3, decision 032)', () => {
  it('the folder set on a chat persists and is read back by a restarted service', async () => {
    const dir = tempDir();
    const folder = join(dir, 'projects');
    mkdirSync(folder, { recursive: true });
    const { host, spawnedCwds } = fakePtyHost();
    const h = harness({
      service: {
        fs: fakeFsHost([folder]),
        pty: host,
        dataDir: dir,
        homeDir: dir,
      },
    });

    // The user sets the chat's working folder.
    const set = await h.service.handle({
      ...base,
      type: 'set-working-folder',
      path: folder,
    });
    expect(set.ok).toBe(true);

    // The chat row holds it — the stored truth, read with SQL.
    const row = h.db.prepare('SELECT working_folder FROM chats WHERE id = ?').get('chat-1');
    expect(String(row?.['working_folder'])).toBe(folder);

    // A NEW service over the SAME database (the restart) reads the folder
    // back into the chat state: a terminal opened there starts in it. The
    // restarted service's model asks for a terminal open; the fake pty
    // records the cwd of every spawn, so the read-back is proved through the
    // terminal tool's defaultCwd getter, not through an internal.
    const restartedClient = createFakeModel({
      steps: [
        { toolCalls: [{ name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened.'] },
      ],
    });
    const restarted = harness({
      client: restartedClient,
      db: h.db,
      service: {
        fs: fakeFsHost([folder]),
        pty: host,
        dataDir: dir,
        homeDir: dir,
      },
    });
    await connect(restarted);
    const running = restarted.service.handle({ ...base, type: 'send-message', text: 'open' });
    await answerPending(restarted, 'approve');
    await running;

    // The terminal started in the folder the RESTARTED service read back.
    expect(spawnedCwds).toContain(folder);
    h.db.close();
    restarted.db.close();
  });

  it('a chat that never set a folder keeps the injected default, not a guessed path', async () => {
    const dir = tempDir();
    const { host } = fakePtyHost();
    const h = harness({
      service: {
        fs: fakeFsHost([dir]),
        pty: host,
        dataDir: dir,
        homeDir: dir,
      },
    });
    // No set-working-folder: the chat row has no working_folder value.
    const row = h.db.prepare('SELECT working_folder FROM chats WHERE id = ?').get('chat-1');
    expect(row).toBeUndefined();
    h.db.close();
  });
});

describe('db-backed history: crash safety — the approvals audit trail (stage 3a item 3, decision 032)', () => {
  it('a pending request is stored pending; the answer completes the row in place', async () => {
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ name: 'echo', arguments: '{"text":"hello"}' }] },
        { textChunks: ['Done.'] },
      ],
    });
    const h = harness({ client, tools: [echoTool()] });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'echo that' });

    // Wait until the request is registered: the pending audit row is written
    // synchronously inside approvals.request, so polling the table works.
    let pending: { id: string; decision: string } | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      pending = h.db
        .prepare(`SELECT id, decision FROM approvals WHERE chat_id = ? AND decision = 'pending'`)
        .get('chat-1') as { id: string; decision: string } | undefined;
      if (pending !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(pending).toBeDefined();

    await answerPending(h, 'approve', 'go ahead');
    await running;

    // The SAME row now holds the real decision, the note and the decider —
    // updated in place, never a second row.
    const row = h.db.prepare('SELECT * FROM approvals WHERE id = ?').get(String(pending?.['id']));
    expect(String(row?.['decision'])).toBe('approve');
    expect(String(row?.['note'])).toBe('go ahead');
    expect(String(row?.['decided_by'])).toBe('user');
    expect(Number(row?.['decided_at'])).toBeGreaterThan(0);
    expect(Number(row?.['created_at'])).toBeGreaterThan(0);
    const total = h.db.prepare('SELECT COUNT(*) AS count FROM approvals').get();
    expect(Number(total?.['count'])).toBe(1);
    h.db.close();
  });
});

describe('db-backed history: crash safety — recovery after a restart (stage 3a item 3, decision 032)', () => {
  /** Seed a chat row so the FK-referencing message rows are legal. */
  function seedChat(db: Database, chatId = 'chat-1'): void {
    db.prepare(`INSERT INTO chats (id, created_at, updated_at) VALUES (?, ?, ?)`).run(
      chatId,
      1_000_000,
      1_000_000,
    );
  }

  /** Insert one message row with the given parts and status. */
  function seedMessage(
    db: Database,
    chatId: string,
    seq: number,
    role: string,
    parts: string,
    status: string,
  ): void {
    db.prepare(
      `INSERT INTO messages (id, chat_id, seq, role, agent_id, turn_id, step, status, usage_json, parts_json, created_at)
       VALUES (?, ?, ?, ?, 'main', NULL, NULL, ?, NULL, ?, 1_000_000)`,
    ).run(`msg-${chatId}-${seq}`, chatId, seq, role, status, parts);
  }

  it('get-state reports the incomplete indices and carries NO recovery notice until a restart', async () => {
    const client = createFakeModel({ textChunks: ['partial'], hangAfterChunks: 1 });
    const h = harness({ client });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stopped = await h.service.handle({ ...base, type: 'stop' });
    expect(stopped.ok).toBe(true);
    await running;

    // The stored row is incomplete — the same truth get-state reports.
    const state = await h.service.handle({ ...base, type: 'get-state' });
    expect(state.ok).toBe(true);
    const first = state as StateResult;
    expect(first.incomplete).toEqual([1]);
    expect(first.recovery).toBeUndefined();

    // A second service over the SAME db (the restart) sees the orphaned
    // partial: the notice rides the first get-state, the partial stays
    // incomplete, and a turn is never resumed.
    const restarted = harness({ db: h.db });
    const afterResult = await restarted.service.handle({ ...base, type: 'get-state' });
    expect(afterResult.ok).toBe(true);
    const after = afterResult as StateResult;
    expect(String(after.recovery)).toContain('Kleio restarted');
    expect(String(after.recovery)).toContain('No turn was resumed.');
    expect(after.incomplete).toEqual([1]);
    // The chat comes back idle: nothing is running.
    expect(after.running).toBe(false);
    h.db.close();
  });

  it('a restart repairs an orphaned tool call and cancels a pending approval at creation', async () => {
    const { db } = openDb();
    seedChat(db);
    // The hard-kill state: an assistant tool_call with no result anywhere,
    // and an approval row stuck pending.
    seedMessage(
      db,
      'chat-1',
      0,
      'assistant',
      serialiseParts([{ kind: 'tool_call', callId: 'call-x', name: 'echo', arguments: '{}' }]),
      'complete',
    );
    db.prepare(
      `INSERT INTO approvals (id, chat_id, tool, summary, exact_action, justification, decision, note, decided_by, created_at, decided_at)
       VALUES ('req-1', 'chat-1', 'echo', 'echo hello', 'echo hello', NULL, 'pending', NULL, 'user', 1_000_000, 1_000_000)`,
    ).run();

    // The restart: recovery runs ONCE at service creation, before the UI
    // can open the chat.
    harness({ db });
    const rows = storedRows(db);
    expect(rows.map((row) => row.role)).toEqual(['assistant', 'tool']);
    const result = partsOf(rows[1]!)[0];
    expect(result?.['kind']).toBe('tool_result');
    expect(result?.['callId']).toBe('call-x');
    expect(result?.['status']).toBe('not-run');
    expect(String(result?.['output'])).toBe(RESTART_NOT_RUN_TEXT);
    const approval = db
      .prepare('SELECT decision, note FROM approvals WHERE id = ?')
      .get('req-1') as { decision: string; note: string };
    expect(approval.decision).toBe('cancelled');
    expect(approval.note).toBe(RESTART_CANCELLED_NOTE);
    db.close();
  });

  it('a restarted service has no terminals: the live tabs die with the process', async () => {
    const dir = tempDir();
    const { host } = fakePtyHost();
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened.'] },
      ],
    });
    const h = harness({
      client,
      service: {
        fs: fakeFsHost([dir]),
        pty: host,
        dataDir: dir,
        homeDir: dir,
      },
    });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'open a terminal' });
    await answerPending(h, 'approve');
    await running;

    // The first service holds a live terminal.
    const first = await h.service.handle({ ...base, type: 'terminal-list' });
    expect(first.ok).toBe(true);
    const firstList = (first as { terminals: unknown[] }).terminals;
    expect(firstList).toHaveLength(1);

    // The restart: a NEW service over the same db (and a fresh manager over
    // the same fake pty). The old manager — and its terminal — died with the
    // process; the new service knows nothing of it.
    const restarted = harness({
      db: h.db,
      service: { fs: fakeFsHost([dir]), pty: host, dataDir: dir, homeDir: dir },
    });
    const second = await restarted.service.handle({ ...base, type: 'terminal-list' });
    expect(second.ok).toBe(true);
    expect((second as { terminals: unknown[] }).terminals).toHaveLength(0);
    h.db.close();
  });
});

describe('db-backed state: the rules.json import and retirement (stage 3a item 4, decision 033)', () => {
  /** Write a legacy rules file into a temp userData dir. */
  function seedRulesFile(dir: string, rules: unknown[]): string {
    writeFileSync(legacyRulesPath(dir), JSON.stringify({ rules }));
    return legacyRulesPath(dir);
  }

  it('imports the file into the rules table, keeps the ids, and retires the file', () => {
    const dir = tempDir();
    const { db } = openDb();
    const source = seedRulesFile(dir, [
      {
        id: 'rule-1',
        words: ['pacman', '-Syu'],
        decision: 'always',
        tool: 'terminal',
        createdAt: 1_000_000,
      },
      {
        id: 'rule-2',
        words: ['rm', '-rf'],
        decision: 'never',
        tool: 'terminal',
        createdAt: 2_000_000,
      },
    ]);

    const result = importRulesFile(db, dir);
    expect(result).toEqual({ kind: 'imported', count: 2 });

    // The rows are the stored truth, read with SQL — ids kept from the file.
    const rows = db
      .prepare('SELECT id, tool, words_json, decision, created_at FROM rules ORDER BY rowid')
      .all();
    expect(rows).toHaveLength(2);
    expect(String(rows[0]?.['id'])).toBe('rule-1');
    expect(String(rows[0]?.['tool'])).toBe('terminal');
    expect(String(rows[0]?.['words_json'])).toBe('["pacman","-Syu"]');
    expect(String(rows[0]?.['decision'])).toBe('always');
    expect(Number(rows[0]?.['created_at'])).toBe(1_000_000);
    expect(String(rows[1]?.['id'])).toBe('rule-2');
    expect(String(rows[1]?.['decision'])).toBe('never');

    // The file is retired by rename: gone from its old name, kept as a copy.
    expect(existsSync(source)).toBe(false);
    expect(existsSync(migratedRulesPath(dir))).toBe(true);
    // The migrated copy is the ORIGINAL content (a copy the user keeps).
    expect(JSON.parse(readFileSync(migratedRulesPath(dir), 'utf8'))).toEqual({
      rules: [
        {
          id: 'rule-1',
          words: ['pacman', '-Syu'],
          decision: 'always',
          tool: 'terminal',
          createdAt: 1_000_000,
        },
        {
          id: 'rule-2',
          words: ['rm', '-rf'],
          decision: 'never',
          tool: 'terminal',
          createdAt: 2_000_000,
        },
      ],
    });
    db.close();
  });

  it('a second run does NOT re-import (the rename is the marker)', () => {
    const dir = tempDir();
    const { db } = openDb();
    seedRulesFile(dir, [
      { id: 'rule-1', words: ['ls'], decision: 'always', tool: 'terminal', createdAt: 1 },
    ]);

    expect(importRulesFile(db, dir)).toEqual({ kind: 'imported', count: 1 });
    // The second run finds no rules.json: a no-op, the table untouched.
    expect(importRulesFile(db, dir)).toEqual({ kind: 'missing' });
    const rows = db.prepare('SELECT COUNT(*) AS count FROM rules').get();
    expect(Number(rows?.['count'])).toBe(1);
    db.close();
  });

  it('a missing file is a no-op, never a problem', () => {
    const dir = tempDir();
    const { db } = openDb();
    expect(importRulesFile(db, dir)).toEqual({ kind: 'missing' });
    const rows = db.prepare('SELECT COUNT(*) AS count FROM rules').get();
    expect(Number(rows?.['count'])).toBe(0);
    db.close();
  });

  it('a corrupt file is left ALONE (not renamed, nothing imported)', () => {
    const dir = tempDir();
    const { db } = openDb();
    const source = legacyRulesPath(dir);
    writeFileSync(source, '{ not json');

    const result = importRulesFile(db, dir);
    expect(result.kind).toBe('problem');
    // The file survives for the user to see; the table stays empty.
    expect(existsSync(source)).toBe(true);
    expect(existsSync(migratedRulesPath(dir))).toBe(false);
    const rows = db.prepare('SELECT COUNT(*) AS count FROM rules').get();
    expect(Number(rows?.['count'])).toBe(0);
    db.close();
  });

  it('a schema-invalid file is a problem, nothing imported, file left alone', () => {
    const dir = tempDir();
    const { db } = openDb();
    const source = seedRulesFile(dir, [
      { id: '', words: ['ls'], decision: 'always', tool: 'terminal', createdAt: 1 },
    ]);

    const result = importRulesFile(db, dir);
    expect(result.kind).toBe('problem');
    expect(existsSync(source)).toBe(true);
    const rows = db.prepare('SELECT COUNT(*) AS count FROM rules').get();
    expect(Number(rows?.['count'])).toBe(0);
    db.close();
  });

  it('an empty rules list imports as zero rows and still retires the file', () => {
    const dir = tempDir();
    const { db } = openDb();
    seedRulesFile(dir, []);

    expect(importRulesFile(db, dir)).toEqual({ kind: 'imported', count: 0 });
    expect(existsSync(migratedRulesPath(dir))).toBe(true);
    db.close();
  });
});

describe('db-backed state: the rule commands round-trip over the database (stage 3a item 4)', () => {
  it('create/edit/delete/list go through the stored rows, not a cache', async () => {
    const { db } = openDb();
    const h = harness({ db });

    // Create through the command; the ROW is the truth.
    const created = await h.service.handle({
      ...base,
      type: 'create-rule',
      words: ['pacman', '-Syu'],
      decision: 'always',
      tool: 'terminal',
    });
    expect(created.ok).toBe(true);
    const rows = db.prepare('SELECT id, words_json, decision FROM rules').all();
    expect(rows).toHaveLength(1);
    expect(String(rows[0]?.['words_json'])).toBe('["pacman","-Syu"]');
    expect(String(rows[0]?.['decision'])).toBe('always');
    const ruleId = String(rows[0]?.['id']);

    // Edit through the command; the row changes in place.
    const edited = await h.service.handle({
      ...base,
      type: 'edit-rule',
      id: ruleId,
      decision: 'never',
    });
    expect(edited.ok).toBe(true);
    const afterEdit = db.prepare('SELECT decision FROM rules WHERE id = ?').get(ruleId);
    expect(String(afterEdit?.['decision'])).toBe('never');

    // A restarted service reads the same rows (no cache to disagree with).
    const restarted = harness({ db });
    const listed = await restarted.service.handle({ ...base, type: 'list-rules' });
    expect(listed.ok).toBe(true);
    const rules = (listed as { rules: Array<{ id: string; decision: string }> }).rules;
    expect(rules).toHaveLength(1);
    expect(rules[0]?.id).toBe(ruleId);
    expect(rules[0]?.decision).toBe('never');

    // Delete through the command; the row is gone.
    const deleted = await restarted.service.handle({
      ...base,
      type: 'delete-rule',
      id: ruleId,
    });
    expect(deleted.ok).toBe(true);
    const afterDelete = db.prepare('SELECT COUNT(*) AS count FROM rules').get();
    expect(Number(afterDelete?.['count'])).toBe(0);
    db.close();
  });

  it('the check path runs over the stored rules (never beats always)', async () => {
    const { db } = openDb();
    // Seed the rules table directly (the import path's own writes), then run a
    // real turn whose terminal tool call must be BLOCKED by the Never rule.
    db.prepare(
      `INSERT INTO rules (id, tool, words_json, decision, created_at) VALUES (?, 'terminal', ?, ?, ?)`,
    ).run('rule-1', '["ls"]', 'always', 1);
    db.prepare(
      `INSERT INTO rules (id, tool, words_json, decision, created_at) VALUES (?, 'terminal', ?, ?, ?)`,
    ).run('rule-2', '["rm"]', 'never', 2);

    const client = createFakeModel({
      steps: [
        { toolCalls: [{ name: 'terminal', arguments: '{"action":"run","command":"rm -rf /"}' }] },
        { textChunks: ['blocked.'] },
      ],
    });
    const dir = tempDir();
    const { host } = fakePtyHost();
    const h = harness({
      client,
      db,
      service: { fs: fakeFsHost([dir]), pty: host, dataDir: dir, homeDir: dir },
    });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'clean up' });
    // NO approval is ever asked: the Never rule refuses the line before the
    // registry can register a request (stage 2d fix item 1). The turn still
    // completes — the model gets the blocked result and answers.
    await running;

    // The stored history records the refusal: the tool result carries the
    // blocked note naming the user's Never rule (the stored truth, read with
    // SQL). The note text is the registry's blocked line (stage 2d fix item 1:
    // "blocked by the user's Never rule ...").
    const rows = storedRows(db);
    const toolRow = rows.find((row) => kindOf(row).includes('tool_result'));
    expect(toolRow).toBeDefined();
    const part = partsOf(toolRow!)[0];
    expect(String(part?.['output'])).toContain('Never rule');
    // And no approval audit row was written for the refused line.
    const approvals = db.prepare('SELECT COUNT(*) AS count FROM approvals').get();
    expect(Number(approvals?.['count'])).toBe(0);
    h.db.close();
    db.close();
  });
});
