// @vitest-environment jsdom
/**
 * Stage 4 follow-up (sidebar tabs): the left sidebar has TWO tabs — "Chats"
 * and "Memory" — and each fills the sidebar with its own list. The active tab
 * is pure UI state: switching never touches the store, the open chat or a
 * running reply (the core owns the turn, not this component).
 *
 * The regression this pins: the Memory page used to be a SIDE PANEL toggled
 * by the header's Memory button. It is now a tab of the sidebar, so the header
 * button is gone and the tab strip is the only way in. This test proves the
 * tab behaviour at the App level; the real-window check proves the tab fills
 * the sidebar width and scrolls on its own.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ChatInfo, Command, CommandResult } from '@kleio/protocol';

import { App } from './App.js';
import { createFakeConnection } from './connection/fake-connection.js';
import { ChatStore } from './state/chat-store.js';

function storeWithMemories(): ChatStore {
  const store = new ChatStore(createFakeConnection(), { agentId: 'main', chatId: 'chat-1' });
  store.attach();
  return store;
}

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

describe('App: the sidebar tabs (stage 4 follow-up)', () => {
  afterEach(cleanup);

  it('starts on the Chats tab — no memory page until the tab is clicked', async () => {
    const store = storeWithMemories();
    render(<App store={store} />);
    // The tab strip is always there; the memory body is NOT.
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-tab-chats')).toBeTruthy();
      expect(screen.getByTestId('sidebar-tab-memory')).toBeTruthy();
    });
    expect(screen.queryByTestId('memory-page')).toBeNull();
  });

  it('clicking Memory fills the sidebar with the memory list; clicking Chats goes back', async () => {
    const store = storeWithMemories();
    render(<App store={store} />);
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-tab-memory')).toBeTruthy();
    });
    // The Memory tab shows the memory page.
    screen.getByTestId('sidebar-tab-memory').click();
    await waitFor(() => {
      expect(screen.getByTestId('memory-page')).toBeTruthy();
    });
    // The Chats tab shows the chat list again (the memory body is gone).
    screen.getByTestId('sidebar-tab-chats').click();
    await waitFor(() => {
      expect(screen.queryByTestId('memory-page')).toBeNull();
    });
    expect(screen.getByTestId('sidebar-tab-chats')).toBeTruthy();
  });

  it('the active tab is marked with aria-selected, the others are not', async () => {
    const store = storeWithMemories();
    render(<App store={store} />);
    const chatsTab = await waitFor(() => screen.getByTestId('sidebar-tab-chats'));
    expect(chatsTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('sidebar-tab-memory').getAttribute('aria-selected')).toBe('false');
    screen.getByTestId('sidebar-tab-memory').click();
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-tab-memory').getAttribute('aria-selected')).toBe('true');
    });
    expect(screen.getByTestId('sidebar-tab-chats').getAttribute('aria-selected')).toBe('false');
  });

  it('opening the Memory tab loads the memory list (the load-when-open rule)', async () => {
    const store = storeWithMemories();
    render(<App store={store} />);
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-tab-memory')).toBeTruthy();
    });
    screen.getByTestId('sidebar-tab-memory').click();
    await waitFor(() => {
      // The fake answers list-memories with the honest empty list; the page
      // renders it. The proof the command was sent is the store state.
      expect(screen.getByTestId('memory-page')).toBeTruthy();
    });
    await waitFor(() => {
      expect(store.getState().memories).toEqual([]);
    });
  });

  it('the sidebar renders INSIDE the main row, beside the chat (not below the app)', async () => {
    const store = storeWithMemories();
    const { container } = render(<App store={store} />);
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-tab-chats')).toBeTruthy();
    });
    // The sidebar (tabs + body) is a child of `.app-main-row` — the same row
    // the terminal workspace lives in — so it renders BESIDE the chat.
    const row = container.querySelector('.app-main-row');
    expect(row).toBeTruthy();
    const sidebar = container.querySelector('.sidebar');
    expect(sidebar).toBeTruthy();
    expect(row?.contains(sidebar)).toBe(true);
    expect(sidebar?.contains(screen.getByTestId('sidebar-tab-chats'))).toBe(true);
  });

  it('switching tabs never changes the open chat (activeChatId is untouched)', async () => {
    const store = storeWithMemories();
    const { container } = render(<App store={store} />);
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-tab-memory')).toBeTruthy();
    });
    // The store's anchor stays on chat-1 across a tab switch — the tab is
    // display state only. (The chat list itself is loaded through the store;
    // nothing here sends a different chat command.)
    screen.getByTestId('sidebar-tab-memory').click();
    await waitFor(() => {
      expect(screen.getByTestId('memory-page')).toBeTruthy();
    });
    screen.getByTestId('sidebar-tab-chats').click();
    await waitFor(() => {
      expect(screen.getByTestId('sidebar-tab-chats')).toBeTruthy();
    });
    expect(store.getState().commandChatId).toBe('chat-1');
    // The rendered sidebar is still the chat list panel.
    expect(container.querySelector('.chats-panel')).toBeTruthy();
  });

  /**
   * Follow-up item 3: a chat started by SENDING the first message (no "+ New",
   * no open-chat) never passes through the handlers that move `activeChatId`.
   * The bug: the view showed the first-send chat while the panel kept
   * highlighting the initial one. The fix adopts the store's anchor once the
   * anchor IS in the loaded list (the first-send row appears lazily after the
   * first append, decision 034(b)) — this test drives the exact shape with a
   * hand-rolled connection that answers `list-chats` and `send-message` the
   * way the core does.
   */
  it('a chat started by SENDING becomes the visible chat: the panel row is highlighted, no unread badge', async () => {
    // The fake connection does not implement the chat commands, so this uses
    // a small connection that answers list-chats the way the core does: the
    // honest lazy shape — NO rows before the first message (a fresh install),
    // the first-send row only after the send (the lazy row appears through
    // chats-changed). The store's anchor is the first-send chat from the
    // start, exactly like the desktop app (main.tsx passes chatId: 'main').
    let listedChats: ChatInfo[] = [];
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        connection.sent.push(command);
        if (command.type === 'send-message') {
          // The first append writes the chat's row (lazy creation, 034(b)).
          listedChats = [chatInfo({ id: command.chatId, title: 'First send', unread: 0 })];
          return { ok: true };
        }
        if (command.type === 'list-chats') {
          return { ok: true, chats: listedChats };
        }
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'first-send' });
    store.attach();
    render(<App store={store} />);

    // The mount effect loaded the list: the honest empty list (fresh install,
    // nothing stored yet) — the first-send chat has NO row yet.
    await waitFor(() => {
      expect(
        connection.sent.some((command) => (command as { type: string }).type === 'list-chats'),
      ).toBe(true);
    });
    // The first message goes straight into the not-yet-listed chat: no New,
    // no open — the bug's shape. The send creates the row (lazy creation).
    await store.send('hello');
    // Drive the list through the store's own load — the same list the real
    // core sends through chats-changed.
    await store.loadChats();
    // The adoption: the visible chat IS the anchor — the panel highlights it
    // and shows NO unread badge for it (the user is looking at it).
    await waitFor(() => {
      const rows = document.querySelectorAll(
        '.chats-tree-node[data-chat-id="first-send"] .chat-row',
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.className).toContain('chat-row-active');
      expect(rows[0]?.querySelector('.chat-badge-unread')).toBeNull();
    });
  });
});

describe('App: the context panel (stage 4b fix pass item 4)', () => {
  afterEach(cleanup);

  it('the header button opens the context panel; clicking again closes it', async () => {
    const store = storeWithMemories();
    render(<App store={store} />);
    await waitFor(() => {
      expect(screen.getByTestId('open-context')).toBeTruthy();
    });
    // The panel is NOT there before the button.
    expect(screen.queryByTestId('context-view')).toBeNull();
    screen.getByTestId('open-context').click();
    await waitFor(() => {
      expect(screen.getByTestId('context-view')).toBeTruthy();
    });
    // The same button closes it again.
    screen.getByTestId('open-context').click();
    await waitFor(() => {
      expect(screen.queryByTestId('context-view')).toBeNull();
    });
  });

  it('the context button works while the terminal is open and REPLACES it', async () => {
    const store = storeWithMemories();
    const { container } = render(<App store={store} />);
    await waitFor(() => {
      expect(screen.getByTestId('open-terminal')).toBeTruthy();
      expect(screen.getByTestId('open-context')).toBeTruthy();
    });
    // Open the terminal FIRST.
    screen.getByTestId('open-terminal').click();
    await waitFor(() => {
      expect(container.querySelector('.terminal-view')).toBeTruthy();
    });
    // The context button WORKS while the terminal is open: the panel opens
    // and REPLACES the terminal (the panel wins the slot).
    screen.getByTestId('open-context').click();
    await waitFor(() => {
      expect(screen.getByTestId('context-view')).toBeTruthy();
    });
    // The terminal is gone — the context replaced it.
    expect(container.querySelector('.terminal-view')).toBeNull();
  });

  it('opening the terminal while the context is open closes the context (the slot is one at a time)', async () => {
    const store = storeWithMemories();
    const { container } = render(<App store={store} />);
    await waitFor(() => {
      expect(screen.getByTestId('open-terminal')).toBeTruthy();
      expect(screen.getByTestId('open-context')).toBeTruthy();
    });
    // Open the context FIRST.
    screen.getByTestId('open-context').click();
    await waitFor(() => {
      expect(screen.getByTestId('context-view')).toBeTruthy();
    });
    // Then the terminal button: the App switches the slot — the terminal
    // opens and the context closes (one at a time, the App's contract).
    screen.getByTestId('open-terminal').click();
    await waitFor(() => {
      expect(container.querySelector('.terminal-view')).toBeTruthy();
    });
    // The context closed when the terminal opened.
    expect(screen.queryByTestId('context-view')).toBeNull();
  });

  it('typing /context opens the panel (the core still answers the usage text)', async () => {
    const store = storeWithMemories();
    render(<App store={store} />);
    await waitFor(() => {
      expect(screen.getByTestId('composer')).toBeTruthy();
    });
    // The panel is NOT there before the command.
    expect(screen.queryByTestId('context-view')).toBeNull();
    // The trailing space matches the autocomplete's own shape (selecting
    // `/context` from the menu fills `/context `), so Enter submits rather
    // than completing.
    const input = screen.getByTestId('composer') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '/context ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByTestId('context-view')).toBeTruthy();
    });
  });
});
