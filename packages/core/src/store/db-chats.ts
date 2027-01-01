import type { ChatInfo } from '@kleio/protocol';

import type { Database, SqlRow, SqlValue } from './database.js';
import { newUuidv7, type Uuidv7Options } from './ids.js';

/**
 * Chat management over the `chats` table (stage 3a item 5, decision 034).
 *
 * The `chats` table is created LAZILY by the DB history (chat-history.ts
 * `ensureChat`, stage 3a item 2): a chat row appears on the first stored
 * write, so "a new chat is created lazily (no empty chats saved)" holds by
 * construction — `create-chat` allocates an id and writes NOTHING. These
 * functions read and update rows that exist; they never insert a chat.
 *
 * `title_source` is `'auto' | 'user'`: a rename by the user stamps `'user'`
 * and the title is then NEVER overwritten (item 6's title flow honours it;
 * DESIGN.md §11 "never overwrite a title the user typed").
 *
 * Section semantics (STAGE-3.md item 5): a chat lives in exactly one section
 * — `trashed_at` set → trash (wins over archived), else `archived_at` set →
 * archived, else active. Trash is RESTORABLE (the 30-day purge is item 8);
 * archive is reversible; delete forever removes the row and, through the FK
 * cascade (migrations.ts: messages/approvals carry `ON DELETE CASCADE`),
 * every message and approval row that pointed at it.
 */

/** Options for {@link createDbChatStore}. */
export interface DbChatStoreOptions {
  /** Clock for `updated_at` stamps. Injected in tests. */
  now?: () => number;
  /** Id generator (UUIDv7) for `allocateChatId`. Injected in tests. */
  newId?: Uuidv7Options;
  /**
   * Stage 3c item 2: called after a chat row is deleted FOREVER (delete-forever
   * or the 30-day purge) so the host can remove the chat's attachment files.
   * The core never touches Node fs (decision 008), so the removal is injected;
   * a failure is logged by the caller, never raised here — the rows are gone
   * either way. Absent means no cleanup (the files are residue).
   */
  onChatRemoved?: (chatId: string) => void;
}

/** The live-state seam the list uses for its badges (the agent service fills it). */
export interface ChatLiveState {
  /** True while a turn is running in the chat (badge). */
  running: boolean;
  /** True while an approval waits for the user in the chat (badge). */
  waiting: boolean;
}

/**
 * Stage 3e item 1: the per-chat state. Every field TIGHTENS what the agent
 * may do; none grants anything (STAGE-3.md part 3e intro). `attendance` is
 * `present` or `away`; the three booleans are independent toggles (read-only
 * and careful can both be on). `memory_off` is stored now and takes effect
 * when memory arrives in stage 4 — no toggle in the UI yet.
 */
export interface ChatState {
  attendance: 'present' | 'away';
  readOnly: boolean;
  careful: boolean;
  memoryOff: boolean;
  /**
   * Stage 3e fix pass (item 3): when an `/away [duration]` ends, in epoch
   * milliseconds. `undefined` means no expiry — away lasts until a user message
   * or `/away` again, which is what a plain `/away` means. Stored with the chat
   * so the expiry survives a restart (the spec: "expires on its own").
   */
  awayUntil: number | undefined;
}

/** The default state: normal (nothing on). */
export const DEFAULT_CHAT_STATE: ChatState = {
  attendance: 'present',
  readOnly: false,
  careful: false,
  memoryOff: false,
  awayUntil: undefined,
};

/** The one SQL statement that reads chat rows for the list. */
const SELECT_CHATS = `
  SELECT id, parent_id, title, title_source, pinned, archived_at, trashed_at,
         working_folder, created_at, updated_at, last_message_at,
         attendance, read_only, careful, memory_off, away_until
  FROM chats
`;

function boolOf(value: SqlValue | undefined): boolean {
  return value === 1 || value === '1';
}

function numberOrUndefined(value: SqlValue | undefined): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function stringOrUndefined(value: SqlValue | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Map one `chats` row to the wire {@link ChatInfo}. Badges come from the caller. */
function chatInfoFromRow(
  row: SqlRow | undefined,
  live: { running: boolean; waiting: boolean },
  unread: number,
): ChatInfo | undefined {
  if (row === undefined) return undefined;
  const id = row.id;
  if (typeof id !== 'string') return undefined;
  const trashed = row.trashed_at;
  const archived = row.archived_at;
  const section =
    typeof trashed === 'number' ? 'trash' : typeof archived === 'number' ? 'archived' : 'active';
  const titleSource = row.title_source === 'user' ? 'user' : 'auto';
  const pinned = boolOf(row.pinned);
  const lastMessageAt = numberOrUndefined(row.last_message_at);
  const createdAt = numberOrUndefined(row.created_at);
  const updatedAt = numberOrUndefined(row.updated_at);
  const parentId = stringOrUndefined(row.parent_id);
  return {
    id,
    ...(parentId !== undefined ? { parentId } : {}),
    title: typeof row.title === 'string' ? row.title : '',
    titleSource,
    section,
    pinned,
    running: live.running,
    waiting: live.waiting,
    unread,
    ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
    createdAt: createdAt ?? 0,
    updatedAt: updatedAt ?? 0,
    // Stage 3e item 1: the chat state rides the wire with the chat itself.
    state: chatStateFromRow(row),
  };
}

/** Map the state columns of one `chats` row; a missing column reads as default. */
function chatStateFromRow(row: SqlRow): ChatState {
  const attendance = row.attendance === 'away' ? 'away' : 'present';
  return {
    attendance,
    readOnly: boolOf(row.read_only),
    careful: boolOf(row.careful),
    memoryOff: boolOf(row.memory_off),
    // Stage 3e fix pass (item 3): the away end time, absent when the column is
    // NULL (no expiry) or when an older row predates the column at all.
    awayUntil: numberOrUndefined(row.away_until),
  };
}

export interface DbChatStore {
  /** Swap in the caller's live-state lookup (the agent service supplies it). */
  setLiveStateFor(fn: (chatId: string) => ChatLiveState): void;
  /** Every chat row, in list order: pinned first, then last activity. */
  list(): ChatInfo[];
  /** One chat row, or undefined when the chat has no row (lazy: never written yet). */
  get(chatId: string): ChatInfo | undefined;
  /** Allocate a fresh chat id WITHOUT writing a row (lazy creation). */
  allocateChatId(): string;
  /** Record a chat's first write: set title/parent, stamp times. Idempotent. */
  ensureRow(chatId: string, input?: { title?: string; parentId?: string }): void;
  /** Rename: sets the title and stamps `title_source = 'user'`. Returns whether a row existed. */
  rename(chatId: string, title: string): boolean;
  /**
   * Set an AUTO title (stage 3a item 6): the title flow's own writes. Unlike
   * {@link rename} this never stamps `'user'` — the title stays overwritable
   * by the next try and never blocks a later user rename. Refuses to touch a
   * typed title (`title_source = 'user'`): a typed title wins, always.
   * Returns whether the row existed AND was updated.
   */
  setAutoTitle(chatId: string, title: string): boolean;
  /** Pin / unpin. Returns whether a row existed. */
  setPinned(chatId: string, pinned: boolean): boolean;
  /** Archive / unarchive. Returns whether a row existed. */
  setArchived(chatId: string, archived: boolean): boolean;
  /** Trash / restore. Returns whether a row existed. */
  setTrashed(chatId: string, trashed: boolean): boolean;
  /** Delete forever: the row goes; messages and approvals cascade. Returns whether it existed. */
  deleteForever(chatId: string): boolean;
  /**
   * Stage 3a item 8: the 30-day trash purge. Deletes every chat trashed at or
   * before `before` (messages, approvals and the FTS5 index rows cascade).
   * Returns how many chats were purged. Called at startup with `now - 30d`;
   * the clock is injected in tests (the fake clock proves the boundary).
   */
  purgeTrashed(before: number): number;
  /**
   * Stage 4 follow-up item 6: empty the WHOLE trash — every chat with
   * `trashed_at` set, regardless of age. The SAME cascade as the purge
   * (messages, approvals, FTS5 rows), so nothing else in the database is
   * touched: a chat that is NOT trashed (active or archived, and every branch
   * of a trashed chat that is itself not trashed) is never deleted. Returns
   * how many chats were emptied.
   */
  emptyTrash(): number;
  /** The unread count for a chat (assistant rows after the chat was last opened). */
  unreadFor(chatId: string): number;
  /**
   * Stage 3e item 1: the chat's state (attendance, read-only, careful,
   * memory-off). A chat with NO row (lazy creation) reads as the default.
   */
  getState(chatId: string): ChatState;
  /**
   * Stage 3e item 1: set the chat's state. Returns whether a row existed.
   * The state only ever TIGHTENS: the caller (the command handler) validates
   * the values; this writes what it is given. A chat with no row gets one
   * (the state is user-visible state, not message content — unlike a chat's
   * messages, a chat whose state the user changed must survive).
   *
   * Stage 3e fix pass (item 3): the state carries `awayUntil`, so one write
   * stores the whole state INCLUDING the away end time.
   */
  setState(chatId: string, state: ChatState): boolean;
  /**
   * Stage 3e fix pass (item 3): the instant an `/away [duration]` ends, or
   * undefined when the chat has no expiry (a plain `/away`, or nothing on).
   * Read straight from the stored column — the core is the single holder.
   */
  awayUntilFor(chatId: string): number | undefined;
  /**
   * Stage 3e fix pass (item 3): set (or clear, with undefined) the chat's away
   * end time. Returns whether a row existed. Like `setState` this creates the
   * row when it is missing: an end time the user set must survive a restart.
   */
  setAwayUntil(chatId: string, awayUntil: number | undefined): boolean;
  /**
   * Record that the chat was opened at `at` (clears its unread badge) and
   * makes it the CURRENT view — one call, one pair of writes (item 8).
   *
   * `at` defaults to now; a caller that just stamped message rows passes the
   * same instant, so the mark is NEVER strictly older than a reply stored in
   * the same millisecond (the flaky "same-tick" race the unread count is
   * `created_at > mark`-based). The list's skip then keeps the open chat's
   * count at 0 while the view stays on it.
   */
  markOpened(chatId: string, at?: number): void;
  /** The last-open chat id, or undefined when nothing was ever opened. */
  lastOpenChatId(): string | undefined;
  /** Record the chat opened now as the last-open chat (reopens on the next start). */
  rememberLastOpen(chatId: string): void;
  /**
   * Item 8: the chat the user is CURRENTLY viewing (the `last-open-chat`
   * record), or undefined. The unread list skips this chat's count while it is
   * the view: the user is looking at it, so a reply landing in it must never
   * raise a badge. Read-only — the record moves only through rememberLastOpen.
   */
  currentOpenChatId(): string | undefined;
}

/**
 * Create the chat store over a migrated database. Every function reads the
 * STORED rows — there is no cache — so two services over one file see each
 * other's changes (the restart tests rely on this).
 */
export function createDbChatStore(db: Database, options: DbChatStoreOptions = {}): DbChatStore {
  const now = options.now ?? Date.now;
  const makeId = (): string => newUuidv7(options.newId ?? {});

  /** The live-state lookup the caller (agent-service) supplies. */
  let liveStateFor: (chatId: string) => ChatLiveState = () => ({ running: false, waiting: false });
  const setLiveStateFor = (fn: (chatId: string) => ChatLiveState): void => {
    liveStateFor = fn;
  };

  // Item 8: the chat the user is CURRENTLY viewing (the `last-open-chat`
  // record), read through the same stored key as lastOpenChatId — the list
  // uses it to skip the open chat's unread count. Defined before `list` uses
  // it; the function itself reads the record at call time, never cached.
  const currentOpenChatId = (): string | undefined =>
    stringOrUndefined(
      db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get('last-open-chat')?.value,
    );

  /** Unread = assistant rows newer than the chat's last-open mark. */
  const unreadFor = (chatId: string): number => {
    // The mark is stored as TEXT (app_meta.value); parse it back to a number.
    const raw = db
      .prepare(`SELECT value FROM app_meta WHERE key = ?`)
      .get(`chat-opened:${chatId}`)?.value;
    const openedAt = typeof raw === 'string' ? Number(raw) : undefined;
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM messages
         WHERE chat_id = ? AND role = 'assistant' AND created_at > ?`,
      )
      .get(chatId, openedAt ?? 0);
    const count = row?.n;
    return typeof count === 'number' ? count : 0;
  };

  const list = (): ChatInfo[] => {
    const rows = db.prepare(`${SELECT_CHATS} ORDER BY pinned DESC, last_message_at DESC`).all();
    // Item 8: the chat the user is CURRENTLY viewing never carries an unread
    // badge — the user is looking at it, so a reply landing in it while the
    // view is open must not count. The record moves only when the user opens
    // another chat (rememberLastOpen), so the OPEN chat's own count is the one
    // skipped; every other chat counts against its last-open mark as before.
    const openChatId = currentOpenChatId();
    const infos: ChatInfo[] = [];
    for (const row of rows) {
      const id = row.id;
      if (typeof id !== 'string') continue;
      const info = chatInfoFromRow(row, liveStateFor(id), id === openChatId ? 0 : unreadFor(id));
      if (info !== undefined) infos.push(info);
    }
    return infos;
  };

  const get = (chatId: string): ChatInfo | undefined => {
    const row = db.prepare(`${SELECT_CHATS} WHERE id = ?`).get(chatId);
    return chatInfoFromRow(row, liveStateFor(chatId), unreadFor(chatId));
  };

  const ensureRow = (chatId: string, input: { title?: string; parentId?: string } = {}): void => {
    const title = input.title ?? '';
    const parentId = input.parentId ?? null;
    db.prepare(
      `INSERT INTO chats (id, parent_id, title, title_source, created_at, updated_at)
       VALUES (?, ?, ?, 'auto', ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    ).run(chatId, parentId, title, now(), now());
  };

  const rename = (chatId: string, title: string): boolean => {
    const result = db
      .prepare(`UPDATE chats SET title = ?, title_source = 'user', updated_at = ? WHERE id = ?`)
      .run(title, now(), chatId);
    return result.changes > 0;
  };

  const setAutoTitle = (chatId: string, title: string): boolean => {
    // The `title_source = 'auto'` guard IS the invariant: a typed title is
    // never overwritten (DESIGN.md §11). No row or a typed title → 0 changes.
    const result = db
      .prepare(`UPDATE chats SET title = ?, updated_at = ? WHERE id = ? AND title_source = 'auto'`)
      .run(title, now(), chatId);
    return result.changes > 0;
  };

  const setPinned = (chatId: string, pinned: boolean): boolean => {
    const result = db
      .prepare(`UPDATE chats SET pinned = ?, updated_at = ? WHERE id = ?`)
      .run(pinned ? 1 : 0, now(), chatId);
    return result.changes > 0;
  };

  const setArchived = (chatId: string, archived: boolean): boolean => {
    const result = db
      .prepare(`UPDATE chats SET archived_at = ?, updated_at = ? WHERE id = ?`)
      .run(archived ? now() : null, now(), chatId);
    return result.changes > 0;
  };

  const setTrashed = (chatId: string, trashed: boolean): boolean => {
    const result = db
      .prepare(`UPDATE chats SET trashed_at = ?, updated_at = ? WHERE id = ?`)
      .run(trashed ? now() : null, now(), chatId);
    return result.changes > 0;
  };

  const deleteForever = (chatId: string): boolean => {
    // messages and approvals carry ON DELETE CASCADE (migrations.ts), so the
    // cascade removes every row that pointed at this chat.
    const result = db.prepare(`DELETE FROM chats WHERE id = ?`).run(chatId);
    // Stage 3c item 2: the chat's attachment FILES go too — delete-forever
    // removes them, trash keeps them. The removal is injected (the host owns
    // the real fs); a failure is logged by the caller, never raised here.
    if (result.changes > 0 && options.onChatRemoved !== undefined) {
      options.onChatRemoved(chatId);
    }
    return result.changes > 0;
  };

  const purgeTrashed = (before: number): number => {
    // The same cascade as deleteForever, applied to every chat that has been
    // in the trash for at least 30 days. A chat restored before the purge ran
    // has `trashed_at = null` and is never touched.
    // Stage 3c item 2: collect the purged ids FIRST so the attachment removal
    // runs after the rows are gone (the purge deletes many chats at once).
    const ids = db
      .prepare(`SELECT id FROM chats WHERE trashed_at IS NOT NULL AND trashed_at <= ?`)
      .all(before)
      .map((row) => (typeof row.id === 'string' ? row.id : undefined))
      .filter((id): id is string => id !== undefined);
    const result = db
      .prepare(`DELETE FROM chats WHERE trashed_at IS NOT NULL AND trashed_at <= ?`)
      .run(before);
    if (result.changes > 0 && options.onChatRemoved !== undefined) {
      for (const id of ids) {
        options.onChatRemoved(id);
      }
    }
    return result.changes;
  };

  const emptyTrash = (): number => {
    // Stage 4 follow-up item 6: the SAME predicate as the purge minus the age
    // bound — every trashed chat, any age. Only `trashed_at IS NOT NULL` rows
    // go, so an active chat, an archived chat, and every branch of a trashed
    // chat that is itself not trashed are never touched. The ids are collected
    // FIRST so the attachment removal runs after the rows are gone (the same
    // ordering the purge uses).
    const ids = db
      .prepare(`SELECT id FROM chats WHERE trashed_at IS NOT NULL`)
      .all()
      .map((row) => (typeof row.id === 'string' ? row.id : undefined))
      .filter((id): id is string => id !== undefined);
    const result = db.prepare(`DELETE FROM chats WHERE trashed_at IS NOT NULL`).run();
    if (result.changes > 0 && options.onChatRemoved !== undefined) {
      for (const id of ids) {
        options.onChatRemoved(id);
      }
    }
    return result.changes;
  };

  const markOpened = (chatId: string, at?: number): void => {
    const mark = at ?? now();
    db.prepare(
      `INSERT INTO app_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(`chat-opened:${chatId}`, mark);
    // Item 8: marking a chat read IS declaring it the chat being viewed — the
    // same statement. The open mark clears the badge; the current-view record
    // makes the list skip its count while the view stays on it, so a reply
    // landing in the open chat never raises a badge. Both writes ride one
    // call, so the two records can never drift apart.
    db.prepare(
      `INSERT INTO app_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run('last-open-chat', chatId);
  };

  const lastOpenChatId = (): string | undefined =>
    stringOrUndefined(
      db.prepare(`SELECT value FROM app_meta WHERE key = ?`).get('last-open-chat')?.value,
    );

  const rememberLastOpen = (chatId: string): void => {
    db.prepare(
      `INSERT INTO app_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run('last-open-chat', chatId);
  };

  // Stage 3e item 1: the chat state. A chat with no row reads as the default
  // (nothing on). `setState` writes the four columns and stamps `updated_at`;
  // it creates the row when missing, because a chat whose state the user
  // changed must survive a restart (the state is user-visible state, not
  // message content — the lazy-chat rule is about empty chats).
  const getState = (chatId: string): ChatState => {
    const row = db.prepare(`${SELECT_CHATS} WHERE id = ?`).get(chatId);
    return row === undefined ? DEFAULT_CHAT_STATE : chatStateFromRow(row);
  };

  const setState = (chatId: string, state: ChatState): boolean => {
    const result = db
      .prepare(
        `UPDATE chats SET attendance = ?, read_only = ?, careful = ?, memory_off = ?,
                away_until = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        state.attendance,
        state.readOnly ? 1 : 0,
        state.careful ? 1 : 0,
        state.memoryOff ? 1 : 0,
        state.awayUntil ?? null,
        now(),
        chatId,
      );
    if (result.changes > 0) return true;
    // No row yet: create one carrying the state (the lazy-chat rule is about
    // EMPTY chats; a chat whose state the user changed must survive).
    ensureRow(chatId);
    db.prepare(
      `UPDATE chats SET attendance = ?, read_only = ?, careful = ?, memory_off = ?,
              away_until = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      state.attendance,
      state.readOnly ? 1 : 0,
      state.careful ? 1 : 0,
      state.memoryOff ? 1 : 0,
      state.awayUntil ?? null,
      now(),
      chatId,
    );
    return true;
  };

  // Stage 3e fix pass (item 3): the away end time. Read straight from the
  // stored column; written by its own statement so the four state toggles keep
  // their exact shape (the `/away` duration path is the only writer).
  const awayUntilFor = (chatId: string): number | undefined =>
    numberOrUndefined(db.prepare(`${SELECT_CHATS} WHERE id = ?`).get(chatId)?.away_until);

  const setAwayUntil = (chatId: string, awayUntil: number | undefined): boolean => {
    const result = db
      .prepare(`UPDATE chats SET away_until = ?, updated_at = ? WHERE id = ?`)
      .run(awayUntil ?? null, now(), chatId);
    if (result.changes > 0) return true;
    ensureRow(chatId);
    db.prepare(`UPDATE chats SET away_until = ?, updated_at = ? WHERE id = ?`).run(
      awayUntil ?? null,
      now(),
      chatId,
    );
    return true;
  };

  return {
    list,
    get,
    allocateChatId: makeId,
    ensureRow,
    rename,
    setAutoTitle,
    setPinned,
    setArchived,
    setTrashed,
    deleteForever,
    purgeTrashed,
    emptyTrash,
    unreadFor,
    markOpened,
    lastOpenChatId,
    rememberLastOpen,
    currentOpenChatId,
    getState,
    setState,
    awayUntilFor,
    setAwayUntil,
    // The agent service swaps in its own live-state lookup after construction.
    setLiveStateFor,
  };
}
