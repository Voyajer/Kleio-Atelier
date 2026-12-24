import { contextBridge, ipcRenderer } from 'electron';

import {
  commandSchema,
  eventEnvelopeSchema,
  rpcRequestSchema,
  rpcResponseSchema,
} from '@kleio/protocol';
import type { Command, CommandResult, CoreEvent } from '@kleio/protocol';
import type { DoctorCheck } from '../main/doctor.js';

import { IPC } from '../shared/ipc.js';

/**
 * The only surface the renderer sees. Context isolation is on and Node
 * integration is off, so nothing else can reach Electron or the core.
 */
export interface KleioApi {
  send(command: Command): Promise<CommandResult>;
  onEvent(listener: (event: CoreEvent) => void): () => void;
  /** Which secret-storage backend Electron is actually using. */
  secretBackend(): Promise<string>;
  /** Store an API key under `key` through the system keyring. */
  setSecret(key: string, value: string): Promise<boolean>;
  /** Whether an API key is currently stored in the keyring. Never the key itself. */
  hasApiKey(): Promise<boolean>;
  /**
   * Hand a key typed for ONE connection probe of an unsaved settings draft to the
   * core (stage 1.6 item 1). NOT written to the keyring. Returns a boolean,
   * never the key.
   */
  setProbeSecret(value: string): Promise<boolean>;
  /**
   * Trigger the emergency stop from the in-window Stop button (stage 2a item 3).
   * The main process posts `stop-all` to the core directly — the same path the
   * control socket uses — so it aborts every running turn in every chat and
   * cancels every pending approval. It needs no approval from any other
   * component and works while the UI is otherwise busy.
   */
  emergencyStop(): Promise<boolean>;
  /**
   * Run the doctor system checks (stage 2d fix item 3).
   * Returns an array of check results. Read-only, never installs anything.
   */
  doctorRun(): Promise<DoctorCheck[]>;
  /**
   * Import a Konsole color scheme (stage 2g item 2).
   * Reads the user's Konsole profile and colorscheme files, parses them,
   * and returns the theme in xterm format. Read-only, never writes to Konsole's files.
   */
  konsoleImport(): Promise<unknown>;
  /**
   * Export one chat to a file (stage 3b item 8). The main process reads the
   * history from the core, formats it, shows the native save dialog and writes
   * the file there — the renderer never touches the filesystem. Returns the
   * path written, or undefined when the user cancelled or it failed.
   */
  exportChat(chatId: string, format: 'markdown' | 'json'): Promise<{ ok: boolean; path?: string }>;
}

let nextId = 0;

const listeners = new Set<(event: CoreEvent) => void>();

ipcRenderer.on(IPC.event, (_event, payload: unknown) => {
  const parsed = eventEnvelopeSchema.safeParse(payload);
  if (!parsed.success) return;
  for (const listener of listeners) listener(parsed.data.event);
});

const api: KleioApi = {
  async send(command: Command): Promise<CommandResult> {
    const id = nextId++;
    const request = rpcRequestSchema.parse({ id, command });

    const response: unknown = await ipcRenderer.invoke(IPC.command, request);
    const parsed = rpcResponseSchema.safeParse(response);
    if (!parsed.success) {
      return {
        ok: false,
        code: 'unknown',
        message: 'The core returned a malformed response',
      };
    }
    return parsed.data.result;
  },

  onEvent(listener: (event: CoreEvent) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  async secretBackend(): Promise<string> {
    return ipcRenderer.invoke(IPC.secretBackend) as Promise<string>;
  },

  async setSecret(key: string, value: string): Promise<boolean> {
    return ipcRenderer.invoke(IPC.setSecret, key, value) as Promise<boolean>;
  },

  async hasApiKey(): Promise<boolean> {
    return ipcRenderer.invoke(IPC.hasApiKey) as Promise<boolean>;
  },

  async setProbeSecret(value: string): Promise<boolean> {
    return ipcRenderer.invoke(IPC.setProbeSecret, value) as Promise<boolean>;
  },

  async emergencyStop(): Promise<boolean> {
    return ipcRenderer.invoke(IPC.emergencyStop) as Promise<boolean>;
  },

  async doctorRun(): Promise<DoctorCheck[]> {
    return ipcRenderer.invoke(IPC.doctorRun) as Promise<DoctorCheck[]>;
  },

  async konsoleImport(): Promise<unknown> {
    return ipcRenderer.invoke(IPC.konsoleImport);
  },

  async exportChat(
    chatId: string,
    format: 'markdown' | 'json',
  ): Promise<{ ok: boolean; path?: string }> {
    return ipcRenderer.invoke(IPC.exportChat, chatId, format) as Promise<{
      ok: boolean;
      path?: string;
    }>;
  },
};

// Re-validate what the renderer sends so a bug there fails as a rejected
// promise instead of a crashed core.
contextBridge.exposeInMainWorld('kleio', {
  ...api,
  send: (command: Command): Promise<CommandResult> => {
    const parsed = commandSchema.safeParse(command);
    if (!parsed.success) {
      return Promise.resolve({
        ok: false,
        code: 'invalid-command' as const,
        message: 'Malformed command sent to the core',
      });
    }
    return api.send(parsed.data);
  },
});
