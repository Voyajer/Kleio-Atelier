/**
 * The REAL filesystem host (stage 2c item 5, decision 017(c)).
 *
 * This is the desktop side of the injected boundary: `@kleio/core` owns the
 * file tools' LOGIC and never imports node:fs (core compiles with no Node
 * lib and no Electron, decision 008); the real `node:fs` binding lives HERE,
 * in the utility process. The tools drive this through the tiny `FsHost`
 * interface — realpath, stat, readText, hashText, backupFile,
 * writeTempThenRename — and nothing else may leak through it (decision 017:
 * no create, no delete, no directory listing).
 *
 * The backup layout (decision 017(d)): `<backupsDir>/<flattened-realpath>/
 * <timestamp>-<basename>` — the file's absolute real path flattened to one
 * folder name (every `/` replaced by `_`), then a file named
 * `<epoch-ms>-<original basename>`.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import type { FsHost, FsReadText, FsResult, FsStat } from '@kleio/core';

/** The readable message for a failed operation, as the tools return it. */
function fail(
  reason: 'not-found' | 'binary' | 'too-large' | 'not-a-directory' | 'io',
  message: string,
): FsResult<never> {
  return { ok: false, reason, message };
}

/**
 * Flatten an absolute real path into one folder name: every `/` replaced by
 * `_`, leading separators stripped. One folder per source file, so backups
 * are easy to audit with no nested-tree surprises (decision 017(d)).
 */
function flattenPath(realPath: string): string {
  return realPath.replaceAll('/', '_').replace(/^_+/, '');
}

/**
 * Create the real node:fs host. `backupsDir` is where file_edit backups go
 * before an edit (production: `<dataDir>/backups`; tests: a temp dir).
 */
export function createNodeFsHost(): FsHost {
  return {
    realpath(path) {
      try {
        return { ok: true, value: realpathSync(path) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('not-found', `cannot resolve ${path}: ${message}`);
      }
    },

    stat(path) {
      try {
        const stats = statSync(path);
        if (!stats.isFile()) {
          return fail('not-found', `${path} is not a regular file`);
        }
        const value: FsStat = {
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          mode: stats.mode,
        };
        return { ok: true, value };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('not-found', `cannot stat ${path}: ${message}`);
      }
    },

    // Decision 018(c) (stage 2c item 6): the working-folder validation's
    // check — the path must exist and IS A DIRECTORY. `'not-found'` when the
    // path does not exist; `'not-a-directory'` when it exists but is not a
    // directory (a file), so the handler can refuse with a clear message.
    statDir(path) {
      try {
        const stats = statSync(path);
        if (!stats.isDirectory()) {
          return fail('not-a-directory', `${path} is not a directory`);
        }
        const value: FsStat = {
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          mode: stats.mode,
        };
        return { ok: true, value };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('not-found', `cannot stat ${path}: ${message}`);
      }
    },

    readText(path, maxChars) {
      let buffer: Buffer;
      try {
        buffer = readFileSync(path);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('not-found', `cannot read ${path}: ${message}`);
      }
      // Binary refusal: a NUL byte anywhere in the file means it is not text.
      if (buffer.includes(0)) {
        return fail(
          'binary',
          `${path} is a binary file (contains a NUL byte); it is never read or edited`,
        );
      }
      const totalBytes = buffer.length;
      // The cap is in CHARACTERS (FILE_MAX_CHARS), not bytes: decode first,
      // then slice by character count. Truncating the buffer by BYTES could
      // split a multi-byte UTF-8 sequence and produce invalid text; the fake
      // host (tests) slices by string length, so both hosts must agree.
      const text = buffer.toString('utf8');
      const truncated = text.length > maxChars;
      const value: FsReadText = {
        text: truncated ? text.slice(0, maxChars) : text,
        truncated,
        totalBytes,
      };
      return { ok: true, value };
    },

    hashText(path) {
      let buffer: Buffer;
      try {
        buffer = readFileSync(path);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('not-found', `cannot hash ${path}: ${message}`);
      }
      return { ok: true, value: createHash('sha256').update(buffer).digest('hex') };
    },

    // Stage 3c item 5: read the file as raw bytes, capped at `maxBytes`.
    // Over-cap is refused ('too-large'), never truncated — an image is
    // all-or-nothing. The total size rides so the caller can refuse with an
    // honest number.
    readBytes(path, maxBytes) {
      let buffer: Buffer;
      try {
        buffer = readFileSync(path);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('not-found', `cannot read ${path}: ${message}`);
      }
      const totalBytes = buffer.length;
      if (totalBytes > maxBytes) {
        return fail(
          'too-large',
          `${path} is ${String(totalBytes)} bytes, over the ${String(maxBytes)}-byte limit`,
        );
      }
      return { ok: true, value: { bytes: new Uint8Array(buffer), totalBytes } };
    },

    backupFile(path, backupsDir) {
      try {
        const real = realpathSync(path);
        const folder = join(backupsDir, flattenPath(real));
        mkdirSync(folder, { recursive: true });
        const stamp = String(Date.now());
        const target = join(folder, `${stamp}-${basename(real)}`);
        copyFileSync(real, target);
        return { ok: true, value: target };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('io', `cannot back up ${path}: ${message}`);
      }
    },

    writeTempThenRename(path, content, mode) {
      try {
        const real = realpathSync(path);
        const dir = dirname(real);
        const temp = join(dir, `.kleio-edit-${process.pid}-${Date.now()}.tmp`);
        writeFileSync(temp, content, { mode });
        // KEEP the original file mode (the task's rule): chmod the temp to
        // the mode the original had before the write.
        chmodSync(temp, mode);
        renameSync(temp, real);
        return { ok: true, value: undefined };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fail('io', `cannot write ${path}: ${message}`);
      }
    },
  };
}
