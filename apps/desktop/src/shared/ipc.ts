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
  /**
   * Renderer -> main: the in-window Stop button (stage 2a item 3). Triggers the
   * SAME emergency stop as the control socket: the main process posts
   * `stop-all` to the core directly, aborting every running turn and cancelling
   * every pending approval. It does not need approval from any other component
   * and it works while the UI is otherwise busy — the delivery path is
   * main-process -> core port, which never touches the renderer.
   */
  emergencyStop: 'kleio:emergency-stop',
  /**
   * Renderer -> main: run the doctor system checks (stage 2d fix item 3).
   * Returns an array of check results. Read-only, never installs anything.
   */
  doctorRun: 'kleio:doctor-run',
  /**
   * Renderer -> main: import a Konsole color scheme (stage 2g item 2).
   * Reads the user's Konsole profile and colorscheme files, parses them,
   * and returns the theme in xterm format. Read-only, never writes to Konsole's files.
   */
  konsoleImport: 'kleio:konsole-import',
  /**
   * Renderer -> main: export one chat to a file (stage 3b item 8).
   * The main process reads the history from the core, formats it with the
   * core's pure formatter, shows a native save dialog and writes the file.
   * The renderer never touches the filesystem. Returns `{ok, path?}` — never
   * the content, so nothing sensitive can leak through the channel result.
   */
  exportChat: 'kleio:export-chat',
  /**
   * Renderer -> main: save one image attachment (stage 3c item 2).
   * The renderer hands over the image BYTES (paste, drop or attach); the
   * main process sniffs the type from the content, enforces the 20 MB cap,
   * sanitizes the file name, computes the hash and dimensions, writes the
   * file under `<data>/attachments/<chat id>/` and returns the reference.
   * The renderer never writes files. Returns the reference or a classified
   * refusal — never raw bytes.
   */
  saveAttachment: 'kleio:save-attachment',
  /**
   * Renderer -> main: read one attachment back as a data URL (stage 3c
   * item 2: inline thumbnail, click for a larger view). The name is
   * re-sanitized, the bytes are sniffed again, and only a sniffable image
   * is returned — as a base64 data URL, never a file path the window could
   * navigate to.
   */
  readAttachment: 'kleio:read-attachment',
  /**
   * Renderer -> main: delete every attachment file of one chat (stage 3c
   * item 2: delete-forever removes the files; trash keeps them). The main
   * process resolves the chat's folder under the data dir and removes it.
   * Fire-and-forget from the UI's point of view.
   */
  removeChatAttachments: 'kleio:remove-chat-attachments',
} as const;
