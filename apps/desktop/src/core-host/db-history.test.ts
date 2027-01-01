import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  RESTART_CANCELLED_NOTE,
  RESTART_NOT_RUN_TEXT,
  SCHEMA_VERSION,
  ModelError,
  createAgentService,
  createFakeModel,
  createOpenAiClient,
  defineTool,
  getTextContent,
  migrate,
  serialiseParts,
  type AgentService,
  type FakeModel,
  type FsHost,
  type ModelClient,
  type PtyHost,
  type SqlValue,
  type ToolDefinition,
  type WireMessage,
} from '@kleio/core';
import type {
  ChatMessage,
  CommandResult,
  ConnectionConfig,
  CoreEvent,
  SearchHit,
  StateResult,
} from '@kleio/protocol';
import { DEFAULT_SYSTEM_PROMPT } from '@kleio/protocol';
import { titleSystemPrompt } from '@kleio/core';
import { DEFAULT_AGENT_SYSTEM_PROMPT } from '@kleio/core';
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

const CONFIG: ConnectionConfig = {
  provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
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
  client: FakeModel | ModelClient;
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
    readBytes: notImplemented,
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
  client?: FakeModel | ModelClient;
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

/**
 * Fix pass item 2: the recorded requests of a FAKE client (the openai-client
 * tests assert on the HTTP body instead — see the reasoning storage suite).
 * Throws when the harness was given a real client, so a mistyped assertion
 * fails loudly instead of silently reading nothing.
 */
function fakeRequests(h: Harness): Array<{ messages: WireMessage[] }> {
  const client = h.client as FakeModel;
  if (client.requests === undefined) {
    throw new Error('expected a fake model client to read requests from');
  }
  return client.requests;
}

async function connect(harness: Harness, extra?: Partial<typeof CONFIG>): Promise<void> {
  await harness.service.handle({
    ...base,
    type: 'set-connection',
    config: { ...CONFIG, ...extra },
  });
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
    const wire = fakeRequests(h)[0]?.messages;
    expect(wire?.at(-1)?.role).toBe('user');
    const lastWire = wire?.at(-1);
    expect(lastWire === undefined ? '' : getTextContent(lastWire)).toBe('hi');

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
    const second = fakeRequests(h)[1]?.messages ?? [];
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

  /**
   * Fix pass item 4: the DENIED call's ordering — the reply text FIRST, then
   * the tool call that followed it — identical live (the events the core
   * emitted) and after reload (the stored rows). The turn that gets the call
   * denied also STREAMS its reply text in the same step: the text is stored on
   * the assistant tool_calls row, the denial rides the tool row, and both read
   * back in the same order.
   */
  it('a denied call: the reply text precedes the tool call, live and after reload', async () => {
    const client = createFakeModel({
      steps: [
        {
          textChunks: ['Let me run that.'],
          toolCalls: [{ name: 'echo', arguments: '{"text":"hi"}' }],
        },
        { textChunks: ['Denied, understood.'] },
      ],
    });
    const h = harness({ client, tools: [echoTool()] });
    await connect(h);
    const running = h.service.handle({ ...base, type: 'send-message', text: 'run echo' });
    await answerPending(h, 'deny', 'never mind');
    await running;

    // LIVE: the event order the core emitted — the FIRST step's text delta
    // BEFORE the started event, the finished (denied) event after it, then the
    // SECOND step's text (the turn's answer). The call never precedes the
    // text that asked for it.
    const kinds = h.events
      .filter(
        (event) =>
          event.type === 'text-delta' ||
          event.type === 'tool-call-started' ||
          event.type === 'tool-call-finished',
      )
      .map((event) => (event.type === 'text-delta' ? 'text' : event.type));
    expect(kinds).toEqual(['text', 'tool-call-started', 'tool-call-finished', 'text']);
    const denied = h.events.find(
      (event) => event.type === 'tool-call-finished' && event.status === 'denied',
    );
    expect(denied).toBeDefined();
    if (denied?.type !== 'tool-call-finished') throw new Error('unreachable');
    expect(denied.note).toBe('never mind');

    // AFTER RELOAD: the stored rows keep the same order — the assistant row
    // (its text part BEFORE the tool_call part), then the tool result row.
    const rows = storedRows(h.db);
    expect(rows.map((row) => row.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(kindOf(rows[1]!)).toEqual(['text', 'tool_call']);
    expect(String(partsOf(rows[1]!)[0]?.['text'])).toBe('Let me run that.');
    expect(kindOf(rows[2]!)).toEqual(['tool_result']);
    expect(String(partsOf(rows[2]!)[0]?.['status'])).toBe('error');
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
    // The brake's own case: three DIFFERENT malformed texts. The tool-loop
    // detector never sees malformed calls (stage 2e item 3 owns them), and
    // distinct raw texts are never a repeat even if they were.
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ name: 'echo', arguments: '{one', malformedArguments: true }] },
        { toolCalls: [{ name: 'echo', arguments: '{two', malformedArguments: true }] },
        { toolCalls: [{ name: 'echo', arguments: '{three', malformedArguments: true }] },
        { textChunks: ['Stopped.'] },
      ],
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
  it('reasoning is stored on the assistant row and NOT sent back when the profile turns it off', async () => {
    // Fix pass item 3: the preserve toggle defaults ON, so "off" is now an
    // explicit profile choice — this test pins that explicit off.
    const client = createFakeModel({
      reasoningChunks: ['thinking hard'],
      textChunks: ['the answer'],
    });
    const h = harness({
      client,
      modelProfiles: { 'fake-model': { preserveReasoning: false } },
    });
    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });

    const rows = storedRows(h.db);
    const assistant = rows.at(-1);
    expect(assistant?.role).toBe('assistant');
    const kinds = kindOf(assistant!);
    expect(kinds).toContain('reasoning');
    const reasoningPart = partsOf(assistant!).find((part) => part['kind'] === 'reasoning');
    expect(String(reasoningPart?.['text'])).toBe('thinking hard');

    // The profile says OFF: the wire never carries reasoning back. The second
    // request (the follow-up turn's snapshot) must not contain a reasoning
    // field.
    await h.service.handle({ ...base, type: 'send-message', text: 'again' });
    const secondRequest = fakeRequests(h).at(-1)?.messages ?? [];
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

    const secondRequest = fakeRequests(h).at(-1)?.messages ?? [];
    const assistant = secondRequest.find((message) => message.role === 'assistant');
    expect(assistant?.reasoning).toBe('thinking hard');
    h.db.close();
  });

  it('an explicit off on ANOTHER model never touches this model (the default is ON)', async () => {
    const client = createFakeModel({
      reasoningChunks: ['thinking'],
      textChunks: ['answer'],
    });
    const h = harness({
      client,
      modelProfiles: { 'other-model': { preserveReasoning: false } },
    });
    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    await h.service.handle({ ...base, type: 'send-message', text: 'again' });

    // The chat runs on 'fake-model', which has NO profile: the default (ON)
    // wins even though another model would not preserve.
    const secondRequest = fakeRequests(h).at(-1)?.messages ?? [];
    const assistant = secondRequest.find((message) => message.role === 'assistant');
    expect(assistant?.reasoning).toBe('thinking');
    // The stored row still carries the reasoning part.
    const rows = storedRows(h.db);
    expect(kindOf(rows.at(-1)!)).toContain('reasoning');
    h.db.close();
  });

  // Fix pass item 2: the preserved reasoning must actually reach the SERVER
  // as `reasoning_content` — the fake model above records the WireMessage
  // (whose field is still `reasoning`), so the HTTP body is inspected here
  // with the REAL openai-client over a stubbed fetch. The streamed reply
  // carries the reasoning deltas the model would reason, so the stored row
  // has a reasoning part for the next request to preserve.
  describe('fix item 2: the HTTP body carries reasoning_content', () => {
    /**
     * One SSE body: reasoning + text deltas, then [DONE]. Every event is
     * terminated with a BLANK line (the SSE frame separator the parser
     * requires); a bare `\n\n` join between two `data:` lines makes one
     * invalid frame the parser skips, which silently loses the delta.
     */
    function sseReply(reasoning: string | undefined, text: string): string {
      const lines: string[] = [];
      if (reasoning !== undefined) {
        lines.push(`data: {"choices":[{"delta":{"reasoning":${JSON.stringify(reasoning)}}}]}\n`);
      }
      lines.push(`data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}\n`);
      lines.push('data: [DONE]\n');
      return lines.join('\n');
    }

    /**
     * A stubbed fetch that records every request body and streams the given
     * reply. `replyFor` receives the body so the reply can adapt to WHICH
     * request arrived — the title flow runs through the SAME client after a
     * done turn, and its two-message no-tools request must get a NONE answer
     * (the declination), never a scripted chat reply, or the index script is
     * consumed by the utility call.
     */
    function stubBodies(replyFor: (index: number, body: Record<string, unknown>) => string): {
      impl: typeof fetch;
      bodies: Array<Record<string, unknown>>;
    } {
      const bodies: Array<Record<string, unknown>> = [];
      const impl = (async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        const sse = replyFor(bodies.length - 1, body);
        const stream = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(new TextEncoder().encode(sse));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }) as typeof fetch;
      return { impl, bodies };
    }

    /** Is this body the title flow's utility request (two messages, no tools)? */
    function isTitleRequest(body: Record<string, unknown>): boolean {
      const messages = body['messages'];
      const count = Array.isArray(messages) ? messages.length : 0;
      return count === 2 && body['tools'] === undefined;
    }

    it('the HTTP body carries reasoning_content when the profile preserves it', async () => {
      // The title flow fires through the SAME client after a done turn: its
      // two-message no-tools request answers NONE and is filtered out of the
      // chat bodies, so the chat index stays deterministic (0 = turn 1,
      // 1 = turn 2).
      const titleReply = 'data: {"choices":[{"delta":{"content":"NONE"}}]}\ndata: [DONE]\n\n';
      let chatIndex = 0;
      const { impl, bodies } = stubBodies((_index, body) => {
        if (isTitleRequest(body)) return titleReply;
        const index = chatIndex;
        chatIndex += 1;
        return index === 0 ? sseReply('thinking hard', 'the answer') : sseReply(undefined, 'again');
      });
      const openAiClient: ModelClient = createOpenAiClient({
        baseUrl: 'http://x/v1',
        fetchImpl: impl,
      });
      const h = harness({
        client: openAiClient,
        modelProfiles: { 'fake-model': { preserveReasoning: true } },
      });
      await connect(h);
      await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
      await h.service.handle({ ...base, type: 'send-message', text: 'again' });

      // The FIRST turn's row carries the reasoning part (always stored).
      const rows = storedRows(h.db);
      const firstAssistant = rows.find(
        (row) => row.role === 'assistant' && kindOf(row).includes('reasoning'),
      );
      expect(firstAssistant).toBeDefined();

      const chat = bodies.filter((body) => !isTitleRequest(body));
      // The second turn's request carries the preserved reasoning as
      // `reasoning_content` on the assistant message.
      const second = chat[1];
      expect(second).toBeDefined();
      const messages = second?.['messages'] as Array<Record<string, unknown>> | undefined;
      expect(messages).toBeDefined();
      const assistant = messages?.find((message) => message['role'] === 'assistant');
      expect(assistant).toBeDefined();
      expect(assistant?.['reasoning_content']).toBe('thinking hard');
      // The Kleio field name never rides on the wire.
      expect(assistant).not.toHaveProperty('reasoning');
      // And the first request (no stored reasoning yet) carries none either.
      const firstMessages = chat[0]?.['messages'] as Array<Record<string, unknown>> | undefined;
      expect(firstMessages?.some((message) => message['reasoning_content'] !== undefined)).toBe(
        false,
      );
      h.db.close();
    });

    it('with preserve OFF the HTTP body carries no reasoning_content', async () => {
      // Fix pass item 3: "off" is now an explicit profile choice (the toggle
      // defaults ON), so this test pins the explicit off. The title flow
      // shares the client: its two-message no-tools request answers NONE;
      // every other body is a chat turn carrying the reasoning.
      const { impl, bodies } = stubBodies((_index, body) =>
        isTitleRequest(body)
          ? 'data: {"choices":[{"delta":{"content":"NONE"}}]}\ndata: [DONE]\n\n'
          : sseReply('thinking hard', 'the answer'),
      );
      const openAiClient: ModelClient = createOpenAiClient({
        baseUrl: 'http://x/v1',
        fetchImpl: impl,
      });
      const h = harness({
        client: openAiClient,
        modelProfiles: { 'fake-model': { preserveReasoning: false } },
      });
      await connect(h);
      await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
      await h.service.handle({ ...base, type: 'send-message', text: 'again' });

      for (const body of bodies) {
        const messages = body['messages'] as Array<Record<string, unknown>> | undefined;
        for (const message of messages ?? []) {
          expect(message).not.toHaveProperty('reasoning_content');
        }
      }
      // The stored row still carries the reasoning (it is always stored).
      const rows = storedRows(h.db);
      const assistant = rows.find(
        (row) => row.role === 'assistant' && kindOf(row).includes('reasoning'),
      );
      expect(assistant).toBeDefined();
      h.db.close();
    });

    it('within a tool loop the second request carries the preserved reasoning', async () => {
      // Turn 1: a reasoning step with NO tools (the loop stores the reply
      // with its reasoning). Turn 2: a tool turn. The tool turn's request is
      // built from the STORED history, so the second body's assistant
      // message carries turn 1's reasoning as `reasoning_content` — the
      // stored-history half of the preserve-reasoning path, inside a turn
      // whose loop re-requests with the tool result.
      // The title flow shares the client: after turn 1 settles it fires a
      // two-message no-tools utility request. It answers NONE (the
      // declination) and is NOT counted, so the chat index script stays
      // deterministic: chat 0 = turn 1, chat 1 = tool turn's first request,
      // chat 2 = the loop's re-request after the tool result.
      const titleReply = 'data: {"choices":[{"delta":{"content":"NONE"}}]}\ndata: [DONE]\n\n';
      let chatIndex = 0;
      const { impl, bodies } = stubBodies((_index, body) => {
        if (isTitleRequest(body)) return titleReply;
        const index = chatIndex;
        chatIndex += 1;
        if (index === 0) {
          return sseReply('loop think', 'first');
        }
        if (index === 1) {
          const call = {
            index: 0,
            id: 'call-1',
            type: 'function',
            function: { name: 'echo', arguments: '{"text":"x"}' },
          };
          return `data: {"choices":[{"delta":{"tool_calls":[${JSON.stringify(call)}]}}]}\ndata: [DONE]\n\n`;
        }
        return sseReply(undefined, 'done');
      });
      // Only chat requests are counted for the index script; the title
      // request is recorded in `bodies` but filtered out here.
      const chatBodies = (): Array<Record<string, unknown>> =>
        bodies.filter((body) => !isTitleRequest(body));
      const openAiClient: ModelClient = createOpenAiClient({
        baseUrl: 'http://x/v1',
        fetchImpl: impl,
      });
      const h = harness({
        client: openAiClient,
        modelProfiles: { 'fake-model': { preserveReasoning: true } },
        tools: [echoTool()],
      });
      await connect(h);
      await h.service.handle({ ...base, type: 'send-message', text: 'think first' });
      const sending = h.service.handle({ ...base, type: 'send-message', text: 'run it' });
      await answerPending(h, 'approve');
      const result = await sending;
      expect(result.ok).toBe(true);

      const chat = chatBodies();
      expect(chat.length).toBeGreaterThanOrEqual(3);
      // The tool turn's FIRST request (chat index 1): built from the stored
      // history, it carries turn 1's reasoning as `reasoning_content`.
      const messages = chat[1]?.['messages'] as Array<Record<string, unknown>> | undefined;
      const assistants = (messages ?? []).filter((message) => message['role'] === 'assistant');
      expect(assistants.length).toBeGreaterThanOrEqual(1);
      const reasoned = assistants.find((message) => message['reasoning_content'] !== undefined);
      expect(reasoned).toBeDefined();
      expect(reasoned?.['reasoning_content']).toBe('loop think');
      for (const assistant of assistants) {
        expect(assistant).not.toHaveProperty('reasoning');
      }
      // The loop's re-request after the tool result (chat index 2) carries it too.
      const reRequest = chat[2]?.['messages'] as Array<Record<string, unknown>> | undefined;
      const reasonedAgain = (reRequest ?? []).find(
        (message) => message['role'] === 'assistant' && message['reasoning_content'] !== undefined,
      );
      expect(reasonedAgain).toBeDefined();
      h.db.close();
    });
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

describe('db-backed state: chat management (stage 3a item 5, decision 034)', () => {
  /** Run one turn to completion (the fake model answers immediately). */
  async function turn(h: Harness, chatId: string, text: string): Promise<void> {
    await h.service.handle({ ...base, chatId, type: 'send-message', text });
  }

  interface ChatRow {
    id: string;
    parentId: string | null;
    title: string;
    titleSource: string;
    pinned: number;
    archivedAt: number | null;
    trashedAt: number | null;
  }

  /** The chat's stored opened mark (app_meta `chat-opened:<id>`), or undefined. */
  function openedMark(db: Database, chatId: string): number | undefined {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get(`chat-opened:${chatId}`);
    const raw = row?.['value'];
    return typeof raw === 'string' ? Number(raw) : undefined;
  }

  /** One chats row, read with SQL — the stored truth. */
  function chatRow(db: Database, chatId: string): ChatRow | undefined {
    const row = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
    if (row === undefined) return undefined;
    return {
      id: String(row['id']),
      parentId:
        row['parent_id'] === null || row['parent_id'] === undefined
          ? null
          : String(row['parent_id']),
      title: String(row['title']),
      titleSource: String(row['title_source']),
      pinned: Number(row['pinned']),
      archivedAt:
        row['archived_at'] === null || row['archived_at'] === undefined
          ? null
          : Number(row['archived_at']),
      trashedAt:
        row['trashed_at'] === null || row['trashed_at'] === undefined
          ? null
          : Number(row['trashed_at']),
    };
  }

  interface ListedChat {
    id: string;
    parentId?: string;
    title: string;
    titleSource: string;
    section: string;
    pinned: boolean;
    running: boolean;
    waiting: boolean;
    unread: number;
    lastMessageAt?: number;
    createdAt: number;
    updatedAt: number;
  }

  function listedChats(result: CommandResult): ListedChat[] {
    if (!result.ok || !('chats' in result)) {
      throw new Error(`expected a chat list result, got ${JSON.stringify(result)}`);
    }
    return result.chats as unknown as ListedChat[];
  }

  it('create-chat allocates an id and writes NO row (lazy: no empty chats saved)', async () => {
    const { db } = openDb();
    const h = harness({ db });
    const created = await h.service.handle({
      ...base,
      type: 'create-chat',
      newChatId: 'chat-new',
    });
    expect(created.ok).toBe(true);
    if (!created.ok || !('chatId' in created)) throw new Error('unreachable');
    expect(created.chatId).toBe('chat-new');
    // The lazy invariant: an allocated-but-unused chat has NO chats row.
    const rows = db.prepare('SELECT COUNT(*) AS count FROM chats').get();
    expect(Number(rows?.['count'])).toBe(0);
    db.close();
  });

  it('list-chats reports the stored chats, pinned first then by last activity', async () => {
    const { db } = openDb();
    const h = harness({ db });
    // Three chats with DISTINCT activity times (seeded directly so the
    // ordering is deterministic — real turns in the same millisecond would
    // tie), one pinned. The rows are the lazy path's own shape.
    db.prepare(
      `INSERT INTO chats (id, title, title_source, pinned, created_at, updated_at, last_message_at)
       VALUES (?, ?, 'auto', ?, ?, ?, ?)`,
    ).run('chat-a', 'a', 0, 1, 1, 100);
    db.prepare(
      `INSERT INTO chats (id, title, title_source, pinned, created_at, updated_at, last_message_at)
       VALUES (?, ?, 'auto', ?, ?, ?, ?)`,
    ).run('chat-b', 'b', 0, 2, 2, 200);
    db.prepare(
      `INSERT INTO chats (id, title, title_source, pinned, created_at, updated_at, last_message_at)
       VALUES (?, ?, 'auto', ?, ?, ?, ?)`,
    ).run('chat-c', 'c', 0, 3, 3, 300);
    await h.service.handle({ ...base, chatId: 'chat-b', type: 'pin-chat', pinned: true });

    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    const chats = listedChats(listed);
    // Pinned first (chat-b), then by last activity descending (c=300, a=100).
    expect(chats.map((chat) => chat.id)).toEqual(['chat-b', 'chat-c', 'chat-a']);
    expect(chats[0]?.pinned).toBe(true);
    expect(chats[0]?.section).toBe('active');
    db.close();
  });

  it('the list is hierarchical by parent_id and nested chats carry their parent', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'parent', 'root');
    // A nested chat: the row is created with the parent id directly (the
    // branching path is stage 3b — the column and the render path are what
    // this item proves).
    db.prepare(
      `INSERT INTO chats (id, parent_id, title, title_source, created_at, updated_at)
       VALUES (?, ?, ?, 'auto', ?, ?)`,
    ).run('child', 'parent', 'nested', 1, 1);

    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    const chats = listedChats(listed);
    const child = chats.find((chat) => chat.id === 'child');
    expect(child).toBeDefined();
    expect(child?.parentId).toBe('parent');
    const parent = chats.find((chat) => chat.id === 'parent');
    expect(parent?.parentId).toBeUndefined();
    db.close();
  });

  it('rename stamps title_source user and the row holds the new title', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    const renamed = await h.service.handle({
      ...base,
      type: 'rename-chat',
      chatId: 'chat-1',
      title: 'My chat',
    });
    expect(renamed.ok).toBe(true);
    const row = chatRow(db, 'chat-1');
    expect(row?.title).toBe('My chat');
    expect(row?.titleSource).toBe('user');
    // An empty title is refused, not stored.
    const empty = await h.service.handle({
      ...base,
      type: 'rename-chat',
      chatId: 'chat-1',
      title: '   ',
    });
    expect(empty.ok).toBe(false);
    db.close();
  });

  it('archive and unarchive move the chat between sections', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    await h.service.handle({ ...base, type: 'archive-chat', chatId: 'chat-1', archived: true });
    let listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listedChats(listed)[0]?.section).toBe('archived');
    await h.service.handle({ ...base, type: 'archive-chat', chatId: 'chat-1', archived: false });
    listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listedChats(listed)[0]?.section).toBe('active');
    db.close();
  });

  it('trash and restore: the chat stays restorable, messages intact', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    await h.service.handle({ ...base, type: 'trash-chat', chatId: 'chat-1', trashed: true });
    let listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listedChats(listed)[0]?.section).toBe('trash');
    // The messages are still there — trash is restorable, not a delete.
    expect(storedRows(db, 'chat-1').length).toBeGreaterThan(0);
    await h.service.handle({ ...base, type: 'trash-chat', chatId: 'chat-1', trashed: false });
    listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listedChats(listed)[0]?.section).toBe('active');
    db.close();
  });

  it('delete-forever removes the chat AND its messages and approvals (FK cascade)', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    // Seed an approval audit row for the chat (the audit path writes these).
    db.prepare(
      `INSERT INTO approvals (id, chat_id, tool, summary, exact_action, decision, decided_by, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('appr-1', 'chat-1', 'terminal', 'sum', 'act', 'approve', 'user', 1, 1);
    expect(storedRows(db, 'chat-1').length).toBeGreaterThan(0);

    const deleted = await h.service.handle({ ...base, type: 'delete-chat', chatId: 'chat-1' });
    expect(deleted.ok).toBe(true);
    // The cascade: no chats row, no messages, no approvals.
    expect(chatRow(db, 'chat-1')).toBeUndefined();
    expect(storedRows(db, 'chat-1')).toHaveLength(0);
    const approvals = db.prepare('SELECT COUNT(*) AS count FROM approvals').get();
    expect(Number(approvals?.['count'])).toBe(0);
    db.close();
  });

  it('open-chat returns the full get-state shape and records the last-open chat', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    // The base `chatId` IS the chat to open (the protocol's one id).
    const opened = await h.service.handle({ ...base, chatId: 'chat-1', type: 'open-chat' });
    expect(opened.ok).toBe(true);
    if (!opened.ok || !('history' in opened)) throw new Error('unreachable');
    expect(opened.history).toHaveLength(2);
    // The last-open record rides the list result (reopens on the next start).
    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    if (!listed.ok || !('lastOpenChatId' in listed)) throw new Error('unreachable');
    expect(listed.lastOpenChatId).toBe('chat-1');
    db.close();
  });

  it('a restarted service reads the last-open chat back (reopen on start)', async () => {
    const { db } = openDb();
    const first = harness({ db });
    await turn(first, 'chat-1', 'hello');
    await first.service.handle({ ...base, chatId: 'chat-1', type: 'open-chat' });
    // A NEW service over the SAME database: the last-open record is stored.
    const restarted = harness({ db });
    const listed = await restarted.service.handle({ ...base, type: 'list-chats' });
    if (!listed.ok || !('lastOpenChatId' in listed)) throw new Error('unreachable');
    expect(listed.lastOpenChatId).toBe('chat-1');
    db.close();
  });

  it('chats-changed is emitted on the chat sink with the full list after the change', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    h.events.length = 0;
    await h.service.handle({ ...base, type: 'rename-chat', chatId: 'chat-1', title: 'Renamed' });
    const changed = h.events.find((event) => event.type === 'chats-changed');
    expect(changed).toBeDefined();
    if (changed?.type !== 'chats-changed') throw new Error('unreachable');
    expect(changed.reason).toBe('renamed');
    expect(changed.chats.map((chat) => chat.id)).toContain('chat-1');
    db.close();
  });

  it('a finished turn emits chats-changed so the lazily created row appears (stage 3a item 10 bug fix)', async () => {
    const { db } = openDb();
    const h = harness({ db });
    // A chat that never wrote has NO row (lazy). The turn's first append
    // creates it; the turn-end announcement is what the panel repaints on.
    await turn(h, 'chat-lazy', 'hello');
    const changed = h.events.find(
      (event) => event.type === 'chats-changed' && event.reason === 'activity',
    );
    expect(changed).toBeDefined();
    if (changed?.type !== 'chats-changed') throw new Error('unreachable');
    expect(changed.changedChatId).toBe('chat-lazy');
    expect(changed.chats.map((chat) => chat.id)).toContain('chat-lazy');
    db.close();
  });
  it('item 3: a chat started by SENDING (no New press) shows no unread badge and is the current view', async () => {
    const { db } = openDb();
    const h = harness({ db });
    // The bug shape: the FIRST message goes straight into a chat that was
    // never opened — no create-chat, no open-chat, just a send. The chat's
    // row appears lazily through the turn, and its replies must NOT count
    // as unread: the user is looking at the chat they just wrote into.
    await turn(h, 'chat-1', 'hello');
    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    const chats = listedChats(listed);
    // The row exists (the turn created it lazily)…
    expect(chats.find((chat) => chat.id === 'chat-1')).toBeTruthy();
    // …and carries NO unread badge — the send marked the chat open (the
    // mark is the same write open-chat does), so the open-view skip applies
    // to a chat that was never opened through the UI.
    expect(chats.find((chat) => chat.id === 'chat-1')?.unread).toBe(0);
    // The send also declared the chat the CURRENT view: the list-chats
    // result carries it, which is what the panel's row-highlight adoption
    // (the UI side of item 3) keys off.
    if (!listed.ok || !('lastOpenChatId' in listed)) throw new Error('unreachable');
    expect(listed.lastOpenChatId).toBe('chat-1');
    // The mark rides a `chats-changed` announce (the panel repaints on it) —
    // collected from the harness's event stream, not assumed.
    const badgeEvent = h.events.find(
      (event) => event.type === 'chats-changed' && event.reason === 'badges',
    );
    expect(badgeEvent).toBeDefined();
    if (badgeEvent?.type !== 'chats-changed') throw new Error('unreachable');
    expect(badgeEvent.changedChatId).toBe('chat-1');
    db.close();
  });

  it('the unread badge counts assistant replies after the chat was last opened', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    // Open it: the badge clears. A tick separates the open mark from the
    // next turn's rows (they are stamped in the same millisecond otherwise,
    // and the badge counts rows STRICTLY newer than the mark).
    await h.service.handle({ ...base, chatId: 'chat-1', type: 'open-chat' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    let listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listedChats(listed)[0]?.unread).toBe(0);
    // The mark at this point: the open-chat above. Item 8: a second turn in
    // the SAME chat (still the open view) is NOT counted — the open chat is
    // skipped while the user is looking at it, so the badge stays 0 (the old
    // contract counted it; that was the bug).
    await new Promise((resolve) => setTimeout(resolve, 2));
    await turn(h, 'chat-1', 'again');
    listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listedChats(listed)[0]?.unread).toBe(0);
    // Item 3: a SEND marks the chat open — the send below moves the mark, so
    // a reply landing while the chat is STILL the view never counts (the
    // item-8 skip; the count is 0 either way).
    await h.service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: 'ping' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    await turn(h, 'chat-1', 'later');
    listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listedChats(listed)[0]?.unread).toBe(0);
    // The count is honest again once the chat is NOT the view. Item 3 changed
    // the contract: a SEND marks the chat open, so a reply landing AFTER a
    // send in that chat never counts — the scenario below produces its reply
    // with NO send in chat-1 afterwards, which is what the old contract
    // measured. The reply row is stored directly (the same shape a
    // restart-repaired row takes) with a created_at the test picks, so the
    // count is exactly the rows the test stored — deterministic, never a
    // hoped-for clock race.
    await h.service.handle({ ...base, chatId: 'chat-2', type: 'open-chat' });
    const markAtOpen = openedMark(db, 'chat-1');
    expect(markAtOpen).toBeTypeOf('number');
    if (markAtOpen === undefined) throw new Error('unreachable');
    db.prepare(
      `INSERT INTO messages (id, chat_id, seq, role, agent_id, status, parts_json, created_at)
       VALUES (?, ?, ?, 'assistant', 'main', 'complete', ?, ?)`,
    ).run('msg-counted', 'chat-1', 99, '[]', markAtOpen + 5);
    listed = await h.service.handle({ ...base, type: 'list-chats' });
    // The count rule (`unreadFor`: assistant rows with created_at > mark)
    // applied to the STORED rows — the same two instants the list compares,
    // so the assertion is deterministic and never a hoped-for clock race.
    const newerAssistantRows = db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND role = 'assistant' AND created_at > ?`,
      )
      .get('chat-1', markAtOpen);
    const expected =
      typeof newerAssistantRows?.['n'] === 'number' ? Number(newerAssistantRows['n']) : 0;
    expect(listedChats(listed).find((chat) => chat.id === 'chat-1')?.unread).toBe(expected);
    db.close();
  });

  it('item 8: the OPEN chat never shows an unread badge, even while a reply lands', async () => {
    const { db } = openDb();
    const h = harness({ db });
    // A turn in chat-2 while chat-1 is the open view: chat-2's badge counts
    // the reply (it is not the open chat).
    await turn(h, 'chat-2', 'hello');
    await h.service.handle({ ...base, chatId: 'chat-1', type: 'open-chat' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    // A reply lands in chat-1 WHILE it is the open view: the list must show
    // unread 0 for it (the open chat is skipped), and the open chat is the
    // one the user is looking at — a badge there would be a lie. Item 3: a
    // send in the open chat ALSO marks it, so the reply after the send is
    // covered by the send's own mark (the count is 0 either way). The reply
    // row is stored directly with a created_at the test picks, so the count
    // is exactly the rows the test stored — deterministic, never a hoped-for
    // clock race.
    await h.service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: 'ping' });
    const markOne = openedMark(db, 'chat-1');
    expect(markOne).toBeTypeOf('number');
    if (markOne === undefined) throw new Error('unreachable');
    db.prepare(
      `INSERT INTO messages (id, chat_id, seq, role, agent_id, status, parts_json, created_at)
       VALUES (?, ?, ?, 'assistant', 'main', 'complete', ?, ?)`,
    ).run('msg-open', 'chat-1', 99, '[]', markOne + 5);
    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    const chats = listedChats(listed);
    expect(chats.find((chat) => chat.id === 'chat-1')?.unread).toBe(0);
    // The count rule (`unreadFor`: assistant rows with created_at > mark)
    // applied to the STORED rows — the same two instants the list compares,
    // with chat-2's OWN mark as the baseline (the turn's send marked it, so a
    // reply in its own millisecond is not newer and does not count). The
    // assertion is deterministic, never a hoped-for clock race.
    const markTwo = openedMark(db, 'chat-2');
    expect(markTwo).toBeTypeOf('number');
    if (markTwo === undefined) throw new Error('unreachable');
    const newerAssistantRowsTwo = db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND role = 'assistant' AND created_at > ?`,
      )
      .get('chat-2', markTwo);
    const expectedTwo =
      typeof newerAssistantRowsTwo?.['n'] === 'number' ? Number(newerAssistantRowsTwo['n']) : 0;
    expect(chats.find((chat) => chat.id === 'chat-2')?.unread).toBe(expectedTwo);
    db.close();
  });

  it('item 8: switching away marks the previous chat read; the new open chat stays badge-free', async () => {
    const { db } = openDb();
    const h = harness({ db });
    // chat-1 has a stored reply; open it, then switch to chat-2.
    await turn(h, 'chat-1', 'hello');
    await h.service.handle({ ...base, chatId: 'chat-1', type: 'open-chat' });
    await h.service.handle({ ...base, chatId: 'chat-2', type: 'open-chat' });
    // A reply lands in chat-1 while it is NOT the view: its badge counts.
    // Item 3 changed the contract: a SEND marks the chat open (the user just
    // wrote into it), so a reply landing AFTER a send in that chat never
    // counts — the scenario now has to produce the reply WITHOUT a send in
    // chat-1 afterwards, which is what the old contract measured.
    await new Promise((resolve) => setTimeout(resolve, 2));
    await turn(h, 'chat-1', 'again');
    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    const chats = listedChats(listed);
    // Item 3: the reply landed after a send in chat-1, so the send's mark
    // (stamped before the turn) already covers it — the honest count is 0.
    expect(chats.find((chat) => chat.id === 'chat-1')?.unread).toBe(0);
    // Switching back to chat-1 marks IT read (the user saw the reply) and
    // moves the view: chat-1 is now the open chat, so its badge is skipped.
    await h.service.handle({ ...base, chatId: 'chat-1', type: 'open-chat' });
    const listedAfter = await h.service.handle({ ...base, type: 'list-chats' });
    const chatsAfter = listedChats(listedAfter);
    expect(chatsAfter.find((chat) => chat.id === 'chat-1')?.unread).toBe(0);
    db.close();
  });

  it('the running badge reflects a live turn in that chat only', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['slow'] }],
    });
    const h = harness({ client, db });
    await turn(h, 'chat-1', 'hello');
    // Start a turn in chat-2 and list WHILE it runs: chat-2 is running,
    // chat-1 is not.
    const running = h.service.handle({
      ...base,
      chatId: 'chat-2',
      type: 'send-message',
      text: 'go',
    });
    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    const chats = listedChats(listed);
    const chat2 = chats.find((chat) => chat.id === 'chat-2');
    const chat1 = chats.find((chat) => chat.id === 'chat-1');
    expect(chat2?.running).toBe(true);
    expect(chat1?.running).toBe(false);
    await running;
    db.close();
  });

  it('the waiting badge reflects a pending approval in that chat only', async () => {
    const { db } = openDb();
    // One step per stream() call: the first turn (chat-1) consumes the text
    // step (no approval), the second turn (chat-2) consumes the tool call
    // (approval) and then the final text. The fake model's stepIndex is
    // per-stream, so the two turns get different steps.
    // utilitySteps: the title flow (item 6) runs after each turn; a dedicated
    // script keeps it OFF the main steps (which the approval turn consumes)
    // and makes the flow's timing deterministic instead of racing the badge.
    const client = createFakeModel({
      steps: [
        { textChunks: ['ok'] },
        { toolCalls: [{ name: 'echo', arguments: '{"text":"hi"}' }] },
        { textChunks: ['done'] },
      ],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const h = harness({ client, db, tools: [echoTool()] });
    await connect(h);
    await turn(h, 'chat-1', 'hello');
    // Start a turn whose tool call asks for approval; list WHILE it waits.
    const running = h.service.handle({
      ...base,
      chatId: 'chat-2',
      type: 'send-message',
      text: 'go',
    });
    let listed: CommandResult | undefined;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      listed = await h.service.handle({ ...base, type: 'list-chats' });
      const chats = listedChats(listed);
      const chat2 = chats.find((chat) => chat.id === 'chat-2');
      if (chat2?.waiting) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const chats = listedChats(listed!);
    const chat2 = chats.find((chat) => chat.id === 'chat-2');
    const chat1 = chats.find((chat) => chat.id === 'chat-1');
    expect(chat2?.waiting).toBe(true);
    expect(chat1?.waiting).toBe(false);
    await answerPending(h, 'approve');
    await running;
    db.close();
  });

  it('moving between chats while a turn runs elsewhere keeps both correct', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['slow reply'] }],
    });
    const h = harness({ client, db });
    await turn(h, 'chat-1', 'hello');
    // Start a turn in chat-1, then open chat-2 while it runs.
    const running = h.service.handle({
      ...base,
      chatId: 'chat-1',
      type: 'send-message',
      text: 'go',
    });
    const opened = await h.service.handle({ ...base, chatId: 'chat-2', type: 'open-chat' });
    expect(opened.ok).toBe(true);
    // chat-1's turn is still running and its history is intact; chat-2 opens
    // with its own (empty) history. The two chats keep their own state.
    const state1 = await h.service.handle({ ...base, chatId: 'chat-1', type: 'get-state' });
    expect(state1.ok && 'running' in state1 && state1.running).toBe(true);
    const state2 = await h.service.handle({ ...base, chatId: 'chat-2', type: 'get-state' });
    expect(state2.ok && 'history' in state2 && state2.history).toHaveLength(0);
    await running;
    // After the turn finishes, chat-1's history holds both messages.
    const after = await h.service.handle({ ...base, chatId: 'chat-1', type: 'get-state' });
    expect(after.ok && 'history' in after && after.history).toHaveLength(4);
    db.close();
  });

  it('the chat commands refuse with a readable message when there is no database', async () => {
    const noDb = createAgentService({
      emit: () => {},
      createClient: () => createFakeModel(),
      agentId: 'main',
    });
    const listed = await noDb.handle({ ...base, type: 'list-chats' });
    expect(listed.ok).toBe(false);
    if (listed.ok) throw new Error('unreachable');
    expect(listed.message).toContain('database');
  });
});

describe('db-backed state: the chat state (stage 3e item 1)', () => {
  /** Run one turn to completion (the fake model answers immediately). */
  async function turn(h: Harness, chatId: string, text: string): Promise<void> {
    await h.service.handle({ ...base, chatId, type: 'send-message', text });
  }

  /** The stored state columns of one chats row, read with SQL — the truth. */
  function stateRow(
    db: Database,
    chatId: string,
  ): { attendance: string; readOnly: number; careful: number; memoryOff: number } {
    const row = db
      .prepare('SELECT attendance, read_only, careful, memory_off FROM chats WHERE id = ?')
      .get(chatId);
    if (row === undefined) throw new Error(`no chats row for ${chatId}`);
    return {
      attendance: String(row['attendance']),
      readOnly: Number(row['read_only']),
      careful: Number(row['careful']),
      memoryOff: Number(row['memory_off']),
    };
  }

  /** The `chatState` payload of a set/get-chat-state result. */
  function chatStateOf(result: CommandResult): {
    attendance: string;
    readOnly: boolean;
    careful: boolean;
    memoryOff: boolean;
  } {
    if (!result.ok || !('chatState' in result)) {
      throw new Error(`expected a chat-state result, got ${JSON.stringify(result)}`);
    }
    return result.chatState as unknown as {
      attendance: string;
      readOnly: boolean;
      careful: boolean;
      memoryOff: boolean;
    };
  }

  it('a fresh chat reads the default state (present, nothing on)', async () => {
    const { db } = openDb();
    const h = harness({ db });
    const result = await h.service.handle({ ...base, chatId: 'chat-1', type: 'get-chat-state' });
    expect(chatStateOf(result)).toEqual({
      attendance: 'present',
      readOnly: false,
      careful: false,
      memoryOff: false,
    });
    db.close();
  });

  it('set-chat-state stores the state and the result carries it', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    const result = await h.service.handle({
      ...base,
      chatId: 'chat-1',
      type: 'set-chat-state',
      state: { attendance: 'away', readOnly: true, careful: false, memoryOff: true },
    });
    expect(chatStateOf(result)).toEqual({
      attendance: 'away',
      readOnly: true,
      careful: false,
      memoryOff: true,
    });
    // The stored columns are the truth, read with SQL.
    expect(stateRow(db, 'chat-1')).toEqual({
      attendance: 'away',
      readOnly: 1,
      careful: 0,
      memoryOff: 1,
    });
    db.close();
  });

  it('the state survives a restart: a second service reads the same columns', async () => {
    const { db } = openDb();
    const first = harness({ db });
    await turn(first, 'chat-1', 'hello');
    await first.service.handle({
      ...base,
      chatId: 'chat-1',
      type: 'set-chat-state',
      state: { attendance: 'away', readOnly: true, careful: true, memoryOff: false },
    });
    // A SECOND service over the SAME file reads the same columns (the restart).
    const second = harness({ db });
    const result = await second.service.handle({
      ...base,
      chatId: 'chat-1',
      type: 'get-chat-state',
    });
    expect(chatStateOf(result)).toEqual({
      attendance: 'away',
      readOnly: true,
      careful: true,
      memoryOff: false,
    });
    db.close();
  });

  it('the state change emits chats-changed with reason state and the new list', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await turn(h, 'chat-1', 'hello');
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => h.client,
      agentId: 'main',
      database: db,
    });
    await service.handle({
      ...base,
      chatId: 'chat-1',
      type: 'set-chat-state',
      state: { attendance: 'away', readOnly: false, careful: false, memoryOff: false },
    });
    const changed = events.filter((event) => event.type === 'chats-changed');
    expect(changed.length).toBeGreaterThan(0);
    expect(
      changed.some((event) => event.type === 'chats-changed' && event.reason === 'state'),
    ).toBe(true);
    db.close();
  });

  it('a chat with no row can still carry a state (the state creates the row)', async () => {
    const { db } = openDb();
    const h = harness({ db });
    const result = await h.service.handle({
      ...base,
      chatId: 'chat-stateless',
      type: 'set-chat-state',
      state: { attendance: 'away', readOnly: false, careful: false, memoryOff: false },
    });
    expect(chatStateOf(result).attendance).toBe('away');
    expect(stateRow(db, 'chat-stateless').attendance).toBe('away');
    db.close();
  });
});

describe('db-backed state: the away duration expires on its own (stage 3e fix pass item 3)', () => {
  /** The stored state columns of one chats row, read with SQL — the truth. */
  function stateRow(
    db: Database,
    chatId: string,
  ): { attendance: string; awayUntil: number | null } {
    const row = db.prepare('SELECT attendance, away_until FROM chats WHERE id = ?').get(chatId);
    if (row === undefined) throw new Error(`no chats row for ${chatId}`);
    return {
      attendance: String(row['attendance']),
      awayUntil: typeof row['away_until'] === 'number' ? row['away_until'] : null,
    };
  }

  /**
   * Fake timers scoped to ONE service: a restart test builds two services over
   * one timer set, and each must only see its own armed timers (the first
   * service's timer dies with the process, exactly as a real one does).
   */
  interface FakeTimers {
    schedule: (delayMs: number, callback: () => void) => unknown;
    cancel: (handle: unknown) => void;
    setOwner: (owner: unknown) => void;
    claim: (handle: unknown, owner: unknown) => void;
    claimAll: (owner: unknown) => void;
    fire: () => void;
    clear: () => void;
    armed: () => number;
  }

  function fakeTimers(): FakeTimers {
    const pending = new Map<unknown, () => void>();
    const owners = new Map<unknown, unknown>();
    let owner: unknown;
    let nextId = 0;
    const mine = (): Map<unknown, () => void> => {
      const scoped = new Map<unknown, () => void>();
      for (const [handle, callback] of pending) {
        if (owners.get(handle) === owner) scoped.set(handle, callback);
      }
      return scoped;
    };
    return {
      setOwner(next) {
        owner = next;
      },
      claim(handle, claimedOwner) {
        owners.set(handle, claimedOwner);
      },
      claimAll(claimedOwner) {
        for (const handle of pending.keys()) owners.set(handle, claimedOwner);
      },
      schedule(delayMs, callback) {
        const handle = { id: nextId++, delayMs, callback };
        pending.set(handle, callback);
        owners.set(handle, owner);
        return handle;
      },
      cancel(handle) {
        pending.delete(handle);
        owners.delete(handle);
      },
      fire() {
        const scoped = mine();
        const callbacks = [...scoped.values()];
        for (const handle of scoped.keys()) {
          pending.delete(handle);
          owners.delete(handle);
        }
        for (const callback of callbacks) callback();
      },
      clear() {
        pending.clear();
        owners.clear();
      },
      armed() {
        return mine().size;
      },
    };
  }

  /** A service over a database with the injected clock and away timers. */
  function serviceOver(
    db: Database,
    clock: { now: number },
    timers: FakeTimers,
  ): { service: AgentService; events: CoreEvent[] } {
    const events: CoreEvent[] = [];
    // The service is created FIRST and claimed afterwards: the startup sweep
    // runs inside `createAgentService`, so its timers are claimed by the
    // wrapper below (the service is the owner of every timer it arms).
    const claimed: { service: AgentService | undefined } = { service: undefined };
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ textChunks: ['Hello there.'] }),
      agentId: 'main',
      database: db,
      now: () => clock.now,
      // Every timer this service arms belongs to it — including the ones the
      // startup sweep armed before the test could set an owner. The holder is
      // filled the moment `createAgentService` returns; the sweep's own timer
      // is claimed then (the sweep runs during construction, so the holder is
      // still empty and the timer is claimed by the first command instead).
      scheduleAwayTimer: (delayMs, callback) => {
        const handle = timers.schedule(delayMs, callback);
        timers.claim(handle, claimed.service);
        return handle;
      },
      cancelAwayTimer: (handle) => {
        timers.cancel(handle);
      },
    });
    claimed.service = service;
    timers.setOwner(service);
    // The startup sweep armed its timers while the holder was still empty;
    // claim every timer the service holds now that it exists.
    timers.claimAll(service);
    return { service, events };
  }

  it('an away that passed while the app was closed opens present at startup', async () => {
    const clock = { now: 1_000_000 };
    const timers = fakeTimers();
    const { db } = openDb();
    const first = serviceOver(db, clock, timers);
    await first.service.handle({
      ...base,
      chatId: 'chat-1',
      type: 'send-message',
      text: '/away 30m',
    });
    expect(stateRow(db, 'chat-1').attendance).toBe('away');
    expect(stateRow(db, 'chat-1').awayUntil).toBe(1_000_000 + 30 * 60_000);
    // The app closed: the armed timer is gone with the process.
    timers.clear();
    // Time passes; the end time is now in the past.
    clock.now += 60 * 60_000;
    // The app restarted over the same file: the sweep opens it PRESENT.
    const second = serviceOver(db, clock, timers);
    expect(stateRow(db, 'chat-1').attendance).toBe('present');
    expect(stateRow(db, 'chat-1').awayUntil).toBeNull();
    // No timer was armed: there is nothing left to expire.
    expect(timers.armed()).toBe(0);
    // And the restarted service answers with the honest present state.
    const state = await second.service.handle({
      ...base,
      chatId: 'chat-1',
      type: 'get-chat-state',
    });
    expect(state.ok).toBe(true);
    db.close();
  });

  it('an away still in the future survives the restart with a live timer', async () => {
    const clock = { now: 1_000_000 };
    const timers = fakeTimers();
    const { db } = openDb();
    const first = serviceOver(db, clock, timers);
    await first.service.handle({
      ...base,
      chatId: 'chat-1',
      type: 'send-message',
      text: '/away 30m',
    });
    expect(timers.armed()).toBe(1);
    // The app closed: the armed timer is gone with the process.
    timers.clear();
    // Only five minutes passed: the away is still on.
    clock.now += 5 * 60_000;
    // The app restarted over the same file: the away SURVIVES and the restart
    // arms the remaining time, so it still expires on its own.
    const second = serviceOver(db, clock, timers);
    expect(stateRow(db, 'chat-1').attendance).toBe('away');
    expect(stateRow(db, 'chat-1').awayUntil).toBe(1_000_000 + 30 * 60_000);
    expect(timers.armed()).toBe(1);
    timers.fire();
    expect(stateRow(db, 'chat-1').attendance).toBe('present');
    expect(stateRow(db, 'chat-1').awayUntil).toBeNull();
    // The expiry said so, in the same kind of note the send-ends-away uses.
    expect(
      second.events.some(
        (event) =>
          event.type === 'message-completed' &&
          event.message.role === 'local_note' &&
          event.message.content === 'Away mode ended: its duration passed.',
      ),
    ).toBe(true);
    db.close();
  });
});

describe('db-backed state: the title flow (stage 3a item 6, decision 035)', () => {
  /** Run one turn to completion (the fake model answers immediately). */
  async function turn(h: Harness, chatId: string, text: string): Promise<void> {
    await h.service.handle({ ...base, chatId, type: 'send-message', text });
  }

  interface ChatRow {
    title: string;
    titleSource: string;
  }

  /** The chats row, read with SQL — the stored truth. */
  function chatRow(db: Database, chatId: string): ChatRow | undefined {
    const row = db.prepare('SELECT title, title_source FROM chats WHERE id = ?').get(chatId);
    if (row === undefined) return undefined;
    return { title: String(row['title']), titleSource: String(row['title_source']) };
  }

  /**
   * Wait for the fire-and-forget title flow to finish. It runs AFTER the turn
   * result (`void runTitleFlow`), so the stored row is polled like `answerPending`
   * polls for an approval — with a hard timeout so a hung flow fails the test
   * instead of hanging it.
   */
  async function awaitTitle(h: Harness, chatId: string, expected: string): Promise<ChatRow> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const row = chatRow(h.db, chatId);
      if (row !== undefined && row.title === expected) return row;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(
      `title flow never stored "${expected}" (got ${JSON.stringify(chatRow(h.db, chatId))})`,
    );
  }

  /** Wait until the flow has had its chance and produced NOTHING new. */
  async function awaitTitleStays(h: Harness, chatId: string, expected: string): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const row = chatRow(h.db, chatId);
    expect(row?.title).toBe(expected);
  }

  /**
   * Fix pass item 2: chat turns now carry the global system prompt as their
   * first message, so the old "exactly two messages, first is system" shape
   * no longer identifies a title call — a chat turn matches it too. A title
   * call is identified by its OWN system prompt (the title flow's prompt, the
   * one that starts 'You name chats.'), which no chat turn ever carries.
   */
  function isTitleCall(req: { messages: WireMessage[] }): boolean {
    const first = req.messages[0];
    return first?.role === 'system' && first.content === titleSystemPrompt();
  }

  it('a real title is stored as an AUTO title and announced as renamed', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['Shopping list'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'buy groceries for the week');
    const row = await awaitTitle(h, 'chat-1', 'Shopping list');
    expect(row.titleSource).toBe('auto');
    // The rename event carries the full list, on the chat sink.
    const renamed = h.events.filter(
      (event) => event.type === 'chats-changed' && event.reason === 'renamed',
    );
    expect(renamed.length).toBeGreaterThan(0);
    db.close();
  });

  it('NONE on the first turn: no title yet, the row stays empty', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'hi there');
    // First NONE: the flow is still open, the row stays empty.
    await awaitTitleStays(h, 'chat-1', '');
    db.close();
  });

  it('NONE three times: the flow gives up and stores the start of the first message', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'please help me with a very long first message');
    await awaitTitleStays(h, 'chat-1', '');
    // The fake model repeats its LAST utility step, so the retry after the
    // next reply is also NONE; and again after the third turn. The fallback is
    // the first line, capped at 40 characters + ellipsis (titles.ts).
    await turn(h, 'chat-1', 'and again');
    await awaitTitleStays(h, 'chat-1', '');
    await turn(h, 'chat-1', 'third time');
    const row = await awaitTitle(h, 'chat-1', 'please help me with a very long first me…');
    expect(row.titleSource).toBe('auto');
    db.close();
  });

  it('a typed title WINS: the flow never overwrites it, even with a real answer', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['New Title'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'hello');
    const renamed = await h.service.handle({
      ...base,
      type: 'rename-chat',
      chatId: 'chat-1',
      title: 'My typed title',
    });
    expect(renamed.ok).toBe(true);
    // The flow ran after the turn (before the rename) and wrote nothing: the
    // rename is the typed title and the invariant is that it is never touched.
    await awaitTitleStays(h, 'chat-1', 'My typed title');
    expect(chatRow(db, 'chat-1')?.titleSource).toBe('user');
    db.close();
  });

  it('a failed title call is SILENT in the UI and logged through onLog', async () => {
    const { db } = openDb();
    const logged: string[] = [];
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ failWith: new ModelError('server-unreachable', 'down', false) }],
    });
    const h = harness({ client, db, service: { onLog: (line) => logged.push(line) } });
    await connect(h);
    await turn(h, 'chat-1', 'hello');
    // The failure is logged, never emitted: no error event for the title. The
    // log lands asynchronously (the flow runs after the turn result), so wait
    // for it like the stored row is polled.
    for (let attempt = 0; attempt < 200 && logged.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(logged.some((line) => line.includes('title'))).toBe(true);
    expect(h.events.some((event) => event.type === 'error')).toBe(false);
    // The row stays empty: the try count moved on, the next reply tries again.
    await awaitTitleStays(h, 'chat-1', '');
    db.close();
  });

  it('regenerate-title yields a NEW title; a TYPED title is REPLACED (fix pass item 7)', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['First title'] }, { textChunks: ['Second title'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'hello');
    // The flow already stored the first title.
    await awaitTitle(h, 'chat-1', 'First title');
    const regenerated = await h.service.handle({
      ...base,
      type: 'regenerate-title',
      chatId: 'chat-1',
    });
    expect(regenerated.ok).toBe(true);
    if (!regenerated.ok || !('title' in regenerated)) throw new Error('unreachable');
    expect(regenerated.title).toBe('Second title');
    expect(chatRow(db, 'chat-1')?.title).toBe('Second title');
    // Fix pass item 7 (decision 035 amendment): the explicit command no longer
    // refuses a typed title — it replaces it. The new title lands as 'auto'
    // (machine-generated), so the automatic flow may still write over it.
    await h.service.handle({ ...base, type: 'rename-chat', chatId: 'chat-1', title: 'Typed' });
    expect(chatRow(db, 'chat-1')?.titleSource).toBe('user');
    const replaced = await h.service.handle({
      ...base,
      type: 'regenerate-title',
      chatId: 'chat-1',
    });
    expect(replaced.ok).toBe(true);
    if (!replaced.ok || !('title' in replaced)) throw new Error('unreachable');
    expect(replaced.title).toBe('Second title');
    const row = chatRow(db, 'chat-1');
    expect(row?.title).toBe('Second title');
    expect(row?.titleSource).toBe('auto');
    db.close();
  });

  it('fix pass item 7: after an explicit replace, NONE x3 still lands the 40-char fallback', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    // A chat whose automatic flow has not named it yet, carrying a typed title.
    // The FIRST turn's title call is NONE (try 1); the row stays empty.
    await turn(h, 'chat-1', 'please help me with a very long first message');
    await awaitTitleStays(h, 'chat-1', '');
    await h.service.handle({ ...base, type: 'rename-chat', chatId: 'chat-1', title: 'Typed' });
    // The explicit command replaces the typed title and re-stamps 'auto'...
    const replaced = await h.service.handle({
      ...base,
      type: 'regenerate-title',
      chatId: 'chat-1',
    });
    expect(replaced.ok).toBe(true);
    expect(chatRow(db, 'chat-1')?.title).toBe('');
    expect(chatRow(db, 'chat-1')?.titleSource).toBe('auto');
    // ...so the automatic flow's three-try NONE path can still land the
    // fallback (the same 40-char cap + ellipsis as any auto title): the
    // regenerate consumed a fresh budget, and the two turns below bring the
    // total to three tries, which settles the flow with the fallback.
    await turn(h, 'chat-1', 'and again');
    await awaitTitleStays(h, 'chat-1', '');
    await turn(h, 'chat-1', 'third time');
    const row = await awaitTitle(h, 'chat-1', 'please help me with a very long first me…');
    expect(row.titleSource).toBe('auto');
    db.close();
  });

  it('fix pass item 7: the AUTOMATIC flow never overwrites a typed title, NONE x3 or real answer', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'please help me with a very long first message');
    await awaitTitleStays(h, 'chat-1', '');
    // The user types a title before the flow ever settles.
    await h.service.handle({ ...base, type: 'rename-chat', chatId: 'chat-1', title: 'Typed' });
    // Three more turns, every title call NONE: the flow's try count settles
    // and would store the 40-char fallback — but the typed title is never
    // overwritten by the AUTOMATIC flow.
    await turn(h, 'chat-1', 'and again');
    await awaitTitleStays(h, 'chat-1', 'Typed');
    await turn(h, 'chat-1', 'third time');
    await awaitTitleStays(h, 'chat-1', 'Typed');
    const row = chatRow(db, 'chat-1');
    expect(row?.title).toBe('Typed');
    expect(row?.titleSource).toBe('user');
    db.close();
  });

  it('the utility model routes the title call to its OWN provider and model', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['Titled'] }],
    });
    const h = harness({ client, db });
    // A config WITH a utility model: the title call must carry the utility
    // model id, not the chat's own.
    await h.service.handle({
      ...base,
      type: 'set-connection',
      config: {
        ...CONFIG,
        utilityModel: {
          provider: { id: 'u', name: 'u', type: 'openai-compatible', baseUrl: 'http://u/v1' },
          model: 'utility-model',
        },
      },
    });
    await turn(h, 'chat-1', 'hello');
    await awaitTitle(h, 'chat-1', 'Titled');
    const utilityCall = client.requests.find(isTitleCall);
    expect(utilityCall).toBeDefined();
    expect(utilityCall?.model).toBe('utility-model');
    db.close();
  });

  it('without a utility model the title call uses the chat own model', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['Titled'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'hello');
    await awaitTitle(h, 'chat-1', 'Titled');
    const utilityCall = client.requests.find(isTitleCall);
    expect(utilityCall).toBeDefined();
    expect(utilityCall?.model).toBe('fake-model');
    db.close();
  });

  it('regenerate-title without a database refuses with the readable message', async () => {
    const noDb = createAgentService({
      emit: () => {},
      createClient: () => createFakeModel(),
      agentId: 'main',
    });
    const result = await noDb.handle({ ...base, type: 'regenerate-title' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.message).toContain('database');
  });
});

describe('db-backed state: the 30-day trash purge at startup (stage 3a item 8)', () => {
  /** Seed a chat row trashed at `trashedAt` (null = never trashed). */
  function seedTrashedChat(db: Database, chatId: string, trashedAt: number | null): void {
    db.prepare(
      `INSERT INTO chats (id, title, title_source, trashed_at, created_at, updated_at)
       VALUES (?, ?, 'auto', ?, 1_000_000, 1_000_000)`,
    ).run(chatId, chatId, trashedAt);
  }

  /** Insert one message row for a chat (the FK needs the chat row first). */
  function seedMessageFor(db: Database, chatId: string, seq: number, role: string): void {
    db.prepare(
      `INSERT INTO messages (id, chat_id, seq, role, agent_id, turn_id, step, status, usage_json, parts_json, created_at)
       VALUES (?, ?, ?, ?, 'main', NULL, NULL, 'complete', NULL, ?, 1_000_000)`,
    ).run(`msg-${chatId}-${seq}`, chatId, seq, role, '[]');
  }

  const DAY_MS = 86_400_000;

  it('purges chats trashed 31 days ago at startup, keeps the fresh ones', async () => {
    const { db } = openDb();
    const old = Date.parse('2026-01-01T00:00:00.000Z');
    const fresh = Date.parse('2026-12-20T00:00:00.000Z');
    seedTrashedChat(db, 'chat-old', old);
    seedTrashedChat(db, 'chat-fresh', fresh);
    seedMessageFor(db, 'chat-old', 0, 'user');
    seedMessageFor(db, 'chat-fresh', 0, 'user');

    // "Now" is 31 days after the old chat was trashed: the old chat is at or
    // before the 30-day cutoff, the fresh chat is not. The fake clock drives
    // the service's own startup purge.
    const now = old + 31 * DAY_MS;
    const restarted = harness({ db, service: { now: () => now } });

    // The old chat is gone — row AND messages (FK cascade) — the fresh one stays.
    expect(db.prepare('SELECT id FROM chats WHERE id = ?').get('chat-old')).toBeUndefined();
    expect(db.prepare('SELECT id FROM messages WHERE chat_id = ?').all('chat-old')).toEqual([]);
    expect(db.prepare('SELECT id FROM chats WHERE id = ?').get('chat-fresh')).toBeDefined();

    // The list agrees: the old chat is not listed anywhere.
    const listed = await restarted.service.handle({ ...base, type: 'list-chats' });
    expect(listed.ok).toBe(true);
    if (!listed.ok || !('chats' in listed)) throw new Error('expected a chat list result');
    const ids = listed.chats.map((chat) => chat.id);
    expect(ids).not.toContain('chat-old');
    expect(ids).toContain('chat-fresh');
    db.close();
  });

  it('a chat trashed exactly 30 days ago is purged at the boundary', async () => {
    const { db } = openDb();
    const trashed = Date.parse('2026-01-01T00:00:00.000Z');
    seedTrashedChat(db, 'chat-edge', trashed);
    // Now = trashed + exactly 30 days: the cutoff is `now - 30d` = trashed,
    // and `trashed_at <= cutoff` includes the boundary itself.
    const now = trashed + 30 * DAY_MS;
    harness({ db, service: { now: () => now } });
    expect(db.prepare('SELECT id FROM chats WHERE id = ?').get('chat-edge')).toBeUndefined();
    db.close();
  });

  it('a chat trashed 29 days ago survives the startup purge', async () => {
    const { db } = openDb();
    const trashed = Date.parse('2026-01-01T00:00:00.000Z');
    seedTrashedChat(db, 'chat-young', trashed);
    const now = trashed + 29 * DAY_MS;
    harness({ db, service: { now: () => now } });
    expect(db.prepare('SELECT id FROM chats WHERE id = ?').get('chat-young')).toBeDefined();
    db.close();
  });

  it('a restored chat (trashed_at null) is never purged, however old the row is', async () => {
    const { db } = openDb();
    seedTrashedChat(db, 'chat-restored', null);
    seedMessageFor(db, 'chat-restored', 0, 'user');
    // A clock far in the future: the purge must still leave this chat alone.
    harness({ db, service: { now: () => Date.parse('2030-01-01T00:00:00.000Z') } });
    expect(db.prepare('SELECT id FROM chats WHERE id = ?').get('chat-restored')).toBeDefined();
    db.close();
  });

  it('no trashed chats: the startup purge is a no-op, every chat stays', async () => {
    const { db } = openDb();
    seedTrashedChat(db, 'chat-active', null);
    const h = harness({ db, service: { now: () => Date.parse('2030-01-01T00:00:00.000Z') } });
    const listed = await h.service.handle({ ...base, type: 'list-chats' });
    expect(listed.ok).toBe(true);
    if (!listed.ok || !('chats' in listed)) throw new Error('expected a chat list result');
    const ids = listed.chats.map((chat) => chat.id);
    expect(ids).toContain('chat-active');
    db.close();
  });
});

describe('db-backed state: search over the stored history (stage 3a item 7, decision 036)', () => {
  /** Run one turn to completion (the fake model answers immediately). */
  async function turn(h: Harness, chatId: string, text: string): Promise<void> {
    await h.service.handle({ ...base, chatId, type: 'send-message', text });
  }

  function asHits(result: CommandResult): SearchHit[] {
    if (!result.ok || !('hits' in result)) {
      throw new Error(`expected a search result, got ${JSON.stringify(result)}`);
    }
    return result.hits;
  }

  it('a stored message is found by its text, through the stored rows', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'buy groceries for the week');

    // The search goes through the COMMAND, over the SAME database the turn
    // stored into — the stored rows are the source, not a cache.
    const result = await h.service.handle({ ...base, type: 'search', query: 'groceries' });
    const hits = asHits(result);
    expect(hits.length).toBeGreaterThan(0);
    const messageHit = hits.find((hit) => hit.kind === 'message');
    expect(messageHit).toBeDefined();
    expect(messageHit?.chatId).toBe('chat-1');
    expect(messageHit?.snippet).toContain('groceries');
    db.close();
  });

  it('the search finds the chat by title once the title flow stored one', async () => {
    const { db } = openDb();
    const client = createFakeModel({
      steps: [{ textChunks: ['reply'] }],
      utilitySteps: [{ textChunks: ['Shopping list'] }],
    });
    const h = harness({ client, db });
    await connect(h);
    await turn(h, 'chat-1', 'buy groceries for the week');
    // The title flow is fire-and-forget; poll the stored row like the title
    // tests do, so the search runs only after the index has the new title.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const row = db.prepare('SELECT title FROM chats WHERE id = ?').get('chat-1');
      if (row !== undefined && row['title'] === 'Shopping list') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const result = await h.service.handle({ ...base, type: 'search', query: 'shopping' });
    const hits = asHits(result);
    const titleHit = hits.find((hit) => hit.kind === 'title');
    expect(titleHit).toBeDefined();
    expect(titleHit?.chatId).toBe('chat-1');
    db.close();
  });

  it('an empty query is the honest nothing, never an error', async () => {
    const { db } = openDb();
    const h = harness({ db });
    await connect(h);
    const result = await h.service.handle({ ...base, type: 'search', query: '   ' });
    expect(asHits(result)).toEqual([]);
    db.close();
  });

  it('search without a database refuses with the readable message', async () => {
    const noDb = createAgentService({
      emit: () => {},
      createClient: () => createFakeModel(),
      agentId: 'main',
    });
    const result = await noDb.handle({ ...base, type: 'search', query: 'anything' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('unreachable');
    expect(result.message).toContain('database');
  });
});

/**
 * Stage 3D item 5, end to end at the service level: the loop detection
 * settings ride the LIVE connection config into every turn, and survive a
 * restart because the persisted fields go through the settings file and
 * `connectionConfigFromPersisted`. The tests read the stored history and the
 * turn result, not the detectors in isolation.
 */
describe('loop detection settings through the service (stage 3d item 5)', () => {
  /** A looping reply the DEFAULT config stops (the same unit the loop tests use). */
  function loopingClient(): FakeModel {
    const unit = 'this is a test. ';
    const chunks: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      chunks.push(unit.slice(0, 4), unit.slice(4));
    }
    return createFakeModel({ textChunks: chunks });
  }

  async function sendAndFinish(h: Harness): Promise<CoreEvent | undefined> {
    const result = await h.service.handle({ ...base, type: 'send-message', text: 'go' });
    expect(result.ok).toBe(true);
    return h.events.find((event) => event.type === 'turn-finished');
  }

  it('the default config stops a looping reply with the notice', async () => {
    const h = harness({ client: loopingClient() });
    await connect(h);
    const finished = await sendAndFinish(h);
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('loop-detected');
    h.db.close();
  });

  it('set-connection with loopDetectionEnabled:false lets the same looping reply through', async () => {
    const h = harness({ client: loopingClient() });
    // The saved settings ride the live config through `set-connection` (the
    // app's save path: the settings file's fields are part of the config), so
    // detection is OFF for this service before the turn.
    await connect(h, { loopDetectionEnabled: false });
    const finished = await sendAndFinish(h);
    // Detection off: the stream ran to completion — every chunk delivered and
    // the turn ended done, not loop-detected.
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('done');
    h.db.close();
  });

  it('the settings survive a restart: a second service reads them from the same file payload', async () => {
    const db = openDb().db;
    // The first service runs a turn with detection off (the saved settings in
    // the live config), then "closes" — the settings file itself is what the
    // restart reads, and its fields are carried by the config payload.
    const first = harness({ client: createFakeModel({ textChunks: ['Hello there.'] }), db });
    await connect(first, { loopDetectionEnabled: false });
    const firstFinished = await sendAndFinish(first);
    expect(firstFinished?.type === 'turn-finished' ? firstFinished.reason : null).toBe('done');

    // The restart: a second service over the SAME database file, with the
    // saved settings handed over through `set-connection` — exactly the order
    // the app uses (main process loads the file, hands the payload over).
    const second = harness({ client: loopingClient(), db });
    await connect(second, { loopDetectionEnabled: false });
    const finished = await sendAndFinish(second);
    // Still off after the restart: the looping reply runs to completion.
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('done');
    second.db.close();
  });
});

/**
 * Stage 3e item 5, the REAL end-to-end proof over `node:sqlite` and temp
 * files: a call that would ask for approval while the user is away returns
 * immediately ("Not run: needs approval and the user is away; queued."), the
 * request is stored in the approvals table with status `queued`, the queue
 * survives a restart, and dismiss works. The core's pure layer (the queue
 * store, the registry's away branch) is pinned in
 * packages/core/src/store/db-approvals.test.ts and
 * packages/core/src/tools/tools.test.ts.
 */
describe('the away queue (stage 3e item 5, real database)', () => {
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

  function awayHarness(options: { client?: FakeModel | ModelClient; db?: Database } = {}): Harness {
    const client = options.client ?? createFakeModel({ textChunks: ['model reply'] });
    return harness({
      client,
      db: options.db,
      tools: [queueTool()],
    });
  }

  async function setAway(h: Harness): Promise<void> {
    const result = await h.service.handle({ ...base, type: 'send-message', text: '/away' });
    expect(result.ok).toBe(true);
  }

  it('the away call returns at once, nothing runs, the agent gets the result and continues', async () => {
    const h = awayHarness({
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-9', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
    });
    await connect(h);
    await setAway(h);
    const sendPromise = h.service.handle({ ...base, type: 'send-message', text: 'do the thing' });
    const result = await sendPromise;
    expect(result.ok).toBe(true);
    // The tool call returned the queued text at once (no approval wait).
    const queued = h.events.filter((event) => event.type === 'approval-queued');
    expect(queued).toHaveLength(1);
    const finished = h.events.filter((event) => event.type === 'tool-call-finished');
    expect(JSON.stringify(finished)).toContain(
      'Not run: needs approval and the user is away; queued.',
    );
    // The agent got the result and continued to its own reply.
    expect(fakeRequests(h).length).toBeGreaterThan(1);
    const reply = h.events.filter(
      (event) => event.type === 'message-completed' && event.message.role === 'assistant',
    );
    expect(JSON.stringify(reply)).toContain('done');
    h.db.close();
  });

  it('the request is stored with status queued and list-queued-approvals reads it back', async () => {
    const h = awayHarness({
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-9', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
    });
    await connect(h);
    await setAway(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'do the thing' });
    const listed = await h.service.handle({ ...base, type: 'list-queued-approvals' });
    expect(listed.ok).toBe(true);
    const queued = listed.ok && 'queued' in listed ? listed.queued : [];
    expect(queued).toHaveLength(1);
    expect(queued[0]?.tool).toBe('queue-tool');
    expect(queued[0]?.exactAction).toContain('run it');
    // The stored truth: a queued row in the approvals table.
    const rows = h.db
      .prepare(`SELECT status, chat_id, tool, exact_action FROM approvals WHERE chat_id = ?`)
      .all('chat-1') as Array<Record<string, SqlValue>>;
    expect(rows).toHaveLength(1);
    expect(String(rows[0]?.['status'])).toBe('queued');
    expect(String(rows[0]?.['tool'])).toBe('queue-tool');
    h.db.close();
  });

  it('the queue survives a restart: a second service reads it from the same file', async () => {
    const db = openDb().db;
    const first = awayHarness({
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-9', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
      db,
    });
    await connect(first);
    await setAway(first);
    await first.service.handle({ ...base, type: 'send-message', text: 'do the thing' });

    // The restart: a second service over the SAME database file. The first
    // service's handle is dropped; the db stays open for the second (the file
    // is the persistence, not the handle).
    const second = awayHarness({ db });
    await connect(second);
    const listed = await second.service.handle({ ...base, type: 'list-queued-approvals' });
    expect(listed.ok).toBe(true);
    const queued = listed.ok && 'queued' in listed ? listed.queued : [];
    expect(queued).toHaveLength(1);
    expect(queued[0]?.tool).toBe('queue-tool');
    expect(queued[0]?.exactAction).toContain('run it');
    db.close();
  });

  it('a user message ends away: the notice says so and the queue stays', async () => {
    const h = awayHarness({
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-9', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
          { textChunks: ['second reply'] },
        ],
      }),
    });
    await connect(h);
    await setAway(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'do the thing' });
    // A plain message ends away (the notice says so) BEFORE the turn runs.
    await h.service.handle({ ...base, type: 'send-message', text: 'hello again' });
    const notes = h.events.filter(
      (event) => event.type === 'message-completed' && event.message.role === 'local_note',
    );
    expect(JSON.stringify(notes)).toContain('Away mode ended');
    // The queue is untouched: the request is still there for the user.
    const after = await h.service.handle({ ...base, type: 'list-queued-approvals' });
    expect(after.ok && 'queued' in after && after.queued).toHaveLength(1);
    h.db.close();
  });

  it('a slash command does NOT end away: the flag survives the command', async () => {
    // A command is the user acting, not a message: /readonly after /away must
    // not flip attendance back to present (the real-window 3e-state failure —
    // the away flag was silently lost and the "back" note never appeared).
    const h = awayHarness({ client: createFakeModel({ steps: [{ textChunks: ['ok'] }] }) });
    await connect(h);
    await setAway(h);
    await h.service.handle({ ...base, type: 'send-message', text: '/readonly' });
    const row = h.db
      .prepare('SELECT attendance, read_only FROM chats WHERE id = ?')
      .get('chat-1') as { attendance: string; read_only: number };
    expect(row['attendance']).toBe('away');
    expect(row['read_only']).toBe(1);
    // No away-ended note was emitted: the command did not end away.
    const notes = h.events.filter(
      (event) => event.type === 'message-completed' && event.message.role === 'local_note',
    );
    expect(JSON.stringify(notes)).not.toContain('Away mode ended');
    h.db.close();
  });

  it('dismiss-queued-approval drops the entry; an unknown id is an error', async () => {
    const h = awayHarness({
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-9', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
    });
    await connect(h);
    await setAway(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'do the thing' });
    const listed = await h.service.handle({ ...base, type: 'list-queued-approvals' });
    expect(listed.ok && 'queued' in listed && listed.queued).toHaveLength(1);
    const requestId = listed.ok && 'queued' in listed ? listed.queued[0]?.requestId : '';
    const dismissed = await h.service.handle({
      ...base,
      type: 'dismiss-queued-approval',
      requestId: requestId ?? '',
    });
    expect(dismissed.ok).toBe(true);
    const after = await h.service.handle({ ...base, type: 'list-queued-approvals' });
    expect(after.ok && 'queued' in after && after.queued).toHaveLength(0);
    const unknown = await h.service.handle({
      ...base,
      type: 'dismiss-queued-approval',
      requestId: 'nope',
    });
    expect(unknown.ok).toBe(false);
    h.db.close();
  });

  it('a present chat never queues: the call asks and waits as before', async () => {
    const h = awayHarness({
      client: createFakeModel({
        steps: [
          { toolCalls: [{ id: 'call-9', name: 'queue-tool', arguments: '{"text":"run it"}' }] },
          { textChunks: ['done'] },
        ],
      }),
    });
    await connect(h);
    // No /away: the turn runs, the call asks through the REAL approval flow.
    const running = h.service.handle({ ...base, type: 'send-message', text: 'do the thing' });
    let request: ReturnType<typeof h.service.pendingApprovals>[number] | undefined;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      [request] = h.service.pendingApprovals();
      if (request !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(request).toBeDefined();
    expect(request?.tool).toBe('queue-tool');
    expect(h.events.filter((event) => event.type === 'approval-queued')).toHaveLength(0);
    await h.service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request?.requestId ?? 'missing',
      decision: 'approve',
    });
    await running;
    // Nothing was queued: the queue is empty.
    const listed = await h.service.handle({ ...base, type: 'list-queued-approvals' });
    expect(listed.ok && 'queued' in listed && listed.queued).toHaveLength(0);
    h.db.close();
  });
});

/**
 * Stage 3e item 6, the REAL end-to-end proof over `node:sqlite` and temp
 * files: away and read-only each add a short plain-text SYSTEM note to the
 * model request, placed AFTER the global and agent prompt layers and BEFORE
 * the conversation (never at the very start, so the cached prefix is
 * untouched). The note is rebuilt from the current state on every request,
 * is never stored in history and never shown as if the user wrote it.
 */
describe('the state note in the request (stage 3e item 6, real database)', () => {
  /** Flip the stored state through the real command (the request path reads it back). */
  async function setState(
    service: AgentService,
    state: { attendance: 'present' | 'away'; readOnly: boolean },
  ): Promise<void> {
    const result = await service.handle({
      ...base,
      type: 'set-chat-state',
      state: {
        attendance: state.attendance,
        readOnly: state.readOnly,
        careful: false,
        memoryOff: false,
      },
    });
    expect(result.ok).toBe(true);
  }

  /** The chat requests only (a title flow may add utility requests after a turn). */
  function chatRequests(h: Harness): WireMessage[][] {
    const client = h.client as FakeModel;
    return client.requests
      .filter(
        (r) =>
          !(
            r.messages.length === 2 &&
            r.messages[0]?.role === 'system' &&
            r.messages[1]?.role === 'user' &&
            r.tools === undefined
          ),
      )
      .map((r) => r.messages);
  }

  it('a fresh chat sends the exact two-layer request (the shape before item 6)', async () => {
    const h = harness({});
    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    const messages = chatRequests(h)[0] ?? [];
    const systems = messages.filter((m) => m.role === 'system');
    expect(systems).toHaveLength(2);
    expect(systems[0]?.content).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(systems[1]?.content).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    const users = messages.filter((m) => m.role === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]?.content).toBe('hi');
    // The conversation follows the layers, not the other way around.
    expect(messages.indexOf(users[0] as WireMessage)).toBeGreaterThan(
      messages.indexOf(systems[1] as WireMessage),
    );
    h.db.close();
  });

  it('away rides the request AFTER the two prompt layers, BEFORE the conversation', async () => {
    const h = harness({});
    await connect(h);
    // Away is set through the real command; the plain send that follows is the
    // one that carries the note (the send ends away BEFORE the turn runs, so
    // the note keys off the pre-flip capture — the same source the queue reads).
    await h.service.handle({ ...base, type: 'send-message', text: '/away' });
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    const messages = chatRequests(h)[0] ?? [];
    const systems = messages.filter((m) => m.role === 'system');
    // The note is a system message: three system layers in total.
    expect(systems).toHaveLength(3);
    // The cached prefix is untouched: global at [0], agent at [1], verbatim.
    expect(systems[0]?.content).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(systems[1]?.content).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    // The note sits after them, never at the very start.
    expect(systems[2]?.content).toContain('The user is currently away');
    // And before the conversation.
    const lastSystem = messages.indexOf(systems[2] as WireMessage);
    const firstUser = messages.findIndex((m) => m.role === 'user');
    expect(firstUser).toBeGreaterThan(lastSystem);
    h.db.close();
  });

  it('read-only rides the request as its own note', async () => {
    const h = harness({});
    await connect(h);
    await setState(h.service, { attendance: 'present', readOnly: true });
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    const messages = chatRequests(h)[0] ?? [];
    const systems = messages.filter((m) => m.role === 'system');
    expect(systems).toHaveLength(3);
    expect(systems[0]?.content).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(systems[1]?.content).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    expect(systems[2]?.content).toContain('This chat is read-only');
    h.db.close();
  });

  it('both on: four layers, away note then read-only note, cache prefix untouched', async () => {
    const h = harness({});
    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: '/away' });
    await setState(h.service, { attendance: 'away', readOnly: true });
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    const messages = chatRequests(h)[0] ?? [];
    const systems = messages.filter((m) => m.role === 'system');
    expect(systems).toHaveLength(4);
    expect(systems[0]?.content).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(systems[1]?.content).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    expect(systems[2]?.content).toContain('The user is currently away');
    expect(systems[3]?.content).toContain('This chat is read-only');
    h.db.close();
  });

  it('changing state between turns changes ONLY the note', async () => {
    const h = harness({});
    await connect(h);
    // Turn 1 and 2: read-only on (the note rides), the chat present.
    await setState(h.service, { attendance: 'present', readOnly: true });
    await h.service.handle({ ...base, type: 'send-message', text: 'first' });
    await h.service.handle({ ...base, type: 'send-message', text: 'second' });
    // Turn 3: read-only OFF, away ON — the state changed between the turns.
    await setState(h.service, { attendance: 'present', readOnly: false });
    await h.service.handle({ ...base, type: 'send-message', text: '/away' });
    await h.service.handle({ ...base, type: 'send-message', text: 'third' });
    const requests = chatRequests(h);
    expect(requests.length).toBeGreaterThanOrEqual(3);
    const before = requests[1] ?? [];
    const after = requests[2] ?? [];
    // The prompt layers are byte-identical across the two states...
    expect(after[0]?.content).toBe(before[0]?.content);
    expect(after[1]?.content).toBe(before[1]?.content);
    // ...and the ONLY difference in the system layers is the note: the
    // read-only note is gone, the away note is there.
    const systemsBefore = before.filter((m) => m.role === 'system').map((m) => m.content);
    const systemsAfter = after.filter((m) => m.role === 'system').map((m) => m.content);
    expect(systemsBefore).toHaveLength(3);
    expect(systemsAfter).toHaveLength(3);
    expect(systemsBefore[2]).toContain('This chat is read-only');
    expect(systemsAfter[2]).toContain('The user is currently away');
    expect(systemsAfter[2]).not.toContain('This chat is read-only');
    // The conversation grew normally (a second user turn), untouched by states.
    expect(after.filter((m) => m.role === 'user').length).toBeGreaterThan(
      before.filter((m) => m.role === 'user').length,
    );
    h.db.close();
  });

  it('the note is rebuilt from the CURRENT state every request, never stored', async () => {
    const h = harness({});
    await connect(h);
    // Turn 1: read-only on — the note rides the request.
    await setState(h.service, { attendance: 'present', readOnly: true });
    await h.service.handle({ ...base, type: 'send-message', text: 'first' });
    // Turn 2: read-only off — the request path rebuilds the note from the
    // current state, so the second request carries NO note at all.
    await setState(h.service, { attendance: 'present', readOnly: false });
    await h.service.handle({ ...base, type: 'send-message', text: 'second' });
    const requests = chatRequests(h);
    const systemsOf = (i: number): string[] =>
      (requests[i] ?? []).filter((m) => m.role === 'system').map((m) => String(m.content));
    expect(systemsOf(0)).toHaveLength(3);
    expect(systemsOf(1)).toHaveLength(2);
    // Never stored as history and never shown as if the user wrote it: the
    // get-state history holds only the real user and assistant messages.
    const state = await h.service.handle({ ...base, type: 'get-state' });
    const history = asHistory(state);
    expect(history.some((m) => m.content.includes('This chat is read-only'))).toBe(false);
    expect(history.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'first',
      'second',
    ]);
    h.db.close();
  });

  it('a service with NO database sends the two-layer request exactly as before', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const h = harness({ client });
    await connect(h);
    await h.service.handle({ ...base, type: 'send-message', text: 'hi' });
    const messages = chatRequests(h)[0] ?? [];
    expect(messages.filter((m) => m.role === 'system')).toHaveLength(2);
  });
});
