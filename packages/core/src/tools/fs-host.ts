/**
 * The filesystem boundary for the file tools (stage 2c item 5, decision 017).
 *
 * `@kleio/core` compiles with no Node lib and no `@types/node` (decision
 * 008), so the fs operations the file tools need — realpath, stat, read,
 * hash, backup, atomic write — go through this small injected interface, the
 * SAME dependency-injection shape as `PtyHost` (decision 011): the manager's
 * logic lives in core, the native binding lives in the desktop host.
 *
 * The REAL implementation is
 * `apps/desktop/src/core-host/node-fs-host.ts` (real `node:fs`, injected
 * into `createAgentService({ fs })`). Core unit tests inject a FAKE host.
 * Without an injected host the file tools are simply not advertised (the
 * same fail-closed shape as the terminal tool's pty/dataDir condition).
 *
 * The interface is deliberately tiny: realpath, stat, readText, hashText,
 * backupFile, writeTempThenRename. Nothing else may leak through it
 * (decision 017): no create, no delete, no directory listing, no env, no
 * pid. Stage 2c edits EXISTING files only — there is no create/delete
 * operation on this boundary at all.
 */

/** What a stat call reports about one file. */
export interface FsStat {
  /** Size in bytes. */
  size: number;
  /** Last-modified time, epoch milliseconds. */
  mtimeMs: number;
  /** The file mode bits (what `chmod` would see). */
  mode: number;
}

/** The result of a read-or-hash call that could not complete. */
export interface FsError {
  ok: false;
  /** Why it failed, as a readable message for the model. */
  message: string;
  /**
   * Why it failed, classified. `'not-found'` means the path does not exist
   * (or is not a file); `'binary'` means the file contains a NUL byte and is
   * refused; `'too-large'` means the file is over the caller's cap;
   * `'not-a-directory'` (decision 018(c), `statDir` only) means the path
   * exists but is NOT a directory — the working-folder validation's "a file
   * is refused with a clear message" case.
   */
  reason: 'not-found' | 'binary' | 'too-large' | 'not-a-directory' | 'io';
}

/** One filesystem operation result: the value, or a classified error. */
export type FsResult<T> = { ok: true; value: T } | FsError;

/**
 * What `readText` returns: the text it read, whether it hit the cap, and the
 * file's total size. Over-cap reads are TRUNCATED, not refused (decision
 * 017: "a file over the cap returns the cap + a hint, not the whole
 * file") — `truncated` tells the caller to append the "read more" hint.
 */
export interface FsReadText {
  /** The utf8 text read (at most `maxBytes` bytes of the file). */
  text: string;
  /** True when the file was larger than `maxBytes` and the text is capped. */
  truncated: boolean;
  /** The file's total size in bytes, even when truncated. */
  totalBytes: number;
}

/**
 * What `readBytes` returns (stage 3c item 5): the raw bytes read (at most
 * `maxBytes` of them) and the file's total size. Over-cap reads are
 * refused (`'too-large'`) — an image is all-or-nothing, a truncated file is
 * useless — so this shape carries no `truncated` flag.
 */
export interface FsReadBytes {
  /** The bytes read (at most `maxBytes` bytes of the file). */
  bytes: Uint8Array;
  /** The file's total size in bytes. */
  totalBytes: number;
}

/**
 * One file the tools can read, hash, back up and edit. All methods are
 * synchronous by contract (the file tools run inside one tool call; a small
 * file's read is not a workload that needs async).
 */
export interface FsHost {
  /**
   * Resolve symlinks to the real path, so a fingerprint keyed on one path
   * cannot be bypassed by editing through a link to the same target.
   */
  realpath(path: string): FsResult<string>;
  /** Stat the file. `'not-found'` when it does not exist or is not a file. */
  stat(path: string): FsResult<FsStat>;
  /**
   * Stat the path and report whether it IS A DIRECTORY (decision 018(c),
   * stage 2c item 6): the working-folder validation's check. `'not-found'`
   * when the path does not exist; `'not-a-directory'` when it exists but is
   * NOT a directory (the "a file is refused with a clear message" case).
   *
   * The MINIMAL addition to the interface for item 7 — `stat` alone cannot
   * answer the question (it refuses non-files with `'not-found'`, which
   * cannot distinguish "does not exist" from "is a file"), and no other
   * operation is added: no listing, no create, no delete (decision 017's
   * "the interface is deliberately tiny" rule holds).
   */
  statDir(path: string): FsResult<FsStat>;
  /**
   * Read the file as utf8 text, capped at `maxChars` CHARACTERS (the same
   * unit as FILE_MAX_CHARS — both hosts decode first and slice by character
   * count, so a multi-byte UTF-8 sequence is never split). Refuses when the
   * file contains a NUL byte (`'binary'`) — the tool's rule that binary
   * files are never read or edited. Over-cap files are TRUNCATED, not
   * refused: the result carries `truncated: true` and the total size, so
   * the caller can append the "read more" hint (the read-cap rule;
   * decision 017).
   */
  readText(path: string, maxChars: number): FsResult<FsReadText>;
  /**
   * The whole file's sha256, hex-encoded. The diff-integrity fingerprint
   * (decision 012(b)(2)) and the per-chat fingerprint both rest on this: a
   * same-length edit elsewhere changes it.
   */
  hashText(path: string): FsResult<string>;
  /**
   * Read the file as raw bytes, capped at `maxBytes` (stage 3c item 5).
   * Used by `file_read` to detect and return image content: the sniff only
   * needs the first bytes, but a full read carries the whole image when the
   * model has vision. Over-cap reads are refused with `'too-large'` (an
   * image is all-or-nothing — a truncated PNG is useless), and the result
   * carries the total size so the caller can refuse with an honest number.
   */
  readBytes(path: string, maxBytes: number): FsResult<FsReadBytes>;
  /**
   * Copy the file under `backupsDir` (decision 017(d)'s layout:
   * `<backupsDir>/<flattened-realpath>/<timestamp>-<basename>`) and return
   * the backup path. Called BEFORE the edit; the edit proceeds only if this
   * succeeds.
   */
  backupFile(path: string, backupsDir: string): FsResult<string>;
  /**
   * The ATOMIC edit write (decision 017(c)): write `content` to a temp file
   * in the SAME folder as `path`, chmod it to `mode` (the original file's
   * mode — "KEEP the original file mode"), then rename it over `path`. One
   * operation, so "temp + rename + mode preserved" is one auditable
   * boundary. The target must already exist (the caller refuses a
   * non-existent path before calling this).
   */
  writeTempThenRename(path: string, content: string, mode: number): FsResult<void>;
}
