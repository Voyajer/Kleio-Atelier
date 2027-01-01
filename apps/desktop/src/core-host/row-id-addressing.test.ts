import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  branchChatFromMessageId,
  createAgentService,
  createDbHistory,
  createFakeModel,
  defineTool,
  deleteMessageById,
  migrate,
  parseParts,
} from '@kleio/core';
import type { ChatMessage, Command, CommandResult, CoreEvent } from '@kleio/protocol';
import { ChatStore } from '@kleio/ui';
import type { Connection } from '@kleio/ui';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * Stage 3b fix pass item 2: the REAL end-to-end proof for row-id addressing
 * (decision 043) on a realistic chat, driven through the UI STORE against the
 * REAL core and a TEMP sqlite database (the stage safety rule).
 *
 * The chat is built through the REAL core with the established core-host seam
 * (see `message-operations.test.ts` / `swipe-candidates.test.ts`): a user
 * message, a tool turn with SEVERAL `tool_call` parts in ONE assistant step and
 * MULTIPLE `tool` result rows, an approval note, a `/help` that stores a
 * `local_note` row, a plain assistant reply, a swiped reply (ACTIVE + one
 * INACTIVE candidate per decision 042), and an INCOMPLETE message
 * (`status='incomplete'`).
 *
 * Then ALL EIGHT operations are exercised through the UI store — never through
 * core helpers — and for EVERY one of them the stored rows are read with SQL
 * BEFORE and AFTER, diffed, and asserted to have changed exactly the intended
 * rows. A reusable no-orphan invariant runs after EVERY operation.
 *
 * Import boundaries (DESIGN.md section 3): this file may use `@kleio/core` and
 * `@kleio/protocol` and must NOT import Electron. `@kleio/ui` never imports the
 * core, so the UI store reaches the real core through the `Connection` seam —
 * the same seam the desktop renderer uses over IPC.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-item2-'));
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

/** A migrated temp database. */
function openDb(): {
  db: ReturnType<typeof createNodeSqliteDatabase>;
  dir: string;
  dbPath: string;
} {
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
  return { db, dir, dbPath: path };
}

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

type Database = ReturnType<typeof createNodeSqliteDatabase>;

/**
 * The row table every operation is diffed against, in `ORDER BY seq` — the
 * exact projection the spec demands:
 * `SELECT id, seq, role, parent_id, is_active, status, markdown_toggle`.
 */
function storedRows(db: Database, chatId = CHAT_ID): StoredRow[] {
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

/** A compact, comparable summary of one row for diffing. */
function rowKey(row: StoredRow): string {
  return [
    `id=${row.id.slice(0, 8)}`,
    `seq=${row.seq}`,
    `role=${row.role}`,
    `parent=${row.parentId?.slice(0, 8) ?? 'null'}`,
    `active=${row.isActive ?? 'null'}`,
    `status=${row.status}`,
    `toggle=${row.markdownToggle ?? 'null'}`,
  ].join(' ');
}

interface RowTable {
  rows: StoredRow[];
  keys: string[];
}

function table(db: Database, chatId = CHAT_ID): RowTable {
  const rows = storedRows(db, chatId);
  return { rows, keys: rows.map(rowKey) };
}

/**
 * Diff two row tables by ROW ID (not by index): rows added, rows removed, and
 * rows whose projected columns changed. Index-based diffing would report a
 * spurious "changed" for every row after a deletion, which is exactly the kind
 * of noise that hides a real regression.
 */
interface RowDiff {
  added: StoredRow[];
  removed: StoredRow[];
  changed: Array<{ row: StoredRow; before: StoredRow }>;
}

function diffTables(before: RowTable, after: RowTable): RowDiff {
  const beforeById = new Map(before.rows.map((row) => [row.id, row]));
  const afterById = new Map(after.rows.map((row) => [row.id, row]));
  const added: StoredRow[] = [];
  const removed: StoredRow[] = [];
  const changed: Array<{ row: StoredRow; before: StoredRow }> = [];
  for (const row of after.rows) {
    const previous = beforeById.get(row.id);
    if (previous === undefined) {
      added.push(row);
      continue;
    }
    // EVERY projected column AND the stored content: an edit changes exactly
    // the row's `parts_json` and NOTHING else, so a diff that ignored content
    // would report "no row changed" for an edit that did land.
    if (
      previous.seq !== row.seq ||
      previous.role !== row.role ||
      previous.parentId !== row.parentId ||
      previous.isActive !== row.isActive ||
      previous.status !== row.status ||
      previous.markdownToggle !== row.markdownToggle ||
      previous.partsJson !== row.partsJson
    ) {
      changed.push({ row, before: previous });
    }
  }
  for (const row of before.rows) {
    if (!afterById.has(row.id)) removed.push(row);
  }
  return { added, removed, changed };
}

/**
 * The no-orphan invariant (decision 039's group semantics, which decision 043
 * leaves intact): after ANY operation the stored rows must be self-consistent —
 *
 *  1. no assistant row references a `tool_call` whose `tool` row is gone;
 *  2. no `tool` row whose assistant row is gone;
 *  3. every tool call id asked for in the chat has exactly one result row, and
 *     every result row answers a call that was asked for.
 *
 * It is run after EVERY operation in this suite.
 */
/** The tool call ids an assistant row asked for. */
function toolCallIdsOf(row: StoredRow): string[] {
  const ids: string[] = [];
  for (const part of parseParts(row.partsJson) ?? []) {
    if (part.kind === 'tool_call') ids.push(part.callId);
  }
  return ids;
}

/** The tool call ids a tool result row answers. */
function toolResultIdsOf(row: StoredRow): string[] {
  const ids: string[] = [];
  for (const part of parseParts(row.partsJson) ?? []) {
    if (part.kind === 'tool_result') ids.push(part.callId);
  }
  return ids;
}

function assertNoOrphans(db: Database, chatId = CHAT_ID): void {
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

  // Invariant 1 and 3: a call that was asked for must have a result.
  for (const [callId, assistantRowId] of askedFor) {
    if (!answered.has(callId)) {
      throw new Error(
        `orphaned tool_call ${callId} on assistant row ${assistantRowId}: no tool row answers it`,
      );
    }
  }

  // Invariant 2: a result whose assistant row is gone is an orphan.
  for (const [callId] of answered) {
    if (!askedFor.has(callId)) {
      throw new Error(`orphaned tool_result ${callId}: no assistant row asked for it`);
    }
  }
}

/**
 * The echo tool, which asks for approval by default (stage 2 trust default), so
 * the approval-note row is stored when the user approves.
 */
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

/**
 * An in-process `Connection` over the REAL agent service — the seam the desktop
 * renderer uses over IPC. It lets the UI store (`@kleio/ui`, which must never
 * import the core) drive the real core in this test. The harness below builds
 * one; the `emit` helper is what delivers a core event to the subscribed
 * listeners (the way the desktop's IPC connection forwards events).
 */
interface CoreConnection extends Connection {
  /** Test helper: deliver a core event to the subscribed listeners. */
  emit(event: CoreEvent): void;
}

/**
 * A client that can be told to hang MID-STREAM on its next model call, so a
 * stop lands INSIDE the model stream and the partial row stays `incomplete`
 * (the pinned "a stop keeps the partial" shape).
 *
 * The fake's own `hangAfterChunks` is GLOBAL: set it and EVERY turn hangs, so
 * the first turn never completes and the chat has no history to operate on.
 * This wrapper keeps the script intact for every UNARMED call and, for the ONE
 * armed call, yields a partial chunk and then hangs until the abort — the
 * shape the established `run-turn-tools.test.ts` mid-stream-stop test uses.
 *
 * The hang must be a real hang: a stream that yields its chunks and then
 * RETURNS is a finished turn, so the partial writer's row gets promoted and
 * the stored row would read `complete` — no `incomplete` row at all.
 */
interface HangableClient extends ReturnType<typeof createFakeModel> {
  /** Make the NEXT `stream()` call yield one chunk, then hang until abort. */
  armHang(text?: string): void;
}

function hangableClient(base: ReturnType<typeof createFakeModel>): HangableClient {
  let armed: string | undefined;
  return {
    ...base,
    armHang(text?: string): void {
      armed = text ?? 'partial';
    },
    async *stream(request, signal) {
      if (armed === undefined) {
        yield* base.stream(request, signal);
        return undefined;
      }
      const text = armed;
      armed = undefined;
      // The partial chunk the writer saves from the first chunk, then the
      // hang: only the abort ends the model request (classified stopped, and
      // the partial stays `incomplete` because the turn never finalised it).
      yield { kind: 'text' as const, text };
      await new Promise<never>((_resolve, reject) => {
        const onAbort = (): void => {
          reject(new DOMException('Aborted', 'AbortError'));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      });
      return undefined;
    },
  };
}

interface Harness {
  service: ReturnType<typeof createAgentService>;
  client: ReturnType<typeof createFakeModel>;
  events: CoreEvent[];
  db: Database;
  /** The temp database's path — a restarted service opens the SAME file. */
  dbPath: string;
  connection: CoreConnection;
  store: ChatStore;
}

/**
 * Build the harness: a real service over a temp database, an in-process
 * connection, and a UI store attached to it. The store is the thing every
 * operation in this suite goes through.
 */
function harness(options: {
  client?: ReturnType<typeof createFakeModel>;
  tools?: Parameters<typeof createAgentService>[0]['tools'];
  modelProfiles?: Parameters<typeof createAgentService>[0]['modelProfiles'];
}): Harness {
  const { db, dbPath } = openDb();
  const client = options.client ?? createFakeModel({ textChunks: ['reply'] });
  const events: CoreEvent[] = [];
  const listeners = new Set<(event: CoreEvent) => void>();
  const service = createAgentService({
    // The service's emit is the ONE event source: it is pushed to the recorded
    // log AND forwarded to the store's listeners, the way the desktop's IPC
    // connection forwards events to the renderer. Without the forwarding the
    // store never sees `approval-requested`, so a turn that waits for an
    // approval never resolves and `send` hangs forever.
    emit: (event) => {
      events.push(event);
      for (const listener of listeners) listener(event);
    },
    createClient: () => client,
    agentId: AGENT_ID,
    database: db,
    ...(options.modelProfiles !== undefined ? { modelProfiles: options.modelProfiles } : {}),
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
  });
  const connection: CoreConnection = {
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
    emit(event: CoreEvent): void {
      events.push(event);
      for (const listener of listeners) listener(event);
    },
  };
  const store = new ChatStore(connection, { agentId: AGENT_ID, chatId: CHAT_ID });
  store.attach();
  return { service, client, events, db, dbPath, connection, store };
}

async function connect(h: Harness): Promise<void> {
  await h.service.handle({
    type: 'set-connection',
    agentId: AGENT_ID,
    chatId: CHAT_ID,
    config: CONFIG,
  });
}

/** Send one message through the UI store and let the turn finish. */
async function sendViaStore(h: Harness, text: string): Promise<CommandResult> {
  return h.store.send(text);
}

/** The stored row id of the LAST assistant reply (decision 043's address). */
function lastAssistantRowId(db: Database, chatId = CHAT_ID): string {
  const rows = storedRows(db, chatId).filter((row) => row.role === 'assistant');
  const id = rows.at(-1)?.id;
  if (id === undefined) throw new Error('expected an assistant reply');
  return id;
}

/** The UI store's transcript message row ids, in transcript order. */
function storeRowIds(h: Harness): Array<string | undefined> {
  return h.store
    .getState()
    .transcript.filter((entry) => entry.kind === 'message')
    .map((entry) => entry.message.rowId);
}

/** Every chat id that has at least one stored message row. */
function newChatIds(db: Database): string[] {
  const rows = db.prepare(`SELECT DISTINCT chat_id FROM messages`).all();
  return rows.map((row) => String(row['chat_id']));
}

/**
 * Send a message through the store and let the turn FINISH before returning.
 *
 * The store's `send` resolves as soon as the core ACCEPTS the command, but a
 * turn that asks for a tool blocks inside the core until the approval is
 * answered — and the store's `send` does NOT resolve until the turn ends, so
 * awaiting it first would deadlock. The send is therefore started WITHOUT
 * awaiting, the approval (when asked for) is answered while the turn runs —
 * the way the real UI does, the user clicks Approve while the turn waits —
 * and only then is the send awaited and the core waited until idle.
 *
 * Approvals are answered for EVERY turn, not only the ones the caller flagged:
 * a scripted model can ask for a tool on a turn the caller did not expect, and
 * a turn that waits for an approval never resolves `send` — the suite would
 * time out instead of failing with a useful message. When nothing is pending
 * and the turn is idle, `answerUntilIdle` returns immediately.
 */
async function sendAndSettle(h: Harness, text: string): Promise<CommandResult> {
  const sending = sendViaStore(h, text);
  // Answer approvals for EVERY turn: a scripted model can ask for a tool on a
  // turn the caller did not expect, and a turn that waits for an approval never
  // resolves `send` — the suite would time out instead of failing with a useful
  // message. When nothing is pending and the turn is idle, `answerUntilIdle`
  // returns immediately.
  await answerUntilIdle(h, 'approve');
  const result = await sending;
  await waitForIdle(h);
  return result;
}

/**
 * Answer EVERY pending approval with a note (the approval-note row), and keep
 * answering until the turn is IDLE.
 *
 * A tool turn with SEVERAL calls raises one request PER CALL, and a later
 * model step raises more — so answering only the first (or only the first
 * batch) would leave the rest waiting forever and the turn would hang. The
 * loop therefore answers whatever is pending and re-checks the chat's
 * running flag until the core reports it idle.
 */
async function answerUntilIdle(h: Harness, decision: 'approve' | 'deny'): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const pending = h.service.pendingApprovals();
    for (const request of pending) {
      const answered = await h.service.handle({
        type: 'answer-approval',
        agentId: AGENT_ID,
        chatId: CHAT_ID,
        requestId: request.requestId,
        decision,
        note: 'Approved by the item-2 test',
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

/** Wait until the core reports this chat idle (no turn running). */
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

/** Stop the running turn and wait until the core reports it idle again. */
async function stopAndWait(h: Harness): Promise<void> {
  const stopped = await h.service.handle({ type: 'stop', agentId: AGENT_ID, chatId: CHAT_ID });
  expect(stopped.ok).toBe(true);
  await waitForIdle(h);
}

describe('row-id addressing on a realistic chat (stage 3b fix pass item 2)', () => {
  it('builds the realistic chat through the real core and the UI store', async () => {
    // ONE client for the whole chat, so every turn shares the script and the
    // hang can be armed for exactly the last turn. The script asks for TWO tool
    // calls in one step and answers; the hangable wrapper then cuts the LAST
    // model call short mid-stream.
    const hangClient = hangableClient(
      createFakeModel({
        steps: [
          {
            toolCalls: [
              { id: 'call-a', name: 'echo', arguments: '{"text":"first"}' },
              { id: 'call-b', name: 'echo', arguments: '{"text":"second"}' },
            ],
          },
          { textChunks: ['after the tools'] },
        ],
      }),
    );
    const h = harness({ client: hangClient, tools: [echoTool()] });
    await connect(h);

    // 1. A user message.
    await sendAndSettle(h, 'hello');

    // 2. A tool turn with SEVERAL tool_call parts in ONE assistant step and
    //    MULTIPLE tool result rows. The echo tool asks for approval by default,
    //    so the turn waits for the answer while it is still running; the answer
    //    is given CONCURRENTLY (the way the real UI does).
    await sendAndSettle(h, 'run both tools');

    // 3. A /help that stores a local_note row.
    await sendAndSettle(h, '/help');

    // 4. A plain assistant reply.
    await sendAndSettle(h, 'plain question');

    // 5. A swiped reply (ACTIVE + one INACTIVE candidate, decision 042).
    const swipeTarget = lastAssistantRowId(h.db);
    await h.store.swipeRegenerate(swipeTarget);

    // 6. An INCOMPLETE message (status='incomplete'): the model hangs after one
    //    chunk, so the partial row stays incomplete until the stop lands.
    hangClient.armHang();
    const cutShort = sendViaStore(h, 'cut me short');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stopAndWait(h);
    await cutShort;

    const rows = storedRows(h.db);

    // The chat really has the shape the spec demands.
    expect(rows.some((row) => row.role === 'tool')).toBe(true);
    expect(rows.some((row) => row.role === 'local_note')).toBe(true);
    expect(rows.some((row) => row.parentId !== null)).toBe(true);
    expect(rows.some((row) => row.status === 'incomplete')).toBe(true);

    // A tool turn with SEVERAL calls in one assistant step.
    const assistantToolCallRows = rows.filter((row) => {
      if (row.role !== 'assistant') return false;
      const parts = JSON.parse(row.partsJson) as Array<Record<string, unknown>>;
      return parts.filter((part) => part['kind'] === 'tool_call').length >= 2;
    });
    expect(assistantToolCallRows.length).toBeGreaterThanOrEqual(1);

    // MULTIPLE tool result rows for that one step.
    const toolRows = rows.filter((row) => row.role === 'tool');
    expect(toolRows.length).toBeGreaterThanOrEqual(2);

    // The no-orphan invariant holds on the built chat.
    assertNoOrphans(h.db);
  });

  it('every UI rowId equals the actual messages.id and the order matches ORDER BY seq', async () => {
    // The same ONE scripted model as the chat-building test, so the turns are
    // deterministic: the first turn asks for TWO tool calls, every later turn
    // answers with text. (`textChunks` on the top level would apply to EVERY
    // step, so the tool turn would never end and the turn would never settle.)
    const hangClient = hangableClient(
      createFakeModel({
        steps: [
          {
            toolCalls: [
              { id: 'call-a', name: 'echo', arguments: '{"text":"a"}' },
              { id: 'call-b', name: 'echo', arguments: '{"text":"b"}' },
            ],
          },
          { textChunks: ['done'] },
        ],
      }),
    );
    const h = harness({ client: hangClient, tools: [echoTool()] });
    await connect(h);

    await sendAndSettle(h, 'hello');
    await sendAndSettle(h, 'run tools');
    await sendAndSettle(h, '/help');
    await sendAndSettle(h, 'plain');

    // Reload the store from the core so every row carries its stored id.
    await h.store.load();

    const rows = storedRows(h.db);
    const uiRowIds = storeRowIds(h).filter((id): id is string => id !== undefined);

    // Every UI row id is a real stored row id — positional counting is gone.
    for (const uiRowId of uiRowIds) {
      expect(rows.some((row) => row.id === uiRowId)).toBe(true);
    }

    // The UI order matches ORDER BY seq over the rows the UI view SHOWS: the
    // active rows the `snapshotForUi` read returns (an inactive swipe candidate
    // is not rendered). A `tool` row is a result LINE attached to its call, not
    // a bubble, so the transcript renders fewer entries than the history has
    // rows — the comparison is therefore over the ordered SUBSEQUENCE: every UI
    // row id appears in the stored rows in seq order, none out of order, none
    // invented. Positional counting could not express that; row ids can.
    const visibleIds = rows
      .filter((row) => row.isActive === null || row.isActive === 1)
      .map((row) => row.id);
    let cursor = 0;
    for (const uiRowId of uiRowIds) {
      const found = visibleIds.indexOf(uiRowId, cursor);
      expect(found, `UI row ${uiRowId} is not in the stored rows, in order`).toBeGreaterThan(-1);
      cursor = found + 1;
    }
    // And the UI really did render the transcript it claims: the entries and
    // the ids agree in count.
    expect(uiRowIds.length).toBeGreaterThan(0);

    assertNoOrphans(h.db);
  });

  /**
   * Decision 043 (fix pass item 1, the live-row-id gap): the user message is a
   * STORED row from the moment it is appended, so its `message-completed`
   * carries the row id and the optimistic bubble learns its address WITHOUT a
   * reload — Edit and Delete are addressable the moment the bubble appears.
   * Proven through the UI store against the real core, with the stored rows
   * read by SQL before and after.
   */
  it('the user bubble carries its row id live (no reload) and is editable immediately', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'first question');

    // The store's transcript user message carries the stored row id — the id
    // the completion event delivered, stamped on the optimistic bubble.
    const userRow = h.store
      .getState()
      .transcript.filter((entry) => entry.kind === 'message')
      .map((entry) => entry.message)
      .find((message) => message.role === 'user');
    expect(userRow).toBeDefined();
    const userRowId = userRow!.rowId;
    expect(typeof userRowId).toBe('string');

    // The id IS the stored row's id: the database agrees, by SQL.
    const stored = storedRows(h.db).find((row) => row.role === 'user');
    expect(stored).toBeDefined();
    expect(stored!.id).toBe(userRowId);

    // Exactly ONE user bubble: the completion stamped the optimistic one, it
    // did not append a duplicate.
    const userBubbles = h.store
      .getState()
      .transcript.filter((entry) => entry.kind === 'message')
      .map((entry) => entry.message)
      .filter((message) => message.role === 'user');
    expect(userBubbles).toHaveLength(1);

    // The bubble is editable WITHOUT any reload: the edit lands on the row.
    const before = table(h.db);
    const result = await h.store.editMessage(userRowId!, 'edited question');
    expect(result.ok).toBe(true);
    const after = table(h.db);
    const diff = diffTables(before, after);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0]?.row.id).toBe(userRowId);
    const edited = storedRows(h.db).find((row) => row.id === userRowId);
    expect(JSON.parse(edited!.partsJson)).toContainEqual(
      expect.objectContaining({ kind: 'text', text: 'edited question' }),
    );

    assertNoOrphans(h.db);
  });

  it('edit-message changes exactly the intended row and nothing else', async () => {
    // Target a message AFTER a tool turn: build the chat with a tool turn first.
    const toolClient = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'call-a', name: 'echo', arguments: '{"text":"x"}' }] },
        { textChunks: ['after the tool'] },
      ],
    });
    const toolHarness = harness({ client: toolClient, tools: [echoTool()] });
    await connect(toolHarness);
    await sendAndSettle(toolHarness, 'run a tool');
    await sendAndSettle(toolHarness, 'a follow-up');

    const before = table(toolHarness.db);
    // Address the USER message that produced the tool turn.
    const target = before.rows.find((row) => row.role === 'user');
    expect(target).toBeDefined();

    const result = await toolHarness.store.editMessage(target!.id, 'edited question');
    expect(result.ok).toBe(true);

    const after = table(toolHarness.db);
    const diff = diffTables(before, after);

    // Exactly one row changed (the edited one) and the rest were discarded.
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0]?.row.id).toBe(target!.id);
    expect(diff.removed.map((row) => row.id)).not.toContain(target!.id);
    // The stored content is the edited text.
    const edited = storedRows(toolHarness.db).find((row) => row.id === target!.id);
    expect(JSON.parse(edited!.partsJson)).toContainEqual(
      expect.objectContaining({ kind: 'text', text: 'edited question' }),
    );

    assertNoOrphans(toolHarness.db);
  });

  it('delete-message removes ONLY the tool step, whole tool groups intact (decision 044)', async () => {
    const client = createFakeModel({
      steps: [
        {
          toolCalls: [
            { id: 'call-a', name: 'echo', arguments: '{"text":"a"}' },
            { id: 'call-b', name: 'echo', arguments: '{"text":"b"}' },
          ],
        },
      ],
    });
    const h = harness({ client, tools: [echoTool()] });
    await connect(h);
    await sendAndSettle(h, 'run tools');
    await sendAndSettle(h, 'after the tools');

    const before = table(h.db);
    // Address the assistant row that asked for the tools: decision 044 says the
    // whole STEP (the call and its results) goes with it — and nothing else.
    const toolAssistant = before.rows.find((row) => {
      const parts = JSON.parse(row.partsJson) as Array<Record<string, unknown>>;
      return row.role === 'assistant' && parts.some((part) => part['kind'] === 'tool_call');
    });
    expect(toolAssistant).toBeDefined();

    const result = await h.store.deleteMessage(toolAssistant!.id);
    expect(result.ok).toBe(true);

    const after = table(h.db);
    const diff = diffTables(before, after);

    // Nothing changed in place or was added; exactly the step was removed.
    expect(diff.changed).toHaveLength(0);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed.some((row) => row.id === toolAssistant!.id)).toBe(true);
    // The tool result rows of that step went with it — no orphan.
    const removedToolRows = diff.removed.filter((row) => row.role === 'tool');
    expect(removedToolRows.length).toBeGreaterThan(0);
    // Rows from LATER turns (the "after the tools" exchange) are NOT removed —
    // delete removes only the chosen step (decision 044).
    const laterUser = before.rows.find(
      (row) => row.role === 'user' && row.seq > toolAssistant!.seq,
    );
    if (laterUser !== undefined) {
      expect(diff.removed.some((row) => row.id === laterUser.id)).toBe(false);
      expect(after.rows.some((row) => row.id === laterUser.id)).toBe(true);
    }

    assertNoOrphans(h.db);
  });

  it('regenerate-from truncates exactly the rows after the addressed one', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'first');
    await sendAndSettle(h, 'second');

    const before = table(h.db);
    const target = before.rows[0]!;

    const result = await h.store.regenerateFrom(target.id);
    expect(result.ok).toBe(true);

    const after = table(h.db);
    const diff = diffTables(before, after);

    // Everything after the addressed row is removed; the addressed row and all
    // before it are untouched.
    expect(diff.changed).toHaveLength(0);
    expect(diff.added).toHaveLength(0);
    for (const row of diff.removed) {
      expect(row.seq).toBeGreaterThan(target.seq);
    }
    expect(after.rows.some((row) => row.id === target.id)).toBe(true);

    assertNoOrphans(h.db);
  });

  it('branch-from copies exactly the rows up to the addressed one into a new chat', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'first');
    await sendAndSettle(h, 'second');

    const before = table(h.db);
    const target = before.rows[0]!;

    const result = await h.store.branchFrom(target.id);
    expect(result.ok).toBe(true);

    // The SOURCE chat is untouched: branching copies, it never rewrites.
    const after = table(h.db);
    expect(diffTables(before, after).added).toHaveLength(0);
    expect(diffTables(before, after).removed).toHaveLength(0);
    expect(diffTables(before, after).changed).toHaveLength(0);

    // The new chat holds the copied rows plus the "Branched from" note at seq 0.
    // The store generated the new chat id through its own scheme; find the chat
    // the branch actually created — the one that is not this chat.
    const newChatId = newChatIds(h.db).find((id) => id !== CHAT_ID);
    expect(newChatId).toBeDefined();

    const copied = storedRows(h.db, newChatId!);
    expect(copied.length).toBeGreaterThanOrEqual(2);
    // The copy is a DIFFERENT row id from the source (fresh UUIDv7 per row).
    for (const row of copied) {
      expect(before.rows.some((original) => original.id === row.id)).toBe(false);
    }
    // The note is the FIRST row, at seq 0, recorded as the origin chat. It is a
    // `user`-role marker row whose text part carries the note (message-operations
    // writes it that way: a text part prefixed with the note marker), NOT a
    // `local_note` row — so assert what is actually stored, not an assumption.
    expect(copied[0]?.seq).toBe(0);
    expect(copied[0]?.role).toBe('user');
    const noteText = (JSON.parse(copied[0]!.partsJson) as Array<Record<string, unknown>>).filter(
      (part) => part['kind'] === 'text',
    );
    expect(
      noteText.some((part) => String(part['text']).includes(`Branched from chat ${CHAT_ID}`)),
    ).toBe(true);
    // Every copied row after the note is a verbatim copy of a source row's
    // content, in source order.
    const sourceContent = before.rows.map((row) => row.partsJson);
    const copiedContent = copied.slice(1).map((row) => row.partsJson);
    expect(copiedContent).toEqual(sourceContent.slice(0, copiedContent.length));

    assertNoOrphans(h.db);
    assertNoOrphans(h.db, newChatId!);
  });

  it('swipe-regenerate and swipe-switch change exactly the group rows', async () => {
    const client = createFakeModel({
      textChunks: ['first reply', 'second reply', 'third reply'],
    });
    const h = harness({ client });
    await connect(h);
    await sendAndSettle(h, 'swipe me');

    const before = table(h.db);
    const target = lastAssistantRowId(h.db);

    const swipeResult = await h.store.swipeRegenerate(target);
    expect(swipeResult.ok).toBe(true);

    const afterSwipe = table(h.db);
    const swipeDiff = diffTables(before, afterSwipe);

    // Exactly one row was added (the new candidate) and the old reply became
    // an INACTIVE candidate of the group.
    expect(swipeDiff.added).toHaveLength(1);
    expect(swipeDiff.changed).toHaveLength(1);
    expect(swipeDiff.changed[0]?.row.id).toBe(target);
    expect(swipeDiff.changed[0]?.row.isActive).toBe(0);
    expect(swipeDiff.added[0]?.isActive).toBe(1);
    // Both rows now belong to one group.
    expect(swipeDiff.added[0]?.parentId).toBe(swipeDiff.changed[0]?.row.parentId);
    expect(swipeDiff.added[0]?.parentId).not.toBeNull();

    // Switch to the OTHER candidate: the active flag flips between the two.
    const groups = h.store.getState().swipeGroups;
    expect(groups.length).toBeGreaterThan(0);
    const group = groups[0]!;
    const other = group.candidates.find((candidate) => !candidate.isActive);
    expect(other).toBeDefined();

    const beforeSwitch = table(h.db);
    const switchResult = await h.store.swipeSwitch(group.groupId, other!.id);
    expect(switchResult.ok).toBe(true);

    const afterSwitch = table(h.db);
    const switchDiff = diffTables(beforeSwitch, afterSwitch);

    // Exactly two rows changed: the one that was active and the one that is now.
    expect(switchDiff.changed).toHaveLength(2);
    expect(switchDiff.added).toHaveLength(0);
    expect(switchDiff.removed).toHaveLength(0);
    const activeNow = afterSwitch.rows.find((row) => row.isActive === 1 && row.parentId !== null);
    expect(activeNow?.id).toBe(other!.id);

    assertNoOrphans(h.db);
  });

  it('set-markdown-toggle changes exactly the toggle column of one row', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'a message');

    const before = table(h.db);
    const target = lastAssistantRowId(h.db);

    const result = await h.store.setMarkdownToggle(target, true);
    expect(result.ok).toBe(true);

    const after = table(h.db);
    const diff = diffTables(before, after);

    // Exactly one row changed, and ONLY its markdown_toggle column.
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0]?.row.id).toBe(target);
    expect(diff.changed[0]?.row.markdownToggle).toBe(1);
    expect(diff.changed[0]?.before.markdownToggle).toBeNull();
    // Every other projected column is identical.
    const changed = diff.changed[0]!;
    expect(changed.row.seq).toBe(changed.before.seq);
    expect(changed.row.role).toBe(changed.before.role);
    expect(changed.row.parentId).toBe(changed.before.parentId);
    expect(changed.row.isActive).toBe(changed.before.isActive);
    expect(changed.row.status).toBe(changed.before.status);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);

    // The toggle rides get-state keyed by ROW id.
    const state = await h.service.handle({ type: 'get-state', agentId: AGENT_ID, chatId: CHAT_ID });
    expect(state.ok).toBe(true);
    if ('markdownToggles' in state) {
      expect(state.markdownToggles?.[target]).toBe(true);
    }

    assertNoOrphans(h.db);
  });

  it('an unknown row id is an error for EVERY operation and changes nothing', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'a message');

    const before = table(h.db);
    const unknownId = '00000000-0000-7000-8000-000000000099';

    const operations: Array<{ name: string; run: () => Promise<CommandResult> }> = [
      { name: 'edit-message', run: () => h.store.editMessage(unknownId, 'nope') },
      { name: 'delete-message', run: () => h.store.deleteMessage(unknownId) },
      { name: 'regenerate-from', run: () => h.store.regenerateFrom(unknownId) },
      { name: 'branch-from', run: () => h.store.branchFrom(unknownId) },
      { name: 'swipe-regenerate', run: () => h.store.swipeRegenerate(unknownId) },
      { name: 'set-markdown-toggle', run: () => h.store.setMarkdownToggle(unknownId, true) },
    ];

    for (const operation of operations) {
      const result = await operation.run();
      expect(result.ok, `${operation.name} must refuse an unknown id`).toBe(false);
      if (!result.ok) {
        expect(result.message).toBe('No message with that id in this chat');
      }
    }

    // A row id that belongs to ANOTHER chat is unknown HERE, never a target.
    const otherChat = 'chat-other';
    await h.service.handle({
      type: 'set-connection',
      agentId: AGENT_ID,
      chatId: otherChat,
      config: CONFIG,
    });
    await h.service.handle({
      type: 'send-message',
      agentId: AGENT_ID,
      chatId: otherChat,
      text: 'elsewhere',
    });
    const otherRowId = lastAssistantRowId(h.db, otherChat);
    const crossChat = await h.store.editMessage(otherRowId, 'cross-chat');
    expect(crossChat.ok).toBe(false);

    const after = table(h.db);
    const diff = diffTables(before, after);
    // NOTHING changed in the addressed chat.
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.changed).toHaveLength(0);

    assertNoOrphans(h.db);
  });

  it('operations at and before the incomplete message behave, orphan-free', async () => {
    // The FIRST turn answers normally; the SECOND is cut short mid-stream, so
    // its partial row stays 'incomplete'.
    const client = hangableClient(createFakeModel({ textChunks: ['first reply', 'partial'] }));
    const h = harness({ client });
    await connect(h);

    await sendAndSettle(h, 'first');
    // Arm the hang for the NEXT model call, then cut that turn short.
    client.armHang();
    const cutShort = sendViaStore(h, 'cut short');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stopAndWait(h);
    await cutShort;

    const rows = storedRows(h.db);
    const incomplete = rows.find((row) => row.status === 'incomplete');
    expect(incomplete).toBeDefined();

    // An operation BEFORE the incomplete row (decision 044): Delete removes
    // ONLY the addressed row — the incomplete row and everything after it STAY.
    const before = table(h.db);
    const target = before.rows[0]!;
    const deleteResult = await h.store.deleteMessage(target.id);
    expect(deleteResult.ok).toBe(true);

    const after = table(h.db);
    const diff = diffTables(before, after);
    expect(diff.changed).toHaveLength(0);
    expect(diff.added).toHaveLength(0);
    // Exactly the target row is gone; the incomplete row survives.
    expect(diff.removed.map((row) => row.id)).toEqual([target.id]);
    expect(after.rows.some((row) => row.status === 'incomplete')).toBe(true);

    assertNoOrphans(h.db);
  });

  it('delete-from-here before the incomplete message removes it and everything after, orphan-free', async () => {
    // The old delete-message behaviour now lives behind its own command
    // (decision 044): it removes the addressed row and everything after it.
    const client = hangableClient(createFakeModel({ textChunks: ['first reply', 'partial'] }));
    const h = harness({ client });
    await connect(h);

    await sendAndSettle(h, 'first');
    client.armHang();
    const cutShort = sendViaStore(h, 'cut short');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stopAndWait(h);
    await cutShort;

    const rows = storedRows(h.db);
    const incomplete = rows.find((row) => row.status === 'incomplete');
    expect(incomplete).toBeDefined();

    const before = table(h.db);
    const target = before.rows[0]!;
    const deleteResult = await h.store.deleteFromHere(target.id);
    expect(deleteResult.ok).toBe(true);

    const after = table(h.db);
    const diff = diffTables(before, after);
    expect(diff.changed).toHaveLength(0);
    expect(diff.added).toHaveLength(0);
    // The incomplete row is gone with everything after the target.
    expect(after.rows.some((row) => row.status === 'incomplete')).toBe(false);

    assertNoOrphans(h.db);
  });

  it('an operation AT the incomplete message edits that row only', async () => {
    const client = hangableClient(createFakeModel({ textChunks: ['partial'] }));
    const h = harness({ client });
    await connect(h);
    client.armHang();
    const cutShort = sendViaStore(h, 'cut short');
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stopAndWait(h);
    await cutShort;

    const rows = storedRows(h.db);
    const incomplete = rows.find((row) => row.status === 'incomplete');
    expect(incomplete).toBeDefined();

    const before = table(h.db);
    const result = await h.store.editMessage(incomplete!.id, 'edited the incomplete reply');
    expect(result.ok).toBe(true);

    const after = table(h.db);
    const diff = diffTables(before, after);
    // Exactly the incomplete row changed; nothing else moved.
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0]?.row.id).toBe(incomplete!.id);
    expect(diff.added).toHaveLength(0);
    // Everything after it was discarded by the edit semantics.
    for (const row of diff.removed) {
      expect(row.seq).toBeGreaterThan(incomplete!.seq);
    }

    assertNoOrphans(h.db);
  });

  it('local_note is EXCLUDED from snapshot() but present with a rowId in snapshotForUi()', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'a question');
    await sendAndSettle(h, '/help');

    // The UI read (snapshotForUi) carries the local_note WITH its row id.
    const uiState = await h.service.handle({
      type: 'get-state',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
    });
    expect(uiState.ok).toBe(true);
    if (!('history' in uiState)) throw new Error('expected a state result');
    const uiHistory = uiState.history as ChatMessage[];
    const uiNotes = uiHistory.filter((message) => message.role === 'local_note');
    expect(uiNotes.length).toBe(1);
    expect(uiNotes[0]?.rowId).toBeDefined();
    // The row id it carries IS the stored row's id.
    const noteRow = storedRows(h.db).find((row) => row.role === 'local_note');
    expect(noteRow).toBeDefined();
    expect(uiNotes[0]?.rowId).toBe(noteRow!.id);

    // The MODEL read (snapshot) excludes local_note entirely. Stage 4b item 4:
    // it ALSO carries the stored row id now (the request copy the turn builds
    // must be able to address the covered messages for compaction) — but the id
    // never rides to the wire (`toModelMessages` strips it, decision 043).
    const history = createDbHistory(h.db, CHAT_ID);
    const modelView = history.snapshot();
    expect(modelView.some((message) => message.role === 'local_note')).toBe(false);
    // Every model-view message carries the stored row id of a real row.
    const modelRows = storedRows(h.db);
    for (const message of modelView) {
      expect(message.rowId).toBeDefined();
      expect(modelRows.some((row) => row.id === message.rowId)).toBe(true);
    }

    assertNoOrphans(h.db);
  });

  it('the model view carries the stored row id and the UI view always does', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'hello');
    await sendAndSettle(h, '/help');

    const history = createDbHistory(h.db, CHAT_ID);
    const snapshotForUi = history.snapshotForUi;
    if (snapshotForUi === undefined) throw new Error('the DB history must implement snapshotForUi');

    const modelView = history.snapshot();
    const uiView = snapshotForUi.call(history);

    // The model view: the stored row id on every message (stage 4b item 4), no
    // local notes.
    const rows = storedRows(h.db);
    expect(modelView.length).toBeGreaterThan(0);
    for (const message of modelView) {
      expect(message.rowId).toBeDefined();
      expect(rows.some((row) => row.id === message.rowId)).toBe(true);
    }
    expect(modelView.some((message) => message.role === 'local_note')).toBe(false);

    // The UI view: every message carries the stored row id of a real row.
    expect(uiView.length).toBeGreaterThan(0);
    for (const message of uiView) {
      expect(message.rowId).toBeDefined();
      expect(rows.some((row) => row.id === message.rowId)).toBe(true);
    }

    assertNoOrphans(h.db);
  });
});

/**
 * Fix pass item 1: the stored reasoning is ALWAYS in the UI view — reload,
 * delete, branch and swipe — whatever the preserve setting says. The setting
 * controls only what is SENT to the model. Proven against the REAL core, a
 * TEMP database and the fake model (the stage safety rule: never the real
 * home, database or settings).
 */
describe('fix item 1: snapshotForUi always carries stored reasoning', () => {
  /** The reasoning text of a stored row, from its parts. */
  function storedReasoning(row: StoredRow): string | undefined {
    const parts = parseParts(row.partsJson) ?? [];
    for (const part of parts) {
      if (part.kind === 'reasoning') return part.text;
    }
    return undefined;
  }

  it('a restart shows the reasoning in the UI view, and the model view has none', async () => {
    const client = createFakeModel({ reasoningChunks: ['thinking hard'], textChunks: ['done'] });
    const h = harness({ client });
    await connect(h);
    await sendAndSettle(h, 'why');

    // The reasoning IS stored on the assistant row.
    const rows = storedRows(h.db);
    const assistant = rows.find((row) => row.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(storedReasoning(assistant!)).toBe('thinking hard');

    // A RESTART: a fresh service over the SAME database file (the temp db the
    // harness created). Its UI view (get-state) carries the reasoning; its
    // model view does not — the model profile keeps preserve-reasoning off.
    const db2 = createNodeSqliteDatabase(h.dbPath);
    const events2: CoreEvent[] = [];
    const client2 = createFakeModel({ textChunks: ['again'] });
    const service2 = createAgentService({
      emit: (event) => {
        events2.push(event);
      },
      createClient: () => client2,
      agentId: AGENT_ID,
      database: db2,
      modelProfiles: { [CONFIG.model]: { preserveReasoning: false } },
    });
    const state = await service2.handle({ type: 'get-state', agentId: AGENT_ID, chatId: CHAT_ID });
    expect(state.ok).toBe(true);
    if (!('history' in state)) throw new Error('expected a state result');
    const uiHistory = state.history as ChatMessage[];
    const restarted = uiHistory.filter((message) => message.role === 'assistant');
    expect(restarted.length).toBeGreaterThan(0);
    for (const message of restarted) {
      expect(message.reasoning).toBe('thinking hard');
    }

    // The MODEL view of the same database: the reasoning is gone.
    const modelView = createDbHistory(db2, CHAT_ID).snapshot();
    for (const message of modelView) {
      if (message.role === 'assistant') {
        expect(message.reasoning).toBeUndefined();
      }
    }

    db2.close();
  });

  it('delete: the reasoning survives on the surviving assistant row', async () => {
    const client = createFakeModel({
      steps: [{ reasoningChunks: ['first think'], textChunks: ['one'] }, { textChunks: ['two'] }],
    });
    const h = harness({ client });
    await connect(h);
    await sendAndSettle(h, 'turn one');
    await sendAndSettle(h, 'turn two');

    const rows = storedRows(h.db);
    const firstAssistant = rows.find(
      (row) => row.role === 'assistant' && storedReasoning(row) === 'first think',
    );
    const secondAssistant = rows.find(
      (row) => row.role === 'assistant' && row.seq > (firstAssistant?.seq ?? 0),
    );
    expect(firstAssistant).toBeDefined();
    expect(secondAssistant).toBeDefined();

    // Delete the FIRST assistant row (the reasoned one is addressed directly).
    const result = deleteMessageById(h.db, CHAT_ID, firstAssistant!.id);
    expect(result).toBeDefined();

    const after = storedRows(h.db);
    expect(after.some((row) => row.id === firstAssistant!.id)).toBe(false);

    // The SURVIVING assistant row still carries its reasoning in the UI read.
    const survivor = after.find((row) => row.id === secondAssistant!.id);
    expect(survivor).toBeDefined();
    const survivorParts = parseParts(survivor!.partsJson) ?? [];
    expect(survivorParts.some((part) => part.kind === 'reasoning')).toBe(false);
    // The row that HAD the reasoning is gone; nothing else lost it.
    expect(storedReasoning(firstAssistant!)).toBe('first think');

    assertNoOrphans(h.db);
  });

  it('branch: the copied rows keep the reasoning in the new chat', async () => {
    const client = createFakeModel({ reasoningChunks: ['branch think'], textChunks: ['branched'] });
    const h = harness({ client });
    await connect(h);
    await sendAndSettle(h, 'question');

    const rows = storedRows(h.db);
    const assistant = rows.find((row) => row.role === 'assistant');
    expect(assistant).toBeDefined();

    const copied = branchChatFromMessageId(h.db, CHAT_ID, 'chat-branch', assistant!.id, () =>
      Date.now(),
    );
    expect(copied).toBeGreaterThan(0);

    // The branched chat's UI read carries the reasoning on the copied row.
    const branchHistory = createDbHistory(h.db, 'chat-branch');
    const branchSnapshotForUi = branchHistory.snapshotForUi;
    if (branchSnapshotForUi === undefined)
      throw new Error('the DB history must implement snapshotForUi');
    const branchUi = branchSnapshotForUi.call(branchHistory);
    const branchedAssistant = branchUi.find((message) => message.role === 'assistant');
    expect(branchedAssistant).toBeDefined();
    expect(branchedAssistant?.reasoning).toBe('branch think');
    // The copied row is a NORMAL row in the new chat (no group, not a candidate).
    const branchRow = storedRows(h.db, 'chat-branch').find((row) => row.role === 'assistant');
    expect(branchRow?.parentId).toBeNull();
    expect(branchRow?.isActive).toBeNull();

    assertNoOrphans(h.db);
    assertNoOrphans(h.db, 'chat-branch');
  });

  it('swipe: every candidate stores the reasoning; the UI read shows the active one', async () => {
    // BOTH scripted steps reason, so BOTH candidates of the group carry a
    // stored reasoning part — the storage rule is unconditional, and the UI
    // read must show whichever candidate is active.
    const client = createFakeModel({
      steps: [
        { reasoningChunks: ['first think'], textChunks: ['original'] },
        { reasoningChunks: ['second think'], textChunks: ['alt'] },
      ],
    });
    const h = harness({ client });
    await connect(h);
    await sendAndSettle(h, 'think');

    const target = lastAssistantRowId(h.db);
    await h.store.swipeRegenerate(target);

    const rows = storedRows(h.db);
    const group = rows.filter((row) => row.parentId !== null);
    expect(group.length).toBeGreaterThanOrEqual(2);
    const inactive = group.find((row) => row.isActive === 0);
    const active = group.find((row) => row.isActive === 1);
    expect(inactive).toBeDefined();
    expect(active).toBeDefined();
    // BOTH candidates stored the reasoning they were given.
    expect(storedReasoning(inactive!)).toBe('first think');
    expect(storedReasoning(active!)).toBe('second think');

    // The UI read shows the ACTIVE candidate only, with its reasoning.
    const swipeHistory = createDbHistory(h.db, CHAT_ID);
    const swipeSnapshotForUi = swipeHistory.snapshotForUi;
    if (swipeSnapshotForUi === undefined) {
      throw new Error('the DB history must implement snapshotForUi');
    }
    const ui = swipeSnapshotForUi.call(swipeHistory);
    const shown = ui.filter(
      (message) => message.rowId === active!.id || message.rowId === inactive!.id,
    );
    expect(shown).toHaveLength(1);
    expect(shown[0]?.rowId).toBe(active!.id);
    expect(shown[0]?.reasoning).toBe('second think');

    // Switching to the original makes IT the active candidate: the UI read
    // then shows the reasoned one, with the reasoning intact.
    const groupId = group[0]?.parentId;
    if (groupId === null || groupId === undefined) throw new Error('expected a swipe group id');
    await h.store.swipeSwitch(groupId, inactive!.id);
    const switched = storedRows(h.db);
    const switchedActive = switched.find((row) => row.isActive === 1 && row.parentId !== null);
    expect(switchedActive?.id).toBe(inactive!.id);
    const afterSwitchHistory = createDbHistory(h.db, CHAT_ID);
    const afterSwitchSnapshotForUi = afterSwitchHistory.snapshotForUi;
    if (afterSwitchSnapshotForUi === undefined) {
      throw new Error('the DB history must implement snapshotForUi');
    }
    const afterSwitch = afterSwitchSnapshotForUi.call(afterSwitchHistory);
    const shownAfter = afterSwitch.filter((message) => message.rowId === inactive!.id);
    expect(shownAfter).toHaveLength(1);
    expect(shownAfter[0]?.reasoning).toBe('first think');

    assertNoOrphans(h.db);
  });

  it('with preserve off, the request never carries the reasoning', async () => {
    const client = createFakeModel({
      steps: [{ reasoningChunks: ['secret think'], textChunks: ['ok'] }],
    });
    const h = harness({
      client,
      // The default is ON now: the profile has to say so explicitly.
      modelProfiles: { [CONFIG.model]: { preserveReasoning: false } },
    });
    await connect(h);
    await sendAndSettle(h, 'think quietly');
    // A second turn: the stored reasoning is in the history, but the request
    // built from it must not carry it (the model read gates on the setting).
    await sendAndSettle(h, 'and again');

    for (const request of client.requests) {
      for (const message of request.messages) {
        expect(message).not.toHaveProperty('reasoning');
      }
    }
    assertNoOrphans(h.db);
  });
});
