import type { Command, CommandResult, CoreEvent } from '@kleio/protocol';
import type { Connection } from '@kleio/ui';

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
