// @vitest-environment jsdom
/**
 * Stage 4 follow-up item 2: the Memory button TOGGLES the side panel, the
 * same way the Terminal button toggles the terminal workspace.
 *
 * The regression this pins: the button used to only ever open the page
 * (`setMemoryOpen(true)`), so a second click did nothing — the user had to
 * find the × to close it. The page also rendered BELOW the app with no CSS;
 * it is now a side panel inside `.app-main-row` (the CSS lives in
 * `apps/desktop/src/renderer/styles.css`). This test proves the toggle
 * behaviour at the App level; the real-window check proves the panel
 * renders beside the chat and scrolls on its own.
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

describe('App: the Memory button toggles the side panel (stage 4 follow-up item 2)', () => {
  afterEach(cleanup);

  it('opens on the first click and closes on the second', async () => {
    const store = storeWithMemories();
    render(<App store={store} />);
    const memoryButton = await waitFor(() => screen.getByTestId('open-memory'));
    // Closed first: no panel.
    expect(screen.queryByTestId('memory-page')).toBeNull();
    // First click: the panel opens.
    memoryButton.click();
    await waitFor(() => {
      expect(screen.getByTestId('memory-page')).toBeTruthy();
    });
    // Second click: the panel closes (the toggle, not just the open).
    memoryButton.click();
    await waitFor(() => {
      expect(screen.queryByTestId('memory-page')).toBeNull();
    });
    // And it opens again — the toggle keeps working.
    memoryButton.click();
    await waitFor(() => {
      expect(screen.getByTestId('memory-page')).toBeTruthy();
    });
  });

  it('the panel close button also closes it', async () => {
    const store = storeWithMemories();
    render(<App store={store} />);
    const memoryButton = await waitFor(() => screen.getByTestId('open-memory'));
    memoryButton.click();
    await waitFor(() => {
      expect(screen.getByTestId('memory-page')).toBeTruthy();
    });
    screen.getByLabelText('Close memory page').click();
    await waitFor(() => {
      expect(screen.queryByTestId('memory-page')).toBeNull();
    });
  });

  it('the panel renders inside the main row, beside the chat (not below the app)', async () => {
    const store = storeWithMemories();
    const { container } = render(<App store={store} />);
    const memoryButton = await waitFor(() => screen.getByTestId('open-memory'));
    memoryButton.click();
    await waitFor(() => {
      expect(screen.getByTestId('memory-page')).toBeTruthy();
    });
    // The panel is a child of `.app-main-row` — the same row the terminal
    // workspace lives in — so it renders BESIDE the chat, never below it.
    const row = container.querySelector('.app-main-row');
    expect(row).toBeTruthy();
    expect(row?.contains(screen.getByTestId('memory-page'))).toBe(true);
  });
});
