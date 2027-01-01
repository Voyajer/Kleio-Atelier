import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentService,
  createFakeModel,
  defineTool,
  getTextContent,
  migrate,
  parseParts,
  type WireMessage,
} from '@kleio/core';
import type { Command, CommandResult, CoreEvent } from '@kleio/protocol';
import { ChatStore } from '@kleio/ui';
import type { Connection } from '@kleio/ui';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * Part A item A3 (decision 044): the next model request stays VALID after any
 * deletion. Deleting one message can leave two user messages, two assistant
 * messages, a chat that starts with an assistant message, or an orphan tool
 * result in the stored history. The core repairs the REQUEST (not the stored
 * rows, not the UI view) with `normaliseRequestMessages`.
 *
 * This is the end-to-end proof against the REAL core and a TEMP sqlite
 * database (the stage safety rule): the chat is built through the real core,
 * messages are deleted through the UI store, the stored rows are read with SQL
 * before and after, and the EXACT request the fake server receives after each
 * deletion is asserted to be well-formed.
 *
 * Import boundaries (DESIGN.md section 3): `@kleio/core` and `@kleio/protocol`
 * only; no Electron. `@kleio/ui` reaches the real core through the `Connection`
 * seam, the same seam the desktop renderer uses over IPC.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-a3-'));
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

type Database = ReturnType<typeof createNodeSqliteDatabase>;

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
  seq: number;
  role: string;
  parentId: string | null;
  isActive: number | null;
  partsJson: string;
}

function storedRows(db: Database, chatId = CHAT_ID): StoredRow[] {
  const rows = db
    .prepare(
      `SELECT id, seq, role, parent_id, is_active, parts_json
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
    partsJson: String(row['parts_json']),
  }));
}

/** The text of a stored row's first text part. */
function textOf(row: StoredRow): string {
  const parts = parseParts(row.partsJson) ?? [];
  const text = parts.find((part) => part.kind === 'text');
  return text !== undefined && text.kind === 'text' ? text.text : '';
}

/**
 * The well-formedness invariant for a request the server must accept (the
 * A3 property): no two adjacent same-role user/assistant messages, no assistant
 * message before the first user message, and every tool result answered by a
 * preceding assistant tool_calls entry.
 */
function assertRequestWellFormed(messages: readonly WireMessage[]): void {
  let seenUser = false;
  let lastAssistantIds: Set<string> | undefined;
  let previous: WireMessage | undefined;
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (!seenUser && message.role === 'assistant') {
      throw new Error('request starts with an assistant message before any user message');
    }
    if (message.role === 'user') seenUser = true;
    if (
      previous !== undefined &&
      (message.role === 'user' || message.role === 'assistant') &&
      previous.role === message.role &&
      !hasToolCalls(previous) &&
      !hasToolCalls(message)
    ) {
      throw new Error(`two adjacent ${message.role} messages in the request`);
    }
    if (message.role === 'assistant') {
      lastAssistantIds = hasToolCalls(message) ? calledIds(message) : undefined;
    }
    if (message.role === 'tool') {
      const callId = message.tool_call_id;
      if (callId === undefined || lastAssistantIds === undefined || !lastAssistantIds.has(callId)) {
        throw new Error(`orphan tool result ${callId ?? '(no id)'} in the request`);
      }
    }
    previous = message;
  }
}

function hasToolCalls(message: WireMessage): boolean {
  return message.tool_calls !== undefined && message.tool_calls.length > 0;
}

function calledIds(message: WireMessage): Set<string> {
  const ids = new Set<string>();
  if (message.tool_calls !== undefined) {
    for (const call of message.tool_calls) ids.add(call.id);
  }
  return ids;
}

/** The echo tool (asks for approval by default, so a note row is stored). */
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

interface CoreConnection extends Connection {
  emit(event: CoreEvent): void;
}

interface Harness {
  service: ReturnType<typeof createAgentService>;
  client: ReturnType<typeof createFakeModel>;
  events: CoreEvent[];
  db: Database;
  connection: CoreConnection;
  store: ChatStore;
}

function harness(options: {
  client?: ReturnType<typeof createFakeModel>;
  tools?: Parameters<typeof createAgentService>[0]['tools'];
  /** Extra options for createAgentService (the attachment-removal callbacks). */
  service?: Partial<Parameters<typeof createAgentService>[0]>;
}): Harness {
  const db = openDb();
  const client = options.client ?? createFakeModel({ textChunks: ['reply'] });
  const events: CoreEvent[] = [];
  const listeners = new Set<(event: CoreEvent) => void>();
  const { service: extraService, ...rest } = options;
  const service = createAgentService({
    emit: (event) => {
      events.push(event);
      for (const listener of listeners) listener(event);
    },
    createClient: () => client,
    agentId: AGENT_ID,
    database: db,
    ...(rest.tools !== undefined ? { tools: rest.tools } : {}),
    ...(extraService ?? {}),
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
  return { service, client, events, db, connection, store };
}

async function connect(h: Harness): Promise<void> {
  await h.service.handle({
    type: 'set-connection',
    agentId: AGENT_ID,
    chatId: CHAT_ID,
    config: CONFIG,
  });
}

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
        note: 'Approved by the A3 test',
      });
      expect(answered.ok).toBe(true);
    }
    const state = await h.service.handle({ type: 'get-state', agentId: AGENT_ID, chatId: CHAT_ID });
    if (state.ok && 'running' in state && !state.running) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the turn never finished');
}

async function sendAndSettle(h: Harness, text: string): Promise<CommandResult> {
  const sending = h.store.send(text);
  await answerUntilIdle(h, 'approve');
  const result = await sending;
  await answerUntilIdle(h, 'approve');
  return result;
}

/** The messages of the LAST request the fake server received. */
function lastRequestMessages(h: Harness): WireMessage[] {
  const last = h.client.requests.at(-1);
  if (last === undefined) throw new Error('the fake server received no request');
  return last.messages;
}

describe('A3: the next model request stays valid after any deletion (decision 044)', () => {
  it('deleting in the MIDDLE leaves a valid request and the neighbours stored', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'first');
    await sendAndSettle(h, 'second');
    await sendAndSettle(h, 'third');

    const before = storedRows(h.db);
    expect(before).toHaveLength(6);
    // Delete the MIDDLE user message ("second").
    const middleUser = before.find((row) => row.role === 'user' && textOf(row) === 'second');
    expect(middleUser).toBeDefined();
    if (middleUser === undefined) throw new Error('the middle user message is missing');
    const result = await h.store.deleteMessage(middleUser.id);
    expect(result.ok).toBe(true);

    // Stored rows: only the addressed row is gone; the rest is untouched.
    const after = storedRows(h.db);
    expect(after).toHaveLength(5);
    expect(after.some((row) => row.id === middleUser.id)).toBe(false);
    // Every row that was NOT the addressed one is still there, unchanged.
    const remainingTexts = after.map(textOf);
    expect(remainingTexts).toContain('first');
    expect(remainingTexts).toContain('third');
    expect(remainingTexts.filter((text) => text === 'reply').length).toBeGreaterThanOrEqual(2);
    // The next request is well-formed: no two users, no leading assistant, no
    // orphan tool result. Deleting the middle user leaves two assistant
    // messages in a row — the repair merges them (the "reply\nreply" above).
    await sendAndSettle(h, 'fourth');
    const request = lastRequestMessages(h);
    assertRequestWellFormed(request);
    // The merged assistant message carries the reply twice (the repair merged
    // the two consecutive assistant replies the deletion left in a row).
    const assistantTexts = request
      .filter((message) => message.role === 'assistant')
      .map((m) => getTextContent(m));
    expect(
      assistantTexts.some(
        (text) => text.split('\n').filter((part) => part === 'reply').length >= 2,
      ),
    ).toBe(true);
  });

  it('deleting at the START leaves a valid request (no leading assistant)', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'first');
    await sendAndSettle(h, 'second');

    const before = storedRows(h.db);
    // Delete the FIRST user message: the chat would start with its reply.
    const firstUser = before.find((row) => row.role === 'user' && textOf(row) === 'first');
    expect(firstUser).toBeDefined();
    const result = await h.store.deleteMessage(firstUser!.id);
    expect(result.ok).toBe(true);

    const after = storedRows(h.db);
    expect(after.some((row) => row.id === firstUser!.id)).toBe(false);
    // The reply to the deleted message is STILL stored (delete removes only the
    // chosen message), so the stored history now starts with an assistant row.
    expect(after[0]?.role).toBe('assistant');

    // The next request must not start with that assistant message.
    await sendAndSettle(h, 'third');
    const request = lastRequestMessages(h);
    assertRequestWellFormed(request);
    // No assistant message before the first user message in the request.
    const firstUserIndex = request.findIndex((message) => message.role === 'user');
    const firstAssistantIndex = request.findIndex((message) => message.role === 'assistant');
    expect(
      firstAssistantIndex === -1 || firstUserIndex === -1 || firstUserIndex < firstAssistantIndex,
    ).toBe(true);
  });

  it('deleting at the END leaves a valid request', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'first');
    await sendAndSettle(h, 'second');

    const before = storedRows(h.db);
    const lastUser = [...before].reverse().find((row) => row.role === 'user');
    expect(lastUser).toBeDefined();
    const result = await h.store.deleteMessage(lastUser!.id);
    expect(result.ok).toBe(true);

    const after = storedRows(h.db);
    expect(after.some((row) => row.id === lastUser!.id)).toBe(false);

    await sendAndSettle(h, 'third');
    assertRequestWellFormed(lastRequestMessages(h));
  });

  it('deleting around a TOOL STEP removes the whole step and keeps the request valid', async () => {
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'call-a', name: 'echo', arguments: '{"text":"a"}' }] },
        { textChunks: ['tool done'] },
        { textChunks: ['plain reply'] },
      ],
    });
    const h = harness({ client, tools: [echoTool()] });
    await connect(h);
    await sendAndSettle(h, 'run the tool');
    await sendAndSettle(h, 'after the tool');

    const before = storedRows(h.db);
    // The assistant row that asked for the tool, and its result row.
    const toolCallRow = before.find((row) => {
      const parts = parseParts(row.partsJson) ?? [];
      return row.role === 'assistant' && parts.some((part) => part.kind === 'tool_call');
    });
    expect(toolCallRow).toBeDefined();

    // Delete the CALL row: the whole step (call + result) goes, nothing else.
    const result = await h.store.deleteMessage(toolCallRow!.id);
    expect(result.ok).toBe(true);

    const after = storedRows(h.db);
    expect(after.some((row) => row.id === toolCallRow!.id)).toBe(false);
    // No orphan: every stored tool result still has its call.
    const askedFor = new Set<string>();
    const answered = new Set<string>();
    for (const row of after) {
      for (const part of parseParts(row.partsJson) ?? []) {
        if (part.kind === 'tool_call') askedFor.add(part.callId);
        if (part.kind === 'tool_result') answered.add(part.callId);
      }
    }
    for (const callId of askedFor) expect(answered.has(callId)).toBe(true);
    for (const callId of answered) expect(askedFor.has(callId)).toBe(true);

    // The next request is well-formed (no orphan tool result from the deleted
    // step's counterpart, no adjacent same-role run).
    await sendAndSettle(h, 'one more');
    assertRequestWellFormed(lastRequestMessages(h));
  });

  it('deleting a message around local_notes keeps the request valid (notes never sent)', async () => {
    const h = harness({});
    await connect(h);
    // A slash command stores a local_note row between the messages.
    await h.service.handle({
      type: 'send-message',
      agentId: AGENT_ID,
      chatId: CHAT_ID,
      text: '/help',
    });
    await answerUntilIdle(h, 'approve');
    await sendAndSettle(h, 'first');
    await sendAndSettle(h, 'second');

    const before = storedRows(h.db);
    expect(before.some((row) => row.role === 'local_note')).toBe(true);

    // Delete the first user message; the note stays (it is not part of the step).
    const firstUser = before.find((row) => row.role === 'user' && textOf(row) === 'first');
    expect(firstUser).toBeDefined();
    const result = await h.store.deleteMessage(firstUser!.id);
    expect(result.ok).toBe(true);

    const after = storedRows(h.db);
    expect(after.some((row) => row.role === 'local_note')).toBe(true);

    await sendAndSettle(h, 'third');
    const request = lastRequestMessages(h);
    assertRequestWellFormed(request);
    // The local_note is NEVER in the request (it is not sent to the model).
    expect(request.some((message) => message.role === 'local_note')).toBe(false);
  });

  it('deleting a swiped reply removes all candidates and keeps the request valid', async () => {
    const client = createFakeModel({ textChunks: ['reply one', 'reply two', 'reply three'] });
    const h = harness({ client });
    await connect(h);
    await sendAndSettle(h, 'first');
    // Swipe the latest reply: it becomes a group with two candidates. The next
    // user message would discard the inactive candidate (decision 042), so the
    // deletion is exercised BEFORE sending another message.
    const swipe = await h.store.swipeRegenerate(lastAssistantRowId(h.db));
    expect(swipe.ok).toBe(true);

    const before = storedRows(h.db);
    const candidates = before.filter((row) => row.parentId !== null);
    expect(candidates.length).toBeGreaterThanOrEqual(2);

    // Delete the ACTIVE candidate: the whole group goes — all candidates.
    const active = candidates.find((row) => row.isActive === 1);
    expect(active).toBeDefined();
    const result = await h.store.deleteMessage(active!.id);
    expect(result.ok).toBe(true);

    const after = storedRows(h.db);
    for (const candidate of candidates) {
      expect(after.some((row) => row.id === candidate.id)).toBe(false);
    }
    // The user message that produced the group is untouched.
    expect(after.some((row) => row.role === 'user' && textOf(row) === 'first')).toBe(true);

    // The next request is well-formed (the group's removal left no orphan).
    await sendAndSettle(h, 'second');
    assertRequestWellFormed(lastRequestMessages(h));
  });

  // Stage 3c (decision 044's consequence): deleting a message removes the
  // attachment FILES it orphaned — the image can never ride the context window
  // again through a file nothing in the history points at. A file another
  // surviving message still references is NOT removed (the CRITICAL half).
  describe('attachment cleanup on delete-message (stage 3c)', () => {
    const ref = {
      name: 'photo.png',
      mime: 'image/png' as const,
      size: 68,
      hash: 'a'.repeat(64),
    };

    /** A vision-capable fake, so an image send passes the no-vision gate. */
    function visionClient(): ReturnType<typeof createFakeModel> {
      return createFakeModel({ textChunks: ['reply'], capabilities: { vision: true } });
    }

    it('deleting the only carrier calls the removal for its attachment', async () => {
      const removed: Array<{ chatId: string; fileName: string }> = [];
      const h = harness({
        client: visionClient(),
        service: {
          onAttachmentFileRemoved: (chatId, fileName) => {
            removed.push({ chatId, fileName });
          },
        },
      });
      await connect(h);
      h.store.addPendingAttachment(ref);
      await sendAndSettle(h, 'look at this');

      const before = storedRows(h.db);
      const carrier = before.find((row) => row.role === 'user' && textOf(row) === 'look at this');
      expect(carrier).toBeDefined();
      const result = await h.store.deleteMessage(carrier!.id);
      expect(result.ok).toBe(true);

      // Nothing else references photo.png, so the removal fired for it.
      expect(removed).toEqual([{ chatId: CHAT_ID, fileName: 'photo.png' }]);
    });

    it('deleting one of two carriers does NOT remove the shared file', async () => {
      // The CRITICAL case: two messages carry the same attachment. Deleting
      // ONE must leave the file alone — the survivor's wire rebuild reads it.
      const removed: Array<{ chatId: string; fileName: string }> = [];
      const h = harness({
        client: visionClient(),
        service: {
          onAttachmentFileRemoved: (chatId, fileName) => {
            removed.push({ chatId, fileName });
          },
        },
      });
      await connect(h);
      h.store.addPendingAttachment(ref);
      await sendAndSettle(h, 'first');
      h.store.addPendingAttachment(ref);
      await sendAndSettle(h, 'again');

      const before = storedRows(h.db);
      const carriers = before.filter(
        (row) => row.role === 'user' && row.partsJson.includes('photo.png'),
      );
      expect(carriers).toHaveLength(2);
      const result = await h.store.deleteMessage(carriers[0]!.id);
      expect(result.ok).toBe(true);

      // No removal: the surviving message still references the file.
      expect(removed).toEqual([]);
      // And the survivor's stored row still carries the reference.
      const after = storedRows(h.db);
      const survivor = after.find((row) => row.role === 'user' && textOf(row) === 'again');
      expect(survivor).toBeDefined();
      expect(survivor!.partsJson).toContain('photo.png');
    });

    it('deleting the LAST carrier removes the file', async () => {
      const removed: Array<{ chatId: string; fileName: string }> = [];
      const h = harness({
        client: visionClient(),
        service: {
          onAttachmentFileRemoved: (chatId, fileName) => {
            removed.push({ chatId, fileName });
          },
        },
      });
      await connect(h);
      h.store.addPendingAttachment(ref);
      await sendAndSettle(h, 'first');
      h.store.addPendingAttachment(ref);
      await sendAndSettle(h, 'again');

      const before = storedRows(h.db);
      const carriers = before.filter(
        (row) => row.role === 'user' && row.partsJson.includes('photo.png'),
      );
      expect(carriers).toHaveLength(2);
      // Delete BOTH carriers, one at a time.
      expect((await h.store.deleteMessage(carriers[0]!.id)).ok).toBe(true);
      expect(removed).toEqual([]); // the second carrier still references it
      const afterFirst = storedRows(h.db);
      const lastCarrier = afterFirst.find(
        (row) => row.role === 'user' && row.partsJson.includes('photo.png'),
      );
      expect(lastCarrier).toBeDefined();
      expect((await h.store.deleteMessage(lastCarrier!.id)).ok).toBe(true);

      // Now nothing references it: the removal fired.
      expect(removed).toEqual([{ chatId: CHAT_ID, fileName: 'photo.png' }]);
    });

    it('a plain text deletion never calls the removal', async () => {
      const removed: Array<{ chatId: string; fileName: string }> = [];
      const h = harness({
        service: {
          onAttachmentFileRemoved: (chatId, fileName) => {
            removed.push({ chatId, fileName });
          },
        },
      });
      await connect(h);
      await sendAndSettle(h, 'hello');
      const before = storedRows(h.db);
      const user = before.find((row) => row.role === 'user');
      expect(user).toBeDefined();
      expect((await h.store.deleteMessage(user!.id)).ok).toBe(true);
      expect(removed).toEqual([]);
    });
  });

  it('delete-from-here keeps the request valid and removes everything after', async () => {
    const h = harness({});
    await connect(h);
    await sendAndSettle(h, 'first');
    await sendAndSettle(h, 'second');
    await sendAndSettle(h, 'third');

    const before = storedRows(h.db);
    const secondUser = before.find((row) => row.role === 'user' && textOf(row) === 'second');
    expect(secondUser).toBeDefined();
    const result = await h.store.deleteFromHere(secondUser!.id);
    expect(result.ok).toBe(true);

    const after = storedRows(h.db);
    // The addressed row and everything after it are gone.
    expect(after.map(textOf)).toEqual(['first', 'reply']);

    await sendAndSettle(h, 'fourth');
    assertRequestWellFormed(lastRequestMessages(h));
  });
});

/** The stored row id of the LAST assistant reply (decision 043's address). */
function lastAssistantRowId(db: Database, chatId = CHAT_ID): string {
  const rows = storedRows(db, chatId).filter((row) => row.role === 'assistant');
  const id = rows.at(-1)?.id;
  if (id === undefined) throw new Error('expected an assistant reply');
  return id;
}
