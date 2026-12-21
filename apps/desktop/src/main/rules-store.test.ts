import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import type { Rule } from '@kleio/core';

import { loadRules, rulesPath, saveRules } from './rules-store.js';

/**
 * The rules file is owned by the main process. These tests use a real temp
 * directory (no Electron) so the atomic-write and corrupt-file behaviour is
 * exercised exactly as it is in the app.
 */

const RULES: Rule[] = [
  {
    id: 'rule-1',
    words: ['echo', 'hi'],
    decision: 'always',
    tool: 'terminal',
    createdAt: 1700000000000,
  },
  {
    id: 'rule-2',
    words: ['rm', '-rf'],
    decision: 'never',
    tool: 'terminal',
    createdAt: 1700000000001,
  },
];

let dir: string;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function freshDir(): string {
  dir = mkdtempSync(join(tmpdir(), 'kleio-rules-'));
  return dir;
}

describe('rules-store (main process)', () => {
  it('rulesPath puts rules.json in the user data dir, never the repo', () => {
    const path = rulesPath('/home/user/.local/share/kleio');
    expect(path).toBe('/home/user/.local/share/kleio/rules.json');
  });

  it('saves rules and returns them on load', () => {
    const path = join(freshDir(), 'rules.json');
    saveRules(path, RULES);

    const loaded = loadRules(path);
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind === 'loaded') {
      expect(loaded.rules).toEqual(RULES);
    }
  });

  it('a missing file is {kind: missing}, never a problem', () => {
    const path = join(freshDir(), 'rules.json');
    expect(loadRules(path)).toEqual({ kind: 'missing' });
  });

  it('a corrupt file is {kind: problem}, never a throw', () => {
    const path = join(freshDir(), 'rules.json');
    writeFileSync(path, '{not json', 'utf8');

    const loaded = loadRules(path);
    expect(loaded.kind).toBe('problem');
    if (loaded.kind === 'problem') {
      expect(loaded.problem.code).toBe('invalid');
    }
  });

  it('a schema-invalid file is {kind: problem}, never a throw', () => {
    const path = join(freshDir(), 'rules.json');
    // Empty words would match everything; the persisted schema refuses them.
    writeFileSync(
      path,
      JSON.stringify({
        rules: [{ id: 'rule-1', words: [], decision: 'always', tool: 'terminal', createdAt: 1 }],
      }),
      'utf8',
    );

    const loaded = loadRules(path);
    expect(loaded.kind).toBe('problem');
    if (loaded.kind === 'problem') {
      expect(loaded.problem.code).toBe('invalid');
    }
  });

  it('an unknown decision is refused by the persisted schema', () => {
    const path = join(freshDir(), 'rules.json');
    writeFileSync(
      path,
      JSON.stringify({
        rules: [
          { id: 'rule-1', words: ['ls'], decision: 'sometimes', tool: 'terminal', createdAt: 1 },
        ],
      }),
      'utf8',
    );

    const loaded = loadRules(path);
    expect(loaded.kind).toBe('problem');
  });

  it('saveRules refuses to write a schema-invalid rule', () => {
    const path = join(freshDir(), 'rules.json');
    const bad = [
      { id: 'rule-1', words: [], decision: 'always', tool: 'terminal', createdAt: 1 },
    ] as unknown as Rule[];
    expect(() => saveRules(path, bad)).toThrow(/Refusing to write invalid rules/);
  });

  it('the file is written at mode 0600 (owner read/write only)', () => {
    const path = join(freshDir(), 'rules.json');
    saveRules(path, RULES);

    const mode = statSync(path).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('the write is atomic: no temp files survive a successful save', () => {
    const dir = freshDir();
    const path = join(dir, 'rules.json');
    saveRules(path, RULES);

    const entries = readdirSync(dir);
    expect(entries).toEqual(['rules.json']);
  });

  it('the saved file is pretty-printed JSON with a rules array', () => {
    const path = join(freshDir(), 'rules.json');
    saveRules(path, RULES);

    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as { rules: Rule[] };
    expect(parsed.rules).toEqual(RULES);
    // Pretty-printed: the file is human-readable, like settings.json.
    expect(raw).toContain('\n');
  });

  it('an empty rules list round-trips (the user deleted every rule)', () => {
    const path = join(freshDir(), 'rules.json');
    saveRules(path, []);

    const loaded = loadRules(path);
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind === 'loaded') {
      expect(loaded.rules).toEqual([]);
    }
  });
});
