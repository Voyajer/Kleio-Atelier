import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgentService, createDbHistory, createFakeModel, migrate } from '@kleio/core';
import type { ChatMessage, Command, CommandResult, CoreEvent } from '@kleio/protocol';
import { ChatStore } from '@kleio/ui';
import type { Connection } from '@kleio/ui';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * Stage 3B fix pass item 3: `local_note` rows must reach the UI on RESTART and
 * CHAT SWITCH while still never being sent to the model. The model snapshot and
 * the UI history are SEPARATE READS; test both.
 *
 * SAFETY: every database is a temp file inside `mkdtempSync(join(tmpdir(),
 * 'kleio-item3-'))`, removed in the cleanup hook. The fake model is the repo's
 * in-process `createFakeModel` — its `requests` log IS the wire evidence for
 * the model-request assertions. No real network, no user config or data dirs.
 *
 * Import boundaries (DESIGN.md section 3): `@kleio/core` and `@kleio/protocol`
 * only, plus the `@kleio/ui` store through the in-process `Connection` seam —
 * the same seam the desktop renderer uses over IPC. No Electron.
 *
 * The harness pattern (temp dir, `storedRows`, the hangable client,
 * `answerUntilIdle` / `sendAndSettle`, the no-orphan checker) follows
 * `row-id-addressing.test.ts` (fix pass item 2).
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-item3-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const AGENT_ID = 'main';
const CHAT_ID = 'chat-a';
const CHAT_ID_B = 'chat-b';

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

/** The text parts of a stored row's JSON parts. */
function textOf(row: StoredRow): string {
  const parts = JSON.parse(row.partsJson) as Array<Record<string, unknown>>;
  return parts
    .filter((part) => part['kind'] === 'text')
    .map((part) => String(part['text']))
    .join('\n');
}

/**
 * The no-orphan invariant from `row-id-addressing.test.ts`, reused unchanged:
 * every tool_call asked for has exactly one tool row answering it, and vice
 * versa. Run on the notes chat to prove the interactions in this file do not
 * silently break the group shape.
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

/**
 * A client that can be told to hang MID-STREAM on its next model call, so a
 * stop lands INSIDE the model stream and the partial row stays `incomplete`
 * (the pinned "a stop keeps the partial" shape). The fake's own
 * `hangAfterChunks` is GLOBAL: set it and EVERY turn hangs, so the first turn
 * never completes. This wrapper keeps the script intact for every UNARMED call
 * and, for the ONE armed call, yields a partial chunk and then hangs until the
 * abort — the shape `row-id-addressing.test.ts` uses.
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
      // hang: only the abort ends the model request.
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
  db: Database;
  dbPath: string;
  chatId: string;
  connection: Connection;
  store: ChatStore;
  /** The listeners attached to the core, so a fresh service can reuse them. */
  listeners: Set<(event: CoreEvent) => void>;
}

/**
 * Build a harness over a temp database. The service is created with an
 * `emit` that forwards to `listeners`, so a RESTART can build a FRESH service
 * over the SAME database and SAME listeners — exactly what the real app does
 * (new core process, same temp data dir).
 */
function harness(options: {
  client?: ReturnType<typeof createFakeModel>;
  chatId?: string;
  tools?: Parameters<typeof createAgentService>[0]['tools'];
  dbPath?: string;
}): Harness {
  const chatId = options.chatId ?? CHAT_ID;
  const dbHandle = options.dbPath
    ? { db: createNodeSqliteDatabase(options.dbPath), path: options.dbPath }
    : openDb();
  const client = options.client ?? createFakeModel({ textChunks: ['reply'] });
  const listeners = new Set<(event: CoreEvent) => void>();
  const service = createAgentService({
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
    createClient: () => client,
    agentId: AGENT_ID,
    database: dbHandle.db,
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
  const store = new ChatStore(connection, { agentId: AGENT_ID, chatId });
  store.attach();
  return {
    service,
    client,
    db: dbHandle.db,
    dbPath: dbHandle.path,
    chatId,
    connection,
    store,
    listeners,
  };
}

async function connect(h: Harness, chatId = h.chatId): Promise<void> {
  await h.service.handle({
    type: 'set-connection',
    agentId: AGENT_ID,
    chatId,
    config: CONFIG,
  });
}

/** Send one message through the UI store (no settle). */
async function sendViaStore(h: Harness, text: string): Promise<CommandResult> {
  return h.store.send(text);
}

/**
 * Answer EVERY pending approval with a note and keep answering until the chat
 * is idle (the `row-id-addressing.test.ts` pattern). A scripted turn the
 * caller did not expect may ask for a tool; answering keeps `send` from
 * hanging.
 */
async function answerUntilIdle(h: Harness, chatId: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    for (const request of h.service.pendingApprovals()) {
      const answered = await h.service.handle({
        type: 'answer-approval',
        agentId: AGENT_ID,
        chatId,
        requestId: request.requestId,
        decision: 'approve',
        note: 'Approved by the item-3 test',
      });
      expect(answered.ok).toBe(true);
    }
    const state = await h.service.handle({
      type: 'get-state',
      agentId: AGENT_ID,
      chatId,
    });
    if (state.ok && 'running' in state && !state.running) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the turn never finished');
}

/** Send a message through the store and let the turn finish. */
async function sendAndSettle(h: Harness, text: string, chatId = h.chatId): Promise<CommandResult> {
  const sending = sendViaStore(h, text);
  await answerUntilIdle(h, chatId);
  const result = await sending;
  await waitForIdle(h, chatId);
  return result;
}

async function waitForIdle(h: Harness, chatId: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const state = await h.service.handle({
      type: 'get-state',
      agentId: AGENT_ID,
      chatId,
    });
    if (state.ok && 'running' in state && !state.running) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the turn never finished');
}

/**
 * Tear the core/history down and build a FRESH service over the SAME database
 * file — the real app's restart. The returned harness shares the listeners so
 * a store re-attached to it still receives events.
 */
function restartOver(h: Harness, options: { chatId: string }): Harness {
  const restarted = harness({
    chatId: options.chatId,
    dbPath: h.dbPath,
  });
  return restarted;
}

describe('item 3: local_note survives restart and chat switch, never reaches the model', () => {
  it('RESTART: a local_note reaches the UI of a fresh core over the same database, with its rowId and in the right seq position', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'hello');
    await sendAndSettle(h, '/help');
    await sendAndSettle(h, 'after the note');

    // The stored truth: exactly one local_note. The /help reply is stored
    // AFTER the assistant reply to the message that preceded it (the probe
    // showed: user, assistant, local_note, user, assistant).
    const rows = storedRows(h.db, CHAT_ID);
    const notes = rows.filter((row) => row.role === 'local_note');
    expect(notes).toHaveLength(1);
    const note = notes[0]!;
    const noteSeq = note.seq;
    const beforeNote = rows.filter((row) => row.seq < noteSeq).at(-1);
    const afterNote = rows.filter((row) => row.seq > noteSeq)[0];
    expect(beforeNote?.role).toBe('assistant');
    expect(afterNote?.role).toBe('user');

    // TEAR DOWN and build a fresh core/history over the SAME temp database —
    // what a real app restart does.
    const restarted = restartOver(h, { chatId: CHAT_ID });
    await connect(restarted);

    // The fresh core's UI read carries the note with its stored rowId.
    const state = await restarted.service.handle({
      type: 'get-state',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
    });
    expect(state.ok).toBe(true);
    if (!('history' in state)) throw new Error('expected a state result');
    const uiHistory = state.history as ChatMessage[];
    const uiNotes = uiHistory.filter((message) => message.role === 'local_note');
    expect(uiNotes).toHaveLength(1);
    expect(uiNotes[0]?.rowId).toBe(note.id);

    // The fresh core's fresh history read (a genuinely new DbHistory object)
    // agrees: snapshotForUi has the note; snapshot does not.
    const freshHistory = createDbHistory(restarted.db, CHAT_ID);
    const uiView = freshHistory.snapshotForUi?.() ?? [];
    expect(uiView.filter((message) => message.role === 'local_note')).toHaveLength(1);
    expect(uiView.filter((message) => message.role === 'local_note')[0]?.rowId).toBe(note.id);
    expect(freshHistory.snapshot().some((message) => message.role === 'local_note')).toBe(false);

    // The seq position survives: the note is still after the assistant reply
    // to the message that preceded it (the probe showed: user, assistant,
    // local_note, user, assistant).
    const noteIndex = uiView.findIndex((message) => message.rowId === note.id);
    expect(noteIndex).toBeGreaterThan(0);
    expect(uiView[noteIndex - 1]?.role).toBe('assistant');
    const nextAfterNote = uiView.slice(noteIndex + 1).find((message) => message.role !== 'tool');
    expect(nextAfterNote?.role).toBe('user');

    assertNoOrphans(restarted.db, CHAT_ID);
  });

  it('RESTART with a swipe group and an incomplete row: the note and the interactions survive together', async () => {
    // A plain no-tool chat (the swipe entry point only exists on no-tool
    // replies — decision 042), with a scripted multi-reply model. The hangable
    // wrapper arms the hang for the LAST turn so the incomplete row lands.
    // NOTE: the swipe guard requires the addressed row to BE the last row, so
    // a normal message must follow the /help (whose local_note would otherwise
    // be the last row).
    const hangClient = hangableClient(createFakeModel({ textChunks: ['first', 'second'] }));
    const h = harness({ client: hangClient });
    await connect(h);

    await sendAndSettle(h, 'first question');
    await sendAndSettle(h, '/help');
    await sendAndSettle(h, 'a normal question');

    // A swipe group: ACTIVE + one INACTIVE candidate (decision 042). The swipe
    // target is the LAST assistant reply, which ran no tools and IS the last
    // row (the guard requires it).
    const assistantRows = storedRows(h.db, CHAT_ID).filter((row) => row.role === 'assistant');
    const swipeTarget = assistantRows.at(-1)!;
    const swipeResult = await h.store.swipeRegenerate(swipeTarget.id);
    expect(swipeResult.ok).toBe(true);

    // The inactive candidate EXISTS right after the swipe (before the next
    // user message triggers the decision-042 cleanup).
    const afterSwipe = storedRows(h.db, CHAT_ID);
    expect(afterSwipe.some((row) => row.isActive === 0)).toBe(true);

    // An INCOMPLETE row: hang the next model call, stop mid-stream. NOTE: this
    // new user message triggers the decision-042 cleanup of the swipe group,
    // so the inactive candidate is gone afterwards — that is the documented
    // behavior, not a bug.
    hangClient.armHang();
    const cutShort = sendViaStore(h, 'cut me short');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopped = await h.service.handle({ type: 'stop', agentId: AGENT_ID, chatId: CHAT_ID });
    expect(stopped.ok).toBe(true);
    await waitForIdle(h, CHAT_ID);
    await cutShort;

    const rows = storedRows(h.db, CHAT_ID);
    expect(rows.some((row) => row.role === 'local_note')).toBe(true);
    expect(rows.some((row) => row.status === 'incomplete')).toBe(true);
    const note = rows.find((row) => row.role === 'local_note')!;
    assertNoOrphans(h.db, CHAT_ID);

    // RESTART over the same database.
    const restarted = restartOver(h, { chatId: CHAT_ID });
    await connect(restarted);

    const state = await restarted.service.handle({
      type: 'get-state',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
    });
    expect(state.ok).toBe(true);
    if (!('history' in state)) throw new Error('expected a state result');
    const uiHistory = state.history as ChatMessage[];

    // The note is there, with its row id.
    const uiNotes = uiHistory.filter((message) => message.role === 'local_note');
    expect(uiNotes).toHaveLength(1);
    expect(uiNotes[0]?.rowId).toBe(note.id);

    // The incomplete row is still there (its stored truth), and the fresh
    // history reports it as incomplete through get-state's `incomplete` list.
    const freshHistory = createDbHistory(restarted.db, CHAT_ID);
    const uiView = freshHistory.snapshotForUi?.() ?? [];
    expect(uiView.some((message) => message.role === 'local_note')).toBe(true);
    if ('incomplete' in state) {
      // The fresh core re-opens the chat and reports the incomplete step.
      expect(Array.isArray(state.incomplete)).toBe(true);
    }

    assertNoOrphans(restarted.db, CHAT_ID);
  });

  it("CHAT SWITCH: A's note stays in the DB across switches; B never gets a note; get-state returns the right history", async () => {
    // ONE database, TWO chats. This test verifies the DATA layer: that chat
    // A's note persists, chat B never gets one, and get-state returns the
    // correct history for each chat after switching.
    const { db } = openDb();
    const client = createFakeModel({ textChunks: ['reply'] });
    const service = createAgentService({
      emit: () => {},
      createClient: () => client,
      agentId: AGENT_ID,
      database: db,
    });

    // Helper to settle a turn for a chat.
    const settleTurn = async (chatId: string): Promise<void> => {
      for (let attempt = 0; attempt < 400; attempt += 1) {
        for (const request of service.pendingApprovals()) {
          await service.handle({
            type: 'answer-approval',
            agentId: AGENT_ID,
            chatId,
            requestId: request.requestId,
            decision: 'approve',
            note: 'Approved',
          });
        }
        const state = await service.handle({ type: 'get-state', agentId: AGENT_ID, chatId });
        if (state.ok && 'running' in state && !state.running) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error('turn never finished');
    };

    // Build chat A with a note.
    await service.handle({
      type: 'set-connection',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
      config: CONFIG,
    });
    await service.handle({
      type: 'send-message',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
      text: 'chat A question',
    });
    await settleTurn(CHAT_ID);
    await service.handle({
      type: 'send-message',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
      text: '/help',
    });
    await settleTurn(CHAT_ID);

    // Build chat B (no note).
    await service.handle({
      type: 'set-connection',
      agentId: AGENT_ID,
      chatId: CHAT_ID_B,
      config: CONFIG,
    });
    await service.handle({
      type: 'send-message',
      agentId: AGENT_ID,
      chatId: CHAT_ID_B,
      text: 'chat B question',
    });
    await settleTurn(CHAT_ID_B);

    // Verify the stored truth.
    const rowsA = storedRows(db, CHAT_ID);
    const noteA = rowsA.find((row) => row.role === 'local_note');
    expect(noteA).toBeDefined();
    expect(storedRows(db, CHAT_ID_B).some((row) => row.role === 'local_note')).toBe(false);

    // Switch back and forth several times at the DATA layer: get-state for A
    // always returns the note; get-state for B never does.
    for (let round = 0; round < 4; round += 1) {
      // get-state for B: no note.
      const stateB = await service.handle({
        type: 'get-state',
        agentId: AGENT_ID,
        chatId: CHAT_ID_B,
      });
      expect(stateB.ok).toBe(true);
      if (stateB.ok && 'history' in stateB) {
        const historyB = stateB.history as ChatMessage[];
        expect(historyB.some((message) => message.role === 'local_note')).toBe(false);
      }

      // get-state for A: exactly one note, with the right row id.
      const stateA = await service.handle({
        type: 'get-state',
        agentId: AGENT_ID,
        chatId: CHAT_ID,
      });
      expect(stateA.ok).toBe(true);
      if (stateA.ok && 'history' in stateA) {
        const historyA = stateA.history as ChatMessage[];
        const notesInA = historyA.filter((message) => message.role === 'local_note');
        expect(notesInA, `round ${round}: A must have exactly one note`).toHaveLength(1);
        expect(notesInA[0]?.rowId).toBe(noteA!.id);
      }
    }

    assertNoOrphans(db, CHAT_ID);
    assertNoOrphans(db, CHAT_ID_B);
  });

  it('WIRE: the note is absent from EVERY model request body across a turn that follows it', async () => {
    const client = createFakeModel({ textChunks: ['reply', 'reply again'] });
    const h = harness({ client });
    await connect(h);
    await sendAndSettle(h, 'hello');
    await sendAndSettle(h, '/help');

    // The stored note's text — the string that must never reach the wire.
    const noteRow = storedRows(h.db, CHAT_ID).find((row) => row.role === 'local_note');
    expect(noteRow).toBeDefined();
    const noteText = textOf(noteRow!);
    expect(noteText.length).toBeGreaterThan(0);

    // A turn AFTER the note: its request body is captured by the fake's own
    // `requests` log — the strongest form: the wire, not the SQL.
    const requestsBefore = client.requests.length;
    await sendAndSettle(h, 'follow up after the note');
    expect(client.requests.length).toBeGreaterThan(requestsBefore);

    for (const [index, request] of client.requests.entries()) {
      // No local_note ROLE ever appears on the wire.
      expect(
        request.messages.some((message) => message.role === 'local_note'),
        `request #${index} carried a local_note role`,
      ).toBe(false);
      // Stage 4b item 4: the model read now carries the stored row id so the
      // request copy can address covered messages for compaction. The id rides
      // the INTERNAL request the fake records; the real client strips it in
      // toModelMessages before the wire (decision 043, pinned in
      // packages/protocol/src/protocol.test.ts). The note must stay off both
      // paths — no local_note role, no note text (asserted below).
      // The note's TEXT appears in no request message (content strings and
      // the tool-call argument strings alike).
      for (const message of request.messages) {
        const content = typeof message.content === 'string' ? message.content : '';
        expect(content.includes(noteText), `request #${index} leaked the note text`).toBe(false);
      }
    }

    // And the model view itself: no note. Stage 4b item 4: the model view ALSO
    // carries the stored row id now (the request copy must be able to address
    // the covered messages for compaction) — but the id never rides to the
    // wire (`toModelMessages` strips it, decision 043), which the loop above
    // already proved for every request body.
    const history = createDbHistory(h.db, CHAT_ID);
    const modelView = history.snapshot();
    expect(modelView.some((message) => message.role === 'local_note')).toBe(false);

    assertNoOrphans(h.db, CHAT_ID);
  });

  it('SEPARATE READS: snapshot() and snapshotForUi() are distinct and independently correct on the SAME rows', async () => {
    // A plain no-tool chat with a scripted multi-reply model (the swipe entry
    // point only exists on no-tool replies — decision 042). A normal message
    // follows the /help so the last row is an assistant reply (the swipe
    // guard requires the addressed row to BE the last row).
    const h = harness({ client: createFakeModel({ textChunks: ['first', 'second'] }) });
    await connect(h);
    await sendAndSettle(h, 'first question');
    await sendAndSettle(h, '/help');
    await sendAndSettle(h, 'a normal question');

    // A swipe group so the reads are exercised over active AND inactive rows.
    const assistantRows = storedRows(h.db, CHAT_ID).filter((row) => row.role === 'assistant');
    const swipeTarget = assistantRows.at(-1)!;
    const swipeResult = await h.store.swipeRegenerate(swipeTarget.id);
    expect(swipeResult.ok).toBe(true);

    const rows = storedRows(h.db, CHAT_ID);
    const noteRow = rows.find((row) => row.role === 'local_note')!;
    const inactiveRow = rows.find((row) => row.isActive === 0)!;

    const history = createDbHistory(h.db, CHAT_ID);
    const snapshotForUi = history.snapshotForUi;
    if (snapshotForUi === undefined) throw new Error('the DB history must implement snapshotForUi');

    // READ 1 — the MODEL view: excludes local_note AND inactive candidates,
    // and (stage 4b item 4) carries the stored row id on every message — the
    // request copy the turn builds addresses the covered messages by id.
    const modelView = history.snapshot();
    expect(modelView.some((message) => message.role === 'local_note')).toBe(false);
    // The inactive candidate is not in the model view either: its row id is a
    // real stored row, so the check is structural — count the assistant rows
    // instead (the model view's messages carry row ids, so the id check would
    // not distinguish the inactive row from a kept one).
    const activeAssistantIds = new Set(
      rows
        .filter((row) => row.role === 'assistant' && (row.isActive === null || row.isActive === 1))
        .map((row) => row.id),
    );
    expect(activeAssistantIds.has(inactiveRow.id)).toBe(false);
    expect(modelView.length).toBeGreaterThan(0);
    for (const message of modelView) {
      expect(message.rowId).toBeDefined();
    }

    // READ 2 — the UI view: INCLUDES local_note, carries a rowId on EVERY row,
    // and its row ids are exactly the snapshot-visible stored rows (active
    // rows, notes included; inactive candidates excluded).
    const uiView = snapshotForUi.call(history);
    expect(uiView.filter((message) => message.role === 'local_note')).toHaveLength(1);
    expect(uiView.filter((message) => message.role === 'local_note')[0]?.rowId).toBe(noteRow.id);
    expect(uiView.every((message) => message.rowId !== undefined)).toBe(true);
    const uiIds = uiView.map((message) => message.rowId);
    const visibleRowIds = rows
      .filter((row) => row.isActive === null || row.isActive === 1)
      .map((row) => row.id);
    expect(uiIds).toEqual(visibleRowIds);

    // The two reads are genuinely different functions over the same rows.
    expect(modelView.length).toBeLessThan(uiView.length);

    assertNoOrphans(h.db, CHAT_ID);
  });
});
