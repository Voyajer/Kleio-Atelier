/**
 * Integration test for the REAL fs host (stage 2c item 5, decision 017(c)).
 *
 * This is the desktop side of the injected boundary: the host implements the
 * core's `FsHost` interface on top of real `node:fs`. The test drives REAL
 * temp files through the host — read, hash, backup, atomic write, mode
 * preservation, changed-on-disk refusal — and never touches the real home
 * (a TEMP dir for every file and the backups dir).
 *
 * Only harmless operations: text files, small writes, no network, no sudo.
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createNodeFsHost } from './node-fs-host.js';

describe('node-fs host (real files, temp dirs)', () => {
  let workDir: string;
  let backupsDir: string;

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), 'kleio-fs-test-'));
    backupsDir = mkdtempSync(join(tmpdir(), 'kleio-fs-backups-'));
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(backupsDir, { recursive: true, force: true });
  });

  it('reads a text file and reports its size', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'a.txt');
    writeFileSync(path, 'hello\nworld\n', 'utf8');

    const read = host.readText(path, 1000);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.text).toBe('hello\nworld\n');
    expect(read.value.truncated).toBe(false);
    expect(read.value.totalBytes).toBe(12);

    const stat = host.stat(path);
    expect(stat.ok).toBe(true);
    if (!stat.ok) return;
    expect(stat.value.size).toBe(12);
  });

  it('refuses a binary file (NUL byte)', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'bin.txt');
    writeFileSync(path, 'abc\0def', 'utf8');

    const read = host.readText(path, 1000);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.reason).toBe('binary');
  });

  it('truncates an over-cap read and reports the total size', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'big.txt');
    writeFileSync(path, 'x'.repeat(500), 'utf8');

    const read = host.readText(path, 100);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.truncated).toBe(true);
    expect(read.value.totalBytes).toBe(500);
    expect(read.value.text).toBe('x'.repeat(100));
  });

  it('hashes the whole file (sha256 hex)', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'hash.txt');
    writeFileSync(path, 'hello\n', 'utf8');

    const hash = host.hashText(path);
    expect(hash.ok).toBe(true);
    if (!hash.ok) return;
    // sha256 of "hello\n" — pinned so a wrong algorithm fails here.
    expect(hash.value).toBe('5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03');
  });

  it('backs a file up under the backups dir with the flattened-path layout', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'backup-me.txt');
    writeFileSync(path, 'original\n', 'utf8');

    const backup = host.backupFile(path, backupsDir);
    expect(backup.ok).toBe(true);
    if (!backup.ok) return;
    // The layout: <backupsDir>/<flattened-realpath>/<timestamp>-<basename>.
    expect(backup.value).toContain(backupsDir);
    // The FILE name is <timestamp>-<basename>; anchor to the last segment so
    // the flattened folder name (which contains digits) cannot match.
    expect(backup.value.split('/').pop()).toMatch(/^\d+-backup-me\.txt$/);
    // The backup holds the ORIGINAL content.
    expect(readFileSync(backup.value, 'utf8')).toBe('original\n');
  });

  it('writes atomically (temp + rename) and preserves the file mode', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'atomic.txt');
    writeFileSync(path, 'before\n', 'utf8');
    chmodSync(path, 0o600);

    const written = host.writeTempThenRename(path, 'after\n', 0o600);
    expect(written.ok).toBe(true);
    // The content changed and the mode is preserved.
    expect(readFileSync(path, 'utf8')).toBe('after\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // No temp file is left behind: the folder holds only the real file.
    const entries = readdirSync(workDir);
    expect(entries.some((entry) => entry.includes('kleio-edit'))).toBe(false);
  });

  it('changed-on-disk refusal: the hash changes when the file changes', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'integrity.txt');
    writeFileSync(path, 'hello world\n', 'utf8');

    const before = host.hashText(path);
    expect(before.ok).toBe(true);
    if (!before.ok) return;

    // The file changes on disk (the user edited it, or another process did).
    writeFileSync(path, 'hello WORLD\n', 'utf8');

    const after = host.hashText(path);
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    // The whole-file hash changed: the diff-integrity check (decision
    // 012(b)(2)) would refuse the edit — a same-length change elsewhere is
    // caught because the hash covers the WHOLE file.
    expect(after.value).not.toBe(before.value);
  });

  it('realpath resolves a symlink to the real target', () => {
    const host = createNodeFsHost();
    const real = join(workDir, 'real.txt');
    const link = join(workDir, 'link.txt');
    writeFileSync(real, 'target\n', 'utf8');
    symlinkSync(real, link);

    const resolved = host.realpath(link);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    // The link resolves to the REAL target, so a fingerprint keyed on the
    // real path cannot be bypassed by editing through the link.
    expect(resolved.value).toBe(real);
  });

  it('a non-existent path refuses with a readable message', () => {
    const host = createNodeFsHost();
    const read = host.readText(join(workDir, 'nope.txt'), 100);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.reason).toBe('not-found');
    expect(read.message).toContain('nope.txt');
  });

  // Stage 3c item 5: the raw-byte read the image path of file_read uses.
  it('readBytes returns the file bytes and the total size', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'raw.bin');
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    writeFileSync(path, bytes);
    const read = host.readBytes(path, 1024);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.bytes).toEqual(bytes);
    expect(read.value.totalBytes).toBe(8);
  });

  it('readBytes refuses an over-cap file (too-large), never truncates', () => {
    const host = createNodeFsHost();
    const path = join(workDir, 'over.bin');
    writeFileSync(path, new Uint8Array(200));
    const read = host.readBytes(path, 100);
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.reason).toBe('too-large');
    expect(read.message).toContain('over the 100-byte limit');
  });

  it('mkdirSync of the backups folder works (the backup creates its folder)', () => {
    const host = createNodeFsHost();
    const nested = join(workDir, 'nested', 'dir');
    mkdirSync(nested, { recursive: true });
    const path = join(nested, 'file.txt');
    writeFileSync(path, 'content\n', 'utf8');

    const backup = host.backupFile(path, backupsDir);
    expect(backup.ok).toBe(true);
    if (!backup.ok) return;
    expect(readFileSync(backup.value, 'utf8')).toBe('content\n');
  });
});
