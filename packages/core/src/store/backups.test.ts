import { describe, expect, it } from 'vitest';

import {
  BACKUP_KEEP,
  createBackupKeeper,
  lastBackupAgeDays,
  type BackupKeeperOptions,
} from './backups.js';

/**
 * Stage 3a item 8: the daily backup keeper and the 30-day trash purge's
 * companion (the backup age for the doctor). The keeper is pure bookkeeping
 * over an injected file host, so these tests run WITHOUT a database and
 * WITHOUT any real fs — the fake clock proves the once-a-day boundary and
 * the keep-7 rule exactly (the stage's own rule: tests use the real
 * implementation against temp files; here the "real implementation" is the
 * bookkeeping, and the file host is the injected seam).
 */

interface FakeFs {
  dirs: Set<string>;
  files: Map<string, string>;
  copies: Array<{ source: string; target: string }>;
  removed: string[];
}

function fakeFs(initialFiles: string[] = []): { fs: FakeFs; options: BackupKeeperOptions } {
  const fs: FakeFs = {
    dirs: new Set(),
    files: new Map(),
    copies: [],
    removed: [],
  };
  for (const name of initialFiles) {
    fs.files.set(name, 'content');
  }
  const options: BackupKeeperOptions = {
    databasePath: '/data/kleio.db',
    backupDir: '/data/backups',
    copyFile: (source, target) => {
      fs.copies.push({ source, target });
      fs.files.set(target.split('/').at(-1) ?? target, 'content');
    },
    ensureDir: (dir) => {
      fs.dirs.add(dir);
    },
    removeFile: (path) => {
      fs.removed.push(path);
      fs.files.delete(path.split('/').at(-1) ?? path);
    },
    listBackups: (dir) => {
      void dir;
      return [...fs.files.keys()].filter((name) => name.startsWith('kleio-')).sort();
    },
  };
  return { fs, options };
}

describe('store/backups: the daily backup keeper (stage 3a item 8)', () => {
  it('takes one copy per day: a second call the same day copies nothing', () => {
    const { fs, options } = fakeFs();
    let today = Date.parse('2026-06-01T10:00:00.000Z');
    const keeper = createBackupKeeper({ ...options, now: () => today });

    const first = keeper.takeDailyBackup();
    expect(first).toBe('/data/backups/kleio-2026-06-01.db');
    expect(fs.copies).toHaveLength(1);

    // Later the same day: no second copy (the once-a-day rule).
    today += 60_000;
    const second = keeper.takeDailyBackup();
    expect(second).toBeUndefined();
    expect(fs.copies).toHaveLength(1);
  });

  it('a new day takes a new copy', () => {
    const { fs, options } = fakeFs();
    let today = Date.parse('2026-06-01T10:00:00.000Z');
    const keeper = createBackupKeeper({ ...options, now: () => today });

    keeper.takeDailyBackup();
    today += 86_400_000;
    const second = keeper.takeDailyBackup();
    expect(second).toBe('/data/backups/kleio-2026-06-02.db');
    expect(fs.copies).toHaveLength(2);
  });

  it('keeps the newest 7 and removes the rest', () => {
    const names = [
      'kleio-2026-05-20.db',
      'kleio-2026-05-21.db',
      'kleio-2026-05-22.db',
      'kleio-2026-05-23.db',
      'kleio-2026-05-24.db',
      'kleio-2026-05-25.db',
      'kleio-2026-05-26.db',
      'kleio-2026-05-27.db',
    ];
    const { fs, options } = fakeFs(names);
    const keeper = createBackupKeeper({
      ...options,
      now: () => Date.parse('2026-05-28T10:00:00.000Z'),
    });

    // 8 existing + today's copy = 9; the keeper keeps 7, so the two oldest
    // (2026-05-20, 2026-05-21) are removed.
    const taken = keeper.takeDailyBackup();
    expect(taken).toBe('/data/backups/kleio-2026-05-28.db');
    expect(fs.removed).toEqual([
      '/data/backups/kleio-2026-05-20.db',
      '/data/backups/kleio-2026-05-21.db',
    ]);
    expect(fs.files.size).toBe(BACKUP_KEEP);
  });

  it('pruning runs even when today already has a copy', () => {
    // 9 existing copies (8 old + today's): keeping 7 removes the 2 oldest.
    const names = [
      'kleio-2026-05-20.db',
      'kleio-2026-05-21.db',
      'kleio-2026-05-22.db',
      'kleio-2026-05-23.db',
      'kleio-2026-05-24.db',
      'kleio-2026-05-25.db',
      'kleio-2026-05-26.db',
      'kleio-2026-05-27.db',
      'kleio-2026-05-28.db',
    ];
    const { fs, options } = fakeFs(names);
    const keeper = createBackupKeeper({
      ...options,
      now: () => Date.parse('2026-05-28T12:00:00.000Z'),
    });

    const taken = keeper.takeDailyBackup();
    expect(taken).toBeUndefined();
    expect(fs.copies).toHaveLength(0);
    expect(fs.removed).toEqual([
      '/data/backups/kleio-2026-05-20.db',
      '/data/backups/kleio-2026-05-21.db',
    ]);
    expect(fs.files.size).toBe(BACKUP_KEEP);
  });

  it('a copy failure throws (the host decides; the keeper never swallows)', () => {
    const { options } = fakeFs();
    const failing = createBackupKeeper({
      ...options,
      copyFile: () => {
        throw new Error('disk full');
      },
      now: () => Date.parse('2026-06-01T10:00:00.000Z'),
    });
    expect(() => failing.takeDailyBackup()).toThrow('disk full');
  });
});

describe('store/backups: the backup age for the doctor (stage 3a item 9)', () => {
  it('no backups is the honest undefined', () => {
    const { options } = fakeFs();
    expect(
      lastBackupAgeDays({ ...options, now: () => Date.parse('2026-06-01T10:00:00.000Z') }),
    ).toBeUndefined();
  });

  it('the age counts from the newest backup name', () => {
    const { options } = fakeFs(['kleio-2026-05-25.db', 'kleio-2026-05-28.db']);
    const age = lastBackupAgeDays({
      ...options,
      now: () => Date.parse('2026-05-30T10:00:00.000Z'),
    });
    expect(age).toBe(2);
  });

  it('an unparseable name is not a number (honest undefined)', () => {
    const { options } = fakeFs(['not-a-backup.db']);
    expect(
      lastBackupAgeDays({ ...options, now: () => Date.parse('2026-06-01T10:00:00.000Z') }),
    ).toBeUndefined();
  });
});
