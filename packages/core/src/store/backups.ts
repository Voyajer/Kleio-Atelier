/**
 * Stage 3a item 8: the daily database backup, keeping 7.
 *
 * A copy of the database file is taken once a day while Kleio runs (the host
 * calls {@link createBackupKeeper}'s `takeDailyBackup` at startup and when
 * the day rolls over). The copies are named `kleio-YYYY-MM-DD.db` next to
 * the database; the seven newest are kept and the rest are removed. The core
 * owns the bookkeeping (which copies exist, which to delete); the host owns
 * the file operations (the copy itself) — the same seam as the migration
 * backup. No Node imports (decision 008): every fs operation is injected.
 *
 * The clock is injected (the fake clock proves the once-a-day boundary).
 */

/** How many daily copies to keep (the stage's own number). */
export const BACKUP_KEEP = 7;

/** Options for {@link createBackupKeeper}. */
export interface BackupKeeperOptions {
  /** The database file path (the source of every copy). */
  databasePath: string;
  /** The directory the copies live in (created on first use). */
  backupDir: string;
  /** Copy the database file to `target`. Injected by the host; throws on failure. */
  copyFile: (source: string, target: string) => void;
  /** Create `backupDir` if missing. Injected by the host. */
  ensureDir: (dir: string) => void;
  /** Remove a file. Injected by the host. */
  removeFile: (path: string) => void;
  /** List the backup file names in `backupDir`. Injected by the host. */
  listBackups: (dir: string) => string[];
  /** Clock. Injected in tests; defaults to Date.now. */
  now?: () => number;
}

/** The backup keeper. */
export interface BackupKeeper {
  /**
   * Take a copy if today's does not exist yet, then prune to the newest
   * {@link BACKUP_KEEP}. Returns the copy's path when a copy was taken,
   * undefined when today's copy already existed (the once-a-day rule).
   */
  takeDailyBackup(): string | undefined;
}

/** The YYYY-MM-DD part of a backup name (UTC — the copies are daily). */
function dayStamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The backup file name for a day stamp. */
function backupName(stamp: string): string {
  return `kleio-${stamp}.db`;
}

/**
 * Create the backup keeper. Pure bookkeeping over the injected file host:
 * no Node imports (decision 008), no fs of its own.
 */
export function createBackupKeeper(options: BackupKeeperOptions): BackupKeeper {
  const now = options.now ?? Date.now;

  /** Keep the newest {@link BACKUP_KEEP} names; remove the rest. */
  const prune = (names: string[]): void => {
    const sorted = [...names].sort();
    const keep = new Set(sorted.slice(-BACKUP_KEEP));
    for (const name of sorted) {
      if (!keep.has(name)) {
        options.removeFile(`${options.backupDir}/${name}`);
      }
    }
  };

  const takeDailyBackup = (): string | undefined => {
    const stamp = dayStamp(now());
    const name = backupName(stamp);
    const target = `${options.backupDir}/${name}`;
    const existing = options.listBackups(options.backupDir);
    if (existing.includes(name)) {
      // Today's copy exists: the once-a-day rule says do not copy again.
      // Pruning still runs (older copies may have piled up).
      prune(existing);
      return undefined;
    }
    options.ensureDir(options.backupDir);
    options.copyFile(options.databasePath, target);
    const after = options.listBackups(options.backupDir);
    prune(after);
    return target;
  };

  return { takeDailyBackup };
}

/**
 * The last backup's age in days, for the doctor (stage 3a item 9). Counts
 * from the newest backup name's day stamp; `undefined` when there are no
 * backups at all (the honest "never backed up"). Pure: the file list is
 * injected, the clock is injected.
 */
export function lastBackupAgeDays(options: {
  listBackups: (dir: string) => string[];
  backupDir: string;
  now?: () => number;
}): number | undefined {
  const names = options.listBackups(options.backupDir);
  if (names.length === 0) return undefined;
  const newest = [...names].sort().at(-1);
  if (newest === undefined) return undefined;
  const stamp = newest.replace(/^kleio-/, '').replace(/\.db$/, '');
  const stamped = Date.parse(`${stamp}T00:00:00.000Z`);
  if (Number.isNaN(stamped)) return undefined;
  const now = options.now ?? Date.now;
  return Math.floor((now() - stamped) / 86_400_000);
}
