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
import { cleanup, render, screen, waitFor } from '@testing-library/react';

import { App } from './App.js';
import { createFakeConnection } from './connection/fake-connection.js';
import { ChatStore } from './state/chat-store.js';

function storeWithMemories(): ChatStore {
  const store = new ChatStore(createFakeConnection(), { agentId: 'main', chatId: 'chat-1' });
  store.attach();
  return store;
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
});
