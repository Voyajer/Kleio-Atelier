import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatInfo, SearchHit } from '@kleio/protocol';

import type { ChatStoreState } from '../../state/chat-store.js';
import { ContextMenu } from './ContextMenu.js';

export interface ChatsPanelProps {
  state: ChatStoreState;
  /** The chat the view currently shows (the panel highlights it). */
  activeChatId: string;
  /** Load the list once on mount (`list-chats`). */
  onLoad: () => void;
  /** Create a chat lazily (the core allocates the id and writes nothing). */
  onCreate: () => void;
  /**
   * Stage 3e item 7: create a TEMPORARY chat (the panel's second button).
   * The temporary chat never touches the database; the view labels it and
   * offers "Keep this chat". Absent when the shell cannot create one — the
   * button then renders nothing.
   */
  onCreateTemporary?: () => void;
  /** Open a chat (the caller swaps the transcript afterwards). */
  onOpen: (chatId: string) => void;
  /** Rename a chat in place (a typed title is never overwritten — item 6). */
  onRename: (chatId: string, title: string) => void;
  /** Regenerate the auto title (stage 3a item 6, decision 035). */
  onRegenerateTitle?: (chatId: string) => void;
  /** Pin / unpin. */
  onPin: (chatId: string, pinned: boolean) => void;
  /** Archive / unarchive. */
  onArchive: (chatId: string, archived: boolean) => void;
  /** Trash / restore. */
  onTrash: (chatId: string, trashed: boolean) => void;
  /** Delete forever (no undo; the panel asks for confirmation). */
  onDelete: (chatId: string) => void;
  /**
   * Stage 4 follow-up item 6: empty the WHOLE trash (delete forever, every
   * trashed chat). The panel asks for confirmation with the count before
   * calling this; absent when the shell cannot empty the trash — the button
   * then renders nothing.
   */
  onEmptyTrash?: () => void;
  /**
   * Stage 3a item 7 (decision 036): run a search over the stored history.
   * The result lands in `state.searchResults`; clicking a hit opens its chat.
   */
  onSearch?: (
    query: string,
    options: { includeToolOutput?: boolean; includeArchived?: boolean; limit?: number },
  ) => void;
}

/**
 * Stage 3a item 5 (decision 034): the chat list panel.
 *
 * The core is the single holder — the panel renders `state.chats` (the flat
 * entries, hierarchical by `parentId`) and every mutation is a command. The
 * badges come from the core too (`running`, `waiting`, `unread` on each
 * entry); the panel only paints them.
 *
 * Sections: active (with children nested under their parent), archived,
 * trash. Pinned chats come first within each section (the core orders the
 * list; the panel keeps that order). Rename happens in place; the other
 * actions live in a small context menu.
 */
export function ChatsPanel({
  state,
  activeChatId,
  onLoad,
  onCreate,
  onCreateTemporary,
  onOpen,
  onRename,
  onRegenerateTitle,
  onPin,
  onArchive,
  onTrash,
  onDelete,
  onEmptyTrash,
  onSearch,
}: ChatsPanelProps): React.ReactNode {
  useEffect(() => {
    onLoad();
  }, [onLoad]);

  /**
   * Stage 3b fix pass (item 6): the chat whose context menu is open. The menu
   * itself renders through a portal (`ContextMenu`), placed by the PURE
   * `placeMenu()` so it cannot stick out of the window. The close rules live
   * there too — the panel no longer installs a document capture listener of
   * its own, so the stage-3a item-10 race (a competing unmount re-render
   * swallowing the item's onClick) cannot happen: the item's handler runs
   * before the portal's own outside-click check.
   */
  const [menuFor, setMenuFor] = useState<string | undefined>(undefined);
  const closeMenu = useCallback(() => setMenuFor(undefined), []);
  /**
   * One anchor element per chat, in a MAP rather than a hook per row: rows are
   * rendered from a closure (`renderChatRow`), so a `useRef` inside it would
   * break the rules of hooks (biome `useHookAtTopLevel`). The map is keyed by
   * chat id, holds only the rows that are on screen, and is written from the
   * button's ref callback — the same pattern the rename input above uses.
   */
  const menuAnchors = useRef(new Map<string, HTMLElement>());
  const setMenuAnchor = useCallback((chatId: string, node: HTMLElement | null): void => {
    if (node === null) {
      menuAnchors.current.delete(chatId);
      return;
    }
    menuAnchors.current.set(chatId, node);
  }, []);
  /** The anchor of the open menu, for the portal's placement. */
  const menuAnchorRef = {
    get current(): HTMLElement | null {
      return menuFor === undefined ? null : (menuAnchors.current.get(menuFor) ?? null);
    },
  };
  const [renamingId, setRenamingId] = useState<string | undefined>(undefined);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | undefined>(undefined);
  /**
   * Stage 3b fix pass (item 7, decision 035 amendment): the chat whose typed
   * title is awaiting the "Replace your typed title?" confirmation. The
   * explicit regenerate command may REPLACE a typed title — but only after
   * the user says so (decision 041's confirmation pattern, as the panel's
   * two-step delete-confirm and the view's inline alertdialogs).
   */
  const [confirmRegenTitleId, setConfirmRegenTitleId] = useState<string | undefined>(undefined);
  /**
   * Stage 4 follow-up item 5: the Trash section starts COLLAPSED — the list
   * shows a header with the count, and clicking the header expands it. The
   * state is local: a collapse is a display choice, never a stored fact.
   */
  const [trashOpen, setTrashOpen] = useState(false);
  /**
   * Stage 4 follow-up item 6: the empty-all confirm. The trash icon starts
   * "armed" only after the user confirms with the count (same two-step pattern
   * as the per-chat Delete forever). The confirm shows the count, so the user
   * knows exactly how many chats the one click will delete forever.
   */
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  // Stage 3a item 7: the search box state. The draft is local; the RESULTS
  // come from the core (`state.searchResults`) — the panel never filters.
  const [searchDraft, setSearchDraft] = useState('');
  const [includeToolOutput, setIncludeToolOutput] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [searched, setSearched] = useState(false);

  const startRename = (chat: ChatInfo): void => {
    setMenuFor(undefined);
    setRenamingId(chat.id);
    setRenameDraft(chat.title);
  };

  const commitRename = (): void => {
    const id = renamingId;
    const title = renameDraft.trim();
    setRenamingId(undefined);
    setRenameDraft('');
    if (id !== undefined && title.length > 0) {
      onRename(id, title);
    }
  };

  const active = state.chats.filter((chat) => chat.section === 'active');
  const archived = state.chats.filter((chat) => chat.section === 'archived');
  const trashed = state.chats.filter((chat) => chat.section === 'trash');

  // Hierarchical: top-level chats render in list order; children nest under
  // their parent. A child whose parent is not in the list renders at top level
  // (the orphan case is honest — never silently dropped).
  const byId = new Map(active.map((chat) => [chat.id, chat]));
  const roots = active.filter((chat) => chat.parentId === undefined || !byId.has(chat.parentId));
  const childrenOf = (chatId: string): ChatInfo[] =>
    active.filter((chat) => chat.parentId === chatId);

  /**
   * Stage 3b fix pass (item 5): the DRAFT row — the visible identity of the
   * not-yet-stored chat "+ New" switched to. It is a real row (highlighted,
   * with a stable testid) so the user can SEE that something changed even
   * though the transcript is empty; the bug report was exactly that nothing
   * appeared to change.
   *
   * It is rendered ONLY while `state.draftChatId` names a chat that is not in
   * the core's list yet (decision 034(b): a created chat has no row until its
   * first stored write). The moment the list catches up — the first message
   * stored, the `chats-changed` event — the core's own row takes over and this
   * one disappears, so there is never two rows for one chat.
   */
  const renderDraftRow = (): React.ReactNode => {
    const draftChatId = state.draftChatId;
    if (draftChatId === undefined) return null;
    if (state.chats.some((chat) => chat.id === draftChatId)) return null;
    // Stage 3e item 7: a TEMPORARY chat's draft row says so — the label is
    // the same "Temporary" badge the header shows, so the list and the view
    // never disagree about what this chat is.
    const isTemporary = state.temporaryChatId === draftChatId;
    return (
      <div className="chats-tree-node" data-chat-id={draftChatId}>
        <div
          className="chat-row chat-row-draft chat-row-active"
          data-testid={`draft-chat-row-${draftChatId}`}
          aria-current="true"
        >
          <span className="chat-title chat-draft-title">
            {isTemporary ? 'Temporary chat' : 'New chat'}
          </span>
          <span className="chat-badges">
            {isTemporary && (
              <span
                className="chat-badge chat-badge-temporary"
                data-testid={`temporary-badge-${draftChatId}`}
                title="This chat is never stored — it disappears when you close it or restart Kleio"
              >
                Temporary
              </span>
            )}
            <span
              className="chat-badge chat-badge-draft"
              title="Not saved yet — nothing is stored until the first message"
            >
              ✎
            </span>
          </span>
        </div>
      </div>
    );
  };

  const renderChatRow = (chat: ChatInfo, depth: number): React.ReactNode => {
    const children = childrenOf(chat.id);
    const isActive = chat.id === activeChatId;
    const isRenaming = renamingId === chat.id;
    const ownsMenu = menuFor === chat.id;
    return (
      <div key={chat.id} className="chats-tree-node" data-chat-id={chat.id}>
        {/* Fix pass item 7: the typed-title replacement confirmation, inline
            under the row (the view's `slash-confirm` alertdialog pattern). */}
        {confirmRegenTitleId === chat.id && (
          <div className="regen-title-confirm" role="alertdialog" data-testid="regen-title-confirm">
            <span>Replace your typed title?</span>
            <button
              type="button"
              className="regen-title-confirm-button"
              data-testid="regen-title-confirm-yes"
              onClick={() => {
                setConfirmRegenTitleId(undefined);
                onRegenerateTitle?.(chat.id);
              }}
            >
              Replace
            </button>
            <button
              type="button"
              className="regen-title-confirm-button"
              data-testid="regen-title-confirm-no"
              onClick={() => setConfirmRegenTitleId(undefined)}
            >
              Keep mine
            </button>
          </div>
        )}
        <button
          type="button"
          className={`chat-row${isActive ? ' chat-row-active' : ''}`}
          style={{ paddingLeft: `${8 + depth * 16}px` }}
          onClick={() => onOpen(chat.id)}
        >
          {isRenaming ? (
            <input
              ref={(node) => {
                // Focus after mount, not during render (a11y/noAutofocus):
                // the rename input takes focus when it appears, the same the
                // autoFocus attribute would have done, without the render-time
                // side effect.
                node?.focus();
              }}
              className="chat-rename-input"
              value={renameDraft}
              aria-label={`Rename ${chat.title || 'chat'}`}
              onChange={(event) => setRenameDraft(event.target.value)}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitRename();
                if (event.key === 'Escape') {
                  setRenamingId(undefined);
                  setRenameDraft('');
                }
              }}
              onBlur={commitRename}
            />
          ) : (
            <button type="button" className="chat-title" onDoubleClick={() => startRename(chat)}>
              {chat.title.length > 0 ? chat.title : 'New chat'}
            </button>
          )}
          <span className="chat-badges">
            {chat.running && (
              <span className="chat-badge chat-badge-running" title="Running">
                ●
              </span>
            )}
            {chat.waiting && (
              <span className="chat-badge chat-badge-waiting" title="Waiting for approval">
                ⏳
              </span>
            )}
            {chat.unread > 0 && (
              <span className="chat-badge chat-badge-unread" title="Unread replies">
                {chat.unread}
              </span>
            )}
          </span>
          <button
            type="button"
            className="chat-menu-button"
            aria-label={`Actions for ${chat.title || 'chat'}`}
            ref={(node) => setMenuAnchor(chat.id, node)}
            onClick={(event) => {
              event.stopPropagation();
              setMenuFor(menuFor === chat.id ? undefined : chat.id);
            }}
          >
            ⋮
          </button>
        </button>
        {ownsMenu && (
          <ContextMenu anchorRef={menuAnchorRef} chatId={chat.id} onClose={closeMenu}>
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.stopPropagation();
                onPin(chat.id, !chat.pinned);
                setMenuFor(undefined);
              }}
            >
              {chat.pinned ? 'Unpin' : 'Pin'}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={(event) => {
                event.stopPropagation();
                startRename(chat);
              }}
            >
              Rename
            </button>
            {chat.section === 'active' && onRegenerateTitle && (
              <button
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  // Fix pass item 7: a typed title is REPLACED only after the
                  // user confirms ("Replace your typed title?"); an auto title
                  // regenerates straight away (the old behaviour).
                  if (chat.titleSource === 'user') {
                    setConfirmRegenTitleId(chat.id);
                  } else {
                    onRegenerateTitle(chat.id);
                  }
                  setMenuFor(undefined);
                }}
              >
                Regenerate title
              </button>
            )}
            {chat.section === 'active' && (
              <button
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  onArchive(chat.id, true);
                  setMenuFor(undefined);
                }}
              >
                Archive
              </button>
            )}
            {chat.section === 'archived' && (
              <button
                type="button"
                role="menuitem"
                onClick={(event) => {
                  event.stopPropagation();
                  onArchive(chat.id, false);
                  setMenuFor(undefined);
                }}
              >
                Unarchive
              </button>
            )}
            {chat.section === 'trash' ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={(event) => {
                    event.stopPropagation();
                    onTrash(chat.id, false);
                    setMenuFor(undefined);
                  }}
                >
                  Restore
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="chat-menu-danger"
                  onClick={(event) => {
                    event.stopPropagation();
                    if (confirmDeleteId === chat.id) {
                      onDelete(chat.id);
                      setConfirmDeleteId(undefined);
                    } else {
                      setConfirmDeleteId(chat.id);
                    }
                  }}
                >
                  {confirmDeleteId === chat.id ? 'Delete forever?' : 'Delete forever'}
                </button>
              </>
            ) : (
              <button
                type="button"
                role="menuitem"
                className="chat-menu-danger"
                onClick={(event) => {
                  event.stopPropagation();
                  onTrash(chat.id, true);
                  setMenuFor(undefined);
                }}
              >
                Trash
              </button>
            )}
          </ContextMenu>
        )}
        {children.map((child) => renderChatRow(child, depth + 1))}
      </div>
    );
  };

  /**
   * Split a snippet into plain text and the marked span. The snippet contract
   * (FTS5 snippet() and the store's own builder): the match is wrapped in
   * `[` `]`, ellipses mark cuts. Rendered as TEXT (never HTML) — the markers
   * are the only markup, and `dangerouslySetInnerHTML` is forbidden.
   */
  const renderSnippet = (snippet: string): React.ReactNode => {
    const open = snippet.indexOf('[');
    const close = snippet.indexOf(']');
    if (open < 0 || close < 0 || close < open) return snippet;
    return (
      <>
        {snippet.slice(0, open)}
        <mark className="search-hit-mark">{snippet.slice(open + 1, close)}</mark>
        {snippet.slice(close + 1)}
      </>
    );
  };

  const runSearch = (): void => {
    if (onSearch === undefined) return;
    setSearched(true);
    onSearch(searchDraft, { includeToolOutput, includeArchived, limit: 50 });
  };

  const openHit = (hit: SearchHit): void => {
    onOpen(hit.chatId);
  };

  return (
    <aside className="chats-panel" aria-label="Chats">
      {/*
       * Follow-up item 4: the panel carries NO "Chats" heading — the sidebar's
       * tab strip above already names the tab ("Chats"), and a second heading
       * right under it was a duplicate. The header keeps the two actions
       * ("+ New", "+ Temp") so the row still holds the panel's controls.
       */}
      <header className="chats-header">
        <div className="chats-header-actions">
          <button
            type="button"
            className="chats-new-button"
            aria-label="New chat"
            onClick={onCreate}
          >
            + New
          </button>
          {onCreateTemporary !== undefined && (
            <button
              type="button"
              className="chats-new-button chats-temporary-button"
              aria-label="New temporary chat"
              title="A temporary chat is never stored: it disappears when you close it or restart Kleio."
              onClick={onCreateTemporary}
            >
              + Temp
            </button>
          )}
        </div>
      </header>
      {onSearch !== undefined && (
        <div className="chats-search">
          {/*
           * Fix pass item 8: the search box, button and two checkboxes were
           * misaligned — the input and button sat on one row with the labelled
           * checkboxes below, and nothing kept them inside the panel. The
           * markup now states the arrangement explicitly: ONE row
           * (`.chats-search-row`) holding the input and its button, and a
           * FOLLOWING row (`.chats-search-toggles`) holding the two labelled
           * checkboxes. The stylesheet lays both rows out (input and button on
           * one line, checkboxes below, nothing clipped or sticking out).
           */}
          <div className="chats-search-row">
            <input
              type="search"
              className="chats-search-input"
              aria-label="Search chats and messages"
              placeholder="Search…"
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') runSearch();
              }}
            />
            <button
              type="button"
              className="chats-search-button"
              aria-label="Search"
              onClick={runSearch}
            >
              Search
            </button>
          </div>
          <div className="chats-search-toggles">
            <label className="chats-search-toggle">
              <input
                type="checkbox"
                checked={includeToolOutput}
                onChange={(event) => setIncludeToolOutput(event.target.checked)}
              />
              Tool output
            </label>
            <label className="chats-search-toggle">
              <input
                type="checkbox"
                checked={includeArchived}
                onChange={(event) => setIncludeArchived(event.target.checked)}
              />
              Archived & trash
            </label>
          </div>
        </div>
      )}
      {onSearch !== undefined && searched && (
        <section className="chats-search-results" aria-label="Search results">
          {state.searchResults.length === 0 ? (
            <p className="chats-search-empty">No matches.</p>
          ) : (
            state.searchResults.map((hit) => (
              <button
                type="button"
                key={`${hit.kind}-${hit.chatId}-${hit.messageId ?? 'title'}`}
                className="chats-search-hit"
                onClick={() => openHit(hit)}
              >
                <span className="chats-search-hit-title">
                  {hit.chatTitle.length > 0 ? hit.chatTitle : 'New chat'}
                </span>
                <span className="chats-search-hit-snippet">{renderSnippet(hit.snippet)}</span>
              </button>
            ))
          )}
        </section>
      )}
      <div className="chats-list">
        {renderDraftRow()}
        {roots.map((chat) => renderChatRow(chat, 0))}
        {roots.length === 0 && archived.length === 0 && trashed.length === 0 && (
          <p className="chats-empty">No chats yet. Create one to begin.</p>
        )}
      </div>
      {archived.length > 0 && (
        <section className="chats-section" aria-label="Archived chats">
          <h2 className="chats-section-title">Archived</h2>
          {archived.map((chat) => renderChatRow(chat, 0))}
        </section>
      )}
      {trashed.length > 0 && (
        <section className="chats-section" aria-label="Trash">
          {/* Item 7: the header is ONE flex row — title left, the trash button
              on the right (centred), caret at the far right. The row is a div
              because a button cannot nest another button (invalid HTML): the
              toggle lives on the title, a real button, so the section stays
              keyboard-accessible and the empty-all button can sit INSIDE the
              header row without ever toggling it (its own handler stops
              propagation too). The rows render only while open. */}
          <div className="chats-section-toggle">
            <button
              type="button"
              className="chats-section-toggle-title"
              aria-expanded={trashOpen}
              aria-controls="chats-trash-list"
              onClick={() => setTrashOpen((open) => !open)}
            >
              <h2 className="chats-section-title">Trash ({trashed.length})</h2>
            </button>
            {/* Item 6: the empty-all button — the trash icon deletes the whole
                trash like the 30-day purge does, after a confirm that shows
                the count. It lives INSIDE the header row (item 7), on the
                right, centred; its click never toggles the section. */}
            {onEmptyTrash !== undefined && (
              <button
                type="button"
                className="chats-empty-trash-button"
                aria-label="Empty trash"
                title="Empty trash"
                onClick={(event) => {
                  event.stopPropagation();
                  if (confirmEmptyTrash) {
                    onEmptyTrash();
                    setConfirmEmptyTrash(false);
                    setTrashOpen(false);
                  } else {
                    setConfirmEmptyTrash(true);
                  }
                }}
              >
                {confirmEmptyTrash ? `Delete ${trashed.length} forever?` : '🗑'}
              </button>
            )}
            <span className="chats-section-caret" aria-hidden="true">
              {trashOpen ? '▾' : '▸'}
            </span>
          </div>
          {trashOpen && (
            <div id="chats-trash-list">{trashed.map((chat) => renderChatRow(chat, 0))}</div>
          )}
        </section>
      )}
    </aside>
  );
}
