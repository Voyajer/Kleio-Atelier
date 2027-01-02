// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Command, CommandResult, ContextBreakdownResult } from '@kleio/protocol';
import type { Connection } from '../../connection/connection.js';
import type { ChatStoreState, UiMessage } from '../../state/chat-store.js';
import { ChatStore as ChatStoreClass } from '../../state/chat-store.js';
import { ContextView } from './ContextView.js';

/**
 * Stage 4b fix pass item 4: the context panel renders the CORE's breakdown of
 * what the NEXT request will REALLY contain — the view no longer mirrors the
 * estimate rule. The pin toggle sends the WHOLE list (the core is the single
 * holder), and "remove from context" takes a message out without deleting it.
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

/** A breakdown result the fake connection answers `get-context-breakdown` with. */
function breakdownResult(
  parts: Array<Record<string, unknown>> = [],
  totalTokens = 0,
  size?: number,
): ContextBreakdownResult {
  return {
    ok: true,
    ...(size !== undefined ? { size } : {}),
    breakdown: parts as ContextBreakdownResult['breakdown'],
    totalTokens,
  };
}

/** A minimal connection that records the sent commands and answers the breakdown. */
function recordingConnection(breakdown?: ContextBreakdownResult): {
  connection: Connection;
  sent: Command[];
} {
  const sent: Command[] = [];
  const connection: Connection = {
    ready: true,
    send: async (command: Command): Promise<CommandResult> => {
      sent.push(command);
      if (command.type === 'set-context-pins') {
        return { ok: true, pins: command.pins };
      }
      if (command.type === 'get-context-breakdown' && breakdown !== undefined) {
        return breakdown;
      }
      return { ok: true };
    },
    onEvent: (): (() => void) => () => undefined,
  };
  return { connection, sent };
}

describe('ContextView (stage 4b fix pass item 4)', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows the core total against the manual context size', async () => {
    const { connection } = recordingConnection(breakdownResult([], 10, 4096));
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({ messages: [message({ content: 'x'.repeat(40) })] });
    render(<ContextView store={store} state={view} />);
    await waitFor(() => {
      expect(screen.getByTestId('context-total').textContent).toContain('About 10 of 4096 tokens');
    });
  });

  it('says so plainly when no context size is known', async () => {
    const { connection } = recordingConnection(breakdownResult([], 10));
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({ messages: [message()] });
    render(<ContextView store={store} state={view} />);
    await waitFor(() => {
      expect(screen.getByTestId('context-total').textContent).toContain('no context size known');
    });
  });

  it('shows the core token estimate per part (the panel never mirrors the rule)', async () => {
    const { connection } = recordingConnection(
      breakdownResult(
        [
          {
            kind: 'message',
            label: 'You: hello there',
            tokens: 10,
            rowId: 'row-1',
            role: 'user',
          },
        ],
        10,
      ),
    );
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({ messages: [message({ content: 'x'.repeat(40) })] });
    render(<ContextView store={store} state={view} />);
    // The token count is the CORE's (10), not the view's own estimate.
    await waitFor(() => {
      expect(screen.getByTestId('context-tokens-You: hello there').textContent).toBe('~10 tok');
    });
  });

  it('the pin toggle sends the WHOLE list, not a delta', async () => {
    const { connection, sent } = recordingConnection(
      breakdownResult(
        [
          { kind: 'message', label: 'You: first', tokens: 10, rowId: 'row-1', role: 'user' },
          { kind: 'message', label: 'You: second', tokens: 10, rowId: 'row-2', role: 'user' },
        ],
        20,
      ),
    );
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
    await waitFor(() => {
      expect(screen.getByTestId('context-pin-row-1')).toBeDefined();
    });
    fireEvent.click(screen.getByTestId('context-pin-row-1'));
    const command = sent.find((entry) => entry.type === 'set-context-pins');
    expect(command).toBeDefined();
    if (command?.type !== 'set-context-pins') throw new Error('no pins command sent');
    expect(command.pins).toEqual([{ rowId: 'row-2' }, { rowId: 'row-1' }]);
  });

  it('unpinning sends the list minus that pin', async () => {
    const { connection, sent } = recordingConnection(
      breakdownResult(
        [{ kind: 'message', label: 'You: first', tokens: 10, rowId: 'row-1', role: 'user' }],
        10,
      ),
    );
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({
      messages: [message({ id: 'msg-1', rowId: 'row-1' })],
      contextPins: [{ rowId: 'row-1' }],
    });
    render(<ContextView store={store} state={view} />);
    await waitFor(() => {
      expect(screen.getByTestId('context-pin-row-1')).toBeDefined();
    });
    fireEvent.click(screen.getByTestId('context-pin-row-1'));
    const command = sent.find((entry) => entry.type === 'set-context-pins');
    expect(command).toBeDefined();
    if (command?.type !== 'set-context-pins') throw new Error('no pins command sent');
    expect(command.pins).toEqual([]);
  });

  it('remove-from-context sends the command and the panel refreshes', async () => {
    const { connection, sent } = recordingConnection(
      breakdownResult(
        [{ kind: 'message', label: 'You: first', tokens: 10, rowId: 'row-1', role: 'user' }],
        10,
      ),
    );
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({ messages: [message({ id: 'msg-1', rowId: 'row-1' })] });
    render(<ContextView store={store} state={view} />);
    await waitFor(() => {
      expect(screen.getByTestId('context-remove-row-1')).toBeDefined();
    });
    fireEvent.click(screen.getByTestId('context-remove-row-1'));
    await waitFor(() => {
      const command = sent.find((entry) => entry.type === 'remove-from-context');
      expect(command).toBeDefined();
      if (command?.type !== 'remove-from-context') throw new Error('no removal command sent');
      expect(command.messageId).toBe('row-1');
      expect(command.undo).toBeUndefined();
    });
  });

  it('the pinned list renders the pins by TEXT, not raw ids', async () => {
    const { connection } = recordingConnection(breakdownResult([], 0));
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({
      messages: [message({ id: 'msg-1', rowId: 'row-1', content: 'the pinned text' })],
      contextPins: [{ rowId: 'row-1' }, { attachmentName: 'photo.png' }],
    });
    render(<ContextView store={store} state={view} />);
    await waitFor(() => {
      const entries = screen.getAllByTestId('context-pin-entry');
      expect(entries).toHaveLength(2);
      // The pin shows the message TEXT, not "message row-1".
      expect(entries[0]?.textContent).toContain('the pinned text');
      expect(entries[0]?.textContent).not.toContain('row-1');
      expect(entries[1]?.textContent).toContain('photo.png');
    });
  });

  it('an empty chat says "No messages yet." once the breakdown is loaded', async () => {
    const { connection } = recordingConnection(breakdownResult([], 0));
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    render(<ContextView store={store} state={state()} />);
    await waitFor(() => {
      expect(screen.getByText('No messages yet.')).toBeDefined();
    });
  });

  it('fix item 4: a removed part renders marked with a Restore button (survives a re-mount)', async () => {
    // The CORE lists a removed row (removed: true, tokens 0). The panel shows
    // it marked "removed" with a Restore button — derived from the breakdown
    // itself, so a re-mount (reopen) shows the same state.
    const { connection, sent } = recordingConnection(
      breakdownResult(
        [
          {
            kind: 'message',
            label: 'You: first',
            tokens: 0,
            rowId: 'row-1',
            role: 'user',
            removed: true,
          },
          { kind: 'message', label: 'You: second', tokens: 10, rowId: 'row-2', role: 'user' },
        ],
        10,
      ),
    );
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    const view = state({
      messages: [
        message({ id: 'msg-1', rowId: 'row-1' }),
        message({ id: 'msg-2', rowId: 'row-2' }),
      ],
    });
    const { unmount } = render(<ContextView store={store} state={view} />);
    await waitFor(() => {
      // The removed row is listed, marked, and offers Restore.
      const row = screen.getByTestId('context-row-You: first');
      expect(row.textContent).toContain('removed');
      expect(screen.getByTestId('context-restore-row-1')).toBeDefined();
      expect(screen.getByTestId('context-restore-row-1').textContent).toContain('Restore');
      // The kept row offers Remove, not Restore.
      expect(screen.getByTestId('context-remove-row-2')).toBeDefined();
      expect(screen.queryByTestId('context-restore-row-2')).toBeNull();
    });
    // Restore sends undo: true for that row.
    fireEvent.click(screen.getByTestId('context-restore-row-1'));
    await waitFor(() => {
      const command = sent.find((entry) => entry.type === 'remove-from-context');
      expect(command).toBeDefined();
      if (command?.type !== 'remove-from-context') throw new Error('no removal command sent');
      expect(command.messageId).toBe('row-1');
      expect(command.undo).toBe(true);
    });
    // Re-mount (reopen): the SAME marked state comes back from the breakdown.
    unmount();
    render(<ContextView store={store} state={view} />);
    await waitFor(() => {
      expect(screen.getByTestId('context-restore-row-1')).toBeDefined();
    });
  });

  it('the compaction note rides collapsed with the summary expandable', async () => {
    const { connection } = recordingConnection(
      breakdownResult(
        [
          {
            kind: 'summary',
            label: 'Summary of the earlier conversation',
            tokens: 12,
            role: 'system',
          },
        ],
        12,
      ),
    );
    const store = new ChatStoreClass(connection, { agentId: 'main', chatId: 'chat-1' });
    render(<ContextView store={store} state={state({ messages: [message()] })} />);
    await waitFor(() => {
      expect(screen.getByTestId('context-summary-note')).toBeDefined();
      expect(screen.getByText('summarised')).toBeDefined();
    });
  });
});
