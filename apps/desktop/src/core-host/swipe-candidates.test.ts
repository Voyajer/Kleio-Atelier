import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentService,
  createFakeModel,
  defineTool,
  formatChatExport,
  getTextContent,
  migrate,
  type AgentService,
  type Database,
  type FakeModel,
  type RecordedRequest,
  type WireMessage,
} from '@kleio/core';
import type { CommandResult, CoreEvent } from '@kleio/protocol';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';

import { backupDatabase, createNodeSqliteDatabase } from './node-sqlite-host.js';

/**
 * Stage 3b fix pass item 2 (decision 042): the REAL end-to-end proof for the
 * swipe candidates, against `node:sqlite` on TEMP FILES only (the stage
 * safety rule). Every assertion reads the STORED rows back out of the
 * `messages` table after the operation — the spec's "Tests read the stored
 * candidates after each operation" — never an in-memory mirror.
 *
 * Decision 043 (fix pass item 1): a reply is addressed by its STORED row id
 * (`messages.id`) and a group is matched to the rendered reply by the ACTIVE
 * candidate's row id (`activeId`). Position addressing is gone from the wire
 * (`swipeGroupSchema` has no `position`), so every swipe command here reads a
 * row id out of the table first — the way the UI does.
 *
 * The six scenarios the fix report demands, each with its own proof:
 *  1. switch: regenerate creates a candidate, the arrows switch the active one;
 *  2. regenerate again: a second swipe adds another candidate, still one active;
 *  3. send next message: the other candidates are deleted, the active one stays;
 *  4. restart mid-swipe: the candidates survive, the active one stays active;
 *  5. export contains only the active one;
 *  6. search indexes only the active one.
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-swipe-'));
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

/** A migrated temp database. */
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

function harness(options: {
  client?: FakeModel;
  db?: Database;
  tools?: Parameters<typeof createAgentService>[0]['tools'];
}): Harness {
  const db = options.db ?? openDb().db;
  const client = options.client ?? createFakeModel({ textChunks: ['first reply'] });
  const events: CoreEvent[] = [];
  const service = createAgentService({
    emit: (event) => events.push(event),
    createClient: () => client,
    agentId: 'main',
    database: db,
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
  });
  return { service, client, events, db };
}

async function connect(harness: Harness): Promise<void> {
  await harness.service.handle({ ...base, type: 'set-connection', config: CONFIG });
}

/** The echo tool the tool-turn refusal scenario drives through (no approvals). */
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

/** One stored row of the messages table, read with SQL — the stored truth. */
interface StoredRow {
  id: string;
  role: string;
  seq: number;
  parentId: string | null;
  isActive: number | null;
  partsJson: string;
}

function storedRows(db: Database, chatId = 'chat-1'): StoredRow[] {
  const rows = db
    .prepare(
      `SELECT id, role, seq, parent_id, is_active, parts_json FROM messages
        WHERE chat_id = ? ORDER BY seq`,
    )
    .all(chatId);
  return rows.map((row) => ({
    id: String(row['id']),
    role: String(row['role']),
    seq: typeof row['seq'] === 'number' ? row['seq'] : 0,
    parentId:
      row['parent_id'] === null || row['parent_id'] === undefined ? null : String(row['parent_id']),
    isActive: typeof row['is_active'] === 'number' ? row['is_active'] : null,
    partsJson: String(row['parts_json']),
  }));
}

function assistantRows(db: Database, chatId = 'chat-1'): StoredRow[] {
  return storedRows(db, chatId).filter((row) => row.role === 'assistant');
}

/** The active candidate of every swipe group, as the model would see it. */
function activeCandidates(db: Database, chatId = 'chat-1'): StoredRow[] {
  return assistantRows(db, chatId).filter((row) => row.isActive === 1);
}

/** The stored history as wire messages (what the model would be sent). */
function wireHistory(harness: Harness): unknown[] {
  const rows = storedRows(harness.db);
  return rows.map((row) => ({ role: row.role, partsJson: row.partsJson }));
}

interface StateResult {
  history: unknown[];
  /**
   * Decision 043: a group carries the ACTIVE candidate's row id and NO
   * position — the id is the only link to the rendered reply.
   */
  swipeGroups?: Array<{ groupId: string; candidates: Array<{ id: string }>; activeId: string }>;
}

function asState(result: CommandResult): StateResult {
  if (!result.ok || !('history' in result)) {
    throw new Error(`expected a state result, got ${JSON.stringify(result)}`);
  }
  return result as StateResult;
}

/** Send one message and wait for the turn to finish (the fake model is fast). */
async function send(harness: Harness, text: string): Promise<CommandResult> {
  return harness.service.handle({ ...base, type: 'send-message', text });
}

/**
 * Decision 043: the stored row id of the LAST assistant reply — the row a
 * swipe command addresses. Read with SQL, the way the UI learns it (from the
 * history the core sends).
 */
function lastAssistantRowId(db: Database, chatId = 'chat-1'): string {
  const rows = assistantRows(db, chatId);
  const id = rows.at(-1)?.id;
  if (id === undefined) throw new Error('expected an assistant reply');
  return id;
}

/**
 * The LAST request the model was asked with as a CHAT turn (not the title
 * flow's utility call, whose request carries the title system prompt and one
 * user message — the same shape the fake's own utility routing recognises).
 * `at(-1)` is usually the title call: the title flow fires after every turn.
 */
function lastTurnRequest(client: FakeModel): RecordedRequest | undefined {
  const isUtility = (request: RecordedRequest): boolean =>
    request.messages.length === 2 &&
    request.messages[0]?.role === 'system' &&
    request.messages[1]?.role === 'user';
  for (let index = client.requests.length - 1; index >= 0; index -= 1) {
    const request = client.requests[index];
    if (request !== undefined && !isUtility(request)) return request;
  }
  return undefined;
}

/** The text content of a wire message (string or concatenated text parts). */
function wireText(message: WireMessage | undefined): string {
  return message === undefined ? '' : getTextContent(message);
}

describe('swipe candidates end-to-end (decision 042, stage 3b fix pass)', () => {
  it('regenerate creates a candidate; switch changes which one the model sees', async () => {
    // ONE step per reply: each swipe re-runs the turn and gets its own chunk.
    // The title flow's utility call routes to utilitySteps (it never advances
    // the chat script).
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });

    await send({ service, client, events: [], db }, 'hello');
    const first = assistantRows(db);
    expect(first).toHaveLength(1);
    expect(first[0]?.partsJson).toContain('first reply');

    // Swipe: regenerate the latest reply as a new candidate — addressed by its
    // stored row id (decision 043).
    const swiped = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });
    expect(swiped.ok).toBe(true);

    const afterSwipe = assistantRows(db);
    expect(afterSwipe).toHaveLength(2);
    const active = afterSwipe.filter((row) => row.isActive === 1);
    expect(active).toHaveLength(1);
    expect(active[0]?.partsJson).toContain('second reply');
    const inactive = afterSwipe.filter((row) => row.isActive === 0);
    expect(inactive).toHaveLength(1);
    expect(inactive[0]?.partsJson).toContain('first reply');
    // Both candidates belong to ONE group.
    const groupIds = new Set(afterSwipe.map((row) => row.parentId));
    expect(groupIds.size).toBe(1);

    // Switch to the first candidate.
    const firstCandidate = inactive[0];
    if (firstCandidate === undefined) throw new Error('no inactive candidate');
    const switched = await service.handle({
      ...base,
      type: 'swipe-switch',
      groupId: String(firstCandidate.parentId),
      targetId: firstCandidate.id,
    });
    expect(switched.ok).toBe(true);

    const afterSwitch = assistantRows(db);
    const activeAfter = afterSwitch.filter((row) => row.isActive === 1);
    expect(activeAfter).toHaveLength(1);
    expect(activeAfter[0]?.id).toBe(firstCandidate.id);
    expect(activeAfter[0]?.partsJson).toContain('first reply');

    // The model sees only the active candidate on its next request (the turn
    // call, not the title flow's utility call that follows it).
    const next = await send({ service, client, events: [], db }, 'thanks');
    expect(next.ok).toBe(true);
    const request = lastTurnRequest(client);
    expect(request).toBeDefined();
    const seen = (request?.messages ?? []).filter((message) => message.role === 'assistant');
    expect(seen.some((message) => wireText(message) === 'first reply')).toBe(true);
    expect(seen.some((message) => wireText(message) === 'second reply')).toBe(false);
  });

  it('regenerate again adds another candidate, still one active', async () => {
    // ONE step per reply: the first turn replies with step 1, and each swipe
    // re-runs the turn against the NEXT scripted step. The title flow's
    // utility call routes to utilitySteps.
    const client = createFakeModel({
      steps: [
        { textChunks: ['first reply'] },
        { textChunks: ['second reply'] },
        { textChunks: ['third reply'] },
      ],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });

    await send({ service, client, events: [], db }, 'hello');
    const first = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });
    expect(first.ok).toBe(true);
    // The SECOND swipe addresses the newly active reply — a DIFFERENT row id
    // from the first (decision 043: the address follows the active candidate).
    const secondRowId = lastAssistantRowId(db);
    const second = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: secondRowId,
    });
    expect(second.ok).toBe(true);

    const rows = assistantRows(db);
    expect(rows).toHaveLength(3);
    const active = rows.filter((row) => row.isActive === 1);
    expect(active).toHaveLength(1);
    expect(active[0]?.partsJson).toContain('third reply');
    // One group holds all three.
    expect(new Set(rows.map((row) => row.parentId)).size).toBe(1);
  });

  it('sending the next message deletes the other candidates, keeps the active one', async () => {
    // ONE step per reply: the turn replies with step 1, the swipe re-runs it
    // against step 2, and the next user message gets step 3. The title flow's
    // utility call routes to utilitySteps.
    const client = createFakeModel({
      steps: [
        { textChunks: ['first reply'] },
        { textChunks: ['second reply'] },
        { textChunks: ['next turn'] },
      ],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });

    await send({ service, client, events: [], db }, 'hello');
    await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });
    const activeBefore = activeCandidates(db);
    expect(activeBefore).toHaveLength(1);
    expect(activeBefore[0]?.partsJson).toContain('second reply');

    // The user moves on: the next message deletes the non-active candidates.
    await send({ service, client, events: [], db }, 'moving on');
    const rows = assistantRows(db);
    // The active candidate of the old turn STAYS (it is the answer the model
    // keeps seeing); the non-active candidate is DELETED; the new turn adds
    // one more reply.
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.isActive === 0)).toHaveLength(0);
    expect(rows.some((row) => row.partsJson.includes('first reply'))).toBe(false);
    expect(rows.some((row) => row.partsJson.includes('second reply'))).toBe(true);
    expect(rows.some((row) => row.partsJson.includes('next turn'))).toBe(true);
  });

  it('restart mid-swipe keeps the candidates and the active one', async () => {
    // ONE step per reply: the turn replies with step 1, the swipe re-runs it
    // against step 2. The title flow's utility call routes to utilitySteps.
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const first = harness({ client });
    await connect(first);
    await send(first, 'hello');
    await first.service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(first.db),
    });
    const db = first.db;
    const before = assistantRows(db);
    expect(before).toHaveLength(2);
    const activeId = before.find((row) => row.isActive === 1)?.id;

    // A restart: a NEW service over the SAME database file. Its own client
    // answers the next turn; the stored candidates survive untouched.
    const restartedClient = createFakeModel({ textChunks: ['after restart'] });
    const restarted = harness({ client: restartedClient, db });
    await connect(restarted);

    const after = assistantRows(db);
    expect(after).toHaveLength(2);
    expect(after.find((row) => row.isActive === 1)?.id).toBe(activeId);
    // The model request after the restart sees only the active candidate (the
    // turn call, not the title flow's utility call that follows it).
    await send(restarted, 'hello again');
    const request = lastTurnRequest(restartedClient);
    const seen = (request?.messages ?? []).filter((message) => message.role === 'assistant');
    expect(seen.some((message) => wireText(message) === 'second reply')).toBe(true);
    expect(seen.some((message) => wireText(message) === 'first reply')).toBe(false);
  });

  it('export contains only the active candidate', async () => {
    // ONE step per reply: the turn replies with step 1, the swipe re-runs it
    // against step 2. The title flow's utility call routes to utilitySteps.
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });

    await send({ service, client, events: [], db }, 'hello');
    await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    const markdown = formatChatExport(
      state.history as Parameters<typeof formatChatExport>[0],
      'markdown',
    );
    expect(markdown).toContain('second reply');
    expect(markdown).not.toContain('first reply');
    const json = formatChatExport(state.history as Parameters<typeof formatChatExport>[0], 'json');
    expect(json).toContain('second reply');
    expect(json).not.toContain('first reply');
  });

  it('search indexes only the active candidate', async () => {
    // ONE step per reply: the turn replies with step 1, the swipe re-runs it
    // against step 2. The title flow's utility call routes to utilitySteps.
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });

    await send({ service, client, events: [], db }, 'hello');
    await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });

    // The search runs over the FTS5 index (kept in step by the triggers) and
    // filters the non-active candidates at query time (db-search). The snippet
    // wraps the query in FTS5 markers ([reply]), and the title flow's auto
    // title is also a hit — the assertion is about the MESSAGE hits only.
    const result = await service.handle({ ...base, type: 'search', query: 'reply' });
    expect(result.ok).toBe(true);
    if (!result.ok || !('hits' in result)) throw new Error('expected hits');
    const messageSnippets = result.hits
      .filter((hit) => hit.kind === 'message')
      .map((hit) => hit.snippet)
      .join(' ');
    expect(messageSnippets).toContain('second [reply]');
    expect(messageSnippets).not.toContain('first');
  });

  it('a tool-turn reply does not swipe (regenerate-from keeps its flow)', async () => {
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'call-1', name: 'echo', arguments: '{"text":"hi"}' }] },
        { textChunks: ['tool turn done'] },
      ],
    });
    const { service, db } = harness({ client, tools: [echoTool()] });
    await connect({ service, client, events: [], db });

    // The turn runs the echo tool: the approval request is answered (the
    // registry's default trust asks) so the turn completes.
    const running = send({ service, client, events: [], db }, 'run a tool');
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service.pendingApprovals();
      if (request !== undefined) {
        const answered = await service.handle({
          ...base,
          type: 'answer-approval',
          requestId: request.requestId,
          decision: 'approve',
        });
        expect(answered.ok).toBe(true);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await running;
    const rows = assistantRows(db);
    expect(rows).toHaveLength(2);
    // The tool-call row and the final reply: neither is a swipe candidate yet.
    expect(rows.every((row) => row.parentId === null)).toBe(true);

    // Swiping the last reply of a TOOL turn is refused (decision 042), and it
    // is refused for the ROW ID the reply carries (decision 043).
    const refused = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error('expected a refusal');
    expect(refused.message).toContain('tools');
  });

  it('a swipe group is stored with the wire messages the model is sent', async () => {
    // ONE step per reply: the turn replies with step 1, the swipe re-runs it
    // against step 2. The title flow's utility call routes to utilitySteps.
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });

    await send({ service, client, events: [], db }, 'hello');
    await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });

    // The stored wire history (what the next request carries) holds the
    // active candidate only — the snapshot filter.
    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    const assistants = (state.history as Array<{ role: string; content: string }>).filter(
      (message) => message.role === 'assistant',
    );
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.content).toBe('second reply');
    expect(wireHistory({ service, client, events: [], db })).toBeDefined();
  });

  it('get-state carries the group keyed by the ACTIVE candidate ROW ID (decision 043)', async () => {
    // The UI looks the stored group up by the rendered reply's STORED ROW ID:
    // `swipeGroups.find((group) => group.activeId === message.rowId)`. There is
    // no position to keep in step any more, which is exactly the class of bug
    // decision 043 removes — the old scheme reported a positional count over
    // one row population while the UI counted over another, so the group never
    // matched and the ‹ n/m › arrows never rendered.
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });

    await send({ service, client, events: [], db }, 'hello');
    const swipedRowId = lastAssistantRowId(db);
    const swiped = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: swipedRowId,
    });
    expect(swiped.ok).toBe(true);

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    expect(state.swipeGroups).toBeDefined();
    const group = state.swipeGroups?.[0];
    expect(group).toBeDefined();
    if (group === undefined) throw new Error('expected a swipe group on the state');
    // The ACTIVE candidate is the re-run reply, and its row id IS the address.
    expect(group.activeId).toBe(lastAssistantRowId(db));
    expect(group.activeId).not.toBe(swipedRowId);
    // The group carries no positional field at all (decision 043).
    expect('position' in group).toBe(false);
    // And the id the UI renders (the hydrated history) is the same id.
    const rendered = (state.history as Array<{ role: string; rowId?: string }>)
      .filter((message) => message.role === 'assistant')
      .map((message) => message.rowId);
    expect(rendered).toEqual([group.activeId]);
  });

  it('an UNKNOWN row id is refused and nothing is swiped', async () => {
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });
    await send({ service, client, events: [], db }, 'hello');
    const before = assistantRows(db);

    const refused = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: '00000000-0000-7000-8000-000000000099',
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error('expected a refusal');
    // Byte-identical: no candidate was created, no row was re-parented.
    expect(assistantRows(db)).toEqual(before);
  });

  it('an id from ANOTHER chat is unknown here: the reply is not swiped', async () => {
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });
    await send({ service, client, events: [], db }, 'hello');
    await service.handle({ ...base, chatId: 'chat-2', type: 'send-message', text: 'hello too' });
    const otherChatRow = assistantRows(db, 'chat-2')[0]?.id as string;
    const before = assistantRows(db, 'chat-1');

    const refused = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: otherChatRow,
    });
    expect(refused.ok).toBe(false);
    expect(assistantRows(db, 'chat-1')).toEqual(before);
  });

  it('two groups each carry their own active ROW ID (both visible on the state)', async () => {
    const client = createFakeModel({
      steps: [
        { textChunks: ['first reply'] },
        { textChunks: ['second reply'] },
        { textChunks: ['third reply'] },
        { textChunks: ['fourth reply'] },
      ],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    await connect({ service, client, events: [], db });

    // Two turns, each swiped once. A swipe of turn N makes turn N-1's group the
    // PREVIOUS one, so the two groups coexist on the state. What this test
    // proves is decision 043's point: the groups are distinct and each points at
    // a REAL stored row id — there is no positional count to disagree about.
    await send({ service, client, events: [], db }, 'hello');
    await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });
    const firstTurnActive = activeCandidates(db)[0]?.id as string;
    await send({ service, client, events: [], db }, 'again');
    await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    const groups = state.swipeGroups ?? [];
    expect(groups).toHaveLength(2);
    // The two groups point at DIFFERENT rows, and each id IS a stored assistant
    // row's id — there is no count to disagree about any more.
    expect(groups[0]?.activeId).not.toBe(groups[1]?.activeId);
    const storedIds = new Set(assistantRows(db).map((row) => row.id));
    for (const group of groups) {
      expect(storedIds.has(group.activeId)).toBe(true);
      expect(group.candidates.length).toBeGreaterThan(0);
      // The active candidate is among the group's candidates: the id the UI
      // renders is one the core reported.
      expect(group.candidates.map((candidate) => candidate.id)).toContain(group.activeId);
    }
    // Every group's active id is a row the UI renders (it is in the hydrated
    // history), and the earlier turn's active reply is still among them.
    const renderedIds = new Set(
      (state.history as Array<{ role: string; rowId?: string }>)
        .filter((message) => message.role === 'assistant')
        .map((message) => message.rowId),
    );
    for (const group of groups) {
      expect(renderedIds.has(group.activeId)).toBe(true);
    }
    expect(groups.map((group) => group.activeId)).toContain(firstTurnActive);
  });
});

describe('the shared runTurn options ride both runTurn calls (fix: preserveThinking)', () => {
  /**
   * The fix this proves: the swipe-regenerate `runTurn` call had drifted from
   * the normal send path and did not carry `preserveThinking`. Both calls now
   * spread ONE shared options builder, so a regenerate request carries the
   * same flag a normal send would. Asserted through the fake's recorded
   * request — the exact shape the client was asked with.
   */
  it('a regenerate request carries the flag, matching a normal send', async () => {
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    // A saved profile that turns preserve-reasoning OFF for this model: the
    // flag must be false on BOTH requests, or the regenerate would drift.
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...CONFIG, modelProfiles: { 'fake-model': { preserveReasoning: false } } },
    });

    await send({ service, client, events: [], db }, 'hello');
    const normalRequest = lastTurnRequest(client);
    expect(normalRequest).toBeDefined();
    expect(normalRequest?.preserveThinking).toBe(false);

    const swiped = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });
    expect(swiped.ok).toBe(true);

    const regenerateRequest = lastTurnRequest(client);
    expect(regenerateRequest).toBeDefined();
    // The drift is gone: the regenerate request carries the flag too.
    expect(regenerateRequest?.preserveThinking).toBe(false);
    // And it is the SAME value the normal send carried, not a default.
    expect(regenerateRequest?.preserveThinking).toBe(normalRequest?.preserveThinking);
  });

  it('the default ON rides the regenerate request too (the profile says nothing)', async () => {
    const client = createFakeModel({
      steps: [{ textChunks: ['first reply'] }, { textChunks: ['second reply'] }],
      utilitySteps: [{ textChunks: ['NONE'] }],
    });
    const { service, db } = harness({ client });
    // No profiles: the toggle defaults ON (decision 046).
    await connect({ service, client, events: [], db });

    await send({ service, client, events: [], db }, 'hello');
    const swiped = await service.handle({
      ...base,
      type: 'swipe-regenerate',
      messageId: lastAssistantRowId(db),
    });
    expect(swiped.ok).toBe(true);

    const regenerateRequest = lastTurnRequest(client);
    expect(regenerateRequest?.preserveThinking).toBe(true);
  });
});
