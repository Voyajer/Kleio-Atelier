import { useEffect, useState } from 'react';
import type { ChatInfo, SearchHit } from '@kleio/protocol';

import type { ChatStoreState } from '../../state/chat-store.js';

export interface ChatsPanelProps {
  state: ChatStoreState;
  /** The chat the view currently shows (the panel highlights it). */
  activeChatId: string;
  /** Load the list once on mount (`list-chats`). */
  onLoad: () => void;
  /** Create a chat lazily (the core allocates the id and writes nothing). */
  onCreate: () => void;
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
  onOpen,
  onRename,
  onRegenerateTitle,
  onPin,
  onArchive,
  onTrash,
  onDelete,
  onSearch,
}: ChatsPanelProps): React.ReactNode {
  useEffect(() => {
    onLoad();
  }, [onLoad]);

  const [menuFor, setMenuFor] = useState<string | undefined>(undefined);
  const [renamingId, setRenamingId] = useState<string | undefined>(undefined);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | undefined>(undefined);
  // Stage 3a item 7: the search box state. The draft is local; the RESULTS
  // come from the core (`state.searchResults`) — the panel never filters.
  const [searchDraft, setSearchDraft] = useState('');
  const [includeToolOutput, setIncludeToolOutput] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [searched, setSearched] = useState(false);

  // Close the context menu on a click anywhere ELSE.
  //
  // Stage 3a item 10 bug fix: the listener must NOT close the menu when the
  // click lands inside it. Closing on a menu-item click scheduled a competing
  // re-render (the menu unmounting) in the SAME click's capture phase; React
  // then skipped the item's own onClick during the bubble dispatch, so Archive
  // / Pin / Trash never ran in the real browser (jsdom's fireEvent masked it —
  // no competing update flushed mid-dispatch there). The item handlers already
  // close the menu themselves after their action, so ignoring in-menu clicks
  // keeps every flow working: item click -> action -> item closes the menu;
  // outside click -> document closes the menu.
  useEffect(() => {
    if (menuFor === undefined) return undefined;
    const close = (event: MouseEvent): void => {
      const target = event.target;
      if (target instanceof Element) {
        // Clicks on the menu button itself TOGGLE the menu (the row handler
        // does that), so the close listener must not fight it: skip the
        // button and anything inside this chat's menu (data-chat-id).
        const insideMenu = target.closest(
          `.chat-context-menu[data-chat-id=${JSON.stringify(menuFor)}]`,
        );
        if (target.closest('.chat-menu-button') !== null || insideMenu !== null) return;
      }
      setMenuFor(undefined);
    };
    document.addEventListener('click', close, true);
    return () => document.removeEventListener('click', close, true);
  }, [menuFor]);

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

  const renderChatRow = (chat: ChatInfo, depth: number): React.ReactNode => {
    const children = childrenOf(chat.id);
    const isActive = chat.id === activeChatId;
    const isRenaming = renamingId === chat.id;
    return (
      <div key={chat.id} className="chats-tree-node" data-chat-id={chat.id}>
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
            onClick={(event) => {
              event.stopPropagation();
              setMenuFor(menuFor === chat.id ? undefined : chat.id);
            }}
          >
            ⋮
          </button>
        </button>
        {menuFor === chat.id && (
          <div className="chat-context-menu" role="menu" data-chat-id={chat.id}>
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
                  onRegenerateTitle(chat.id);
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
          </div>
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
      <header className="chats-header">
        <span className="chats-header-title">Chats</span>
        <button type="button" className="chats-new-button" aria-label="New chat" onClick={onCreate}>
          + New
        </button>
      </header>
      {onSearch !== undefined && (
        <div className="chats-search">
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
          <h2 className="chats-section-title">Trash</h2>
          {trashed.map((chat) => renderChatRow(chat, 0))}
        </section>
      )}
    </aside>
  );
}
