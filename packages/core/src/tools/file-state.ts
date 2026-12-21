/**
 * The per-chat fingerprint registry the file tools share (stage 2c item 5,
 * decision 017(b)).
 *
 * `file_read` registers a fingerprint of the file it read (path → hash +
 * size + mtime); `file_edit` verifies it at apply time — the "refuse to
 * overwrite a file that changed on disk since the agent last read it" rule
 * (STAGE-2.md 2c item 5; DESIGN.md §10: "never overwrite a file the user
 * changed"). It is IN ADDITION to the diff-integrity check (decision
 * 012(b)(2)): the fingerprint compares "what the agent saw when it read"
 * against "what is on disk now"; the diff-integrity check compares "what the
 * diff was computed from" against "what is on disk now". The two are related
 * but distinct, and both must pass.
 *
 * WHERE IT LIVES (decision 017(b)): inside the file-tools FACTORY
 * (`createFileTools`), keyed per chat. The tools are the only readers and
 * writers of it; one factory instance is built per service and its registries
 * are per chat, so the map's chat key is the only per-chat dimension. A
 * `FileState` object keeps the shared state injectable and testable — the
 * unit tests construct it directly.
 *
 * Keyed by REALPATH (the fs host resolves symlinks before every check), so a
 * symlink and its target share one fingerprint: the changed-on-disk check
 * cannot be bypassed by editing through a link to the same target.
 *
 * The hash is the whole-file sha256 (stronger than mtime+size: a same-length
 * edit elsewhere changes it); mtime+size ride along as the cheap pre-check
 * (fast path), never as the integrity proof (decision 017 "why not" 4).
 */

/** One file's fingerprint: the whole-file hash plus the cheap pre-check fields. */
export interface FileFingerprint {
  /** The whole file's sha256, hex-encoded (the integrity proof). */
  hash: string;
  /** Size in bytes at read time (the cheap pre-check). */
  size: number;
  /** Last-modified time at read time, epoch ms (the cheap pre-check). */
  mtimeMs: number;
}

/** The registry's view of one chat's fingerprints. */
export interface ChatFingerprints {
  /** The fingerprint registered for one real path, or undefined. */
  get(realpath: string): FileFingerprint | undefined;
  /** Register (or replace) the fingerprint for one real path. */
  set(realpath: string, fingerprint: FileFingerprint): void;
}

/** The shared per-chat state the file tools use. */
export interface FileState {
  /** The fingerprints for one chat, created lazily. */
  fingerprintsFor(chatId: string): ChatFingerprints;
}

/**
 * Create the file state. One instance is shared by the `file_read` and
 * `file_edit` definitions built from the same factory call, so both tools
 * see the same fingerprints for a chat.
 */
export function createFileState(): FileState {
  const chats = new Map<string, Map<string, FileFingerprint>>();

  return {
    fingerprintsFor(chatId: string): ChatFingerprints {
      let chat = chats.get(chatId);
      if (chat === undefined) {
        chat = new Map<string, FileFingerprint>();
        chats.set(chatId, chat);
      }
      const fingerprints = chat;
      return {
        get(realpath: string): FileFingerprint | undefined {
          return fingerprints.get(realpath);
        },
        set(realpath: string, fingerprint: FileFingerprint): void {
          fingerprints.set(realpath, fingerprint);
        },
      };
    },
  };
}
