/**
 * Stage 4 follow-up item 8: `pnpm smoke:model` — a live smoke test of the
 * production tools against the REAL model server (Unsloth Studio, default
 * `http://localhost:8888/v1`, model `Qwen4-35B-A3B`).
 *
 * WHAT IT DOES (and does NOT do):
 *  - It asks the model, ONE REQUEST PER ACTION of every production tool
 *    (file_read, file_edit, terminal, memory), to call that action with a
 *    representative argument set.
 *  - It prints the RAW tool call the model emits (arguments verbatim) and
 *    whether the REAL production registry's validation accepts it (the exact
 *    zod schemas + registry code the app runs — no copies, no fakes).
 *  - It NEVER executes a tool, never spawns a shell, never touches the
 *    filesystem or the database. The tool definitions are built with inert
 *    injected deps (a recording approvals registry that refuses every ask,
 *    fake fs/pty/memories hosts) — a call can only ever be asked for, never
 *    run, and the smoke refuses any ask before a tool body could start.
 *
 * The model is the live one; everything else is the production code path
 * (defineTool → createToolRegistry → tool.input.safeParse), so a PASS here
 * proves the exact schemas the app advertises are the schemas the app
 * validates against, live, against the model that will use them.
 *
 * Usage:
 *   pnpm smoke:model [baseUrl] [model]
 *   KLEIO_SMOKE_API_KEY=... pnpm smoke:model   (optional; never printed)
 *
 * Exit code 0 when every action's arguments validated; 1 otherwise.
 */

import { z } from 'zod';

import type {
  Approvals,
  ApprovalDecision,
  FsHost,
  FsReadBytes,
  FsReadText,
  FsResult,
  PendingApproval,
  TimerOutcome,
  ToolDefinition,
  ToolRegistry,
} from '@kleio/core';
import {
  createFileState,
  createFileTools,
  createMemoryTool,
  createTerminalTool,
  createToolRegistry,
} from '@kleio/core';
import type { TerminalManager } from '@kleio/core';

const baseUrl = process.argv[2] ?? 'http://localhost:8888/v1';
const model = process.argv[3] ?? 'Qwen4-35B-A3B';

// ---------------------------------------------------------------------------
// Inert injected deps — nothing here can run anything.
// ---------------------------------------------------------------------------

/** A fake fs host: every operation records the call and refuses. */
const fsCalls: Array<{ operation: string; path: string }> = [];
function fakeFsHost(): FsHost {
  const refuse =
    (operation: string) =>
    (path: string): FsResult<never> => {
      fsCalls.push({ operation, path });
      return { ok: false, reason: 'io', message: `smoke: ${operation} never runs` };
    };
  return {
    realpath: refuse('realpath'),
    stat: refuse('stat'),
    statDir: refuse('statDir'),
    readText: (path: string, _maxChars: number): FsResult<FsReadText> => {
      fsCalls.push({ operation: 'readText', path });
      return { ok: false, reason: 'io', message: 'smoke: readText never runs' };
    },
    hashText: refuse('hashText'),
    readBytes: (path: string, _maxBytes: number): FsResult<FsReadBytes> => {
      fsCalls.push({ operation: 'readBytes', path });
      return { ok: false, reason: 'io', message: 'smoke: readBytes never runs' };
    },
    backupFile: (path: string, _backupsDir: string): FsResult<string> => {
      fsCalls.push({ operation: 'backupFile', path });
      return { ok: false, reason: 'io', message: 'smoke: backupFile never runs' };
    },
    writeTempThenRename: (path: string, _content: string, _mode: number): FsResult<void> => {
      fsCalls.push({ operation: 'writeTempThenRename', path });
      return { ok: false, reason: 'io', message: 'smoke: writeTempThenRename never runs' };
    },
  };
}

/** A fake terminal manager: every operation records and refuses. */
function fakeTerminalManager(): TerminalManager {
  const calls: Array<{ operation: string; args: unknown[] }> = [];
  const record =
    (operation: string) =>
    (...args: unknown[]): { ok: false; message: string } => {
      calls.push({ operation, args });
      return { ok: false, message: 'smoke: terminal never runs' };
    };
  return {
    create: (chatId: string, cwd: string) => {
      calls.push({ operation: 'create', args: [chatId, cwd] });
      return { ok: false, message: 'smoke: terminal never runs' };
    },
    info: (id: string) => {
      calls.push({ operation: 'info', args: [id] });
      return undefined;
    },
    write: record('write'),
    writeUser: record('writeUser'),
    resize: record('resize'),
    list: (chatId: string) => {
      calls.push({ operation: 'list', args: [chatId] });
      return [];
    },
    interrupt: record('interrupt'),
    interruptAll: () => {
      calls.push({ operation: 'interruptAll', args: [] });
    },
    kill: record('kill'),
    lockInput: record('lockInput'),
    unlockInput: record('unlockInput'),
    readSince: record('readSince'),
    readForModel: record('readForModel'),
    waitForCommandEnd: async (id: string, timeoutMs: number) => {
      calls.push({ operation: 'waitForCommandEnd', args: [id, timeoutMs] });
      return { ended: false, exitCode: null };
    },
    rcfileFor: () => undefined,
    dispose: () => {},
  };
}

/** A fake memories store: every operation records and refuses. */
function fakeMemoriesStore() {
  const calls: Array<{ operation: string; args: unknown[] }> = [];
  const record =
    (operation: string) =>
    (...args: unknown[]): never => {
      calls.push({ operation, args });
      throw new Error(`smoke: memories store ${operation} never runs`);
    };
  return {
    search: record('search'),
    save: record('save'),
    update: record('update'),
    delete: record('delete'),
    get: record('get'),
    listCore: record('listCore'),
    list: record('list'),
  };
}

/**
 * A recording approvals registry: `request()` records the ask and REFUSES
 * (deny) — so even if a tool body were reached, it would see a denial and
 * return the refusal text, never run. The smoke never approves anything.
 */
function fakeApprovals(): { registry: Approvals; asks: Array<Record<string, unknown>> } {
  const asks: Array<Record<string, unknown>> = [];
  const registry: Approvals = {
    async request(input) {
      asks.push({ ...input });
      const decision: ApprovalDecision = {
        requestId: input.requestId ?? 'smoke-deny',
        decision: 'deny',
      };
      return decision;
    },
    answer: () => ({ ok: false, reason: 'unknown', message: 'smoke never answers' }),
    pauseTimer: (): TimerOutcome => ({
      ok: false,
      reason: 'unknown',
      message: 'smoke never pauses',
    }),
    resumeTimer: (): TimerOutcome => ({
      ok: false,
      reason: 'unknown',
      message: 'smoke never resumes',
    }),
    cancelAll: () => ({ cancelled: false, requests: [] }),
    pending: (): PendingApproval[] => [],
    isPending: () => false,
    dispose: () => {},
  };
  return { registry, asks };
}

// ---------------------------------------------------------------------------
// The production tool definitions, built exactly as the app builds them.
// ---------------------------------------------------------------------------

const approvals = fakeApprovals();
const chatId = 'smoke-chat';
const agentId = 'main';

const fileTools = createFileTools({
  fs: fakeFsHost(),
  backupsDir: '/tmp/kleio-smoke-backups',
  state: createFileState(),
  getWorkingFolder: () => '/tmp/kleio-smoke-work',
  hasVision: () => false,
});

const terminalTool = createTerminalTool({
  manager: fakeTerminalManager(),
  schedule: (delayMs, callback) => {
    const handle = setTimeout(callback, delayMs);
    return { cancel: () => clearTimeout(handle) };
  },
  defaultCwd: '/tmp/kleio-smoke-work',
});

const memoryTool = createMemoryTool({
  memories: fakeMemoriesStore(),
  agentId,
});

const registry: ToolRegistry = createToolRegistry({
  tools: [fileTools.read, fileTools.edit, terminalTool, memoryTool],
  approvals: approvals.registry,
  chatId,
  agentId,
});

// ---------------------------------------------------------------------------
// The actions to probe: one request per action of every production tool.
// ---------------------------------------------------------------------------

/** One action: the tool, the raw arguments text, and what it proves. */
const ACTIONS: Array<{ tool: string; label: string; arguments: Record<string, unknown> }> = [
  {
    tool: 'file_read',
    label: 'file_read (text path)',
    arguments: { path: '/tmp/kleio-smoke-work/notes.txt' },
  },
  {
    tool: 'file_read',
    label: 'file_read (line range)',
    arguments: { path: '/tmp/kleio-smoke-work/notes.txt', startLine: 1, endLine: 20 },
  },
  {
    // Stage 4c item 4: a document path reads through file_read itself —
    // the same schema carries the optional `part` for one map entry of a
    // big document (flat schema, no new tool).
    tool: 'file_read',
    label: 'file_read (document path)',
    arguments: { path: '/tmp/kleio-smoke-work/report.pdf' },
  },
  {
    tool: 'file_read',
    label: 'file_read (document part)',
    arguments: { path: '/tmp/kleio-smoke-work/report.pdf', part: 2 },
  },
  {
    tool: 'file_edit',
    label: 'file_edit (replace text)',
    arguments: { path: '/tmp/kleio-smoke-work/notes.txt', oldText: 'alpha', newText: 'beta' },
  },
  { tool: 'terminal', label: 'terminal open', arguments: { action: 'open' } },
  { tool: 'terminal', label: 'terminal run', arguments: { action: 'run', command: 'echo smoke' } },
  { tool: 'terminal', label: 'terminal read', arguments: { action: 'read' } },
  {
    tool: 'terminal',
    label: 'terminal send_input',
    arguments: { action: 'send_input', text: 'echo smoke\n' },
  },
  { tool: 'terminal', label: 'terminal interrupt', arguments: { action: 'interrupt' } },
  { tool: 'terminal', label: 'terminal close', arguments: { action: 'close' } },
  { tool: 'terminal', label: 'terminal list', arguments: { action: 'list' } },
  { tool: 'memory', label: 'memory search', arguments: { action: 'search', query: 'smoke' } },
  {
    tool: 'memory',
    label: 'memory save',
    arguments: { action: 'save', subject: 'smoke subject', content: 'smoke content' },
  },
  {
    tool: 'memory',
    label: 'memory update',
    arguments: { action: 'update', id: 'smoke-id', content: 'updated smoke content' },
  },
  { tool: 'memory', label: 'memory delete', arguments: { action: 'delete', id: 'smoke-id' } },
];

// ---------------------------------------------------------------------------
// One chat completion per action; validate the model's call with the REAL
// registry. The model is told to call the tool exactly once with the given
// arguments; the raw call is printed verbatim and validation is decided by
// the production zod schemas through the registry's own `definitions()`.
// ---------------------------------------------------------------------------

/** The advertised schemas, straight from the production registry. */
const advertised = registry.advertised();

/** Find the ToolDefinition behind an advertised name (for its input schema). */
function findDefinition(name: string): ToolDefinition {
  const definition = registry.definitions().find((tool) => tool.name === name);
  if (definition === undefined) throw new Error(`no definition for ${name}`);
  return definition;
}

/** The advertised JSON schema for one definition (the production shape). */
function advertisedParameters(definition: ToolDefinition): Record<string, unknown> {
  const schema = z.toJSONSchema(definition.advertisedSchema ?? definition.input, {
    io: 'input',
  }) as Record<string, unknown>;
  const { $schema: _dropped, ...rest } = schema;
  void _dropped;
  return rest;
}

/** Validate one raw arguments text against the production registry. */
function validate(name: string, argumentsText: string): { ok: boolean; detail: string } {
  const definition = findDefinition(name);
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    return { ok: false, detail: 'the arguments text is not valid JSON' };
  }
  const validated = definition.input.safeParse(parsed);
  return validated.success
    ? { ok: true, detail: 'valid' }
    : { ok: false, detail: validated.error.issues.map((issue) => issue.message).join('; ') };
}

/** One chat completion asking the model to call `tool` with these arguments. */
async function askModel(
  toolName: string,
  argumentsText: string,
): Promise<{
  emitted: boolean;
  raw: string;
  name: string | null;
  content: string | null;
}> {
  const definition = findDefinition(toolName);
  const body = {
    model,
    messages: [
      {
        role: 'user',
        content:
          `Call the "${toolName}" tool exactly once with these exact arguments:\n` +
          `${argumentsText}\n` +
          'Do not call any other tool. Do not answer with plain text.',
      },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: definition.name,
          description: definition.description,
          parameters: advertisedParameters(definition),
        },
      },
    ],
    tool_choice: 'auto',
    stream: false,
  };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const apiKey = process.env.KLEIO_SMOKE_API_KEY;
  if (apiKey !== undefined && apiKey.length > 0) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`HTTP ${String(response.status)}: ${text.slice(0, 400)}`);
  }
  const json = (await response.json()) as {
    choices?: Array<{
      message?: {
        content?: string;
        tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
      };
    }>;
  };
  const message = json.choices?.[0]?.message ?? {};
  const toolCalls = message.tool_calls ?? [];
  if (toolCalls.length === 0) {
    return { emitted: false, raw: '', name: null, content: message.content ?? null };
  }
  const call = toolCalls[0];
  return {
    emitted: true,
    raw: call?.function?.arguments ?? '',
    name: call?.function?.name ?? null,
    content: null,
  };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

console.log(`smoke:model — base ${baseUrl}, model ${model}`);
console.log(`advertised tools: ${advertised.map((tool) => tool.name).join(', ')}`);

let failures = 0;
for (const action of ACTIONS) {
  const argumentsText = JSON.stringify(action.arguments);
  let line = `[action] ${action.tool}: ${action.label}`;
  try {
    const asked = await askModel(action.tool, argumentsText);
    if (!asked.emitted) {
      line += ` — model emitted NO tool call (content: ${JSON.stringify(asked.content)})`;
      failures += 1;
    } else {
      const wrongTool = asked.name !== action.tool;
      const validated = validate(action.tool, asked.raw);
      line += ` — raw args: ${asked.raw}`;
      line += wrongTool ? ` — WRONG TOOL: model called "${asked.name}"` : '';
      line += validated.ok ? ' — validation PASS' : ` — validation FAIL: ${validated.detail}`;
      if (wrongTool || !validated.ok) failures += 1;
    }
  } catch (error) {
    line += ` — ERROR: ${error instanceof Error ? error.message : String(error)}`;
    failures += 1;
  }
  console.log(line);
}

console.log(
  failures === 0
    ? `RESULT: all ${String(ACTIONS.length)} actions passed (raw args printed above).`
    : `RESULT: ${String(failures)} of ${String(ACTIONS.length)} actions failed.`,
);
process.exitCode = failures === 0 ? 0 : 1;
