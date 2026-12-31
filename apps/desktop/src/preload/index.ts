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
/**
 * Stage 3c item 2: one stored attachment reference, as the main process
 * returns it from `saveAttachment`. Mirrors the protocol's `attachmentRefSchema`
 * (the command channel carries the same shape to the core).
 */
export interface AttachmentRefUi {
  name: string;
  mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  size: number;
  hash: string;
  width?: number;
  height?: number;
}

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
  /**
   * Stage 3c item 2: save one image attachment. The renderer hands over the
   * image BYTES (paste, drop or attach); the main process sniffs the type
   * from the content, enforces the 20 MB cap, sanitizes the name, computes
   * the hash and dimensions, writes the file under `<data>/attachments/
   * <chat id>/` and returns the reference. The renderer never writes files.
   * Returns the reference or a classified refusal — never raw bytes.
   */
  saveAttachment(
    chatId: string,
    bytes: Uint8Array,
    fileName: string | undefined,
  ): Promise<{ ok: true; ref: AttachmentRefUi } | { ok: false; code: string; message: string }>;
  /**
   * Stage 3c item 2: read one attachment back as a base64 data URL (the
   * inline thumbnail and the click-for-larger view). Only a sniffable image
   * is returned — never a file path the window could navigate to.
   */
  readAttachment(
    chatId: string,
    name: string,
  ): Promise<
    | { ok: true; dataUrl: string; ref: AttachmentRefUi }
    | { ok: false; code: string; message: string }
  >;
  /**
   * Stage 3c item 2: delete every attachment file of one chat (delete-forever
   * removes the files; trash keeps them). Fire-and-forget from the UI's view.
   */
  removeChatAttachments(chatId: string): Promise<{ ok: boolean }>;
}

let nextId = 0;

const listeners = new Set<(event: CoreEvent) => void>();

/**
 * Item 4 (the real-window follow-up): events that arrive BEFORE the first
 * listener attaches are buffered here and replayed on attach. The main
 * process flushes its own buffer at `did-finish-load`, but the store only
 * subscribes once React mounts — a moment later — so a `database-failed`
 * report flushed into a page with no listener would be dropped exactly like
 * the pre-window case. The buffer closes that gap; the first `onEvent`
 * caller replays it.
 */
let pendingEvents: CoreEvent[] = [];

ipcRenderer.on(IPC.event, (_event, payload: unknown) => {
  const parsed = eventEnvelopeSchema.safeParse(payload);
  if (!parsed.success) return;
  if (listeners.size === 0) {
    pendingEvents.push(parsed.data.event);
    return;
  }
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
    // Replay anything that arrived before the first listener attached.
    const buffered = pendingEvents;
    pendingEvents = [];
    for (const event of buffered) listener(event);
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

  async saveAttachment(
    chatId: string,
    bytes: Uint8Array,
    fileName: string | undefined,
  ): Promise<{ ok: true; ref: AttachmentRefUi } | { ok: false; code: string; message: string }> {
    return ipcRenderer.invoke(IPC.saveAttachment, chatId, bytes, fileName) as Promise<
      | {
          ok: true;
          ref: AttachmentRefUi;
        }
      | { ok: false; code: string; message: string }
    >;
  },

  async readAttachment(
    chatId: string,
    name: string,
  ): Promise<
    | { ok: true; dataUrl: string; ref: AttachmentRefUi }
    | { ok: false; code: string; message: string }
  > {
    return ipcRenderer.invoke(IPC.readAttachment, chatId, name) as Promise<
      | {
          ok: true;
          dataUrl: string;
          ref: AttachmentRefUi;
        }
      | { ok: false; code: string; message: string }
    >;
  },

  async removeChatAttachments(chatId: string): Promise<{ ok: boolean }> {
    return ipcRenderer.invoke(IPC.removeChatAttachments, chatId) as Promise<{ ok: boolean }>;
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
