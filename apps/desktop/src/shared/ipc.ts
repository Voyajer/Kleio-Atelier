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
} as const;
