import { describe, expect, it } from 'vitest';

import { createDbChatStore } from './db-chats.js';
import type { Database, SqlRow, SqlStatement, SqlValue } from './database.js';

/**
 * The DB-backed chat store (stage 3a item 5, decision 034; item 6 adds
 * `setAutoTitle`).
 *
 * A tiny in-memory fake Database with just enough SQL for the `chats` table:
 * INSERT (lazy ensure) / UPDATE (rename, setAutoTitle, pin, archive, trash) /
 * SELECT (all + by id). The REAL `node:sqlite` counterpart — including the
 * title flow end to end — is tested in apps/desktop/src/core-host/
 * db-history.test.ts (the stage spec: tests use the real implementation
 * against temp files).
 */
class FakeDatabase implements Database {
  readonly rows: SqlRow[] = [];
  /** The app_meta rows the store writes (key -> value), for the mark tests. */
  readonly meta = new Map<string, string>();

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    if (/^INSERT INTO chats/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [id, parentId, title] = params;
          // ensureRow uses ON CONFLICT DO NOTHING: an existing row is untouched.
          const existing = this.rows.find((row) => row.id === id);
          if (existing !== undefined) return { changes: 0, lastInsertRowid: 0 };
          this.rows.push({
            id: id ?? '',
            parent_id: parentId ?? null,
            title: title ?? '',
            title_source: 'auto',
            updated_at: 0,
          });
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET title = \?, title_source = 'user'/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [title, , id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row.title = title ?? '';
          row.title_source = 'user';
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (
      /^UPDATE chats SET title = \?, updated_at = \? WHERE id = \? AND title_source = 'auto'/.test(
        normalised,
      )
    ) {
      return {
        run: (...params: SqlValue[]) => {
          const [title, , id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          // The guard IS the invariant: a typed title is never overwritten.
          if (row === undefined || row.title_source === 'user') {
            return { changes: 0, lastInsertRowid: 0 };
          }
          row.title = title ?? '';
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET pinned/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [pinned, , id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row.pinned = pinned ?? 0;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET archived_at/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [archivedAt, , id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row.archived_at = archivedAt ?? null;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET trashed_at/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [trashedAt, , id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row.trashed_at = trashedAt ?? null;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET away_until = \?, updated_at = \? WHERE id = \?/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [awayUntil, , id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row.away_until = awayUntil ?? null;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (
      /^UPDATE chats SET attendance = \?, read_only = \?, careful = \?, memory_off = \?, away_until = \?/.test(
        normalised,
      )
    ) {
      return {
        run: (...params: SqlValue[]) => {
          const [attendance, readOnly, careful, memoryOff, awayUntil, , id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row.attendance = attendance ?? 'present';
          row.read_only = readOnly ?? 0;
          row.careful = careful ?? 0;
          row.memory_off = memoryOff ?? 0;
          row.away_until = awayUntil ?? null;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (
      /^SELECT id, parent_id, title, title_source, pinned, archived_at, trashed_at,/.test(
        normalised,
      )
    ) {
      const whereId = /WHERE id = \?/.test(normalised);
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [id] = params;
          return this.rows.find((row) => row.id === id);
        },
        all: () => (whereId ? [] : [...this.rows]),
      };
    }
    if (/^DELETE FROM chats WHERE id = \?/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [id] = params;
          const index = this.rows.findIndex((row) => row.id === id);
          if (index === -1) return { changes: 0, lastInsertRowid: 0 };
          this.rows.splice(index, 1);
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (
      /^SELECT id FROM chats WHERE trashed_at IS NOT NULL AND trashed_at <= \?/.test(normalised)
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const [before] = params;
          const cutoff = typeof before === 'number' ? before : 0;
          return this.rows
            .filter((row) => typeof row.trashed_at === 'number' && row.trashed_at <= cutoff)
            .map((row) => ({ id: row.id ?? '' }));
        },
      };
    }
    if (/^SELECT id FROM chats WHERE trashed_at IS NOT NULL$/.test(normalised)) {
      // Stage 4 follow-up item 6: the empty-trash SELECT — every trashed id,
      // any age (no cutoff). The ids feed onChatRemoved after the delete.
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: () =>
          this.rows
            .filter((row) => row.trashed_at !== null && row.trashed_at !== undefined)
            .map((row) => ({ id: row.id ?? '' })),
      };
    }
    if (/^DELETE FROM chats WHERE trashed_at IS NOT NULL$/.test(normalised)) {
      // Stage 4 follow-up item 6: the empty-trash DELETE — every trashed row,
      // any age. Everything else (active, archived, non-trashed branches) is
      // untouched.
      return {
        run: () => {
          let removed = 0;
          for (let index = this.rows.length - 1; index >= 0; index -= 1) {
            const row = this.rows[index];
            if (row?.trashed_at !== null && row?.trashed_at !== undefined) {
              this.rows.splice(index, 1);
              removed += 1;
            }
          }
          return { changes: removed, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^DELETE FROM chats WHERE trashed_at IS NOT NULL AND trashed_at <= \?/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [before] = params;
          const cutoff = typeof before === 'number' ? before : 0;
          let removed = 0;
          for (let index = this.rows.length - 1; index >= 0; index -= 1) {
            const row = this.rows[index];
            const trashedAt = row?.trashed_at;
            if (typeof trashedAt === 'number' && trashedAt <= cutoff) {
              this.rows.splice(index, 1);
              removed += 1;
            }
          }
          return { changes: removed, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^SELECT COUNT\(\*\) AS n FROM messages/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => ({ n: 0 }),
        all: () => [],
      };
    }
    if (/^SELECT value FROM app_meta WHERE key = \?/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const key = params[0];
          const value = typeof key === 'string' ? this.meta.get(key) : undefined;
          return value === undefined ? undefined : { value };
        },
        all: () => [],
      };
    }
    if (/^INSERT INTO app_meta/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [key, value] = params;
          if (typeof key === 'string') {
            this.meta.set(key, typeof value === 'string' ? value : String(value));
          }
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    throw new Error(`unexpected statement: ${sql}`);
  }

  exec(): void {
    // Nothing to exec in these tests.
  }

  transaction<T>(body: () => T): T {
    return body();
  }

  close(): void {
    // Nothing to close.
  }
}

function store(): { db: FakeDatabase; chats: ReturnType<typeof createDbChatStore> } {
  const db = new FakeDatabase();
  return { db, chats: createDbChatStore(db, { now: () => 100 }) };
}

describe('store/db-chats: the opened mark (unread contract)', () => {
  it('markOpened stamps the mark and the current view in one call', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    chats.markOpened('chat-1');
    expect(chats.lastOpenChatId()).toBe('chat-1');
    expect(chats.currentOpenChatId()).toBe('chat-1');
    db.close();
  });

  it('markOpened honours the explicit instant — a same-millisecond mark never counts a reply against it', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    // The fake clock is frozen at 100: a caller that stamps its rows at T and
    // marks the chat at T (the send-mark path in agent-service) must produce a
    // mark that is NOT strictly older than the row — the flaky same-tick race
    // the `created_at > mark` count is vulnerable to.
    chats.markOpened('chat-1', 100);
    expect(chats.lastOpenChatId()).toBe('chat-1');
    db.close();
  });
});

describe('store/db-chats: setAutoTitle (stage 3a item 6)', () => {
  it('sets an auto title on an existing row and reports the change', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    expect(chats.setAutoTitle('chat-1', 'Shopping list')).toBe(true);
    expect(chats.get('chat-1')?.title).toBe('Shopping list');
    // An auto title stays an AUTO title: it never stamps 'user'.
    expect(chats.get('chat-1')?.titleSource).toBe('auto');
    db.close();
  });

  it('refuses to touch a TYPED title: the user title wins, always', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    chats.rename('chat-1', 'My typed title');
    expect(chats.setAutoTitle('chat-1', 'New Title')).toBe(false);
    expect(chats.get('chat-1')?.title).toBe('My typed title');
    expect(chats.get('chat-1')?.titleSource).toBe('user');
    db.close();
  });

  it('a missing row: nothing to write, false', () => {
    const { db, chats } = store();
    expect(chats.setAutoTitle('nope', 'Title')).toBe(false);
    db.close();
  });

  it('a lazy chat (no row yet) has no title to set', () => {
    const { db, chats } = store();
    // create-chat allocates an id and writes NOTHING (decision 034): the row
    // appears on the first stored write, so setAutoTitle finds no row.
    expect(chats.get('chat-fresh')).toBeUndefined();
    expect(chats.setAutoTitle('chat-fresh', 'Title')).toBe(false);
    db.close();
  });
});

describe('store/db-chats: the chat state (stage 3e item 1)', () => {
  it('a chat with no row reads the default state (present, nothing on)', () => {
    const { db, chats } = store();
    expect(chats.getState('chat-fresh')).toEqual({
      attendance: 'present',
      readOnly: false,
      careful: false,
      memoryOff: false,
      awayUntil: undefined,
    });
    db.close();
  });

  it('setState writes the five columns and getState reads them back', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    expect(
      chats.setState('chat-1', {
        attendance: 'away',
        readOnly: true,
        careful: false,
        memoryOff: true,
        awayUntil: undefined,
      }),
    ).toBe(true);
    expect(chats.getState('chat-1')).toEqual({
      attendance: 'away',
      readOnly: true,
      careful: false,
      memoryOff: true,
      awayUntil: undefined,
    });
    db.close();
  });

  it('setState on a chat with NO row creates one carrying the state', () => {
    const { db, chats } = store();
    expect(
      chats.setState('chat-stateless', {
        attendance: 'away',
        readOnly: false,
        careful: true,
        memoryOff: false,
        awayUntil: undefined,
      }),
    ).toBe(true);
    expect(chats.getState('chat-stateless')).toEqual({
      attendance: 'away',
      readOnly: false,
      careful: true,
      memoryOff: false,
      awayUntil: undefined,
    });
    // The row exists now (the state is user-visible state, not message content).
    expect(chats.get('chat-stateless')?.state.attendance).toBe('away');
    db.close();
  });

  it('the state rides the wire: get() carries it on the ChatInfo', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    chats.setState('chat-1', {
      attendance: 'away',
      readOnly: true,
      careful: false,
      memoryOff: false,
      awayUntil: undefined,
    });
    expect(chats.get('chat-1')?.state).toEqual({
      attendance: 'away',
      readOnly: true,
      careful: false,
      memoryOff: false,
      awayUntil: undefined,
    });
    db.close();
  });

  it('stage 3e fix pass item 3: setAwayUntil stores the end time and reads it back', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    expect(chats.setAwayUntil('chat-1', 1_700_000_000_000)).toBe(true);
    expect(chats.awayUntilFor('chat-1')).toBe(1_700_000_000_000);
    // The end time rides the state too (one write carries the whole state).
    expect(chats.getState('chat-1').awayUntil).toBe(1_700_000_000_000);
    // Clearing it (undefined) is the honest "no expiry", never a guessed instant.
    expect(chats.setAwayUntil('chat-1', undefined)).toBe(true);
    expect(chats.awayUntilFor('chat-1')).toBeUndefined();
    db.close();
  });

  it('stage 3e fix pass item 3: setAwayUntil on a chat with NO row creates one', () => {
    const { db, chats } = store();
    expect(chats.setAwayUntil('chat-lazy', 42)).toBe(true);
    expect(chats.awayUntilFor('chat-lazy')).toBe(42);
    expect(chats.getState('chat-lazy').awayUntil).toBe(42);
    db.close();
  });

  it('stage 3e fix pass item 3: a chat with no row has no end time', () => {
    const { db, chats } = store();
    expect(chats.awayUntilFor('chat-never')).toBeUndefined();
    db.close();
  });
});

describe('store/db-chats: emptyTrash (stage 4 follow-up item 6)', () => {
  it('deletes EVERY trashed chat, any age, and never touches a non-trashed row', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-old');
    chats.ensureRow('chat-fresh');
    chats.ensureRow('chat-active');
    chats.ensureRow('chat-archived');
    chats.ensureRow('chat-branch');
    // Two trashed chats — one old, one fresh. The purge would keep the fresh
    // one; the empty-all button must delete both.
    const old = db.rows.find((row) => row.id === 'chat-old');
    const fresh = db.rows.find((row) => row.id === 'chat-fresh');
    if (old !== undefined) old.trashed_at = 1000;
    if (fresh !== undefined) fresh.trashed_at = Number.MAX_SAFE_INTEGER;
    // The archived and the branch of a trashed chat are NOT trashed themselves.
    const archived = db.rows.find((row) => row.id === 'chat-archived');
    if (archived !== undefined) archived.archived_at = 1000;

    const removed = chats.emptyTrash();
    expect(removed).toBe(2);
    expect(chats.get('chat-old')).toBeUndefined();
    expect(chats.get('chat-fresh')).toBeUndefined();
    expect(chats.get('chat-active')).toBeDefined();
    expect(chats.get('chat-archived')).toBeDefined();
    expect(chats.get('chat-branch')).toBeDefined();
    db.close();
  });

  it('an empty trash removes nothing', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    expect(chats.emptyTrash()).toBe(0);
    expect(chats.get('chat-1')).toBeDefined();
    db.close();
  });
});

describe('store/db-chats: purgeTrashed (stage 3a item 8)', () => {
  it('deletes chats trashed at or before the cutoff, keeps the rest', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-old');
    chats.ensureRow('chat-fresh');
    chats.ensureRow('chat-active');
    // The fake's INSERT does not carry trashed_at; set it directly.
    const old = db.rows.find((row) => row.id === 'chat-old');
    const fresh = db.rows.find((row) => row.id === 'chat-fresh');
    if (old !== undefined) old.trashed_at = 1000;
    if (fresh !== undefined) fresh.trashed_at = 5000;

    // Cutoff 3000: chat-old (1000) is purged; chat-fresh (5000) is not.
    const purged = chats.purgeTrashed(3000);
    expect(purged).toBe(1);
    expect(chats.get('chat-old')).toBeUndefined();
    expect(chats.get('chat-fresh')).toBeDefined();
    expect(chats.get('chat-active')).toBeDefined();
    db.close();
  });

  it('a restored chat (trashed_at null) is never purged', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-restored');
    const restored = db.rows.find((row) => row.id === 'chat-restored');
    if (restored !== undefined) restored.trashed_at = null;
    const purged = chats.purgeTrashed(Number.MAX_SAFE_INTEGER);
    expect(purged).toBe(0);
    expect(chats.get('chat-restored')).toBeDefined();
    db.close();
  });

  it('nothing trashed: zero purged, nothing removed', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    const purged = chats.purgeTrashed(1000);
    expect(purged).toBe(0);
    expect(chats.get('chat-1')).toBeDefined();
    db.close();
  });
});

// Stage 3c item 2: delete-forever and the 30-day purge must announce the
// removed chat ids through `onChatRemoved` so the host can delete the chat's
// attachment files. The core never touches Node fs (decision 008).
describe('store/db-chats: onChatRemoved (stage 3c item 2)', () => {
  function storeWithRemovals(): {
    db: FakeDatabase;
    chats: ReturnType<typeof createDbChatStore>;
    removed: string[];
  } {
    const db = new FakeDatabase();
    const removed: string[] = [];
    const chats = createDbChatStore(db, {
      now: () => 100,
      onChatRemoved: (chatId) => {
        removed.push(chatId);
      },
    });
    return { db, chats, removed };
  }

  it('delete-forever announces the removed chat', () => {
    const { db, chats, removed } = storeWithRemovals();
    chats.ensureRow('chat-1');
    expect(chats.deleteForever('chat-1')).toBe(true);
    expect(removed).toEqual(['chat-1']);
    db.close();
  });

  it('delete-forever of an unknown chat announces nothing', () => {
    const { db, chats, removed } = storeWithRemovals();
    expect(chats.deleteForever('nope')).toBe(false);
    expect(removed).toEqual([]);
    db.close();
  });

  it('the purge announces every purged chat, in one pass', () => {
    const { db, chats, removed } = storeWithRemovals();
    chats.ensureRow('chat-old-1');
    chats.ensureRow('chat-old-2');
    chats.ensureRow('chat-fresh');
    for (const id of ['chat-old-1', 'chat-old-2']) {
      const row = db.rows.find((candidate) => candidate.id === id);
      if (row !== undefined) row.trashed_at = 1000;
    }
    const fresh = db.rows.find((row) => row.id === 'chat-fresh');
    if (fresh !== undefined) fresh.trashed_at = 5000;

    expect(chats.purgeTrashed(3000)).toBe(2);
    // Both purged ids were collected BEFORE the delete, so both are announced.
    expect(removed.sort()).toEqual(['chat-old-1', 'chat-old-2']);
    db.close();
  });

  it('without the option, delete-forever still works (no cleanup, no crash)', () => {
    const db = new FakeDatabase();
    const chats = createDbChatStore(db, { now: () => 100 });
    chats.ensureRow('chat-1');
    expect(chats.deleteForever('chat-1')).toBe(true);
    db.close();
  });
});
