import { useEffect, useState } from 'react';
import type { ChatInfo } from '@kleio/protocol';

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
}: ChatsPanelProps): React.ReactNode {
  useEffect(() => {
    onLoad();
  }, [onLoad]);

  const [menuFor, setMenuFor] = useState<string | undefined>(undefined);
  const [renamingId, setRenamingId] = useState<string | undefined>(undefined);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | undefined>(undefined);

  // Close the context menu on a click anywhere else.
  useEffect(() => {
    if (menuFor === undefined) return undefined;
    const close = (): void => setMenuFor(undefined);
    // Capture phase so the menu's own buttons (which stopPropagation on the
    // bubble phase) still let the document close the menu — the arm-then-
    // confirm flow in the trash section re-opens the menu on the SECOND click,
    // which only works if the first click did not close it before the handler.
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
          <div className="chat-context-menu" role="menu">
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

  return (
    <aside className="chats-panel" aria-label="Chats">
      <header className="chats-header">
        <span className="chats-header-title">Chats</span>
        <button type="button" className="chats-new-button" aria-label="New chat" onClick={onCreate}>
          + New
        </button>
      </header>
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
