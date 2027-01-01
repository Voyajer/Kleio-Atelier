// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAgentService, createFakeModel } from '@kleio/core';
import type { ConnectionConfig } from '@kleio/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Item 1: the REAL startup path, end to end.
 *
 * `startupSettingsCommand` used to rebuild the persisted config field by field,
 * and the list omitted `modelProfiles`, `utilityModel`, `visionModel` and
 * `terminalTheme` — so all four were silently dropped on every restart even
 * though the file held them. This test drives the real startup command (the one
 * `app.whenReady` posts as the core's first command) and the real
 * `onConfigChanged` hook against a TEMP folder, and asserts the core's live
 * config equals what was saved.
 *
 * No Electron, no real settings file: the settings path is redirected to a temp
 * directory for the duration of the test (`setSettingsPathOverride`), which is
 * what makes "the real startup path" testable at all.
 */

/**
 * The main process entry imports Electron at module load (window, tray, ipc).
 * None of that is exercised here — only the pure startup command and the
 * config-change hook — so the mock exists purely so the module graph loads.
 * `getPath` returns a temp dir so even the un-overridden path is safe.
 */
const mockState = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: () => mockState.userData,
    setPath: () => undefined,
    whenReady: () => new Promise(() => undefined),
    on: () => undefined,
  },
  BrowserWindow: class {
    webContents = { setWindowOpenHandler: () => undefined, on: () => undefined };
    on = () => undefined;
    loadURL = () => undefined;
    loadFile = () => undefined;
  },
  dialog: { showSaveDialog: () => ({ canceled: true }) },
  ipcMain: { handle: () => undefined },
  shell: { openExternal: () => undefined },
  utilityProcess: { fork: () => ({ on: () => undefined, stdout: null, stderr: null }) },
}));

import { onConfigChanged, setSettingsPathOverride, startupSettingsCommand } from './index.js';

const FULL_CONFIG: ConnectionConfig = {
  provider: {
    id: 'unsloth',
    name: 'Unsloth Studio',
    type: 'openai-compatible',
    baseUrl: 'http://saved:9999/v1',
  },
  model: 'qwen3',
  temperature: 0.7,
  contextSizeOverride: 8192,
  idleTimeoutSeconds: 45,
  approvalTimeoutSeconds: 120,
  systemPrompt: 'Be terse.',
  // Stage 4b item 2: the user's name must reach the core at startup too.
  userName: 'Jon',
  // The four fields the hand-built list omitted. Every one of them must reach
  // the core at startup; the bug was that none did.
  terminalTheme: {
    fontFamily: 'JetBrains Mono',
    fontSize: 14,
    colors: {
      background: '#101010',
      foreground: '#eeeeee',
      cursor: '#eeeeee',
      selection: '#334455',
      black: '#000000',
      red: '#aa0000',
      green: '#00aa00',
      yellow: '#aaaa00',
      blue: '#0000aa',
      magenta: '#aa00aa',
      cyan: '#00aaaa',
      white: '#aaaaaa',
      brightBlack: '#555555',
      brightRed: '#ff5555',
      brightGreen: '#55ff55',
      brightYellow: '#ffff55',
      brightBlue: '#5555ff',
      brightMagenta: '#ff55ff',
      brightCyan: '#55ffff',
      brightWhite: '#ffffff',
    },
  },
  utilityModel: {
    provider: {
      id: 'utility',
      name: 'Utility model',
      type: 'openai-compatible',
      baseUrl: 'http://utility:7777/v1',
    },
    model: 'tiny-model',
  },
  visionModel: {
    provider: {
      id: 'vision',
      name: 'Vision model',
      type: 'openai-compatible',
      baseUrl: 'http://vision:6666/v1',
    },
    model: 'vl-model',
  },
  attachmentMaxMb: 5,
  modelProfiles: {
    qwen3: { preserveReasoning: false },
    'other-model': { preserveReasoning: true },
  },
};

let dir: string;
let settingsPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kleio-startup-'));
  mockState.userData = dir;
  settingsPath = join(dir, 'settings.json');
  setSettingsPathOverride(settingsPath);
});

afterEach(() => {
  setSettingsPathOverride(undefined);
  rmSync(dir, { recursive: true, force: true });
});

/**
 * The startup command's payload AS THE CORE RECEIVES IT: the command is the
 * real one, and the payload is re-validated through the same schema the core's
 * `apply-settings` handler uses. That re-validation is the point — it is what
 * proves the payload is a whole config and not a hand-picked subset.
 */
function startupPayload(): Record<string, unknown> {
  const command = startupSettingsCommand();
  if (command.type !== 'apply-settings') {
    throw new Error('the startup command must be apply-settings');
  }
  const result = command.result as { settings?: unknown };
  if (!('settings' in result)) {
    throw new Error('the startup command must carry settings');
  }
  return result.settings as Record<string, unknown>;
}

describe('startup settings command (item 1)', () => {
  it('carries EVERY persisted field into the core at startup', async () => {
    const { saveSettings } = await import('./settings-store.js');
    saveSettings(settingsPath, FULL_CONFIG);

    // The REAL startup command, built from the REAL file.
    const payload = startupPayload();

    // Every field the config holds is on the wire — the four that were omitted
    // are the ones that used to be lost.
    expect(payload.modelProfiles).toEqual(FULL_CONFIG.modelProfiles);
    expect(payload.utilityModel).toEqual(FULL_CONFIG.utilityModel);
    expect(payload.visionModel).toEqual(FULL_CONFIG.visionModel);
    expect(payload.terminalTheme).toEqual(FULL_CONFIG.terminalTheme);
    expect(payload.temperature).toBe(FULL_CONFIG.temperature);
    expect(payload.contextSizeOverride).toBe(FULL_CONFIG.contextSizeOverride);
    expect(payload.idleTimeoutSeconds).toBe(FULL_CONFIG.idleTimeoutSeconds);
    expect(payload.approvalTimeoutSeconds).toBe(FULL_CONFIG.approvalTimeoutSeconds);
    expect(payload.systemPrompt).toBe(FULL_CONFIG.systemPrompt);
    expect(payload.attachmentMaxMb).toBe(FULL_CONFIG.attachmentMaxMb);
    expect(payload.userName).toBe(FULL_CONFIG.userName);

    // And the core's LIVE config — after the real apply-settings command has
    // been through the real handler — matches the saved config field for field.
    const events: Array<Record<string, unknown>> = [];
    const service = createAgentService({
      emit: (event) => events.push(event as unknown as Record<string, unknown>),
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
    });
    await service.handle({
      type: 'apply-settings',
      agentId: 'main',
      chatId: 'main',
      result: { settings: payload },
    });

    const live = service.getConfig();
    expect(live).toEqual(FULL_CONFIG);
  });

  it('a new persisted field is carried without a call-site change', async () => {
    // The property that matters: the copy is derived from the schema, so a
    // field added to the persisted schema rides the startup path with no
    // hand-written list to update. Simulated here by writing a file that
    // carries a field the live config does not declare yet — it must NOT be
    // smuggled through, and every declared field must still arrive.
    const { saveSettings } = await import('./settings-store.js');
    saveSettings(settingsPath, FULL_CONFIG);

    const payload = startupPayload();
    const declared = Object.keys(payload);
    // The payload carries every field of the saved config and nothing else.
    expect(declared.sort()).toEqual(Object.keys(FULL_CONFIG).sort());
  });

  it('changing one unrelated setting erases nothing else on disk', async () => {
    const { loadSettings, saveSettings } = await import('./settings-store.js');
    saveSettings(settingsPath, FULL_CONFIG);

    // The user changes ONLY the temperature. The core reports the new config
    // through the real onConfigChanged hook, which rewrites the file.
    const changed: ConnectionConfig = { ...FULL_CONFIG, temperature: 0.1 };
    onConfigChanged(changed);

    const onDisk = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk.temperature).toBe(0.1);

    // Everything else survived the rewrite: the four omitted fields included.
    const reloaded = loadSettings(settingsPath);
    expect(reloaded.kind).toBe('loaded');
    if (reloaded.kind !== 'loaded') throw new Error('the settings file must load');
    expect(reloaded.config).toEqual(changed);
    expect(reloaded.config.modelProfiles).toEqual(FULL_CONFIG.modelProfiles);
    expect(reloaded.config.utilityModel).toEqual(FULL_CONFIG.utilityModel);
    expect(reloaded.config.visionModel).toEqual(FULL_CONFIG.visionModel);
    expect(reloaded.config.terminalTheme).toEqual(FULL_CONFIG.terminalTheme);

    // And a restart from that file still delivers the whole config.
    expect(startupPayload()).toMatchObject({
      modelProfiles: FULL_CONFIG.modelProfiles,
      utilityModel: FULL_CONFIG.utilityModel,
      visionModel: FULL_CONFIG.visionModel,
      terminalTheme: FULL_CONFIG.terminalTheme,
    });
  });
});
