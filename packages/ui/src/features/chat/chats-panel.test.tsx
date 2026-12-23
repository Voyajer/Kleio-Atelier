// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ChatInfo } from '@kleio/protocol';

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
    onCreate?: () => void;
    activeChatId?: string;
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
    toolCalls: [],
    transcript: [],
    terminals: [],
    activeTerminalId: undefined,
    workingFolder: undefined,
    recoveryNotice: undefined,
    rules: [],
    chats,
    lastOpenChatId: undefined,
  };
  const view = render(
    <ChatsPanel
      state={state}
      activeChatId={handlers.activeChatId ?? 'chat-1'}
      onLoad={() => undefined}
      onCreate={onCreate}
      onOpen={onOpen}
      onRename={onRename}
      onRegenerateTitle={onRegenerateTitle}
      onPin={onPin}
      onArchive={onArchive}
      onTrash={onTrash}
      onDelete={onDelete}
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
    expect(screen.getByText('Trash')).toBeDefined();
    expect(screen.getByText('Archived one')).toBeDefined();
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

  it('the context menu offers "Regenerate title" for an active chat (stage 3a item 6)', () => {
    const onRegenerateTitle = vi.fn();
    renderPanel([chatInfo({ id: 'chat-1', title: 'Alpha' })], { onRegenerateTitle });
    fireEvent.click(screen.getByLabelText('Actions for Alpha'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate title' }));
    expect(onRegenerateTitle).toHaveBeenCalledWith('chat-1');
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
    fireEvent.click(screen.getByLabelText('Actions for Doomed'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Restore' }));
    expect(onTrash).toHaveBeenCalledWith('chat-3', false);
    // Two-step delete: first click arms, second deletes.
    fireEvent.click(screen.getByLabelText('Actions for Doomed'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete forever' }));
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Actions for Doomed'));
    const armed = screen.getByRole('menuitem', { name: 'Delete forever?' });
    expect(armed).toBeDefined();
    fireEvent.click(armed);
    expect(onDelete).toHaveBeenCalledWith('chat-3');
  });

  it('the empty state is honest: "No chats yet"', () => {
    renderPanel([]);
    expect(screen.getByText('No chats yet. Create one to begin.')).toBeDefined();
  });
});
