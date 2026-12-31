import { useCallback, useMemo, useState } from 'react';

import type { ChatInfo, Memory, MemoryHit, MemorySearchOptions } from '@kleio/protocol';

export interface MemoryPageProps {
  /** The full memory list (from `list-memories`), newest first. */
  memories: Memory[];
  /**
   * Item 6: the chat list (the store's `chats`, loaded at startup and kept
   * current by `chats-changed` events), so a memory can name the chat it came
   * from by its TITLE instead of its raw id. A source chat the list does not
   * know (deleted, or not yet loaded) falls back to the id.
   */
  chats?: ChatInfo[];
  /**
   * The last search's hits. While a search is showing (`hits !== undefined`),
   * the list below renders THESE rows with their snippets; `undefined` means
   * "show the full list".
   */
  hits: MemoryHit[] | undefined;
  onSearch: (query: string, options?: MemorySearchOptions) => void;
  onEdit: (id: string, input: { content?: string; subject?: string; core?: boolean }) => void;
  onDelete: (id: string) => void;
  onMarkCore: (id: string, core: boolean) => void;
  onMakeGlobal: (id: string) => void;
}

/**
 * Stage 4a item 5: the Memory page.
 *
 * Lists memories, lets the user search, edit, delete, mark as core and make
 * global. The source chat is shown when present. The page is a simple list
 * with inline editing; a full graph view is a later stage.
 *
 * The core is the single holder: every action here is a command, and the list
 * the caller passes is the core's answer (never a local copy the page edits).
 *
 * Stage 4 follow-up (sidebar tabs): the page is now a TAB of the left sidebar
 * (App renders it inside `.sidebar-body`), so it no longer carries a header or
 * a close button — the tab strip above it is the header, and the tab itself is
 * the way back.
 */
export function MemoryPage({
  memories,
  chats,
  hits,
  onSearch,
  onEdit,
  onDelete,
  onMarkCore,
  onMakeGlobal,
}: MemoryPageProps): React.ReactNode {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [editContent, setEditContent] = useState('');
  const [editSubject, setEditSubject] = useState('');

  // Item 6: the source chat's TITLE, resolved from the chat list. The raw id
  // ("From main") told the user nothing; an empty title falls back to "New
  // chat" (the same fallback the chat rows use) and a chat the list does not
  // know falls back to the id, never to silence.
  const sourceLabel = useMemo(() => {
    const byId = new Map((chats ?? []).map((chat) => [chat.id, chat]));
    return (sourceChatId: string): string => {
      const chat = byId.get(sourceChatId);
      if (chat === undefined) return sourceChatId;
      return chat.title.length > 0 ? chat.title : 'New chat';
    };
  }, [chats]);

  const handleSearch = useCallback(() => {
    onSearch(query);
  }, [query, onSearch]);

  const startEdit = (memory: Memory) => {
    setEditingId(memory.id);
    setEditContent(memory.content);
    setEditSubject(memory.subject);
  };

  const saveEdit = (id: string) => {
    onEdit(id, { content: editContent, subject: editSubject });
    setEditingId(undefined);
  };

  const cancelEdit = () => {
    setEditingId(undefined);
  };

  // While a search is showing, render its rows (with the snippet); otherwise
  // the full list. `MemoryHit.memory` is the same wire shape the list uses.
  const rows: Array<{ memory: Memory; snippet: string | undefined }> =
    hits !== undefined
      ? hits.map((hit) => ({ memory: hit.memory, snippet: hit.snippet }))
      : memories.map((memory) => ({ memory, snippet: undefined }));

  return (
    <div className="memory-page" data-testid="memory-page">
      <div className="memory-search">
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search memories..."
          aria-label="Search memories"
        />
        <button type="button" onClick={handleSearch}>
          Search
        </button>
        {hits !== undefined && (
          <button type="button" data-testid="memory-clear-search" onClick={() => onSearch('')}>
            Show all
          </button>
        )}
      </div>
      <div className="memory-list" data-testid="memory-list">
        {rows.length === 0 && <p className="memory-empty">No memories yet.</p>}
        {rows.map(({ memory, snippet }) => (
          <div key={memory.id} className="memory-item" data-testid={`memory-${memory.id}`}>
            {editingId === memory.id ? (
              <div className="memory-edit">
                <input
                  type="text"
                  value={editSubject}
                  onChange={(e) => setEditSubject(e.target.value)}
                  aria-label="Subject"
                />
                <textarea
                  value={editContent}
                  onChange={(e) => setEditContent(e.target.value)}
                  aria-label="Content"
                  rows={3}
                />
                <button type="button" onClick={() => saveEdit(memory.id)}>
                  Save
                </button>
                <button type="button" onClick={cancelEdit}>
                  Cancel
                </button>
              </div>
            ) : (
              <>
                <div className="memory-subject">{memory.subject}</div>
                <div className="memory-content">{snippet ?? memory.content}</div>
                <div className="memory-meta">
                  <span className="memory-scope">{memory.scope}</span>
                  {memory.core && <span className="memory-core">Core</span>}
                  {memory.source_chat_id !== undefined && (
                    <span className="memory-source" data-testid="memory-source">
                      From {sourceLabel(memory.source_chat_id)}
                    </span>
                  )}
                </div>
                <div className="memory-actions">
                  <button type="button" onClick={() => startEdit(memory)}>
                    Edit
                  </button>
                  <button type="button" onClick={() => onMarkCore(memory.id, !memory.core)}>
                    {memory.core ? 'Unmark core' : 'Mark core'}
                  </button>
                  {memory.scope === 'agent' && (
                    <button type="button" onClick={() => onMakeGlobal(memory.id)}>
                      Make global
                    </button>
                  )}
                  <button type="button" onClick={() => onDelete(memory.id)}>
                    Delete
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
