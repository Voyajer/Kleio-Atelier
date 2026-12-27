import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import type { ConnectionConfig } from '@kleio/protocol';

import { loadSettings, saveSettings } from './settings-store.js';

/**
 * The settings file is owned by the main process. These tests use a real temp
 * directory (no Electron) so the atomic-write and corrupt-file behaviour is
 * exercised exactly as it is in the app.
 */

// The live config schema carries NO apiKey field (stage 1.5 item 2 moved the
// key to the keyring). The "persists no API key" test below simulates a key
// riding a raw object so the persisted output can be checked for its absence.
const CONFIG: ConnectionConfig = {
  provider: {
    id: 'unsloth',
    name: 'Unsloth Studio',
    type: 'openai-compatible',
    baseUrl: 'http://saved:9999/v1',
  },
  model: 'qwen3',
  temperature: 0.7,
  contextSizeOverride: 8192,
  // Stage 2a gap 4: the approval deadline. `loadSettings` rebuilds the live
  // config with an EXPLICIT spread per field, so a field left out of that
  // spread is dropped on every startup — silently, which is the failure this
  // guards.
  approvalTimeoutSeconds: 120,
};

let dir: string;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function freshDir(): string {
  dir = mkdtempSync(join(tmpdir(), 'kleio-settings-'));
  return dir;
}

describe('settings-store (main process)', () => {
  it('saves a config and returns it on load', () => {
    const path = join(freshDir(), 'settings.json');
    saveSettings(path, CONFIG);

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind === 'loaded') {
      expect(loaded.config.provider.baseUrl).toBe('http://saved:9999/v1');
      expect(loaded.config.model).toBe('qwen3');
      expect(loaded.config.temperature).toBe(0.7);
      expect(loaded.config.contextSizeOverride).toBe(8192);
      // Stage 2a gap 4: the deadline survives the round trip through the file,
      // so the core can hand it to the approval registry at startup.
      expect(loaded.config.approvalTimeoutSeconds).toBe(120);
    }
  });

  /**
   * Stage 3c item 3: the attachment cap survives the file round trip. Absent
   * stays absent (the default: full resolution, no downscaling) — a cap is
   * only ever what the user typed, never invented.
   */
  it('carries the attachment cap through the file round trip (stage 3c item 3)', () => {
    const path = join(freshDir(), 'settings.json');
    const withCap: ConnectionConfig = { ...CONFIG, attachmentMaxMb: 5 };
    saveSettings(path, withCap);

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind === 'loaded') {
      expect(loaded.config.attachmentMaxMb).toBe(5);
    }

    // And without a cap the field stays ABSENT — never a zero, never a default
    // written on the user's behalf.
    const plain = join(freshDir(), 'settings.json');
    saveSettings(plain, CONFIG);
    const loadedPlain = loadSettings(plain);
    expect(loadedPlain.kind).toBe('loaded');
    if (loadedPlain.kind === 'loaded') {
      expect(loadedPlain.config.attachmentMaxMb).toBeUndefined();
    }
  });

  it('persists no API key even when one is smuggled into the config object', () => {
    const path = join(freshDir(), 'settings.json');
    // A key can no longer ride the typed config (the schema dropped it), so
    // simulate the old shape: a plain object with an extra apiKey field. The
    // persisted file must still contain no trace of it.
    const smuggled = {
      ...CONFIG,
      provider: { ...CONFIG.provider, apiKey: 'sk-must-not-be-persisted' },
    } as unknown as ConnectionConfig;
    saveSettings(path, smuggled);

    const raw = readFileSync(path, 'utf8');
    expect(raw).not.toContain('apiKey');
    expect(raw).not.toContain('sk-must-not-be-persisted');

    // And the round trip never carries a key either.
    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind === 'loaded') {
      expect('apiKey' in loaded.config.provider).toBe(false);
    }
  });

  it('atomic write leaves no temp file behind and produces valid JSON', () => {
    const directory = freshDir();
    const path = join(directory, 'settings.json');

    saveSettings(path, CONFIG);

    const files = readdirSync(directory);
    expect(files).toEqual(['settings.json']);

    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    expect(parsed).toMatchObject({
      provider: { baseUrl: 'http://saved:9999/v1' },
      model: 'qwen3',
    });
  });

  it('reports a corrupt file as a problem instead of throwing', () => {
    const path = join(freshDir(), 'settings.json');
    writeFileSync(path, '{ not valid json', 'utf8');

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('problem');
    if (loaded.kind === 'problem') {
      expect(loaded.problem.code).toBe('invalid');
      expect(loaded.problem.message.length).toBeGreaterThan(0);
    }
  });

  it('reports a schema-invalid file as a problem', () => {
    const path = join(freshDir(), 'settings.json');
    writeFileSync(
      path,
      JSON.stringify({
        provider: { id: '', name: 'x', type: 'openai-compatible', baseUrl: 'u' },
        model: 'm',
      }),
      'utf8',
    );

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('problem');
  });

  it('reports a file that carries an API key as a problem', () => {
    const path = join(freshDir(), 'settings.json');
    writeFileSync(
      path,
      JSON.stringify({
        provider: {
          id: 'unsloth',
          name: 'Unsloth Studio',
          type: 'openai-compatible',
          baseUrl: 'http://saved:9999/v1',
          apiKey: 'sk-leak',
        },
        model: 'qwen3',
      }),
      'utf8',
    );

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('problem');
    if (loaded.kind === 'problem') {
      expect(loaded.problem.message).toContain('API key');
    }
  });

  it('reports a missing file as missing, not a problem', () => {
    const loaded = loadSettings(join(freshDir(), 'does-not-exist.json'));
    expect(loaded.kind).toBe('missing');
  });

  /**
   * Stage 1.6 item 2, backwards compatibility. A file on disk written before
   * this item carries `contextSize`. It MUST still load, and its value must
   * arrive as a manual override — not be stripped by Zod and not be discarded.
   * This is the store the real app reads, so the migration is tested on disk.
   */
  it('loads a file written before item 2 and keeps its context size as an override', () => {
    const path = join(freshDir(), 'settings.json');
    writeFileSync(
      path,
      JSON.stringify({
        provider: {
          id: 'unsloth',
          name: 'Unsloth Studio',
          type: 'openai-compatible',
          baseUrl: 'http://saved:9999/v1',
        },
        model: 'qwen3',
        temperature: 0.7,
        contextSize: 16384,
      }),
      'utf8',
    );

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind === 'loaded') {
      // The stale 16384 survives as a MANUAL value, so the UI can label it and
      // offer "Use detected" — it is not silently thrown away.
      expect(loaded.config.contextSizeOverride).toBe(16384);
      expect('contextSize' in loaded.config).toBe(false);
    }
  });

  it('writes a current file with contextSizeOverride and never with the legacy key', () => {
    const path = join(freshDir(), 'settings.json');
    saveSettings(path, CONFIG);

    const raw = readFileSync(path, 'utf8');
    expect(raw).toContain('contextSizeOverride');
    // The legacy name is a read-only migration input; nothing writes it.
    expect(raw).not.toContain('"contextSize"');
    // And a detection is never persisted: no detected-shaped key at all.
    expect(raw).not.toContain('detectedContextSize');
  });

  it('saves no context size at all when the user never typed one', () => {
    const path = join(freshDir(), 'settings.json');
    const { contextSizeOverride: _omitted, ...noOverride } = CONFIG;
    saveSettings(path, noOverride);

    const raw = readFileSync(path, 'utf8');
    expect(raw).not.toContain('contextSize');
    expect(raw).not.toContain('8192');

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind === 'loaded') {
      expect(loaded.config.contextSizeOverride).toBeUndefined();
    }
  });

  it('refuses a file that carries both context-size keys rather than guessing', () => {
    const path = join(freshDir(), 'settings.json');
    writeFileSync(
      path,
      JSON.stringify({
        provider: {
          id: 'unsloth',
          name: 'Unsloth Studio',
          type: 'openai-compatible',
          baseUrl: 'http://saved:9999/v1',
        },
        model: 'qwen3',
        contextSize: 16384,
        contextSizeOverride: 8192,
      }),
      'utf8',
    );

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('problem');
    if (loaded.kind === 'problem') {
      expect(loaded.problem.message).toContain('both');
    }
  });

  it('still refuses a legacy file that also carries an API key', () => {
    // The migration path must not weaken the key guard (decision 001).
    const path = join(freshDir(), 'settings.json');
    writeFileSync(
      path,
      JSON.stringify({
        provider: {
          id: 'unsloth',
          name: 'Unsloth Studio',
          type: 'openai-compatible',
          baseUrl: 'http://saved:9999/v1',
          apiKey: 'sk-leak',
        },
        model: 'qwen3',
        contextSize: 16384,
      }),
      'utf8',
    );

    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('problem');
    if (loaded.kind === 'problem') {
      expect(loaded.problem.message).toContain('API key');
    }
  });

  it('overwrites an existing file atomically', () => {
    const directory = freshDir();
    const path = join(directory, 'settings.json');
    saveSettings(path, CONFIG);
    saveSettings(path, { ...CONFIG, model: 'other' });

    expect(readdirSync(directory)).toEqual(['settings.json']);
    const loaded = loadSettings(path);
    expect(loaded.kind).toBe('loaded');
    if (loaded.kind === 'loaded') {
      expect(loaded.config.model).toBe('other');
    }
  });

  /**
   * Fix pass item 2: the never-saved vs saved-empty distinction must survive
   * the file round trip, because the core reads it to decide what goes on the
   * wire (undefined → default, '' → no layer, non-empty → verbatim). The file
   * store is the first hop of that path, so a store that collapsed '' into
   * undefined (or dropped the field) would silently change what the model
   * receives on every startup.
   */
  it('keeps saved-empty distinct from never-saved through the file round trip', () => {
    // Never saved: no systemPrompt key on disk, and loading yields undefined.
    const neverPath = join(freshDir(), 'settings.json');
    const { systemPrompt: _omitted, ...withoutPrompt } = CONFIG;
    saveSettings(neverPath, withoutPrompt);
    const rawNever = readFileSync(neverPath, 'utf8');
    expect(rawNever).not.toContain('systemPrompt');
    const loadedNever = loadSettings(neverPath);
    expect(loadedNever.kind).toBe('loaded');
    if (loadedNever.kind === 'loaded') {
      expect(loadedNever.config.systemPrompt).toBeUndefined();
    }

    // Saved empty: an EMPTY STRING on disk, and loading yields '' — never
    // undefined. The distinction is what the core's wire decision rests on.
    const emptyPath = join(freshDir(), 'settings.json');
    saveSettings(emptyPath, { ...CONFIG, systemPrompt: '' });
    const rawEmpty = readFileSync(emptyPath, 'utf8');
    expect(rawEmpty).toContain('"systemPrompt": ""');
    const loadedEmpty = loadSettings(emptyPath);
    expect(loadedEmpty.kind).toBe('loaded');
    if (loadedEmpty.kind === 'loaded') {
      expect(loadedEmpty.config.systemPrompt).toBe('');
    }

    // Saved non-empty: verbatim.
    const customPath = join(freshDir(), 'settings.json');
    saveSettings(customPath, { ...CONFIG, systemPrompt: 'You are a pirate. Arr.' });
    const loadedCustom = loadSettings(customPath);
    expect(loadedCustom.kind).toBe('loaded');
    if (loadedCustom.kind === 'loaded') {
      expect(loadedCustom.config.systemPrompt).toBe('You are a pirate. Arr.');
    }
  });
});
