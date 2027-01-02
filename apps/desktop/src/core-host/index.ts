/**
 * Entry point for the core `utilityProcess`. It owns the agent service and
 * forwards every core event to the main process, which relays it to the renderer.
 *
 * This file runs in a separate process with no Electron renderer APIs, which is
 * the point: the core never learns about the UI (DESIGN.md section 1).
 */
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  createAgentService,
  DOCUMENT_MAX_BYTES,
  DOCUMENT_MAX_DECOMPRESSED_BYTES,
  DOCUMENT_MAX_TIME_MS,
  migrate,
} from '@kleio/core';
import type { MigrationFailure } from '@kleio/core';
import { createDatabaseBackupKeeper } from './database-backup.js';
import { eventEnvelopeSchema, rpcRequestSchema } from '@kleio/protocol';
import type { CommandResult, ConnectionConfig, CoreEvent } from '@kleio/protocol';

import { createNodeDocumentHost } from './node-document-host.js';
import { createNodeFsHost } from './node-fs-host.js';
import { createNodePtyHost } from './node-pty-host.js';
import { storedNameFor } from './attachment-name.js';
import {
  backupDatabase,
  checkpointForBackup,
  createNodeSqliteDatabase,
} from './node-sqlite-host.js';
import { importRulesFile } from './rules-import.js';

/**
 * Message port for talking to the main process. Inside an Electron
 * utilityProcess, `node:worker_threads.parentPort` is null — Electron
 * exposes the port as `process.parentPort` instead (verified with a probe
 * script on Electron 45; the old code used only the worker_threads port, so
 * every command silently hung in the real app). A plain
 * `node:worker_threads.Worker` (used by the integration test) provides only
 * the worker_threads port, so accept either. On process.parentPort the
 * payload arrives wrapped as Electron's `{data, ports}` IPC message.
 */
interface PortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: never) => void): unknown;
}

interface WorkerThreadsModule {
  parentPort: PortLike | null;
}

/** Load worker_threads defensively; it may not exist in every embedder. */
function workerThreadsPort(): PortLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const wt = require('node:worker_threads') as WorkerThreadsModule;
    return wt.parentPort;
  } catch {
    return null;
  }
}

const workerPort = workerThreadsPort();
const electronPort = (process as unknown as { parentPort?: PortLike }).parentPort ?? null;

/** Unwrap Electron's `{data, ports}` IPC envelope if present. */
function unwrap(message: unknown): unknown {
  if (
    typeof message === 'object' &&
    message !== null &&
    'data' in message &&
    typeof (message as { data: unknown }).data !== 'undefined'
  ) {
    return (message as { data: unknown }).data;
  }
  return message;
}

function postToMain(message: unknown): void {
  if (workerPort) workerPort.postMessage(message);
  else electronPort?.postMessage(message);
}

const inboundPort: PortLike | null = workerPort ?? electronPort;

interface HostResponse {
  type: 'response';
  id: number;
  result: CommandResult;
}

interface HostEvent {
  type: 'event';
  envelope: unknown;
}

/**
 * The kleio data dir for the terminal rcfile and history (DESIGN.md §3).
 * The main process sets userData to `<appData>/kleio`; the host resolves the
 * same directory itself because the utility process has no `app` module.
 * `KLEIO_DATA_DIR` overrides it (the integration test points it at a temp
 * dir; a developer can too).
 */
const dataDir = process.env.KLEIO_DATA_DIR ?? join(homedir(), '.local', 'share', 'kleio');

/**
 * The directory the LEGACY rules file lives in (stage 3a item 4, decision
 * 033). The main process writes it under `app.getPath('userData')`, which is
 * `<appData>/kleio`; on Linux `appData` is `$XDG_CONFIG_HOME` or
 * `$HOME/.config` (verified with a path probe against the real binary, see
 * verify-2d-window.mjs). The utility process has no `app` module, so it
 * resolves the same paths here. `KLEIO_USER_DATA_DIR` overrides it for tests
 * and isolated runs, exactly like `KLEIO_DATA_DIR` above.
 */
function legacyUserDataDir(): string {
  if (process.env.KLEIO_USER_DATA_DIR !== undefined && process.env.KLEIO_USER_DATA_DIR.length > 0) {
    return process.env.KLEIO_USER_DATA_DIR;
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  const appData =
    xdgConfig !== undefined && xdgConfig.length > 0 ? xdgConfig : join(homedir(), '.config');
  return join(appData, 'kleio');
}

/**
 * The honest, user-facing message for a failed migration/open. The REAL reason
 * must reach the screen: `newer-version` says the database was written by a
 * newer Kleio and names the command that updates the app; the other failures
 * carry the underlying error text verbatim.
 */
function databaseFailureMessage(failure: MigrationFailure): string {
  switch (failure.code) {
    case 'newer-version':
      return `The database was created by a newer version of Kleio (schema ${String(failure.databaseVersion)}; this Kleio knows ${String(failure.appVersion)}). Update Kleio to continue: run ./kleio.sh update.`;
    case 'backup-failed':
      return `The database could not be backed up before migrating, so nothing was changed: ${failure.message}.`;
    case 'migration-failed':
      return `The database migration failed (from schema version ${String(failure.fromVersion)}): ${failure.message}.`;
  }
}

/**
 * Stage 3a item 4 (decision 033): open and migrate the database. The backup
 * runs before any schema change (the migration runner's own rule); a failed
 * open or a failed migration is logged AND reported to the main process as a
 * `database-failed` message so the user sees the real reason on screen — the
 * fail-closed shape of the pty/fs conditions (the in-memory history and the
 * in-memory rule store keep the app usable).
 */
function openDatabase(): ReturnType<typeof createNodeSqliteDatabase> | undefined {
  const path = join(dataDir, 'kleio.db');
  try {
    mkdirSync(dataDir, { recursive: true });
    const db = createNodeSqliteDatabase(path);
    const result = migrate(db, {
      databasePath: path,
      backup: (targetPath) => {
        checkpointForBackup(db);
        backupDatabase(path, targetPath);
      },
    });
    if (!result.ok) {
      const message = databaseFailureMessage(result.failure);
      console.error(`[core] database not opened: ${message}`);
      postToMain({ type: 'database-failed', message });
      db.close();
      return undefined;
    }
    return db;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[core] database not opened:', error);
    postToMain({
      type: 'database-failed',
      message: `The database could not be opened: ${message}. The app is running without a database; your history and chats will not be saved.`,
    });
    return undefined;
  }
}

const database = openDatabase();

/**
 * Stage 3a item 8: the daily database backup. One copy per day while Kleio
 * runs (the keeper skips a second copy the same day), keeping the newest
 * seven under `<dataDir>/backups`. A failure is logged and the app runs on
 * (the backup is a safety net, not a startup gate); the migration backup is
 * the one that must succeed before a schema change.
 */
if (database !== undefined) {
  try {
    const keeper = createDatabaseBackupKeeper({
      databasePath: join(dataDir, 'kleio.db'),
      backupDir: join(dataDir, 'backups'),
    });
    const taken = keeper.takeDailyBackup();
    if (taken !== undefined) {
      console.log(`[core] daily database backup taken: ${taken}`);
    }
  } catch (error) {
    console.error('[core] daily database backup failed:', error);
  }
}

/**
 * Stage 3a item 4 (decision 033): the one-time rules.json import. Runs
 * BEFORE the service is created so the rules table holds the imported rules
 * before any command can act on them. A missing file is a no-op; a problem
 * is logged and the file is left alone (the main process still reports it
 * through `apply-rules`).
 */
if (database !== undefined) {
  const result = importRulesFile(database, legacyUserDataDir());
  if (result.kind === 'imported') {
    console.log(`[core] imported ${String(result.count)} rules from rules.json`);
  } else if (result.kind === 'problem') {
    console.error(`[core] rules import problem: ${result.message}`);
  }
}

const service = createAgentService({
  database,
  emit: (event: CoreEvent) => {
    const envelope = eventEnvelopeSchema.parse({ event });
    postToMain({ type: 'event', envelope } satisfies HostEvent);
  },
  // Report config changes to the main process so it can persist them. The
  // main process owns the settings file (DESIGN.md section 3: the core never
  // touches Node fs).
  onConfigChange: (config: ConnectionConfig) => {
    postToMain({ type: 'config-changed', config });
  },
  // Stage 2d item 2: report rule changes to the main process so it can persist
  // them. Same boundary as settings: the core never touches Node fs; the main
  // process owns the rules file and writes every snapshot it receives.
  onRulesChange: (rules) => {
    postToMain({ type: 'rules-changed', rules });
  },
  // Stage 2c item 1 (decision 011): the REAL node-pty binding lives here, in
  // the utility process on Electron's ABI; the core never imports it. The
  // host writes the manager-generated rcfile under `dataDir` before bash
  // spawns (node-pty-host.ts).
  pty: createNodePtyHost(dataDir),
  dataDir,
  // Stage 2c item 5 (decision 017(c)): the REAL node:fs binding lives here,
  // in the utility process; the core never imports it. Backups go under
  // `<dataDir>/backups` (STAGE-2.md 2c item 5).
  fs: createNodeFsHost(),
  // Stage 4c item 1 / 4C fix item 3: the REAL document host — every parse
  // runs in a KILLABLE worker thread so a slow or hostile file cannot freeze
  // the core host. The worker path is resolved against the built bundle's
  // directory (the host entry and the worker sit side by side in out/).
  documents: createNodeDocumentHost({
    maxFileBytes: DOCUMENT_MAX_BYTES,
    maxDecompressedBytes: DOCUMENT_MAX_DECOMPRESSED_BYTES,
    maxTimeMs: DOCUMENT_MAX_TIME_MS,
    workerPath: join(__dirname, 'document-parse-worker.cjs'),
  }),
  // Stage 3c item 2: the chat's attachment FILES go with delete-forever and
  // the 30-day purge — the core never touches Node fs (decision 008), so the
  // removal is injected HERE, in the utility process that owns the real fs.
  // A failure is logged, never raised: the rows are gone either way.
  onAttachmentsRemoved: (chatId: string) => {
    const folder = join(
      dataDir,
      'attachments',
      chatId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128),
    );
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      console.error('[core] attachment removal failed:', error);
    }
  },
  // Stage 3c (decision 044's consequence): remove ONE attachment file a
  // message deletion orphaned — the core reports which files no surviving
  // message references; the real fs lives here (decision 008). The name is
  // sanitized with the same rule as the reader below, so a stored name can
  // never escape the folder. A failure is logged, never raised: the rows are
  // gone either way.
  onAttachmentFileRemoved: (chatId: string, fileName: string) => {
    const folder = join(
      dataDir,
      'attachments',
      chatId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128),
    );
    const path = join(folder, fileName.replace(/[^a-zA-Z0-9._-]/g, '-'));
    try {
      rmSync(path, { force: true });
    } catch (error) {
      console.error('[core] attachment file removal failed:', error);
    }
  },
  // Stage 3c item 4 (decision 045): read one attachment's stored bytes, so
  // the request builder can expand a stored attachment_ref into the OpenAI
  // image_url data-URL part when the model has the vision flag. Returns
  // undefined when the file cannot be read — fail-closed: the attachment is
  // dropped from the wire and the text still rides.
  readAttachmentBytes: (chatId: string, fileName: string): Uint8Array | undefined => {
    const folder = join(
      dataDir,
      'attachments',
      chatId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128),
    );
    const path = join(folder, fileName.replace(/[^a-zA-Z0-9._-]/g, '-'));
    try {
      return readFileSync(path);
    } catch {
      return undefined;
    }
  },
  // Stage 3c item 5 (decision 045): persist an image a tool produced (a
  // `file_read` on an image path) under the chat's attachments folder and
  // return the sanitized stored file name. The core never touches Node fs
  // (decision 008), so the write lives HERE, in the utility process. The
  // name is sanitized with the same rule as the reader above, so a stored
  // name can never escape the folder. `undefined` on failure — the tool
  // then falls back to an honest text note instead of failing the turn.
  saveAttachment: (chatId: string, fileName: string, bytes: Uint8Array): string | undefined => {
    const folder = join(
      dataDir,
      'attachments',
      chatId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128),
    );
    // Fix pass item 1: the stored name is UNIQUE BY CONTENT — two different
    // images can both be called "image.png" without overwriting each other,
    // and identical bytes share ONE file. The name carries the sha256 of the
    // bytes (12 hex chars), and a name that already ends with the sniffed
    // type's extension keeps it exactly once (no `image.png.png`). The same
    // rule the main process applies in `attachments.ts` — both writers must
    // agree, or a stored reference would not resolve.
    const safeName = storedNameFor(bytes, fileName);
    if (safeName === undefined) {
      console.error('[core] attachment write refused: not an accepted image');
      return undefined;
    }
    const path = join(folder, safeName);
    try {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path, bytes);
      return safeName;
    } catch (error) {
      console.error('[core] attachment write failed:', error);
      return undefined;
    }
  },
  // Fix pass item 4: copy ONE attachment file from one chat's folder to
  // another's, so a branched chat can read the images its copied messages
  // reference. The real fs lives HERE (decision 008); the name is sanitized
  // with the same rule as the reader above, so a stored name can never
  // escape either folder. `false` when the source file is missing — the
  // branch then simply has no file for that reference (fail-closed, never
  // fatal): the wire builder drops the unreadable image and the text rides.
  copyAttachmentFile: (fromChatId: string, toChatId: string, fileName: string): boolean => {
    const source = join(
      dataDir,
      'attachments',
      fromChatId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128),
      fileName.replace(/[^a-zA-Z0-9._-]/g, '-'),
    );
    const target = join(
      dataDir,
      'attachments',
      toChatId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128),
      fileName.replace(/[^a-zA-Z0-9._-]/g, '-'),
    );
    try {
      mkdirSync(
        join(dataDir, 'attachments', toChatId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 128)),
        {
          recursive: true,
        },
      );
      copyFileSync(source, target);
      return true;
    } catch {
      // Missing source (or an unwritable target): the branch continues
      // without this file — fail-closed, never fatal.
      return false;
    }
  },
  backupsDir: join(dataDir, 'backups'),
  // Stage 2c item 6 (decision 018(b)): the DEFAULT working folder for a chat
  // that has not set one is the user's home. The core never imports `node:os`
  // (decision 008), so `os.homedir()` is injected HERE, like `dataDir` —
  // `homedir` is already imported above for the data dir.
  homeDir: homedir(),
});

inboundPort?.on('message', ((message: unknown) => {
  void handleMessage(unwrap(message));
}) as (message: never) => void);

/**
 * Announce that this host is listening, AFTER the listener above is registered.
 *
 * The main process holds its startup commands (the persisted `apply-settings`)
 * until this arrives: `utilityProcess.fork` returns before this module has run,
 * so a command posted synchronously after the fork can be delivered to a child
 * with no listener yet and is silently dropped. That is why saved settings
 * stopped being applied on every start (found by driving the real window, stage
 * 1.5 item 8). Without a port there is nobody to announce to.
 */
if (inboundPort) {
  postToMain({ type: 'ready' });
}

/**
 * The dev-only approvals trigger (stage 2a gap fix).
 *
 * HOW A DEVELOPER USES IT
 *
 * Start the app with BOTH variables set — the gate and the port:
 *
 *     KLEIO_DEV_TOOLS=1 KLEIO_DEV_TOOLS_PORT=9333 pnpm run dev
 *
 * then, from a second terminal, post the trigger:
 *
 *     curl -X POST http://127.0.0.1:9333/dev-approval-scenario
 *
 * `KLEIO_DEV_TOOLS_PORT` is a SECOND, explicit opt-in: with it unset nothing
 * listens, so a normal run has no way in at all. `KLEIO_DEV_TOOLS=1` is the
 * gate the service enforces; without it the endpoint answers a refusal and
 * emits nothing. Neither is a command, a UI control or a settings value, and
 * the renderer cannot reach either. The same two values also control whether
 * the echo tool is advertised to a model request (item 2 of the live-testing
 * fix pass): the gate is read at request time, never frozen at startup.
 *
 * What it does: emits ONE echo tool call through the REAL approvals registry,
 * so `approval-requested` reaches the real UI banner. The request stays
 * pending until a real user action in the window decides; nothing here answers
 * it, and there is no auto-approve shortcut anywhere on this path.
 */
const DEV_SCENARIO_PORT = Number(process.env.KLEIO_DEV_TOOLS_PORT ?? 0);

function startDevScenarioEndpoint(): void {
  // Fail closed: no port, no listener. The gate in the service is the second
  // lock — both must be open before a single event can be emitted.
  if (!Number.isInteger(DEV_SCENARIO_PORT) || DEV_SCENARIO_PORT <= 0 || DEV_SCENARIO_PORT > 65535)
    return;
  void import('node:http').then(({ createServer }) => {
    const server = createServer((request, response) => {
      if (request.method !== 'POST' || request.url !== '/dev-approval-scenario') {
        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('not found');
        return;
      }
      void service
        .runDevApprovalScenario('main')
        .then((result) => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(result));
        })
        .catch((error: unknown) => {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, message: String(error) }));
        });
    });
    // Localhost only: this is a developer's own machine, not a service.
    server.listen(DEV_SCENARIO_PORT, '127.0.0.1');
  });
}

async function handleMessage(message: unknown): Promise<void> {
  const parsed = rpcRequestSchema.safeParse(message);
  if (!parsed.success) {
    postToMain({
      type: 'response',
      id: -1,
      result: {
        ok: false,
        code: 'invalid-command',
        message: 'Malformed request sent to the core',
      },
    } satisfies HostResponse);
    return;
  }

  const result = await service.handle(parsed.data.command);
  postToMain({
    type: 'response',
    id: parsed.data.id,
    result,
  } satisfies HostResponse);
}

startDevScenarioEndpoint();

// The utility process stays alive until the main process closes it.
process.on('SIGTERM', () => {
  process.exit(0);
});
