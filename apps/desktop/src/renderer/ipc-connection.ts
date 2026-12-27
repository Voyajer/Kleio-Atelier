import type { Command, CommandResult, CoreEvent } from '@kleio/protocol';
import type { AttachmentRefUi, Connection } from '@kleio/ui';

import type { DoctorCheck } from '../main/doctor.js';
import type { KleioApi } from '../preload/index.js';

/**
 * The desktop `Connection`: the UI's only route to the core. It wraps the
 * preload API so the UI never touches `window` directly.
 */
export function createIpcConnection(api: KleioApi): Connection {
  return {
    get ready(): boolean {
      return true;
    },

    send(command: Command): Promise<CommandResult> {
      return api.send(command);
    },

    onEvent(listener: (event: CoreEvent) => void): () => void {
      return api.onEvent(listener);
    },
  };
}

/**
 * The renderer's secret surface: write through the keyring, read back only a
 * boolean. The key itself never crosses into the renderer.
 */
export function createSecretsBridge(api: KleioApi): {
  hasApiKey(): Promise<boolean>;
  setSecret(key: string, value: string): Promise<boolean>;
  secretBackend(): Promise<string>;
  /** A key for ONE draft probe; not written to the keyring (stage 1.6 item 1). */
  setProbeSecret(value: string): Promise<boolean>;
} {
  return {
    hasApiKey: () => api.hasApiKey(),
    setSecret: (key, value) => api.setSecret(key, value),
    secretBackend: () => api.secretBackend(),
    setProbeSecret: (value) => api.setProbeSecret(value),
  };
}

/**
 * Stage 2a item 3: the renderer's emergency-stop surface. It goes through the
 * preload bridge to the main process, which posts `stop-all` to the core
 * directly — the same path the control socket (`kleio --stop`) and the tray
 * Stop item use. It never needs approval from any other component and works
 * while the UI is otherwise busy.
 */
export function createEmergencyStopBridge(api: KleioApi): {
  emergencyStop(): Promise<boolean>;
} {
  return {
    emergencyStop: () => api.emergencyStop(),
  };
}

/**
 * Stage 2d fix item 3: the renderer's doctor surface. It goes through the
 * preload bridge to the main process, which runs the SAME checks as the CLI
 * (`kleio doctor`). Read-only, never installs anything.
 */
export function createDoctorBridge(api: KleioApi): {
  runDoctor(): Promise<DoctorCheck[]>;
} {
  return {
    runDoctor: () => api.doctorRun(),
  };
}

/**
 * Stage 2g item 5: the Konsole theme import surface. It goes through the
 * preload bridge to the main process, which reads the user's Konsole profile
 * and colorscheme, then converts them to a terminal theme. The UI only sets
 * the DRAFT; the user must still Save to apply and persist.
 */
export function createKonsoleImportBridge(api: KleioApi): {
  konsoleImport(): Promise<{
    ok: boolean;
    theme?: {
      fontFamily: string;
      fontSize: number;
      colors: {
        background: string;
        foreground: string;
        cursor: string;
        selection: string;
        black: string;
        red: string;
        green: string;
        yellow: string;
        blue: string;
        magenta: string;
        cyan: string;
        white: string;
        brightBlack: string;
        brightRed: string;
        brightGreen: string;
        brightYellow: string;
        brightBlue: string;
        brightMagenta: string;
        brightCyan: string;
        brightWhite: string;
      };
    };
    message?: string;
  }>;
} {
  return {
    konsoleImport: async () => {
      const result = await api.konsoleImport();
      // Normalize the shape: the main process returns { ok, theme?, message? }.
      // We pass through as-is; the UI handles the optional fields.
      return result as {
        ok: boolean;
        theme?: {
          fontFamily: string;
          fontSize: number;
          colors: {
            background: string;
            foreground: string;
            cursor: string;
            selection: string;
            black: string;
            red: string;
            green: string;
            yellow: string;
            blue: string;
            magenta: string;
            cyan: string;
            white: string;
            brightBlack: string;
            brightRed: string;
            brightGreen: string;
            brightYellow: string;
            brightBlue: string;
            brightMagenta: string;
            brightCyan: string;
            brightWhite: string;
          };
        };
        message?: string;
      };
    },
  };
}

/**
 * Stage 3b item 8: the renderer's export surface. It goes through the preload
 * bridge to the main process, which reads the history from the core, formats
 * it, shows the native save dialog and writes the file. The renderer never
 * touches the filesystem; the result carries only the path.
 */
export function createExportBridge(api: KleioApi): {
  exportChat(chatId: string, format: 'markdown' | 'json'): Promise<{ ok: boolean; path?: string }>;
} {
  return {
    exportChat: (chatId, format) => api.exportChat(chatId, format),
  };
}

/**
 * Stage 3c item 2: the renderer's attachment surface. Paste, drop and the
 * attach button hand the image BYTES here; the bridge goes through the
 * preload to the main process, which sniffs the type, enforces the 20 MB
 * cap, sanitizes the name, computes the hash and dimensions, writes the file
 * under `<data>/attachments/<chat id>/` and returns the reference. The
 * renderer never writes files (DESIGN.md section 3). `readAttachment` reads
 * one back as a base64 data URL (the thumbnail); `removeChatAttachments`
 * deletes a chat's files on delete-forever (trash keeps them).
 */
export function createAttachmentBridge(api: KleioApi): {
  saveAttachment(
    chatId: string,
    bytes: Uint8Array,
    fileName: string | undefined,
  ): Promise<{ ok: true; ref: AttachmentRefUi } | { ok: false; code: string; message: string }>;
  readAttachment(
    chatId: string,
    name: string,
  ): Promise<{ ok: true; dataUrl: string } | { ok: false; code: string; message: string }>;
  removeChatAttachments(chatId: string): Promise<{ ok: boolean }>;
} {
  return {
    saveAttachment: (chatId, bytes, fileName) => api.saveAttachment(chatId, bytes, fileName),
    readAttachment: async (chatId, name) => {
      const result = await api.readAttachment(chatId, name);
      if (!result.ok) return result;
      return { ok: true, dataUrl: result.dataUrl };
    },
    removeChatAttachments: (chatId) => api.removeChatAttachments(chatId),
  };
}

/** The API the preload script exposes. Typed here so a missing bridge is caught. */
export function requireKleioApi(): KleioApi {
  const candidate = (globalThis as { kleio?: Partial<KleioApi> }).kleio;
  if (
    !candidate ||
    typeof candidate.send !== 'function' ||
    typeof candidate.onEvent !== 'function'
  ) {
    throw new Error('The Kleio bridge is missing. Was the preload script loaded?');
  }
  return candidate as KleioApi;
}
