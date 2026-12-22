import type { Command, CommandResult, CoreEvent } from '@kleio/protocol';
import type { Connection } from '@kleio/ui';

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
