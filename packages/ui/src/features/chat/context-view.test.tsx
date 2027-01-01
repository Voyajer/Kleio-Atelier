// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Command, CommandResult, ConnectionConfig } from '@kleio/protocol';
import type { Connection } from '../../connection/connection.js';
import type { ChatStoreState, UiMessage } from '../../state/chat-store.js';
import { ChatStore as ChatStoreClass } from '../../state/chat-store.js';
import { ContextView, estimateMessageTokens, estimateRequestTokens } from './ContextView.js';

/**
 * Stage 4b item 5: the context panel. The view renders the next request's
 * approximate token counts against the context size, and the pin toggle sends
 * the WHOLE list (the core is the single holder of the pins).
 */

function message(overrides: Partial<UiMessage> = {}): UiMessage {
  return {
    id: 'msg-1',
    rowId: 'row-1',
    role: 'user',
    content: 'hello there',
    reasoning: '',
    streaming: false,
    ...overrides,
  };
}

function state(overrides: Partial<ChatStoreState> = {}): ChatStoreState {
  return {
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
    pendingAttachments: [],
    commandChatId: 'chat-1',
    noVisionPrompt: undefined,
    rules: [],
    chats: [],
    lastOpenChatId: undefined,
    searchResults: [],
    swipeGroups: [],
    markdownToggles: {},
    draftChatId: undefined,
    temporaryChatId: undefined,
    tempWarningShown: false,
    titleNotice: undefined,
    turnNotice: undefined,
    chatState: undefined,
    memories: [],
    memoryHits: [],
    contextPins: [],
    ...overrides,
  };
}

/** A minimal connection that records the sent commands. */
function recordingConnection(): { connection: Connection; sent: Command[] } {
  const sent: Command[] = [];
  const connection: Connection = {
    ready: true,
    send: async (command: Command): Promise<CommandResult> => {
      sent.push(command);
      if (command.type === 'set-context-pins') {
        return { ok: true, pins: command.pins };
      }
      return { ok: true };
    },
    onEvent: (): (() => void) => () => undefined,
  };
  return { connection, sent };
}

describe('ContextView (stage 4b item 5)', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows the total estimate against the manual context size', () => {
    const { connection } = recordingConnection();
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const config: ConnectionConfig = {
      provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
      model: 'fake-model',
      contextSizeOverride: 4096,
    };
    const view = state({
      messages: [message({ content: 'x'.repeat(40) })],
      config,
    });
    render(<ContextView store={store} state={view} />);
    // 40 chars / 4 = 10 tokens of text; the size is the manual override.
    expect(screen.getByTestId('context-total').textContent).toContain('About 10 of 4096 tokens');
  });

  it('says so plainly when no context size is known', () => {
    const { connection } = recordingConnection();
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({ messages: [message()] });
    render(<ContextView store={store} state={view} />);
    expect(screen.getByTestId('context-total').textContent).toContain('no context size known');
  });

  it('shows a per-message token estimate', () => {
    const { connection } = recordingConnection();
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({ messages: [message({ content: 'x'.repeat(40) })] });
    render(<ContextView store={store} state={view} />);
    expect(screen.getByTestId('context-tokens-msg-1').textContent).toBe('~10 tok');
  });

  it('an image rides the flat estimate, not the text', () => {
    const withImage = message({
      attachments: [{ name: 'photo.png', mime: 'image/png', size: 100, hash: 'a'.repeat(64) }],
    });
    // The same rule the core's budget uses: 765 per image.
    expect(estimateMessageTokens(withImage)).toBe(estimateMessageTokens(message()) + 765);
  });

  it('the pin toggle sends the WHOLE list, not a delta', async () => {
    const { connection, sent } = recordingConnection();
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({
      messages: [
        message({ id: 'msg-1', rowId: 'row-1' }),
        message({ id: 'msg-2', rowId: 'row-2' }),
      ],
      contextPins: [{ rowId: 'row-2' }],
    });
    render(<ContextView store={store} state={view} />);
    // Pin row 1: the sent list is the existing pins PLUS the new one.
    fireEvent.click(screen.getByTestId('context-pin-row-1'));
    expect(sent).toHaveLength(1);
    const command = sent[0];
    expect(command?.type).toBe('set-context-pins');
    if (command?.type !== 'set-context-pins') throw new Error('no pins command sent');
    expect(command.pins).toEqual([{ rowId: 'row-2' }, { rowId: 'row-1' }]);
  });

  it('unpinning sends the list minus that pin', async () => {
    const { connection, sent } = recordingConnection();
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({
      messages: [message({ id: 'msg-1', rowId: 'row-1' })],
      contextPins: [{ rowId: 'row-1' }],
    });
    render(<ContextView store={store} state={view} />);
    fireEvent.click(screen.getByTestId('context-pin-row-1'));
    const command = sent[0];
    expect(command?.type).toBe('set-context-pins');
    if (command?.type !== 'set-context-pins') throw new Error('no pins command sent');
    expect(command.pins).toEqual([]);
  });

  it('a message the core has not stored shows "not stored" and no toggle', () => {
    const { connection } = recordingConnection();
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({ messages: [message({ rowId: undefined })] });
    render(<ContextView store={store} state={view} />);
    expect(screen.getByText('not stored')).toBeDefined();
    expect(screen.queryByTestId('context-pin-')).toBeNull();
  });

  it('the pinned list renders the pins the core holds', () => {
    const { connection } = recordingConnection();
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({
      messages: [message({ id: 'msg-1', rowId: 'row-1' })],
      contextPins: [{ rowId: 'row-1' }, { attachmentName: 'photo.png' }],
    });
    render(<ContextView store={store} state={view} />);
    expect(screen.getAllByTestId('context-pin-entry')).toHaveLength(2);
    expect(screen.getByTestId('context-pins')).toBeDefined();
  });

  it('an empty chat says "No messages yet."', () => {
    const { connection } = recordingConnection();
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    render(<ContextView store={store} state={state()} />);
    expect(screen.getByText('No messages yet.')).toBeDefined();
  });

  it('the estimate helpers add up over the messages', () => {
    expect(estimateRequestTokens([])).toBe(0);
    expect(
      estimateRequestTokens([
        message({ content: 'x'.repeat(40) }),
        message({ id: 'm2', content: 'y'.repeat(40) }),
      ]),
    ).toBe(20);
  });
});
