import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { afterAll, describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '@kleio/core';

import { createNodeSqliteDatabase } from './node-sqlite-host.js';
import { ensureCoreHostBundle } from './build-core-host.js';

/**
 * Item 4: a failed database open/migration must reach the screen with the REAL
 * reason, not a generic "could not open". The host posts
 * `{type: 'database-failed', message}` to the main process, which surfaces it
 * as an error event; the newer-database case must tell the user to run
 * `./kleio.sh update`.
 *
 * These tests run the REAL built host against a temp data dir holding a
 * database from a NEWER schema version, and collect what the host posts.
 */

const hostEntry = ensureCoreHostBundle();

/** Temp dirs created here are removed after the whole file. */
const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-db-open-'));
  tempDirs.push(dir);
  return dir;
}

/** A database whose user_version is past what this build knows. */
function seedNewerDatabase(dir: string): void {
  const path = join(dir, 'kleio.db');
  const db = createNodeSqliteDatabase(path);
  try {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 5}`);
    db.exec(
      `CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
    );
    db.prepare(
      `INSERT INTO schema_meta (key, value) VALUES ('user_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(SCHEMA_VERSION + 5);
  } finally {
    db.close();
  }
}

/** Start the built host over `dir`; resolve with every message it posts. */
function startHostOverDir(dir: string, collectMs: number): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const seen: Array<Record<string, unknown>> = [];
    const worker = new Worker(hostEntry, {
      env: { ...process.env, KLEIO_DATA_DIR: dir },
    });
    worker.on('message', (message: unknown) => {
      if (typeof message === 'object' && message !== null) {
        seen.push(message as Record<string, unknown>);
      }
    });
    worker.once('error', reject);
    setTimeout(async () => {
      await worker.terminate();
      resolve(seen);
    }, collectMs);
  });
}

describe('core host: the database open failure reaches the main process (item 4)', () => {
  it('posts a database-failed message naming ./kleio.sh update for a newer database', async () => {
    const dir = tempDataDir();
    seedNewerDatabase(dir);

    const seen = await startHostOverDir(dir, 3_000);

    const failed = seen.find((entry) => entry.type === 'database-failed');
    expect(failed).toBeDefined();
    const message = failed?.message as string;
    expect(message).toContain('./kleio.sh update');
    // The reason is specific: the versions are named, not a generic "could not open".
    expect(message).toContain(String(SCHEMA_VERSION));
    expect(message).toContain(String(SCHEMA_VERSION + 5));

    // And the host still starts WITHOUT a database (fail-closed), still ready.
    expect(seen.some((entry) => entry.type === 'ready')).toBe(true);
  }, 20_000);

  it('a healthy database posts no database-failed message', async () => {
    const dir = tempDataDir();

    const seen = await startHostOverDir(dir, 3_000);

    expect(seen.some((entry) => entry.type === 'database-failed')).toBe(false);
    expect(seen.some((entry) => entry.type === 'ready')).toBe(true);
  }, 20_000);
});
