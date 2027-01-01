// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ChatInfo, SearchHit } from '@kleio/protocol';

import type { ChatStoreState } from '../../state/chat-store.js';
import { ChatsPanel } from './ChatsPanel.js';

function chatInfo(overrides: Partial<ChatInfo> = {}): ChatInfo {
  return {
    id: 'chat-1',
    title: 'First chat',
    titleSource: 'auto',
    section: 'active',
    pinned: false,
    running: false,
    waiting: false,
    unread: 0,
    createdAt: 1000,
    updatedAt: 2000,
    state: { attendance: 'present', readOnly: false, careful: false, memoryOff: false },
    ...overrides,
  };
}

function renderPanel(
  chats: ChatInfo[],
  handlers: {
    onOpen?: (chatId: string) => void;
    onRename?: (chatId: string, title: string) => void;
    onRegenerateTitle?: (chatId: string) => void;
    onPin?: (chatId: string, pinned: boolean) => void;
    onArchive?: (chatId: string, archived: boolean) => void;
    onTrash?: (chatId: string, trashed: boolean) => void;
    onDelete?: (chatId: string) => void;
    /** Stage 4 follow-up item 6: the empty-all button's handler. */
    onEmptyTrash?: () => void;
    onCreate?: () => void;
    onCreateTemporary?: () => void;
    /** Stage 3e item 7: the draft row's chat id and temporary marker. */
    draftChatId?: string;
    temporaryChatId?: string;
    activeChatId?: string;
    onSearch?: (
      query: string,
      options: { includeToolOutput?: boolean; includeArchived?: boolean; limit?: number },
    ) => void;
    searchResults?: SearchHit[];
  } = {},
) {
  const onOpen = handlers.onOpen ?? (() => undefined);
  const onRename = handlers.onRename ?? (() => undefined);
  const onRegenerateTitle = handlers.onRegenerateTitle;
  const onPin = handlers.onPin ?? (() => undefined);
  const onArchive = handlers.onArchive ?? (() => undefined);
  const onTrash = handlers.onTrash ?? (() => undefined);
  const onDelete = handlers.onDelete ?? (() => undefined);
  const onCreate = handlers.onCreate ?? (() => undefined);
  const onCreateTemporary = handlers.onCreateTemporary;
  const onEmptyTrash = handlers.onEmptyTrash;
  const onSearch = handlers.onSearch;
  const state: ChatStoreState = {
    messages: [],
    running: false,
    status: 'idle',
    error: undefined,
    config: undefined,
    connectionState: undefined,
    models: [],
    probeStatus: 'unchecked',
    lastUsage: undefined,
    pendingApprovals: [],
    queuedApprovals: [],
    toolCalls: [],
    transcript: [],
    terminals: [],
    activeTerminalId: undefined,
    workingFolder: undefined,
    recoveryNotice: undefined,
    // Stage 3c item 2: no attachments queued until the user adds one.
    pendingAttachments: [],
    // The id the store's commands carry (stage 3c item 2: the attachment id).
    commandChatId: 'chat-1',
    // Stage 3c item 6: no no-vision prompt until the core refuses a send.
    noVisionPrompt: undefined,
    rules: [],
    chats,
    lastOpenChatId: undefined,
    searchResults: handlers.searchResults ?? [],
    swipeGroups: [],
    markdownToggles: {},
    draftChatId: handlers.draftChatId,
    temporaryChatId: handlers.temporaryChatId,
    tempWarningShown: false,
    titleNotice: undefined,
    turnNotice: undefined,
    // Stage 3e fix pass (item 2): the chat's state is not loaded in this test.
    chatState: undefined,
    // Stage 4a item 5: no memories loaded in this test.
    memories: [],
    memoryHits: [],
    // Stage 4b item 5: nothing pinned in this test.
    contextPins: [],
  };
  const view = render(
    <ChatsPanel
      state={state}
      activeChatId={handlers.activeChatId ?? 'chat-1'}
      onLoad={() => undefined}
      onCreate={onCreate}
      {...(onCreateTemporary !== undefined ? { onCreateTemporary } : {})}
      onOpen={onOpen}
      onRename={onRename}
      onRegenerateTitle={onRegenerateTitle}
      onPin={onPin}
      onArchive={onArchive}
      onTrash={onTrash}
      onDelete={onDelete}
      {...(onEmptyTrash !== undefined ? { onEmptyTrash } : {})}
      {...(onSearch !== undefined ? { onSearch } : {})}
    />,
  );
  return view;
}

describe('ChatsPanel (stage 3a item 5, decision 034)', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders the chat rows with titles and the active highlight', () => {
    renderPanel([
      chatInfo({ id: 'chat-1', title: 'Alpha' }),
      chatInfo({ id: 'chat-2', title: 'Beta' }),
    ]);
    expect(screen.getByText('Alpha')).toBeDefined();
    expect(screen.getByText('Beta')).toBeDefined();
    const rows = document.querySelectorAll('.chat-row');
    expect(rows.length).toBe(2);
    expect(rows[0]?.className).toContain('chat-row-active');
    expect(rows[1]?.className).not.toContain('chat-row-active');
  });

  it('shows "New chat" for an empty title (never a blank row)', () => {
    renderPanel([chatInfo({ id: 'chat-9', title: '' })]);
    expect(screen.getByText('New chat')).toBeDefined();
  });

  it('nesting: a child chat renders under its parent, deeper indent', () => {
    renderPanel([
      chatInfo({ id: 'chat-1', title: 'Parent' }),
      chatInfo({ id: 'chat-2', title: 'Child', parentId: 'chat-1' }),
    ]);
    const nodes = document.querySelectorAll('.chats-tree-node');
    expect(nodes.length).toBe(2);
    const parentRow = nodes[0]?.querySelector('.chat-row');
    const childRow = nodes[1]?.querySelector('.chat-row');
    expect(parentRow?.getAttribute('style')).toContain('padding-left: 8px');
    expect(childRow?.getAttribute('style')).toContain('padding-left: 24px');
  });

  it('an orphan child (parent not in the list) renders at top level', () => {
    renderPanel([chatInfo({ id: 'chat-2', title: 'Orphan', parentId: 'missing' })]);
    const nodes = document.querySelectorAll('.chats-tree-node');
    expect(nodes.length).toBe(1);
    const row = nodes[0]?.querySelector('.chat-row');
    expect(row?.getAttribute('style')).toContain('padding-left: 8px');
  });

  it('badges: running, waiting and unread are painted from the entry', () => {
    renderPanel([
      chatInfo({ id: 'chat-1', running: true, waiting: true, unread: 3 }),
      chatInfo({ id: 'chat-2', title: 'Clean' }),
    ]);
    expect(document.querySelector('.chat-badge-running')).toBeDefined();
    expect(document.querySelector('.chat-badge-waiting')).toBeDefined();
    const unread = document.querySelector('.chat-badge-unread');
    expect(unread?.textContent).toBe('3');
    expect(document.querySelectorAll('.chat-badge').length).toBe(3);
  });

  it('archived and trash chats render in their own sections', () => {
    renderPanel([
      chatInfo({ id: 'chat-1', title: 'Active one' }),
      chatInfo({ id: 'chat-2', title: 'Archived one', section: 'archived' }),
      chatInfo({ id: 'chat-3', title: 'Trashed one', section: 'trash' }),
    ]);
    expect(screen.getByText('Archived')).toBeDefined();
    expect(screen.getByText('Trash (1)')).toBeDefined();
    expect(screen.getByText('Archived one')).toBeDefined();
    // Item 5: the Trash section starts COLLAPSED — the header carries the
    // count, and the rows are not on screen until the header is clicked.
    expect(screen.queryByText('Trashed one')).toBeNull();
    fireEvent.click(screen.getByText('Trash (1)'));
    expect(screen.getByText('Trashed one')).toBeDefined();
    // The active section holds only the active chat.
    const list = document.querySelector('.chats-list');
    expect(list?.querySelectorAll('.chats-tree-node').length).toBe(1);
  });

  it('clicking a row opens that chat', () => {
    const onOpen = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1' }), chatInfo({ id: 'chat-2', title: 'Beta' })], {
      onOpen,
    });
    fireEvent.click(screen.getByText('Beta'));
    expect(onOpen).toHaveBeenCalledWith('chat-2');
  });

  it('the new chat button fires onCreate', () => {
    const onCreate = vi.fn();
    renderPanel([], { onCreate });
    fireEvent.click(screen.getByLabelText('New chat'));
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it('the temporary chat button fires onCreateTemporary (stage 3e item 7)', () => {
    const onCreateTemporary = vi.fn();
    renderPanel([], { onCreateTemporary });
    fireEvent.click(screen.getByLabelText('New temporary chat'));
    expect(onCreateTemporary).toHaveBeenCalledTimes(1);
  });

  it('a temporary draft row carries the Temporary badge and title (stage 3e item 7)', () => {
    renderPanel([], { draftChatId: 'temp-1', temporaryChatId: 'temp-1' });
    expect(screen.getByTestId('draft-chat-row-temp-1')).toBeTruthy();
    expect(screen.getByTestId('temporary-badge-temp-1').textContent).toBe('Temporary');
    expect(screen.getByText('Temporary chat')).toBeTruthy();
  });

  it('a plain draft row carries NO Temporary badge (stage 3e item 7)', () => {
    renderPanel([], { draftChatId: 'draft-1' });
    expect(screen.getByText('New chat')).toBeTruthy();
    expect(screen.queryByTestId(/^temporary-badge-/)).toBeNull();
  });

  it('rename in place: double-click opens the input, Enter commits', () => {
    const onRename = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })], { onRename });
    fireEvent.doubleClick(screen.getByText('Alpha'));
    const input = screen.getByLabelText('Rename Alpha') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Typed title' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('chat-1', 'Typed title');
  });

  it('rename with an empty draft commits nothing', () => {
    const onRename = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })], { onRename });
    fireEvent.doubleClick(screen.getByText('Alpha'));
    const input = screen.getByLabelText('Rename Alpha') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).not.toHaveBeenCalled();
  });

  it('the context menu offers pin, rename, archive and trash for an active chat', () => {
    const onPin = vi.fn();
    const onArchive = vi.fn();
    const onTrash = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })], { onPin, onArchive, onTrash });
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Pin' }));
    expect(onPin).toHaveBeenCalledWith('chat-1', true);
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));
    expect(onArchive).toHaveBeenCalledWith('chat-1', true);
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Trash' }));
    expect(onTrash).toHaveBeenCalledWith('chat-1', true);
  });

  it('a menu-item click still runs the action when a document capture listener is present (stage 3a item 10 regression)', () => {
    // The real browser dispatched a click that BOTH the document capture-phase
    // close listener and the menu item's React onClick saw. The old close
    // listener fired on EVERY click, scheduling a competing unmount re-render
    // in the capture phase; React then skipped the item's onClick during the
    // bubble dispatch, so Archive/Pin/Trash never ran (jsdom's fireEvent
    // masked it). The fix: the close listener ignores clicks inside the menu.
    // This test mounts the panel, adds a capture listener of its own (mimic
    // the document-level one the component installs) and asserts the item
    // handler STILL runs — i.e. the component's own close listener no longer
    // races the item's action.
    const onArchive = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })], { onArchive });
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    const item = screen.getByRole('menuitem', { name: 'Archive' });
    // A second capture-phase listener on document, added AFTER the component's,
    // sees the same click the real browser's listener saw.
    const seen: string[] = [];
    const spy = (): void => {
      seen.push('capture');
    };
    document.addEventListener('click', spy, true);
    fireEvent.click(item);
    document.removeEventListener('click', spy, true);
    expect(seen).toEqual(['capture']);
    expect(onArchive).toHaveBeenCalledWith('chat-1', true);
  });

  it('the context menu offers "Regenerate title" for an active chat (stage 3a item 6)', () => {
    const onRegenerateTitle = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })], { onRegenerateTitle });
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate title' }));
    expect(onRegenerateTitle).toHaveBeenCalledWith('chat-1');
  });

  // Fix pass item 7 (decision 035 amendment): the explicit command may now
  // REPLACE a typed title — but only after "Replace your typed title?".
  it('fix pass item 7: regenerating a TYPED title asks "Replace your typed title?" first', () => {
    const onRegenerateTitle = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Typed', titleSource: 'user' })], {
      onRegenerateTitle,
    });
    fireEvent.click(screen.getByLabelText('Actions for Typed'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate title' }));
    // The command is NOT sent until the user confirms.
    expect(onRegenerateTitle).not.toHaveBeenCalled();
    const dialog = screen.getByTestId('regen-title-confirm');
    expect(dialog.textContent).toContain('Replace your typed title?');
    fireEvent.click(screen.getByTestId('regen-title-confirm-yes'));
    expect(onRegenerateTitle).toHaveBeenCalledWith('chat-1');
    // The dialog is gone once answered.
    expect(screen.queryByTestId('regen-title-confirm')).toBeNull();
  });

  it('fix pass item 7: "Keep mine" cancels the typed-title replacement', () => {
    const onRegenerateTitle = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Typed', titleSource: 'user' })], {
      onRegenerateTitle,
    });
    fireEvent.click(screen.getByLabelText('Actions for Typed'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate title' }));
    fireEvent.click(screen.getByTestId('regen-title-confirm-no'));
    expect(onRegenerateTitle).not.toHaveBeenCalled();
    expect(screen.queryByTestId('regen-title-confirm')).toBeNull();
  });

  it('fix pass item 7: an AUTO title regenerates without a confirmation', () => {
    const onRegenerateTitle = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha', titleSource: 'auto' })], {
      onRegenerateTitle,
    });
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate title' }));
    expect(onRegenerateTitle).toHaveBeenCalledWith('chat-1');
    expect(screen.queryByTestId('regen-title-confirm')).toBeNull();
  });

  it('a pinned chat offers Unpin', () => {
    const onPin = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha', pinned: true })], { onPin });
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unpin' }));
    expect(onPin).toHaveBeenCalledWith('chat-1', false);
  });

  it('an archived chat offers Unarchive', () => {
    const onArchive = vi.fn();
    renderPanel([chatInfo({ id: 'chat-2', title: 'Old', section: 'archived' })], { onArchive });
    fireEvent.click(screen.getByLabelText('Actions for Old'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Unarchive' }));
    expect(onArchive).toHaveBeenCalledWith('chat-2', false);
  });

  it('a trashed chat offers Restore and a two-step Delete forever', () => {
    const onTrash = vi.fn();
    const onDelete = vi.fn();
    renderPanel([chatInfo({ id: 'chat-3', title: 'Doomed', section: 'trash' })], {
      onTrash,
      onDelete,
    });
    // Item 5: the Trash section starts collapsed — expand it first so the
    // row (and its menu button) is on screen.
    fireEvent.click(screen.getByText('Trash (1)'));
    fireEvent.click(screen.getByLabelText('Actions for Doomed'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' }));
    expect(onTrash).toHaveBeenCalledWith('chat-3', false);
    // Two-step delete: the FIRST click arms the confirm. With the stage 3a
    // item 10 fix the menu STAYS OPEN after the arm click (the close listener
    // ignores in-menu clicks and the arm handler does not close the menu), so
    // the armed item is reachable without re-opening — the second click on
    // the SAME item deletes.
    fireEvent.click(screen.getByLabelText('Actions for Doomed'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete forever' }));
    expect(onDelete).not.toHaveBeenCalled();
    const armed = screen.getByRole('menuitem', { name: 'Delete forever?' });
    expect(armed).toBeDefined();
    fireEvent.click(armed);
    expect(onDelete).toHaveBeenCalledWith('chat-3');
  });

  it('item 6: the empty-all button confirms with the count, then empties the trash', () => {
    const onEmptyTrash = vi.fn();
    renderPanel(
      [
        chatInfo({ id: 'chat-1', title: 'Doomed one', section: 'trash' }),
        chatInfo({ id: 'chat-2', title: 'Doomed two', section: 'trash' }),
      ],
      { onEmptyTrash },
    );
    // The button is on the collapsed header — no expand needed. The FIRST click
    // arms the confirm: the button shows the count, and NOTHING is deleted yet.
    const button = screen.getByLabelText('Empty trash');
    fireEvent.click(button);
    expect(onEmptyTrash).not.toHaveBeenCalled();
    expect(screen.getByText('Delete 2 forever?')).toBeDefined();
    // The SECOND click on the armed button deletes the whole trash.
    fireEvent.click(screen.getByText('Delete 2 forever?'));
    expect(onEmptyTrash).toHaveBeenCalledTimes(1);
  });

  it('item 6: clicking the empty-all button does NOT toggle the Trash section', () => {
    const onEmptyTrash = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Doomed one', section: 'trash' })], {
      onEmptyTrash,
    });
    // The section starts collapsed and stays collapsed through BOTH clicks:
    // the button's handler stops propagation, so the header toggle never runs.
    const button = screen.getByLabelText('Empty trash');
    expect(screen.getByText('Trash (1)')).toBeDefined();
    fireEvent.click(button);
    fireEvent.click(screen.getByText('Delete 1 forever?'));
    expect(onEmptyTrash).toHaveBeenCalledTimes(1);
    // The rows never rendered: the toggle was never fired.
    expect(screen.queryByText('Doomed one')).toBeNull();
  });

  it('item 6: the empty-all button renders nothing without a handler', () => {
    renderPanel([chatInfo({ id: 'chat-1', title: 'Doomed one', section: 'trash' })]);
    expect(screen.queryByLabelText('Empty trash')).toBeNull();
  });

  it('item 7: the empty-all button lives INSIDE the "Trash (n)" header row, on the right', () => {
    const onEmptyTrash = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Doomed one', section: 'trash' })], {
      onEmptyTrash,
    });
    const header = document.querySelector('.chats-section-toggle');
    expect(header).not.toBeNull();
    // The button is a child of the header row — not a sibling after it —
    // and the title sits in the same row.
    const button = header?.querySelector('.chats-empty-trash-button');
    expect(button).not.toBeNull();
    const title = header?.querySelector('.chats-section-title');
    expect(title).not.toBeNull();
    expect(title?.textContent).toBe('Trash (1)');
    // The row is a div (a button cannot nest a button): the toggle lives on
    // the title, so the section stays keyboard-accessible.
    expect(header?.tagName).toBe('DIV');
    const titleButton = header?.querySelector('.chats-section-toggle-title');
    expect(titleButton).not.toBeNull();
    expect(titleButton?.tagName).toBe('BUTTON');
    // Item 7 (follow-up restatement): the DOM order inside the header row is
    // title, then the trash button, then the caret — the button sits on the
    // RIGHT immediately before the caret.
    const caret = header?.querySelector('.chats-section-caret');
    expect(caret).not.toBeNull();
    const children = header ? Array.from(header.children) : [];
    expect(children.indexOf(titleButton!)).toBeLessThan(children.indexOf(button!));
    expect(children.indexOf(button!)).toBeLessThan(children.indexOf(caret!));
  });

  it('the empty state is honest: "No chats yet"', () => {
    renderPanel([]);
    expect(screen.getByText('No chats yet. Create one to begin.')).toBeDefined();
  });

  /**
   * Follow-up item 4: the sidebar's tab strip already names the tab
   * ("Chats"), so the panel carried a DUPLICATE "Chats" heading under it.
   * The heading is gone; the header keeps the two action buttons.
   */
  it('item 4: no duplicate "Chats" heading — the tab strip names the tab, the header keeps the actions', () => {
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })], {
      onCreateTemporary: () => undefined,
    });
    expect(screen.queryByText('Chats')).toBeNull();
    const header = document.querySelector('.chats-header');
    expect(header).not.toBeNull();
    // The header still carries the two buttons (+ New, + Temp)…
    expect(screen.getByLabelText('New chat')).toBeDefined();
    expect(screen.getByLabelText('New temporary chat')).toBeDefined();
    // …and no heading text inside it.
    expect(header?.textContent).toBe('+ New+ Temp');
  });

  /**
   * Stage 3b fix pass (item 6): the user's report was "The '...' menu sticks
   * out of the window." The menu is now rendered through a PORTAL into
   * `document.body` and placed by the pure `placeMenu()`, so no
   * `overflow: hidden` ancestor (the panel is one) can clip it.
   */
  it('the context menu renders through a portal on document.body, not inside the panel (item 6)', () => {
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })]);
    expect(document.querySelector('.chat-context-menu')).toBeNull();
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));

    const menu = document.body.querySelector<HTMLElement>('.chat-context-menu');
    expect(menu).not.toBeNull();
    // A direct child of <body>: outside the panel, outside the render
    // container, so nothing can clip it.
    expect(menu?.parentElement).toBe(document.body);
    expect(menu?.getAttribute('data-chat-id')).toBe('chat-1');
    // It is positioned (fixed) with coordinates the pure function produced.
    expect(menu?.style.position).toBe('fixed');
    expect(menu?.style.overflowY).toBe('auto');
  });

  it('the menu closes on Escape, on an outside click and on a window blur (item 6)', () => {
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })]);
    const open = (): HTMLElement | null => document.body.querySelector('.chat-context-menu');

    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    expect(open()).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(open()).toBeNull();

    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    expect(open()).not.toBeNull();
    const outside = document.createElement('div');
    document.body.append(outside);
    fireEvent.mouseDown(outside, { bubbles: true });
    expect(open()).toBeNull();

    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    expect(open()).not.toBeNull();
    fireEvent(window, new Event('blur'));
    expect(open()).toBeNull();
  });

  it('a menu-item click still runs the action through the portal (item 6)', () => {
    // The stage-3a item-10 regression, re-proved for the portal menu: an item
    // click must reach its handler even though the portal listens for outside
    // clicks in the capture phase.
    const onArchive = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })], { onArchive });
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Archive' }));
    expect(onArchive).toHaveBeenCalledWith('chat-1', true);
    // The item closed the menu itself after its action.
    expect(document.querySelector('.chat-context-menu')).toBeNull();
  });
});

describe('ChatsPanel search (stage 3a item 7, decision 036)', () => {
  afterEach(() => {
    cleanup();
  });

  function searchHit(overrides: Partial<SearchHit> = {}): SearchHit {
    return {
      chatId: 'chat-1',
      messageId: 'msg-1',
      chatTitle: 'Shopping list',
      snippet: 'buy [groceries] for the week',
      kind: 'message',
      ...overrides,
    };
  }

  it('the search box runs a search on Enter and shows the hits', () => {
    const onSearch = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Shopping list' })], {
      onSearch,
      searchResults: [searchHit()],
    });
    const box = screen.getByLabelText('Search chats and messages');
    fireEvent.change(box, { target: { value: 'groceries' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSearch).toHaveBeenCalledWith('groceries', {
      includeToolOutput: false,
      includeArchived: false,
      limit: 50,
    });
    // The hits render with the snippet text (never HTML). The chat title
    // appears twice (the list row and the hit row), so query, not get.
    expect(screen.getAllByText('Shopping list').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('groceries')).toBeDefined();
  });

  it('the Search button runs the search too', () => {
    const onSearch = vi.fn();
    renderPanel([], { onSearch });
    fireEvent.change(screen.getByLabelText('Search chats and messages'), {
      target: { value: 'errands' },
    });
    fireEvent.click(screen.getByLabelText('Search'));
    expect(onSearch).toHaveBeenCalledWith('errands', {
      includeToolOutput: false,
      includeArchived: false,
      limit: 50,
    });
  });

  it('an empty result is the honest "No matches."', () => {
    renderPanel([], { onSearch: vi.fn(), searchResults: [] });
    fireEvent.click(screen.getByLabelText('Search'));
    expect(screen.getByText('No matches.')).toBeDefined();
  });

  it('the toggles ride the command: tool output and archived', () => {
    const onSearch = vi.fn();
    renderPanel([], { onSearch });
    fireEvent.change(screen.getByLabelText('Search chats and messages'), {
      target: { value: 'tool' },
    });
    fireEvent.click(screen.getByLabelText('Tool output'));
    fireEvent.click(screen.getByLabelText('Archived & trash'));
    fireEvent.click(screen.getByLabelText('Search'));
    expect(onSearch).toHaveBeenCalledWith('tool', {
      includeToolOutput: true,
      includeArchived: true,
      limit: 50,
    });
  });

  it('clicking a hit opens its chat', () => {
    const onOpen = vi.fn();
    renderPanel([], { onOpen, onSearch: vi.fn(), searchResults: [searchHit()] });
    fireEvent.click(screen.getByLabelText('Search'));
    fireEvent.click(screen.getByText('Shopping list'));
    expect(onOpen).toHaveBeenCalledWith('chat-1');
  });

  it('no search box without an onSearch handler (the panel stays a list)', () => {
    renderPanel([chatInfo()]);
    expect(screen.queryByLabelText('Search chats and messages')).toBeNull();
  });

  it('fix pass item 8: the search box is ONE row (input + button) with the checkboxes below', () => {
    renderPanel([], { onSearch: vi.fn() });
    // The markup states the arrangement: one `.chats-search-row` holding the
    // input and its button, and a FOLLOWING `.chats-search-toggles` row
    // holding the two labelled checkboxes.
    const row = document.querySelector('.chats-search-row');
    const toggles = document.querySelector('.chats-search-toggles');
    expect(row).not.toBeNull();
    expect(toggles).not.toBeNull();
    // The input and the button are BOTH in the row — one row, not two.
    expect(row?.querySelector('.chats-search-input')).not.toBeNull();
    expect(row?.querySelector('.chats-search-button')).not.toBeNull();
    // The checkboxes are in the toggles row, NOT in the input row.
    expect(toggles?.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(row?.querySelector('input[type="checkbox"]')).toBeNull();
    // And the toggles row comes AFTER the input row in the document — the
    // checkboxes sit below the input, not beside it.
    const search = document.querySelector('.chats-search');
    expect(search?.children[0]).toBe(row);
    expect(search?.children[1]).toBe(toggles);
  });
});
