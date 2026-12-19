/**
 * Channel names shared by the main process, the preload script and the renderer.
 * Kept in one place so a typo cannot silently break IPC.
 */
export const IPC = {
  /** Renderer -> main: one command, one answer. */
  command: 'kleio:command',
  /** Main -> renderer: a core event. */
  event: 'kleio:event',
  /** Renderer -> main: which secret-storage backend Electron is using. */
  secretBackend: 'kleio:secret-backend',
  /** Renderer -> main: store an API key in the system keyring. */
  setSecret: 'kleio:set-secret',
  /** Renderer -> main: is a key currently stored? Returns a boolean, never the key. */
  hasApiKey: 'kleio:has-api-key',
  /**
   * Renderer -> main: a key typed for ONE probe of an unsaved settings draft
   * (stage 1.6 item 1). Forwarded to the core as `set-api-key` with
   * `purpose: 'probe'` and NOT written to the keyring — testing a draft must not
   * store anything. Returns a boolean, never the key.
   */
  setProbeSecret: 'kleio:set-probe-secret',
} as const;
