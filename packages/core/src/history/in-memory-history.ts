import type { ChatMessage } from '@kleio/protocol';

/**
 * Per-append metadata a history implementation may use (stage 3a item 2).
 *
 * The wire `ChatMessage` carries only what the model conversation contains;
 * turn identity, step, status and usage are NOT on the wire. The DB history
 * needs them for its rows, so `append` takes them as OPTIONAL metadata that
 * only a persistence layer reads. The in-memory implementation ignores them
 * entirely — which is why every existing caller (fewer arguments) is still
 * assignable and unchanged.
 */
export interface HistoryAppendMeta {
  /**
   * The model's thinking, when the message being appended carries one
   * (an assistant reply). NOT on the wire message — the loop hands it over
   * through this meta so the DB history can store it as a `reasoning` part.
   */
  reasoning?: string;
  /** The turn this message belongs to. */
  turnId?: string;
  /** The model step this message belongs to (0-based). */
  step?: number;
  /**
   * Whether the message is complete. A message written mid-turn (before a
   * stop landed) may be recorded `incomplete`; the default in storage is
   * `complete`.
   */
  status?: 'complete' | 'incomplete';
  /**
   * Stage 4 follow-up item 4: WHY an incomplete row is incomplete — the
   * user pressed Stop (`'stopped'`), loop detection cut it short (`'loop'`),
   * or the writer never knew (absent: the restart case, and the honest
   * default for every row written before this field existed). Read by the
   * DB history on promote/insert; an in-memory history ignores it, like the
   * rest of this meta.
   */
  incompleteCause?: 'stopped' | 'loop';
  /** The usage report of the step that produced an assistant message. */
  usage?: { inputTokens?: number; outputTokens?: number };
}

/**
 * Conversation history for one chat. Stage 1 keeps it in memory; stage 3a
 * item 2 adds the DB-backed implementation, which satisfies the SAME
 * interface — `append`'s second parameter is optional, so every existing
 * caller and every fake is unaffected.
 */
export interface History {
  /** Messages so far, oldest first. A copy, so callers cannot mutate it. */
  snapshot(): ChatMessage[];
  /**
   * Append one message. `meta` carries the turn/step/status/usage a
   * persistence layer records alongside the wire message; an in-memory
   * history ignores it.
   *
   * Stage 3a item 3 (decision 032): when the meta identifies an assistant
   * row that is already stored `incomplete` (the same turn id and step the
   * partial writer was flushing), the DB history PROMOTES that row in place
   * — parts, status and usage updated, one row — so the partial IS the
   * final row and the "exactly one assistant message per step" invariant
   * survives the crash-safety path. An in-memory history has nothing to
   * promote and behaves as a plain append.
   *
   * Decision 043 (fix pass item 1): the return value is the STORED row id
   * (`messages.id`) when the append produced one, `undefined` when the
   * history has no rows to name (the in-memory history — memory dies with
   * the process, so there is no row and no identity to hand back). The
   * caller that just stored a message needs its durable identity NOW: the
   * `message-completed` event that introduces the message must carry it, so
   * the bubble is addressable (edit / delete / regenerate / branch / swipe /
   * markdown toggle) the moment it appears, without a reload.
   */
  append(message: ChatMessage, meta?: HistoryAppendMeta): string | undefined;
  /**
   * Stage 3a item 3 (decision 032): insert-or-update the ONE in-progress
   * assistant row for the meta's (turn, step), stored `incomplete`. The
   * partial writer calls this on every throttled flush; a second flush for
   * the same identity updates the existing row instead of adding another.
   *
   * OPTIONAL because the in-memory history cannot be crashed into: memory
   * dies with the process, so there is no row to keep and no recovery to
   * feed. Only the DB history implements it.
   */
  upsertPartial?(message: ChatMessage, meta: HistoryAppendMeta): void;
  /**
   * Stage 3a item 3 (decision 032): delete the ONE in-progress assistant
   * row for the meta's (turn, step) — the partial writer calls this when a
   * turn ends in `error` (the pinned "an error stores nothing" rule: a
   * partial must not survive an error turn). OPTIONAL; only the DB history
   * implements it.
   */
  clearPartial?(meta: Pick<HistoryAppendMeta, 'turnId' | 'step'>): void;
  /**
   * Fix item 5: replace the text of an existing `local_note` row (the
   * compaction note's "Summarising…" is REPLACED by the result). OPTIONAL:
   * the in-memory history has no rows to address, so it is not implemented
   * there (the DB history owns notes). Returns false when the row is gone or
   * is not a local_note.
   */
  replaceNoteById?(rowId: string, content: string): boolean;
  replaceAll(messages: ChatMessage[]): void;
  clear(): void;
  get length(): number;
  /**
   * Drop exactly the trailing message, but only when it is the assistant reply
   * of a turn that is being rolled back (stage 1.6 item 6: a failed turn must
   * leave the model seeing the user message once and no partial reply).
   *
   * The identity mechanism is POSITIONAL and deliberately minimal: the
   * caller knows it just appended the reply, so `popLastAssistant()` checks
   * the role before removing anything and removes at most one message. No
   * ids, no timestamps, no turn graph — the smallest thing that works.
   *
   * Returns false (and removes nothing) when the last message is not an
   * assistant reply, so a mistaken rollback can never eat the user's message.
   */
  popLastAssistant(): boolean;
  /**
   * Decision 043 (fix pass item 1): the conversation as the UI sees it, with
   * each message carrying its durable `rowId`.
   *
   * This is the READ THE UI USES, and it is deliberately NOT `snapshot()`:
   * `snapshot()` builds the exact model request (the filters and field choices
   * the server needs), while this one answers "what should the transcript
   * show, and what row does each of those messages live in?" The two questions
   * have different answers today — the UI shows `local_note` rows and the
   * active swipe candidate, the model sees neither notes nor inactive
   * candidates — so one method cannot serve both without a filter parameter
   * that every caller has to get right.
   *
   * Every message that HAS a stored row carries its `rowId`; a message with no
   * row (an in-memory history, or a message not yet flushed) carries none, and
   * the UI treats that as "not addressable yet" (decision 043).
   *
   * OPTIONAL on the interface: the in-memory history has no rows to name, and
   * a caller that only needs the model view keeps using `snapshot()`. The DB
   * history implements this.
   */
  snapshotForUi?(): ChatMessage[];
}

export function createInMemoryHistory(initial: ChatMessage[] = []): History {
  let messages: ChatMessage[] = [...initial];

  return {
    snapshot(): ChatMessage[] {
      // Filter out local_note messages - they are shown in the UI but never sent to the model
      return messages
        .filter((message) => message.role !== 'local_note')
        .map((message) => ({ ...message }));
    },
    append(message: ChatMessage): string | undefined {
      messages = [...messages, { ...message }];
      // Decision 043: no rows, no identity — an in-memory message has no
      // stored row to name, so the caller learns nothing addressable.
      return undefined;
    },
    replaceAll(next: ChatMessage[]): void {
      messages = next.map((message) => ({ ...message }));
    },
    clear(): void {
      messages = [];
    },
    get length(): number {
      return messages.length;
    },
    popLastAssistant(): boolean {
      const last = messages[messages.length - 1];
      if (last?.role !== 'assistant') return false;
      messages = messages.slice(0, -1);
      return true;
    },
  };
}
