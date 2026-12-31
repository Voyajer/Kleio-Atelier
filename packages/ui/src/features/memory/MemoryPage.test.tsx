// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ChatInfo, Memory } from '@kleio/protocol';

import { MemoryPage } from './MemoryPage.js';

function memory(overrides: Partial<Memory> = {}): Memory {
  return {
    id: 'mem-1',
    content: 'the user prefers dark mode',
    subject: 'preference',
    scope: 'agent',
    agent_id: 'main',
    core: false,
    source_chat_id: 'chat-1',
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function chatInfo(overrides: Partial<ChatInfo> = {}): ChatInfo {
  return {
    id: 'chat-1',
    title: 'Dark mode preference',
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

function renderPage(
  memories: Memory[],
  handlers: {
    chats?: ChatInfo[];
    onSearch?: (query: string) => void;
    onEdit?: (id: string, input: { content?: string; subject?: string }) => void;
    onDelete?: (id: string) => void;
    onMarkCore?: (id: string, core: boolean) => void;
    onMakeGlobal?: (id: string) => void;
    hits?: Array<{ memory: Memory; snippet: string }>;
  } = {},
) {
  const view = render(
    <MemoryPage
      memories={memories}
      chats={handlers.chats}
      hits={handlers.hits}
      onSearch={handlers.onSearch ?? (() => undefined)}
      onEdit={handlers.onEdit ?? (() => undefined)}
      onDelete={handlers.onDelete ?? (() => undefined)}
      onMarkCore={handlers.onMarkCore ?? (() => undefined)}
      onMakeGlobal={handlers.onMakeGlobal ?? (() => undefined)}
    />,
  );
  return view;
}

describe('MemoryPage (stage 4a item 5)', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows the empty state when there are no memories', () => {
    renderPage([]);
    expect(screen.getByText('No memories yet.')).toBeTruthy();
  });

  it('lists the memories with subject, content, scope and source chat', () => {
    renderPage([memory()]);
    expect(screen.getByText('preference')).toBeTruthy();
    expect(screen.getByText('the user prefers dark mode')).toBeTruthy();
    expect(screen.getByText('agent')).toBeTruthy();
    expect(screen.getByTestId('memory-source').textContent).toContain('chat-1');
  });

  it('item 6: the source line shows the chat TITLE, not the raw id', () => {
    renderPage([memory()], { chats: [chatInfo()] });
    expect(screen.getByTestId('memory-source').textContent).toBe('From Dark mode preference');
    expect(screen.getByTestId('memory-source').textContent).not.toContain('chat-1');
  });

  it('item 6: a source chat with no title yet shows "New chat"', () => {
    renderPage([memory()], { chats: [chatInfo({ title: '' })] });
    expect(screen.getByTestId('memory-source').textContent).toBe('From New chat');
  });

  it('item 6: a source chat the list does not know falls back to the id', () => {
    renderPage([memory({ source_chat_id: 'chat-unknown' })], { chats: [chatInfo()] });
    expect(screen.getByTestId('memory-source').textContent).toBe('From chat-unknown');
  });

  it('marks a core memory with the Core badge and the Unmark button', () => {
    renderPage([memory({ core: true })]);
    expect(screen.getByText('Core')).toBeTruthy();
    expect(screen.getByText('Unmark core')).toBeTruthy();
  });

  it('search sends the typed query through onSearch', () => {
    const onSearch = vi.fn();
    renderPage([memory()], { onSearch });
    fireEvent.change(screen.getByLabelText('Search memories'), {
      target: { value: 'dark mode' },
    });
    fireEvent.click(screen.getByText('Search'));
    expect(onSearch).toHaveBeenCalledWith('dark mode');
  });

  it('a search result renders the snippet instead of the raw content', () => {
    renderPage([], { hits: [{ memory: memory(), snippet: 'the [user] prefers dark mode' }] });
    expect(screen.getByText('the [user] prefers dark mode')).toBeTruthy();
  });

  it('edit opens the inline editor and saves through onEdit', () => {
    const onEdit = vi.fn();
    renderPage([memory()], { onEdit });
    fireEvent.click(screen.getByText('Edit'));
    const content = screen.getByLabelText('Content');
    fireEvent.change(content, { target: { value: 'edited content' } });
    fireEvent.click(screen.getByText('Save'));
    expect(onEdit).toHaveBeenCalledWith('mem-1', {
      content: 'edited content',
      subject: 'preference',
    });
  });

  it('delete calls onDelete with the memory id', () => {
    const onDelete = vi.fn();
    renderPage([memory()], { onDelete });
    fireEvent.click(screen.getByText('Delete'));
    expect(onDelete).toHaveBeenCalledWith('mem-1');
  });

  it('mark core toggles the flag through onMarkCore', () => {
    const onMarkCore = vi.fn();
    renderPage([memory()], { onMarkCore });
    fireEvent.click(screen.getByText('Mark core'));
    expect(onMarkCore).toHaveBeenCalledWith('mem-1', true);
  });

  it('an agent-scoped memory offers Make global; a global one does not', () => {
    const onMakeGlobal = vi.fn();
    renderPage([memory({ scope: 'agent' })], { onMakeGlobal });
    fireEvent.click(screen.getByText('Make global'));
    expect(onMakeGlobal).toHaveBeenCalledWith('mem-1');

    cleanup();
    renderPage([memory({ scope: 'global', agent_id: undefined })], { onMakeGlobal });
    expect(screen.queryByText('Make global')).toBeNull();
  });

  // Stage 4 follow-up (sidebar tabs): the page is a TAB body now — the tab
  // strip is the header, so the page carries no header and no close button.
  it('renders no close button — the tab strip is the way back', () => {
    renderPage([memory()]);
    expect(screen.queryByLabelText('Close memory page')).toBeNull();
    expect(screen.queryByText('Memory')).toBeNull();
  });
});
