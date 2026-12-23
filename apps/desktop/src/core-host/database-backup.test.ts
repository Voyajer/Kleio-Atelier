import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createDatabaseBackupKeeper } from './database-backup.js';

/**
 * Stage 3a item 8: the host-side daily backup keeper over the REAL node:fs.
 * The keeper's bookkeeping is proven in packages/core/src/store/backups.test.ts
 * (fake clock, injected file host); this suite proves the wiring: the copy is
 * a real file, the name carries the UTC day stamp, the dir is created on
 * first use, the second call the same day copies nothing, and the prune keeps
 * the newest seven. Every file lives in a TEMP dir (the stage safety rule —
 * never the user's real database or backups).
 */

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kleio-db-backup-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A temp dir with a fake database file in it. */
function withDatabase(): { dir: string; databasePath: string } {
  const dir = tempDir();
  const databasePath = join(dir, 'kleio.db');
  writeFileSync(databasePath, 'fake database content', 'utf8');
  return { dir, databasePath };
}

describe('core-host/database-backup: the daily backup over real fs (stage 3a item 8)', () => {
  it('takes one copy a day, named with the UTC day stamp, under the backups dir', () => {
    const { dir, databasePath } = withDatabase();
    const now = Date.parse('2026-06-01T10:00:00.000Z');
    const keeper = createDatabaseBackupKeeper({
      databasePath,
      backupDir: join(dir, 'backups'),
      now: () => now,
    });

    const taken = keeper.takeDailyBackup();
    expect(taken).toBe(join(dir, 'backups', 'kleio-2026-06-01.db'));
    expect(taken).toBeDefined();
    if (taken === undefined) throw new Error('unreachable');
    expect(existsSync(taken)).toBe(true);

    // The copy is a real file with the source's content.
    expect(readFileSync(taken, 'utf8')).toBe('fake database content');

    // The dir was created on first use and holds exactly the one copy.
    expect(readdirSync(join(dir, 'backups'))).toEqual(['kleio-2026-06-01.db']);
  });

  it('a second call the same day copies nothing (the once-a-day rule)', () => {
    const { dir, databasePath } = withDatabase();
    let now = Date.parse('2026-06-01T10:00:00.000Z');
    const keeper = createDatabaseBackupKeeper({
      databasePath,
      backupDir: join(dir, 'backups'),
      now: () => now,
    });

    expect(keeper.takeDailyBackup()).toBeDefined();
    now += 60_000; // one minute later, same UTC day
    expect(keeper.takeDailyBackup()).toBeUndefined();
    expect(readdirSync(join(dir, 'backups'))).toHaveLength(1);
  });

  it('a new day takes a new copy', () => {
    const { dir, databasePath } = withDatabase();
    let now = Date.parse('2026-06-01T10:00:00.000Z');
    const keeper = createDatabaseBackupKeeper({
      databasePath,
      backupDir: join(dir, 'backups'),
      now: () => now,
    });

    keeper.takeDailyBackup();
    now += 86_400_000; // the next UTC day
    expect(keeper.takeDailyBackup()).toBe(join(dir, 'backups', 'kleio-2026-06-02.db'));
    expect(readdirSync(join(dir, 'backups')).sort()).toEqual([
      'kleio-2026-06-01.db',
      'kleio-2026-06-02.db',
    ]);
  });

  it('keeps the newest 7 copies and removes the rest', () => {
    const { dir, databasePath } = withDatabase();
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    // Eight older copies already on disk.
    for (let day = 20; day <= 27; day += 1) {
      writeFileSync(
        join(backupDir, `kleio-2026-05-${String(day).padStart(2, '0')}.db`),
        'x',
        'utf8',
      );
    }
    const keeper = createDatabaseBackupKeeper({
      databasePath,
      backupDir,
      now: () => Date.parse('2026-05-28T10:00:00.000Z'),
    });

    keeper.takeDailyBackup(); // 9 total -> keeps the newest 7
    const names = readdirSync(backupDir).sort();
    expect(names).toEqual([
      'kleio-2026-05-22.db',
      'kleio-2026-05-23.db',
      'kleio-2026-05-24.db',
      'kleio-2026-05-25.db',
      'kleio-2026-05-26.db',
      'kleio-2026-05-27.db',
      'kleio-2026-05-28.db',
    ]);
  });

  it('an unparseable name in the dir is left alone, never pruned', () => {
    const { dir, databasePath } = withDatabase();
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, 'kleio-2026-05-28.db'), 'x', 'utf8');
    writeFileSync(join(backupDir, 'not-a-backup.txt'), 'leave me', 'utf8');
    const keeper = createDatabaseBackupKeeper({
      databasePath,
      backupDir,
      now: () => Date.parse('2026-06-01T10:00:00.000Z'),
    });

    keeper.takeDailyBackup();
    // The foreign file survives (it is not a backup name); the backups stay.
    expect(existsSync(join(backupDir, 'not-a-backup.txt'))).toBe(true);
    expect(readdirSync(backupDir).sort()).toEqual([
      'kleio-2026-05-28.db',
      'kleio-2026-06-01.db',
      'not-a-backup.txt',
    ]);
  });
});
