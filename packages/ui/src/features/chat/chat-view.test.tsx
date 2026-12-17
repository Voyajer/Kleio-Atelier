// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { ChatStore } from '../../state/chat-store.js';
import { createFakeConnection } from '../../connection/fake-connection.js';
import { ChatView } from './ChatView.js';

function setup(options: Parameters<typeof createFakeConnection>[0] = {}) {
  const connection = createFakeConnection(options);
  const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
  store.attach();
  return { connection, store };
}

describe('ChatView', () => {
  afterEach(cleanup);

  it('shows the empty state before anything is sent', () => {
    const { store } = setup();
    render(
      <ChatView
        state={store.getState()}
        onSend={() => undefined}
        onStop={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );
    expect(screen.getByText(/No messages yet/)).toBeTruthy();
  });

  it('sends a message and streams the reply', async () => {
    const { store } = setup({ replyChunks: ['Hello', ' there'] });
    const onSend = vi.fn();

    const view = render(
      <ChatView
        state={store.getState()}
        onSend={onSend}
        onStop={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );
    const unsubscribe = store.subscribe((state) =>
      view.rerender(
        <ChatView
          state={state}
          onSend={onSend}
          onStop={() => undefined}
          onOpenSettings={() => undefined}
        />,
      ),
    );

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(onSend).toHaveBeenCalledWith('hi');

    // Drive the store directly: onSend is a prop, so clicking Send does not
    // itself start a turn.
    await store.send('hi');
    await waitFor(() => {
      expect(screen.getByText(/Hello there/)).toBeTruthy();
    });
    unsubscribe();
  });

  it('shows Stop while a reply is running and calls onStop', async () => {
    const { store } = setup({ replyChunks: ['a', 'b'], chunkDelayMs: 20 });
    const onStop = vi.fn();

    const view = render(
      <ChatView
        state={store.getState()}
        onSend={() => undefined}
        onStop={onStop}
        onOpenSettings={() => undefined}
      />,
    );
    const unsubscribe = store.subscribe((state) =>
      view.rerender(
        <ChatView
          state={state}
          onSend={() => undefined}
          onStop={onStop}
          onOpenSettings={() => undefined}
        />,
      ),
    );

    await store.send('go');
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledOnce();

    unsubscribe();
  });

  it('keeps reasoning collapsed until it is opened', async () => {
    const { store } = setup({ reasoningChunks: ['secret thought'], replyChunks: ['answer'] });

    const view = render(
      <ChatView
        state={store.getState()}
        onSend={() => undefined}
        onStop={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );
    const unsubscribe = store.subscribe((state) =>
      view.rerender(
        <ChatView
          state={state}
          onSend={() => undefined}
          onStop={() => undefined}
          onOpenSettings={() => undefined}
        />,
      ),
    );

    await store.send('go');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Show reasoning' })).toBeTruthy();
    });

    // Collapsed: the reasoning text is not in the document.
    expect(screen.queryByText('secret thought')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show reasoning' }));
    expect(screen.getByText('secret thought')).toBeTruthy();
    unsubscribe();
  });

  it('shows a clear error state when the server is down', async () => {
    const { store } = setup({
      failWith: { code: 'server-unreachable', message: 'Cannot reach the server' },
    });

    const view = render(
      <ChatView
        state={store.getState()}
        onSend={() => undefined}
        onStop={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );
    const unsubscribe = store.subscribe((state) =>
      view.rerender(
        <ChatView
          state={state}
          onSend={() => undefined}
          onStop={() => undefined}
          onOpenSettings={() => undefined}
        />,
      ),
    );

    await store.send('hi');
    await waitFor(() => {
      expect(screen.getByText('Server not reachable.')).toBeTruthy();
    });
    expect(screen.getByRole('alert')).toBeTruthy();
    unsubscribe();
  });

  it('opens settings from the header', () => {
    const { store } = setup();
    const onOpenSettings = vi.fn();
    render(
      <ChatView
        state={store.getState()}
        onSend={() => undefined}
        onStop={() => undefined}
        onOpenSettings={onOpenSettings}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });
});
