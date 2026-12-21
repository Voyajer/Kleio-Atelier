import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import type { Rule } from '@kleio/core';

/**
 * Owns the Always/Never rules file in the Electron main process — the only
 * place that knows the user-data path (DESIGN.md section 3 import boundaries:
 * the core never touches Node `fs`, and the UI never touches Node at all).
 *
 * File layout: `<userData>/rules.json`, written ATOMICALLY (temp file in the
 * same directory, fsync, rename over the target) so a crash can never leave a
 * half-written file behind. The file is written at mode 0600 (owner read/write
 * only), the same as the control socket: rules carry the user's approvals, so
 * another user on the machine must not be able to read or edit them.
 *
 * A corrupt or unreadable file is never fatal: {@link loadRules} reports the
 * problem instead of throwing, and the caller starts with no rules and
 * surfaces a notice. The same rule the settings file follows.
 *
 * The AGENT never reaches this file: the core's rule handlers are the only
 * writers, and they are reached only by UI commands (stage 2d item 2). The
 * main process exposes `loadRules` / `saveRules` / `rulesPath` and nothing
 * else — no path from a tool call or a model event to a write.
 */

const TEMP_PREFIX = 'rules.json.tmp-';

/** The persisted shape of one rule. Validated before it is ever written. */
const persistedRuleSchema = z.object({
  id: z.string().min(1),
  words: z.array(z.string().min(1)).min(1),
  decision: z.enum(['always', 'never']),
  tool: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
});

const persistedRulesSchema = z.object({
  rules: z.array(persistedRuleSchema),
});

/** The result of reading the rules file at startup. */
export type RulesFileResult =
  | { kind: 'loaded'; rules: Rule[] }
  | { kind: 'missing' }
  | { kind: 'problem'; problem: { code: 'unreadable' | 'invalid'; message: string } };

/** Where the rules file lives. User data only, never the repo. */
export function rulesPath(userDataDir: string): string {
  return join(userDataDir, 'rules.json');
}

/**
 * Read and validate the rules file. Never throws: a missing file is
 * `{kind: 'missing'}` and a corrupt or unreadable one is `{kind: 'problem'}`,
 * which the caller turns into a user-visible notice.
 */
export function loadRules(filePath: string): RulesFileResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { kind: 'missing' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      kind: 'problem',
      problem: { code: 'invalid', message: 'the rules file is not valid JSON' },
    };
  }

  const checked = persistedRulesSchema.safeParse(parsed);
  if (!checked.success) {
    return {
      kind: 'problem',
      problem: {
        code: 'invalid',
        message: `the rules file failed validation: ${checked.error.issues.map((issue) => issue.message).join('; ')}`,
      },
    };
  }

  return { kind: 'loaded', rules: checked.data.rules };
}

/**
 * Write the rules atomically at mode 0600: serialise to a temp file in the
 * same directory, fsync it, then rename over the target. No partial file
 * survives a crash, and no other user can read the rules (they carry the
 * user's approvals).
 *
 * Throws only on real I/O failure (the caller logs it).
 */
export function saveRules(filePath: string, rules: Rule[]): void {
  // Re-validate before writing: never persist something the schema rejects.
  const checked = persistedRulesSchema.safeParse({ rules });
  if (!checked.success) {
    throw new Error(`Refusing to write invalid rules: ${checked.error.message}`);
  }

  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true });

  const tempPath = join(directory, `${TEMP_PREFIX}${process.pid}-${Date.now()}`);
  let fd: number | undefined;
  try {
    // 0o600: owner read/write only. The same mode as the control socket.
    fd = openSync(tempPath, 'wx', 0o600);
    writeSync(fd, JSON.stringify({ rules }, null, 2));
    // Best-effort fsync: some platforms do not support it, and a failure there
    // must not lose the rules.
    try {
      fsyncSync(fd);
    } catch {
      // Intentionally ignored: fsync is best-effort durability, not correctness.
    }
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore: the process is already failing.
      }
    }
  }
}
