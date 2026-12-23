/**
 * Stage 3a item 8: the host-side wiring of the daily database backup.
 *
 * The keeper's bookkeeping lives in the core (`@kleio/core` `createBackupKeeper`,
 * decision 008: no Node imports in core); the FILE operations live here, in
 * the utility process on the real node:fs — the same seam as the migration
 * backup (`backupDatabase`) and the file tools' `FsHost`.
 *
 * The copies are named `kleio-YYYY-MM-DD.db` (UTC day stamp) under the
 * backups dir; the seven newest are kept (the core's `BACKUP_KEEP`). The
 * dir is created on first use. A copy is taken once a day: the keeper skips
 * the copy when today's name already exists (pruning still runs).
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';

import { createBackupKeeper, type BackupKeeper } from '@kleio/core';

/** The backup file names the keeper recognises (and may prune). */
const BACKUP_NAME = /^kleio-\d{4}-\d{2}-\d{2}\.db$/;

/** Options for {@link createDatabaseBackupKeeper}. */
export interface DatabaseBackupKeeperOptions {
  /** The database file path (the source of every copy). */
  databasePath: string;
  /** The directory the copies live in (created on first use). */
  backupDir: string;
  /** Clock. Injected in tests; defaults to Date.now. */
  now?: () => number;
}

/**
 * Create the daily database backup keeper over the real node:fs. Every file
 * operation is injected into the core's keeper; this module owns the fs.
 */
export function createDatabaseBackupKeeper(options: DatabaseBackupKeeperOptions): BackupKeeper {
  return createBackupKeeper({
    databasePath: options.databasePath,
    backupDir: options.backupDir,
    copyFile: (source, target) => {
      copyFileSync(source, target);
    },
    ensureDir: (dir) => {
      mkdirSync(dir, { recursive: true });
    },
    removeFile: (path) => {
      rmSync(path, { force: true });
    },
    listBackups: (dir) => {
      if (!existsSync(dir)) return [];
      return readdirSync(dir).filter((name) => BACKUP_NAME.test(name));
    },
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
}
