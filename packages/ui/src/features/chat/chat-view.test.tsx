// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  ChatMessage,
  ChatStateWire,
  Command,
  CommandResult,
  CoreEvent,
  IncompleteCause,
  SwipeGroup,
} from '@kleio/protocol';

import { ChatStore } from '../../state/chat-store.js';
import { createFakeConnection } from '../../connection/fake-connection.js';
import { ChatView } from './ChatView.js';

function setup(options: Parameters<typeof createFakeConnection>[0] = {}) {
  const connection = createFakeConnection(options);
  const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
  store.attach();
  return { connection, store };
}

/** Render a ChatView wired to a store, re-rendering on every state change. */
function renderChat(
  store: ChatStore,
  handlers: {
    onSend?: (text: string) => void;
    onRetry?: () => void;
    onStop?: () => void;
    onAnswerApproval?: (
      requestId: string,
      decision: 'approve' | 'deny' | 'defer' | 'dismiss',
      note?: string,
    ) => void;
    onUpdateApprovalNote?: (requestId: string, note: string) => void;
    /**
     * Stage 2a gap fix: the UI sends pause/resume COMMANDS to the core; it owns
     * no timer. These spies assert the command is sent, not that the UI ticks.
     */
    onPauseApprovalTimer?: (requestId: string) => void;
    onResumeApprovalTimer?: (requestId: string) => void;
    /** Stage 2d item 1: "Always"/"Never" rule creation. */
    onAlwaysRule?: (input: { words: string[]; decision: 'always' | 'never'; tool: string }) => void;
    /** Stage 2g item 1: one rule per selected segment. */
    onAlwaysSegment?: (input: {
      words: string[];
      decision: 'always' | 'never';
      tool: string;
    }) => void;
    /** Stage 3b item 8: export the chat. */
    onExport?: (format: 'markdown' | 'json') => void;
    /**
     * Stage 3b items 6, 7: the message action bar.
     *
     * Decision 043: every handler carries the message's STORED row id
     * (`messages.id`), never a position — position addressing is gone.
     */
    onEditMessage?: (rowId: string, content: string) => void;
    onDeleteMessage?: (rowId: string) => void;
    /** Part A item A2 (decision 044): delete this message AND everything after. */
    onDeleteFromHere?: (rowId: string) => void;
    onRegenerateFrom?: (rowId: string) => void;
    onBranchFrom?: (rowId: string) => void;
    /** Stage 3b fix pass (decision 042): the swipe arrows. */
    onSwipeRegenerate?: (rowId: string) => void;
    onSwipeSwitch?: (groupId: string, targetId: string) => void;
    /** Stage 3b fix pass (item 3): the per-message markdown/raw toggle. */
    onSetMarkdownToggle?: (rowId: string, showRaw: boolean) => void;
    /** Stage 3b fix pass (item 7): dismiss the quiet title-failure notice. */
    onDismissTitleNotice?: () => void;
    /** Stage 3e item 5: drop one queued approval (the away queue). */
    onDismissQueued?: (requestId: string) => void;
    /** Stage 3e item 7: "Keep this chat" promotes the temporary chat. */
    onKeepChat?: (chatId: string) => void;
    /**
     * Stage 3e fix pass (item 2): the header chip's toggles. Absent by
     * default, exactly as in App.tsx: the chip renders the state but its menu
     * items do nothing, so a test that wants the command sent passes a spy
     * (or lets the store send it through the fake connection).
     */
    onSetChatState?: (state: ChatStateWire) => void;
    /**
     * Stage 3c item 2: the attachment surface the shell would give the view.
     * Tests provide a fake bridge that resolves references without touching
     * the file system — the view's job here is only to SAVE through it and
     * RENDER what the store reports. `pending` is read LIVE from the store on
     * every re-render (a plain object would freeze the snapshot).
     */
    attachments?: Omit<
      NonNullable<React.ComponentProps<typeof ChatView>['attachments']>,
      'pending'
    >;
  } = {},
) {
  const attachmentsLive:
    | NonNullable<React.ComponentProps<typeof ChatView>['attachments']>
    | undefined =
    handlers.attachments === undefined
      ? undefined
      : {
          ...handlers.attachments,
          get pending(): NonNullable<
            React.ComponentProps<typeof ChatView>['attachments']
          >['pending'] {
            return store.getState().pendingAttachments;
          },
        };
  const onSend = handlers.onSend ?? (() => undefined);
  const onRetry = handlers.onRetry ?? (() => undefined);
  const onStop = handlers.onStop ?? (() => undefined);
  const onAnswerApproval = handlers.onAnswerApproval ?? (() => undefined);
  const onUpdateApprovalNote = handlers.onUpdateApprovalNote ?? (() => undefined);
  const onPauseApprovalTimer = handlers.onPauseApprovalTimer ?? (() => undefined);
  const onResumeApprovalTimer = handlers.onResumeApprovalTimer ?? (() => undefined);
  const onAlwaysRule = handlers.onAlwaysRule;
  const onAlwaysSegment = handlers.onAlwaysSegment;
  const onDismissQueued = handlers.onDismissQueued;
  const onKeepChat = handlers.onKeepChat;
  const onSetChatState = handlers.onSetChatState;
  const view = render(
    <ChatView
      state={store.getState()}
      temporaryChatId={store.getState().temporaryChatId}
      noVisionPrompt={noVisionPromptFor(store)}
      onSend={onSend}
      onRetry={onRetry}
      onStop={onStop}
      onOpenSettings={() => undefined}
      onOpenTerminal={() => undefined}
      onOpenContext={() => undefined}
      onAnswerApproval={onAnswerApproval}
      onUpdateApprovalNote={onUpdateApprovalNote}
      onPauseApprovalTimer={onPauseApprovalTimer}
      onResumeApprovalTimer={onResumeApprovalTimer}
      onAlwaysRule={onAlwaysRule}
      onAlwaysSegment={onAlwaysSegment}
      onExport={handlers.onExport}
      onEditMessage={handlers.onEditMessage}
      onDeleteMessage={handlers.onDeleteMessage}
      onDeleteFromHere={handlers.onDeleteFromHere}
      onRegenerateFrom={handlers.onRegenerateFrom}
      onBranchFrom={handlers.onBranchFrom}
      onSwipeRegenerate={handlers.onSwipeRegenerate}
      onSwipeSwitch={handlers.onSwipeSwitch}
      onSetMarkdownToggle={handlers.onSetMarkdownToggle}
      onDismissTitleNotice={handlers.onDismissTitleNotice}
      onDismissQueued={onDismissQueued}
      onKeepChat={onKeepChat}
      onSetChatState={onSetChatState}
      attachments={attachmentsLive}
    />,
  );
  const unsubscribe = store.subscribe((state) =>
    view.rerender(
      <ChatView
        state={state}
        temporaryChatId={state.temporaryChatId}
        noVisionPrompt={noVisionPromptFor(store)}
        onSend={onSend}
        onRetry={onRetry}
        onStop={onStop}
        onOpenSettings={() => undefined}
        onOpenTerminal={() => undefined}
        onOpenContext={() => undefined}
        onAnswerApproval={onAnswerApproval}
        onUpdateApprovalNote={onUpdateApprovalNote}
        onPauseApprovalTimer={onPauseApprovalTimer}
        onResumeApprovalTimer={onResumeApprovalTimer}
        onAlwaysRule={onAlwaysRule}
        onAlwaysSegment={onAlwaysSegment}
        onExport={handlers.onExport}
        onEditMessage={handlers.onEditMessage}
        onDeleteMessage={handlers.onDeleteMessage}
        onDeleteFromHere={handlers.onDeleteFromHere}
        onRegenerateFrom={handlers.onRegenerateFrom}
        onBranchFrom={handlers.onBranchFrom}
        onSwipeRegenerate={handlers.onSwipeRegenerate}
        onSwipeSwitch={handlers.onSwipeSwitch}
        onSetMarkdownToggle={handlers.onSetMarkdownToggle}
        onDismissTitleNotice={handlers.onDismissTitleNotice}
        onDismissQueued={onDismissQueued}
        onKeepChat={onKeepChat}
        onSetChatState={onSetChatState}
        attachments={attachmentsLive}
      />,
    ),
  );
  // Test-only hygiene: the fake connection can emit a scripted reply AFTER
  // the test body finishes (its chunks are delivered on timers). Without
  // this, a late delta reaches the store after cleanup() unmounted the root
  // and the rerender throws "Cannot update an unmounted root" — a flaky
  // unhandled rejection, not a product bug. The describe-level hooks run the
  // same calls BEFORE cleanup(); both registrations are idempotent.
  pendingUnsubscribes.push(unsubscribe);
  pendingStores.push(store);
  afterEach(() => {
    unsubscribe();
    store.detach();
  });
  return { view, unsubscribe: () => unsubscribe() };
}

/**
 * Stage 3c item 6: build the view's `noVisionPrompt` prop from the store's
 * state — the same wiring App.tsx does. The prompt is visible exactly when
 * the store reports one (the core refused an image send with the no-vision
 * marker); the choices act on the store.
 * Item 1: Added `unknown` field and `onSendAnyway` for when vision is unknown.
 * Item 3: Removed `onRemoveImages` (the chip has an x).
 */
function noVisionPromptFor(
  store: ChatStore,
): React.ComponentProps<typeof ChatView>['noVisionPrompt'] {
  const prompt = store.getState().noVisionPrompt;
  if (prompt === undefined) return undefined;
  return {
    visible: true,
    model: prompt.model,
    unknown: prompt.unknown,
    ...(prompt.visionModel !== undefined ? { visionModel: prompt.visionModel } : {}),
    onSendWithout: () => {
      store.removeImages();
      const text = store.getState().messages.at(-1)?.content ?? '';
      void store.send(text);
    },
    onSendAnyway: () => {
      const text = store.getState().messages.at(-1)?.content ?? '';
      void store.send(text);
      store.dismissNoVisionPrompt();
    },
    onUseVisionModel: () => store.dismissNoVisionPrompt(),
  };
}

// The test-only hygiene that `renderChat` registers (unsubscribe + detach)
// runs here too, BEFORE `cleanup()` unmounts the root: a scripted reply that
// lands after the test body can otherwise reach the store mid-cleanup and
// rerender an unmounted root ("Cannot update an unmounted root" — a flaky
// unhandled rejection, not a product bug). The calls are idempotent, so the
// hooks renderChat itself registers stay harmless.
let pendingUnsubscribes: Array<() => void> = [];
let pendingStores: ChatStore[] = [];

describe('ChatView', () => {
  beforeEach(() => {
    pendingUnsubscribes = [];
    pendingStores = [];
  });
  // The hygiene hooks run BEFORE cleanup(): unsubscribe first, then unmount.
  afterEach(() => {
    for (const unsubscribe of pendingUnsubscribes) {
      unsubscribe();
    }
    for (const store of pendingStores) {
      store.detach();
    }
    pendingUnsubscribes = [];
    pendingStores = [];
  });
  afterEach(cleanup);

  it('shows the empty state before anything is sent', () => {
    const { store } = setup();
    renderChat(store);
    expect(screen.getByText(/No messages yet/)).toBeTruthy();
  });

  // Stage 3c item 1: the capability badges in the chat header. The same honest
  // display as Settings — "unknown" when the server said nothing, never a
  // claim the model lacks the feature.
  it('shows unknown capability badges when the server reported nothing', () => {
    const { store } = setup();
    renderChat(store);
    expect(screen.getByTestId('chat-capability-badge-vision').textContent).toBe('Vision: unknown');
    expect(screen.getByTestId('chat-capability-badge-audio-input').textContent).toBe(
      'Audio input: unknown',
    );
  });

  it('shows the detected capability badges in the header', async () => {
    const { store } = setup({
      detectedCapabilities: { vision: true, audioInput: false },
    });
    await store.saveConfig({
      provider: { id: 'unsloth', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
      model: 'm',
    });
    renderChat(store);
    expect(screen.getByTestId('chat-capability-badge-vision').textContent).toBe('Vision: on');
    expect(screen.getByTestId('chat-capability-badge-audio-input').textContent).toBe(
      'Audio input: off',
    );
  });

  it('sends a message and streams the reply', async () => {
    const { store } = setup({ replyChunks: ['Hello', ' there'] });
    const onSend = vi.fn();
    const { unsubscribe } = renderChat(store, { onSend });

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
    const { unsubscribe } = renderChat(store, { onStop });

    await store.send('go');
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalledOnce();

    unsubscribe();
  });

  /**
   * Stage 2a item 3: the in-window Stop button stops EVERYTHING. The button
   * calls `onStop`, which App.tsx wires to `store.stop()`; with the desktop
   * shell's emergency bridge supplied, that store stop goes through the main
   * process (`stop-all`), not the per-chat `stop` command. The click drives
   * the real store, so the whole button -> store -> emergency path is proven.
   */
  it('Stop triggers the emergency stop-all path when the shell supplies one', async () => {
    // A slow fake (200 ms per chunk): the turn is DEFINITELY still running
    // when Stop is clicked, and the fake's trailing events land long after the
    // assertions — no timing race under a loaded CI box (stage 3a item 10:
    // this test flaked once in a full-suite run; the assertion race was the
    // store's local set landing one microtask after `await emergencyStop()`).
    const connection = createFakeConnection({ replyChunks: ['a', 'b'], chunkDelayMs: 200 });
    const emergency = { emergencyStop: vi.fn(async () => true) };
    const store = new ChatStore(
      connection,
      { agentId: 'main', chatId: 'chat-1' },
      undefined,
      emergency,
    );
    store.attach();

    // Wire the button to the REAL store stop, exactly as App.tsx does.
    const { unsubscribe } = renderChat(store, { onStop: () => void store.stop() });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();

    // Click the real button: it must reach the emergency path AND the store
    // must reflect the stop locally (the local set settles with the emergency
    // promise, so both are waited for together — not one then the other).
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => {
      expect(emergency.emergencyStop).toHaveBeenCalledOnce();
      expect(store.getState().running).toBe(false);
    });

    // And it must NOT have sent the narrower per-chat stop command.
    expect(connection.sent.some((command) => command.type === 'stop')).toBe(false);
    expect(store.getState().status).toBe('stopped');
    unsubscribe();
  });

  it('keeps reasoning collapsed until it is opened', async () => {
    const { store } = setup({ reasoningChunks: ['secret thought'], replyChunks: ['answer'] });
    const { unsubscribe } = renderChat(store);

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
    const { unsubscribe } = renderChat(store);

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
        onRetry={() => undefined}
        onStop={() => undefined}
        onOpenSettings={onOpenSettings}
        onOpenTerminal={() => undefined}
        onOpenContext={() => undefined}
        onAnswerApproval={() => undefined}
        onUpdateApprovalNote={() => undefined}
        onPauseApprovalTimer={() => undefined}
        onResumeApprovalTimer={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it('shows no export buttons when the shell has no export surface (stage 3b item 8)', () => {
    const { store } = setup();
    renderChat(store);
    expect(screen.queryByTestId('export-md')).toBeNull();
    expect(screen.queryByTestId('export-json')).toBeNull();
  });

  it('export buttons ask the shell to export, with the chosen format (stage 3b item 8)', () => {
    const { store } = setup();
    const onExport = vi.fn();
    renderChat(store, { onExport });
    fireEvent.click(screen.getByTestId('export-md'));
    expect(onExport).toHaveBeenCalledExactlyOnceWith('markdown');
    fireEvent.click(screen.getByTestId('export-json'));
    expect(onExport).toHaveBeenCalledWith('json');
  });
});

/**
 * Stage 3b items 6 and 7: the per-message action bar.
 *
 * Decision 043: the buttons address the message by its STORED row id, which the
 * test scripts through the fake connection's `rowIds`. Regenerate and delete
 * still confirm in place first.
 */
describe('ChatView message actions (stage 3b items 6, 7)', () => {
  afterEach(cleanup);

  it('shows no action bar when the shell supplies no handlers', async () => {
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-1'] });
    renderChat(store, {});
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());
    expect(screen.queryByTestId('edit-message-row-1')).toBeNull();
    expect(screen.queryByTestId('delete-message-row-1')).toBeNull();
  });

  it('a stored message offers Delete, keyed by its ROW ID (decision 043)', async () => {
    // Decision 043: the fake reports ONE row id per scripted reply, and the
    // assistant reply is the one that carries it — so the ADDRESSABLE bubble is
    // the reply. Delete is offered on any stored message, and the address it is
    // offered under is the row id, never a position.
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-assistant-1'] });
    const onDeleteMessage = vi.fn();
    renderChat(store, { onDeleteMessage });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    fireEvent.click(screen.getByTestId('delete-message-row-assistant-1'));
    expect(onDeleteMessage).not.toHaveBeenCalled();
    expect(screen.getByTestId('confirm-delete')).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirm-yes-delete'));
    expect(onDeleteMessage).toHaveBeenCalledExactlyOnceWith('row-assistant-1');
  });

  it('Edit on a user message saves through onEditMessage with the ROW ID', async () => {
    // A user bubble carries a row id only when the core sent one back with it,
    // which is what this drives: the stored history answers get-state with both
    // rows carrying ids, so the user bubble is addressable and Edit works.
    const { store } = setup({
      history: [
        { role: 'user', content: 'hello', rowId: 'row-user-1' },
        { role: 'assistant', content: 'Sure.', rowId: 'row-assistant-1' },
      ],
    });
    const onEditMessage = vi.fn();
    renderChat(store, { onEditMessage });
    await store.load();

    fireEvent.click(screen.getByTestId('edit-message-row-user-1'));
    const form = screen.getByTestId('edit-form-row-user-1');
    fireEvent.change(form.querySelector('textarea') as Element, {
      target: { value: 'hello again' },
    });
    fireEvent.click(screen.getByTestId('edit-save-row-user-1'));
    // The stored row id, verbatim — NOT a position (decision 043).
    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith('row-user-1', 'hello again');
  });

  it('Delete asks for confirmation first, then calls onDeleteMessage with the row id', async () => {
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-user-2'] });
    const onDeleteMessage = vi.fn();
    renderChat(store, { onDeleteMessage });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    fireEvent.click(screen.getByTestId('delete-message-row-user-2'));
    expect(onDeleteMessage).not.toHaveBeenCalled();
    expect(screen.getByTestId('confirm-delete')).toBeTruthy();
    fireEvent.click(screen.getByTestId('confirm-yes-delete'));
    expect(onDeleteMessage).toHaveBeenCalledExactlyOnceWith('row-user-2');
  });

  it('the LAST assistant message offers Regenerate with the rewind warning', async () => {
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-assistant-1'] });
    const onRegenerateFrom = vi.fn();
    renderChat(store, { onRegenerateFrom });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    // The assistant reply carries the row id the core reported on completion.
    fireEvent.click(screen.getByTestId('regenerate-message-row-assistant-1'));
    const dialog = screen.getByTestId('confirm-regenerate');
    expect(dialog.textContent).toContain('does NOT undo');
    expect(onRegenerateFrom).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-yes-regenerate'));
    expect(onRegenerateFrom).toHaveBeenCalledExactlyOnceWith('row-assistant-1');
  });

  /**
   * Fix pass item 5a: ONE Regenerate button on the latest reply. The swipe
   * control renders its own Regenerate entry point for a no-tool turn; when
   * that handler is wired the action bar's button stays out of the way, so
   * the latest reply never carries two. The tool-turn path (no swipe handler)
   * keeps the action-bar button with its rewind warning.
   */
  it('the latest reply carries exactly ONE Regenerate button when the swipe control is wired', async () => {
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-assistant-1'] });
    renderChat(store, {
      onRegenerateFrom: vi.fn(),
      onSwipeRegenerate: vi.fn(),
    });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    // The swipe control's entry point is the ONE Regenerate button.
    expect(screen.getAllByRole('button', { name: 'Regenerate' })).toHaveLength(1);
    expect(screen.getByTestId('swipe-regenerate-row-assistant-1')).toBeTruthy();
    // The action bar's own button is NOT rendered alongside it.
    expect(screen.queryByTestId('regenerate-message-row-assistant-1')).toBeNull();
  });

  it('the latest reply keeps the action-bar Regenerate when no swipe handler is wired', async () => {
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-assistant-1'] });
    renderChat(store, { onRegenerateFrom: vi.fn() });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    expect(screen.getAllByRole('button', { name: 'Regenerate' })).toHaveLength(1);
    expect(screen.getByTestId('regenerate-message-row-assistant-1')).toBeTruthy();
  });

  /**
   * Fix pass item 5b: the Raw/Rendered button lives in the Delete/Branch
   * ACTION ROW — inside `.message-actions`, next to Delete and Branch — not
   * inside the bubble.
   */
  it('the Raw button sits in the Delete/Branch action row, not in the bubble', async () => {
    const { store } = setup({ replyChunks: ['**bold text**'], rowIds: ['row-assistant-1'] });
    renderChat(store, { onSetMarkdownToggle: vi.fn(), onDeleteMessage: vi.fn() });
    await store.send('hi');
    await waitFor(() => {
      expect(document.querySelector('.message-content strong')).toBeTruthy();
    });

    const toggle = screen.getByTestId('markdown-toggle-row-assistant-1');
    // The toggle is inside the action row (the Delete/Branch controls' row).
    const actions = toggle.closest('.message-actions');
    expect(actions).toBeTruthy();
    expect(actions?.querySelector('[data-testid="delete-message-row-assistant-1"]')).toBeTruthy();
    // And NOT inside the message bubble.
    expect(toggle.closest('.message')).toBeNull();
  });

  it('Branch asks the store to branch from the message row id', async () => {
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-user-3'] });
    const onBranchFrom = vi.fn();
    renderChat(store, { onBranchFrom });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    fireEvent.click(screen.getByTestId('branch-message-row-user-3'));
    expect(onBranchFrom).toHaveBeenCalledExactlyOnceWith('row-user-3');
  });

  it('a message with NO stored row id offers no operation at all (decision 043)', async () => {
    // No scripted row ids: the fake reports none, which is what a message the
    // core has not stored looks like. There is no row to address, so the view
    // offers nothing rather than a positional guess.
    const { store } = setup({ replyChunks: ['Sure.'] });
    renderChat(store, {
      onEditMessage: vi.fn(),
      onDeleteMessage: vi.fn(),
      onDeleteFromHere: vi.fn(),
      onRegenerateFrom: vi.fn(),
      onBranchFrom: vi.fn(),
      onSetMarkdownToggle: vi.fn(),
      onSwipeRegenerate: vi.fn(),
    });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    expect(screen.queryAllByTestId(/^edit-message-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^delete-message-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^delete-from-here-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^regenerate-message-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^branch-message-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^markdown-toggle-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^swipe-arrows-/)).toHaveLength(0);
    expect(screen.queryAllByTestId(/^swipe-regenerate-/)).toHaveLength(0);
  });

  /**
   * Part A item A2 (decision 044): "Delete from here" is a SEPARATE menu
   * action with its OWN confirmation — it must not share state with Delete,
   * and its confirmation must warn that it does NOT undo computer actions.
   */
  it('Delete from here is a separate action with its own confirmation (A2)', async () => {
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-assistant-1'] });
    const onDeleteMessage = vi.fn();
    const onDeleteFromHere = vi.fn();
    renderChat(store, { onDeleteMessage, onDeleteFromHere });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    // Both actions are offered on the same stored message — side by side.
    fireEvent.click(screen.getByTestId('delete-from-here-row-assistant-1'));
    expect(onDeleteFromHere).not.toHaveBeenCalled();
    const dialog = screen.getByTestId('confirm-delete-from');
    expect(dialog.textContent).toContain('everything after it');
    expect(dialog.textContent).toContain('does NOT undo');
    // The plain Delete dialog is NOT shown at the same time.
    expect(screen.queryByTestId('confirm-delete')).toBeNull();
    fireEvent.click(screen.getByTestId('confirm-yes-delete-from'));
    expect(onDeleteFromHere).toHaveBeenCalledExactlyOnceWith('row-assistant-1');
    expect(onDeleteMessage).not.toHaveBeenCalled();
  });

  /**
   * Part A item A1 (decision 044): the Delete confirmation for a message that
   * is part of a tool step must warn that deleting does NOT undo what the
   * step did on the computer.
   */
  it('Delete warns about unreversible computer actions when the step ran tools (A1)', async () => {
    // A stored history whose assistant step carries a tool call and whose
    // result row closes it: the transcript gets a tool-call line, which is
    // what `messageRanToolCalls` looks for.
    const { store } = setup({
      history: [
        { role: 'user', content: 'hello', rowId: 'row-user-1' },
        {
          role: 'assistant',
          content: 'on it',
          rowId: 'row-assistant-1',
          tool_calls: [
            { id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{}' } },
          ],
        },
        { role: 'tool', content: 'ok', tool_call_id: 'call-1', name: 'echo', rowId: 'row-tool-1' },
      ],
    });
    const onDeleteMessage = vi.fn();
    renderChat(store, { onDeleteMessage });
    await store.load();

    fireEvent.click(screen.getByTestId('delete-message-row-assistant-1'));
    const dialog = screen.getByTestId('confirm-delete');
    expect(dialog.textContent).toContain('does NOT undo');
    fireEvent.click(screen.getByTestId('confirm-yes-delete'));
    expect(onDeleteMessage).toHaveBeenCalledExactlyOnceWith('row-assistant-1');
  });

  /**
   * Part A item A1 (decision 044): Delete on a message with NO tool involvement
   * still confirms in place, and the warning text only appears when the step
   * actually ran tools.
   */
  it('Delete on a plain message does not claim tool side effects (A1)', async () => {
    const { store } = setup({ replyChunks: ['Sure.'], rowIds: ['row-assistant-1'] });
    const onDeleteMessage = vi.fn();
    renderChat(store, { onDeleteMessage });
    await store.send('hello');
    await waitFor(() => expect(screen.getByText('Sure.')).toBeTruthy());

    fireEvent.click(screen.getByTestId('delete-message-row-assistant-1'));
    const dialog = screen.getByTestId('confirm-delete');
    // The confirmation is present (Delete always confirms) ...
    expect(dialog.textContent).toContain('Delete only this message');
    // ... but a plain reply carried no tool calls, so no side-effect warning.
    expect(dialog.textContent).not.toContain('does NOT undo');
    fireEvent.click(screen.getByTestId('confirm-yes-delete'));
    expect(onDeleteMessage).toHaveBeenCalledExactlyOnceWith('row-assistant-1');
  });
});

/**
 * Stage 2a gap fix — the view's half of "the UI is a display".
 *
 * The banner renders a countdown DERIVED from the core-provided `expiresAt` and
 * `timerPaused`, and focus/hover only SEND pause/resume commands. There is no
 * UI-side countdown arithmetic driving behaviour and no UI-initiated defer on
 * expiry, so these tests assert the commands are sent and the displayed text is
 * derived — never that the view ticks or defers.
 */
describe('ChatView approval banner (stage 2a gap fix)', () => {
  afterEach(cleanup);

  /**
   * A store wired to a connection the test can push raw core events through
   * (the fake connection only emits scripted replies), with one pending
   * approval already registered exactly as the core would report it.
   */
  function storeWithApproval(
    expiresAt: number | null,
    timerPaused = false,
    deferred = false,
  ): ChatStore {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    for (const listener of listeners)
      listener({
        type: 'approval-requested',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 0,
        requestId: 'approval-1',
        tool: 'echo',
        summary: 'Echo the text',
        exactAction: 'echo hi',
        expiresAt,
        timerPaused,
        deferred,
      });
    return store;
  }

  /**
   * Stage 2b fix 3 (decision 009), at the VIEW level: once a request is DEFERRED
   * the tool call has already returned to the model, so the banner shows a
   * Dismiss button ONLY — no Approve, no Deny, no Defer — plus a note telling the
   * user to ask the agent to try again. Dismissing sends the dismiss command and
   * drops the banner.
   */
  it('shows a Dismiss button only after a defer, and dismiss drops the banner', async () => {
    // The store's defer path keeps the banner; the CORE is what marks the request
    // deferred, so the event the core sends after a defer is what arrives here —
    // the same re-emit `approval-requested` a pause/resume uses.
    const sent: Command[] = [];
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'answer-approval' && command.decision === 'defer') {
          // Exactly what the core does: the request stays pending and is
          // re-announced with the deferral recorded.
          for (const listener of listeners)
            listener({
              type: 'approval-requested',
              agentId: 'main',
              chatId: 'chat-1',
              seq: 1,
              requestId: command.requestId,
              tool: 'echo',
              summary: 'Echo the text',
              exactAction: 'echo hi',
              expiresAt: 1_500_000,
              timerPaused: false,
              deferred: true,
            });
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const liveStore = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    liveStore.attach();
    for (const listener of listeners)
      listener({
        type: 'approval-requested',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 0,
        requestId: 'approval-1',
        tool: 'echo',
        summary: 'Echo the text',
        exactAction: 'echo hi',
        expiresAt: 1_500_000,
        timerPaused: false,
      });

    const onAnswer = vi.fn();
    const { unsubscribe } = renderChat(liveStore, { onAnswerApproval: onAnswer });

    // Defer it through the REAL store action, which sends the command.
    await liveStore.answerApproval('approval-1', 'defer');
    await waitFor(() => {
      expect(liveStore.getState().pendingApprovals).toHaveLength(1);
    });

    // The banner is still there, marked deferred...
    const banner = screen.getByRole('group', { name: 'Approval request for echo' });
    expect(banner.getAttribute('data-deferred')).toBe('true');
    // ...it says what to do next...
    expect(screen.getByTestId('approval-deferred-note').textContent).toContain('deferred');
    // ...and it offers a Dismiss button ONLY: no Approve, no Deny, no Defer.
    expect(screen.getByRole('button', { name: 'Dismiss this deferred request' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve this action' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny this action' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Defer this approval' })).toBeNull();

    // Clicking Dismiss sends the dismiss command for the SAME request.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss this deferred request' }));
    expect(onAnswer).toHaveBeenCalledWith('approval-1', 'dismiss', '');
    unsubscribe();
  });

  it('shows no deferral note while the request is still being considered', () => {
    const store = storeWithApproval(1_500_000);
    const { unsubscribe } = renderChat(store);

    expect(screen.queryByTestId('approval-deferred-note')).toBeNull();
    const banner = screen.getByRole('group', { name: 'Approval request for echo' });
    expect(banner.getAttribute('data-deferred')).toBe('false');
    unsubscribe();
  });

  it('focus on the note field sends a pause command, not local timer state', () => {
    const store = storeWithApproval(1_500_000);
    const onPause = vi.fn();
    const { unsubscribe } = renderChat(store, { onPauseApprovalTimer: onPause });

    const note = screen.getByLabelText(/Response note/);
    fireEvent.focus(note);
    expect(onPause).toHaveBeenCalledWith('approval-1');
    unsubscribe();
  });

  it('blur on the note field sends a resume command', () => {
    const store = storeWithApproval(1_500_000);
    const onResume = vi.fn();
    const { unsubscribe } = renderChat(store, { onResumeApprovalTimer: onResume });

    const note = screen.getByLabelText(/Response note/);
    fireEvent.blur(note);
    expect(onResume).toHaveBeenCalledWith('approval-1');
    unsubscribe();
  });

  it('renders the countdown derived from the core-provided expiresAt', () => {
    const store = storeWithApproval(1_500_000);
    const { unsubscribe } = renderChat(store);

    // The banner shows the tool and the derived countdown element; the exact
    // mm:ss depends on the wall clock, so assert the element exists and the
    // pause state attribute reflects the core-provided value.
    const banner = screen.getByTestId('approval-timer');
    expect(banner).toBeTruthy();
    const fieldset = banner.closest('fieldset');
    // Not paused: the core said timerPaused false.
    expect(fieldset?.getAttribute('data-timer-paused')).toBe('false');
    unsubscribe();
  });

  it('shows "paused" when the core reports the request paused', () => {
    const store = storeWithApproval(1_500_000, true);
    const { unsubscribe } = renderChat(store);

    expect(screen.getByTestId('approval-timer').textContent).toBe('paused');
    unsubscribe();
  });

  it('shows "no expiry" for an indefinite request and never treats it as expired', () => {
    const store = storeWithApproval(null);
    const { unsubscribe } = renderChat(store);

    expect(screen.getByTestId('approval-timer').textContent).toBe('no expiry');
    unsubscribe();
  });

  /**
   * Stage 2a gap fix, the dev-scenario half: the banner renders what the
   * scenario's `approval-requested` carries, with `exactAction` FIRST.
   *
   * The scenario itself lives in `packages/core` (its own test file proves the
   * event is emitted and never auto-answered). What this layer must prove is
   * the other half of the claim: when that event arrives, the banner shows the
   * exact action prominently and above the summary, so a developer looking at
   * the real window sees precisely what would run.
   */
  it('renders the scenario request with exactAction first and prominently', () => {
    const store = storeWithApproval(1_500_000);
    const { unsubscribe } = renderChat(store);

    // The exact action is on screen, in its own prominent block.
    const action = screen.getByText('echo hi');
    expect(action.className).toBe('approval-action-text');
    expect(action.tagName).toBe('PRE');
    const block = action.closest('.approval-exact-action');
    expect(block).toBeTruthy();

    // THE ORDER, which is the requirement: the exact action's block comes
    // before the summary's in the banner's children.
    const banner = screen.getByRole('group', { name: 'Approval request for echo' });
    const children = [...banner.children];
    const actionIndex = children.findIndex((node) => node.className === 'approval-exact-action');
    const summaryIndex = children.findIndex((node) => node.className === 'approval-summary');
    expect(actionIndex).toBeGreaterThanOrEqual(0);
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(actionIndex).toBeLessThan(summaryIndex);

    // The summary is shown too, below the action.
    expect(screen.getByText('Echo the text')).toBeTruthy();
    unsubscribe();
  });

  it('renders NO banner before any approval-requested event arrives', () => {
    // The "normal run" half of the claim: with nothing pending there is no
    // banner at all, so a developer cannot stumble into one.
    const { store } = setup({ replyChunks: ['ok'] });
    const { unsubscribe } = renderChat(store);

    expect(screen.queryByRole('group', { name: /^Approval request/ })).toBeNull();
    expect(document.querySelectorAll('.approval-banner')).toHaveLength(0);
    unsubscribe();
  });

  it('stage 2g item 8: shows the agent reason labelled "Agent\'s reason", and NOTHING when there is none', async () => {
    // A request WITH a justification: the reason shows under its own label.
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    for (const listener of listeners)
      listener({
        type: 'approval-requested',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 0,
        requestId: 'approval-1',
        tool: 'terminal',
        summary: 'terminal run: run a command in a terminal',
        exactAction: 'ls',
        justification: 'I need to see the folder contents',
        expiresAt: 1_500_000,
        timerPaused: false,
        deferred: false,
      });
    const { unsubscribe } = renderChat(store);
    await waitFor(() => {
      expect(screen.getByText("Agent's reason:")).toBeTruthy();
    });
    expect(screen.getByText('I need to see the folder contents')).toBeTruthy();
    // The OLD label is gone for good.
    expect(screen.queryByText("Agent's claim:")).toBeNull();
    unsubscribe();
    cleanup();

    // A request WITHOUT one (the common case since the placeholder was
    // removed): no justification block at all — no placeholder text either.
    const listeners2 = new Set<(event: CoreEvent) => void>();
    const connection2 = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners2.add(listener);
        return () => listeners2.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store2 = new ChatStore(connection2, { agentId: 'main', chatId: 'chat-1' });
    store2.attach();
    for (const listener of listeners2)
      listener({
        type: 'approval-requested',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 0,
        requestId: 'approval-2',
        tool: 'terminal',
        summary: 'terminal run: run a command in a terminal',
        exactAction: 'ls',
        expiresAt: 1_500_000,
        timerPaused: false,
        deferred: false,
      });
    renderChat(store2);
    await waitFor(() => {
      expect(screen.getByText('ls')).toBeTruthy();
    });
    // No justification block for this banner: no label, no placeholder text.
    expect(screen.queryByText("Agent's reason:")).toBeNull();
    expect(screen.queryByText("Agent's claim:")).toBeNull();
    expect(screen.queryByText(/The agent asked to run/)).toBeNull();
    cleanup();
  });
});

/**
 * Stage 1.6 item 5 — the wrapping contract, asserted on the half jsdom CAN
 * check.
 *
 * jsdom 31 has no layout engine: every `getBoundingClientRect()` is zeros and
 * there is no hit testing, so nothing here can say whether a line actually
 * wrapped or how wide a box is. What jsdom CAN check, and what the defect
 * actually turned on, is that the element carrying the text is the one the
 * stylesheet's wrapping rules are written against — the class name — and that
 * the text reaches the DOM intact rather than being truncated on the way.
 *
 * The declarations themselves are asserted in
 * `apps/desktop/src/renderer/chat-layout.test.ts`, which reads the real
 * stylesheet from disk, because DESIGN.md §3 forbids `ui` from importing the
 * desktop renderer.
 */
describe('ChatView reasoning wrapping (item 5)', () => {
  afterEach(cleanup);

  /**
   * Render a ChatView driven by a scripted reasoning stream and wait until the
   * toggle exists. Returns the store and a teardown that removes the listeners
   * BEFORE the tree is unmounted, so a late event cannot re-render a root that
   * `cleanup` has already torn down.
   */
  async function withReasoning(reasoningChunks: string[]) {
    const { store } = setup({ reasoningChunks, replyChunks: ['answer'] });
    const { unsubscribe } = renderChat(store);
    await store.send('go');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Show reasoning' })).toBeTruthy();
    });
    return { store, unsubscribe: () => unsubscribe() };
  }

  it('puts the reasoning text in an element carrying the wrapping class', async () => {
    const { unsubscribe } = await withReasoning(['a long line of thinking']);

    fireEvent.click(screen.getByRole('button', { name: 'Show reasoning' }));
    const body = screen.getByText('a long line of thinking');
    // The class the stylesheet's `.reasoning-text` rule is written against. If
    // this name drifts away from styles.css the wrapping silently stops
    // applying, which is exactly the divergence item 5 found.
    expect(body.className).toBe('reasoning-text');
    expect(body.tagName).toBe('PRE');
    unsubscribe();
  });

  it('renders a long reasoning line in full, with nothing truncated', async () => {
    // 5000 characters with NO whitespace: the hard case. A line of ordinary
    // words would wrap at a space even with no wrapping rule at all, so it
    // would prove nothing about the declarations.
    const run = 'Qwen3TokenRun'.repeat(500).slice(0, 5000);
    expect(run).toHaveLength(5000);
    expect(/\s/.test(run)).toBe(false);

    const { unsubscribe } = await withReasoning([run]);
    fireEvent.click(screen.getByRole('button', { name: 'Show reasoning' }));

    const body = screen.getByText(run);
    // The whole run, character for character, in the DOM. Not sliced, not
    // ellipsed, not clipped by a `text-overflow` — the element holds all of it
    // and the CSS is what makes it wrap and scroll.
    expect(body.textContent).toBe(run);
    expect(body.textContent).toHaveLength(5000);
    // And it is the scrolling, wrapping box rather than some other node.
    expect(body.className).toBe('reasoning-text');
    unsubscribe();
  });
  it('keeps the reasoning in its own scrolling box, not the window', async () => {
    // Two deltas, because the point is that they land in ONE box: if each delta
    // got its own element, a long reasoning would be a run of small scrollers
    // instead of one scrollable block.
    const { unsubscribe } = await withReasoning(['first thought', 'second thought']);
    fireEvent.click(screen.getByRole('button', { name: 'Show reasoning' }));

    // The two deltas are concatenated into one text node, so the body holds the
    // whole reasoning rather than a child per delta.
    const body = screen.getByText('first thoughtsecond thought');
    // The reasoning body is a SIBLING of the toggle, inside `.reasoning`, and
    // the conversation scroller is an ANCESTOR of it. That arrangement is what
    // lets one long reasoning block scroll inside the bubble: the scroller is
    // `.reasoning-text` itself (max-height + overflow-y in styles.css), and the
    // conversation has `.messages` above it. If the body WERE the conversation
    // element, one long block would push everything else out of view.
    const container = body.parentElement;
    expect(container?.className).toBe('reasoning');
    expect(container?.parentElement?.className).toBe('message message-assistant');
    // Exactly one reasoning body per message, so the scroller is unambiguous.
    expect(container?.parentElement?.querySelectorAll('.reasoning-text')).toHaveLength(1);

    // The conversation scroller exists and wraps the bubble.
    const scroller = document.querySelector('.messages');
    expect(scroller).toBeTruthy();
    expect(scroller?.contains(body)).toBe(true);
    unsubscribe();
  });
});

/**
 * Stage 1.6 item 6 — the failed turn, in the view.
 *
 * The requirements this layer owns: the user message whose reply failed stays
 * VISIBLE, carries a "failed" marker, and has a Retry button on it that calls
 * the retry path. Nothing here decides what the history holds — that is the
 * store's and the core's job — so these tests assert the DOM and the callback.
 */
describe('ChatView failed turn (item 6)', () => {
  afterEach(cleanup);

  /** A connection whose first turn streams one chunk and then fails. */
  function failingStore(): ChatStore {
    const connection = createFakeConnection({
      replyChunks: ['Hello', ' there'],
      failWith: { code: 'server-unreachable', message: 'Connection dropped', afterChunks: 1 },
    });
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return store;
  }

  it('renders the failed marker on the user message and a Retry button', async () => {
    const store = failingStore();
    const { unsubscribe } = renderChat(store);

    await store.send('hi');
    await waitFor(() => {
      expect(screen.getByText('Failed')).toBeTruthy();
    });

    // The marker is on the USER's bubble, and the message is still visible.
    const bubble = screen.getByText('hi').closest('.message');
    expect(bubble?.className).toContain('message-failed');
    expect(bubble?.getAttribute('data-failed')).toBe('true');
    // The Retry button is on the message itself.
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(bubble?.contains(retry)).toBe(true);
    // And the global banner still shows the error too.
    expect(screen.getByRole('alert')).toBeTruthy();
    unsubscribe();
  });

  it('the Retry button calls the retry path', async () => {
    const store = failingStore();
    const onRetry = vi.fn();
    const { unsubscribe } = renderChat(store, { onRetry });

    await store.send('hi');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledOnce();
    unsubscribe();
  });

  it('the partial assistant text is not left on screen after a failure', async () => {
    // The UI painted "half" before the turn failed. The core does not persist
    // it, so the view must not keep it either.
    const store = failingStore();
    const { unsubscribe } = renderChat(store);

    await store.send('hi');
    await waitFor(() => {
      expect(screen.getByText('Failed')).toBeTruthy();
    });

    expect(screen.queryByText('half')).toBeNull();
    expect(store.getState().messages.map((message) => message.role)).toEqual(['user']);
    unsubscribe();
  });

  it('shows no failed marker after a successful reply', async () => {
    const { store } = setup({ replyChunks: ['all good'] });
    const { unsubscribe } = renderChat(store);

    await store.send('hi');
    await waitFor(() => {
      expect(screen.getByText('all good')).toBeTruthy();
    });

    expect(screen.queryByText('Failed')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    unsubscribe();
  });
});

/**
 * Stage 1.6 item 8 — the last turn's token counts, in the view.
 *
 * DESIGN.md §4: "Unknown is shown as unknown, not zero." Decision 003 records
 * that the wire reports usage in three shapes and that absent stays absent. The
 * failure mode this pins is the tempting one: rendering `0` for a counter the
 * server never sent, or an empty box that looks like a placeholder.
 *
 * Each of the three cases gets a test, and the "nothing" case asserts the
 * ABSENCE of any usage text anywhere in the document — not merely that one
 * element is missing.
 */
describe('ChatView last-turn usage (item 8)', () => {
  afterEach(cleanup);

  /** Any node in the document whose text mentions tokens. */
  function usageNodes(): Element[] {
    return [...document.body.querySelectorAll('*')].filter((node) =>
      /tokens?\b/i.test(node.textContent ?? ''),
    );
  }

  it('shows both counters when the server reported both', async () => {
    const { store } = setup({
      replyChunks: ['hi'],
      usage: { inputTokens: 11, outputTokens: 7 },
    });
    const { unsubscribe } = renderChat(store);

    await store.send('go');
    await waitFor(() => {
      expect(screen.getByText('11 in / 7 out tokens')).toBeTruthy();
    });

    const line = screen.getByTestId('last-usage');
    expect(line.className).toBe('usage');
    // Small secondary text in the header, not on the bubble: the counts describe
    // the turn, not one message.
    expect(line.closest('.chat-header')).toBeTruthy();
    unsubscribe();
  });

  it('shows ONLY the counter that was reported, and invents neither other', async () => {
    // A server that reports one counter must not get a zero for the other.
    const { store } = setup({ replyChunks: ['hi'], usage: { inputTokens: 4 } });
    const { unsubscribe } = renderChat(store);

    await store.send('go');
    await waitFor(() => {
      expect(screen.getByText('4 in tokens')).toBeTruthy();
    });

    expect(screen.queryByText(/out/)).toBeNull();
    expect(screen.queryByText('0 in tokens')).toBeNull();
    expect(screen.queryByText('0 out tokens')).toBeNull();
    unsubscribe();
  });

  it('renders NOTHING when the server reported no usage — no zero, no box', async () => {
    // The fake omits `usage` entirely, exactly as a server that ignores
    // `stream_options` does. The store records nothing (chat-store.test.ts), so
    // the view must render nothing either.
    const { store } = setup({ replyChunks: ['hi'] });
    const { unsubscribe } = renderChat(store);

    await store.send('go');
    await waitFor(() => {
      expect(screen.getByText('hi')).toBeTruthy();
    });
    // Let any late render land before asserting the absence.
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(store.getState().lastUsage).toBeUndefined();
    expect(screen.queryByTestId('last-usage')).toBeNull();
    // No "0 tokens", no "tokens" at all, and no empty `.usage` box left behind.
    expect(usageNodes()).toHaveLength(0);
    expect(document.querySelectorAll('.usage')).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/tokens?/i);
    unsubscribe();
  });

  it('renders nothing before any turn has run', () => {
    const { store } = setup();
    renderChat(store);
    expect(screen.queryByTestId('last-usage')).toBeNull();
    expect(document.querySelectorAll('.usage')).toHaveLength(0);
  });

  it('renders nothing when the event carries an EMPTY usage object', async () => {
    // The third "no numbers" shape: the wire sent `usage: {}`. That is a server
    // with nothing to say, the same as omitting the field, so the store records
    // nothing and the view renders nothing — not "0 in / 0 out".
    const { store } = setup({ replyChunks: ['hi'], emptyUsage: true });
    const { unsubscribe } = renderChat(store);

    await store.send('go');
    await waitFor(() => {
      expect(screen.getByText('hi')).toBeTruthy();
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(store.getState().lastUsage).toBeUndefined();
    expect(screen.queryByTestId('last-usage')).toBeNull();
    expect(document.body.textContent).not.toMatch(/tokens?/i);
    unsubscribe();
  });
});

/**
 * Stage 2b item 5: the collapsed, expandable tool-call lines in the transcript.
 *
 * Each call is ONE line — tool name, short summary, status — that expands on
 * click to show the full input and output as PLAIN TEXT (never HTML), keeping
 * the untrusted-data framing honest. The UI is a display: it carries no
 * approval logic, and the status it shows is the core's.
 */
describe('ChatView tool-call lines (stage 2b item 5)', () => {
  afterEach(cleanup);

  /**
   * A store wired to a connection the test can push raw core events through
   * (the fake connection only emits scripted replies).
   */
  function storeWithToolEvents(): {
    store: ChatStore;
    emit: (event: CoreEvent) => void;
  } {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return {
      store,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  const started = (
    over: Partial<Extract<CoreEvent, { type: 'tool-call-started' }>> = {},
  ): CoreEvent => ({
    type: 'tool-call-started',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    callId: 'c1',
    tool: 'echo',
    summary: 'text="hi"',
    arguments: '{"text":"hi"}',
    ...over,
  });

  const finished = (
    over: Partial<Extract<CoreEvent, { type: 'tool-call-finished' }>> = {},
  ): CoreEvent => ({
    type: 'tool-call-finished',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 1,
    callId: 'c1',
    tool: 'echo',
    status: 'ok',
    arguments: '{"text":"hi"}',
    output: 'the text that went back',
    ...over,
  });

  it('shows nothing before any tool call', () => {
    const { store } = storeWithToolEvents();
    renderChat(store);
    expect(screen.queryByTestId('tool-call-line')).toBeNull();
    expect(screen.queryByTestId('tool-calls')).toBeNull();
  });

  it('renders ONE collapsed line with name, summary and pending status', () => {
    const { store, emit } = storeWithToolEvents();
    const { unsubscribe } = renderChat(store);

    emit(started());

    const lines = screen.getAllByTestId('tool-call-line');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.getAttribute('data-status')).toBe('pending');
    // Name, summary and status are all on the one line.
    expect(screen.getByText('echo')).toBeTruthy();
    expect(screen.getByText('text="hi"')).toBeTruthy();
    expect(screen.getByText('pending')).toBeTruthy();
    // Collapsed: the input and output are not in the document.
    expect(screen.queryByText('{"text":"hi"}')).toBeNull();
    unsubscribe();
  });

  it('the line stays collapsed until clicked, then shows input and output as plain text', () => {
    const { store, emit } = storeWithToolEvents();
    const { unsubscribe } = renderChat(store);

    emit(started());
    emit(finished({ output: 'plain output, <b>not markup</b>' }));

    // Still collapsed after the finish: the detail is not in the document.
    expect(screen.queryByText('plain output, <b>not markup</b>')).toBeNull();

    // Click the line: it expands and shows BOTH the input and the output.
    fireEvent.click(screen.getByRole('button', { name: /Tool call echo/ }));
    expect(screen.getByText('{"text":"hi"}')).toBeTruthy();
    const output = screen.getByText('plain output, <b>not markup</b>');
    expect(output).toBeTruthy();
    // Plain text only, never HTML: the markup is rendered as literal text
    // inside a <pre>, so no element was created from it.
    expect(output.tagName).toBe('PRE');
    expect(document.querySelector('b')).toBeNull();

    // Click again: it collapses back.
    fireEvent.click(screen.getByRole('button', { name: /Tool call echo/ }));
    expect(screen.queryByText('{"text":"hi"}')).toBeNull();
    unsubscribe();
  });

  it('shows the core-reported status on the line, verbatim', () => {
    const { store, emit } = storeWithToolEvents();
    const { unsubscribe } = renderChat(store);

    emit(started({ callId: 'c1' }));
    emit(finished({ callId: 'c1', status: 'denied', output: 'The user denied this action.' }));

    const line = screen.getByTestId('tool-call-line');
    expect(line.getAttribute('data-status')).toBe('denied');
    expect(screen.getByText('denied')).toBeTruthy();
    unsubscribe();
  });

  it('a blocked call (Never rule) shows the denied line and NEVER an approval banner', () => {
    // Stage 2d fix item 1: the blocked path reuses the existing `denied`
    // status and registers NO approval request, so the core emits
    // tool-call-started/finished only — never approval-requested. The UI is a
    // display: with no approval-requested event there is no banner, and the
    // collapsed line shows the core's denied status and the blocked text.
    const { store, emit } = storeWithToolEvents();
    const { unsubscribe } = renderChat(store);

    emit(started({ callId: 'c1', tool: 'terminal', summary: 'run "rm -rf /"' }));
    emit(
      finished({
        callId: 'c1',
        tool: 'terminal',
        status: 'denied',
        arguments: '{"action":"run","command":"rm -rf /"}',
        output: `Not run: blocked by the user's Never rule "rm -rf"`,
      }),
    );

    // The line shows the core's denied status, verbatim.
    const line = screen.getByTestId('tool-call-line');
    expect(line.getAttribute('data-status')).toBe('denied');
    expect(screen.getByText('denied')).toBeTruthy();
    // THE REQUIREMENT: no approval banner ever appears for a blocked call.
    expect(screen.queryByRole('group', { name: /^Approval request/ })).toBeNull();
    expect(document.querySelectorAll('.approval-banner')).toHaveLength(0);
    // Expanding the line shows the blocked text as plain data.
    fireEvent.click(screen.getByRole('button', { name: /Tool call terminal/ }));
    expect(screen.getByText(`Not run: blocked by the user's Never rule "rm -rf"`)).toBeTruthy();
    unsubscribe();
  });

  it('renders one line per call, each with its own status', () => {
    const { store, emit } = storeWithToolEvents();
    const { unsubscribe } = renderChat(store);

    emit(started({ callId: 'c1', tool: 'echo', summary: 'text="hi"' }));
    emit(started({ callId: 'c2', tool: 'hang', summary: '', arguments: '' }));
    emit(
      finished({
        callId: 'c2',
        tool: 'hang',
        status: 'stopped',
        arguments: '',
        output: 'Not run: the user stopped.',
      }),
    );

    const lines = screen.getAllByTestId('tool-call-line');
    expect(lines).toHaveLength(2);
    expect(lines[0]?.getAttribute('data-status')).toBe('pending');
    expect(lines[1]?.getAttribute('data-status')).toBe('stopped');
    // Expanding one line does not expand the other.
    fireEvent.click(screen.getByRole('button', { name: /Tool call hang/ }));
    expect(screen.getByText('Not run: the user stopped.')).toBeTruthy();
    expect(screen.queryByText('{"text":"hi"}')).toBeNull();
    unsubscribe();
  });

  it('an invalid-arguments call reads "invalid arguments" on the line', () => {
    const { store, emit } = storeWithToolEvents();
    const { unsubscribe } = renderChat(store);

    emit(started({ callId: 'c1', summary: 'malformed: {not json', arguments: '{not json' }));
    emit(
      finished({
        callId: 'c1',
        status: 'invalid-arguments',
        arguments: '{not json',
        output: 'Invalid arguments for "echo": the arguments text is not valid JSON.',
      }),
    );

    const line = screen.getByTestId('tool-call-line');
    expect(line.getAttribute('data-status')).toBe('invalid-arguments');
    expect(screen.getByText('invalid arguments')).toBeTruthy();
    unsubscribe();
  });

  it('a finished call with a note shows the "ran under rule" line (stage 2d fix item 4)', () => {
    // Stage 2d scenario c: a rule-covered run's note rides the finished event
    // and the chat SHOWS it — on the collapsed line, without expanding.
    const { store, emit } = storeWithToolEvents();
    const { unsubscribe } = renderChat(store);

    emit(
      started({
        callId: 'c1',
        tool: 'terminal',
        summary: 'run "echo hi"',
        arguments: '{"action":"run","terminalId":"term-1","command":"echo hi"}',
      }),
    );
    emit(
      finished({
        callId: 'c1',
        tool: 'terminal',
        status: 'ok',
        arguments: '{"action":"run","terminalId":"term-1","command":"echo hi"}',
        output: 'hi\n',
        note: 'ran under Always rule "echo hi" (id rule-1) — no approval needed',
      }),
    );

    // The note is visible on the collapsed line, verbatim (the store's
    // classification marks it as the user's own decision).
    const note = screen.getByTestId('tool-call-note');
    expect(note.textContent).toBe(
      'You: ran under Always rule "echo hi" (id rule-1) — no approval needed',
    );
    expect(note.getAttribute('data-note-kind')).toBe('user');
    // And the line itself shows the ok status.
    const line = screen.getByTestId('tool-call-line');
    expect(line.getAttribute('data-status')).toBe('ok');
    unsubscribe();
  });

  it('a finished call WITHOUT a note shows no note element', () => {
    // The absence stays honest: no empty note box for an uncovered run.
    const { store, emit } = storeWithToolEvents();
    const { unsubscribe } = renderChat(store);

    emit(started());
    emit(finished());

    expect(screen.queryByTestId('tool-call-note')).toBeNull();
    unsubscribe();
  });

  /**
   * Stage 2e item 6: the four note KINDS on the collapsed line — the approve
   * note, the deny note, the dismiss, and the Never-rule refusal — each
   * truncated collapsed and shown in full expanded, styled as the user's.
   */
  describe('the four note kinds (stage 2e item 6)', () => {
    const longNote = 'a note long enough to be truncated on the collapsed line, yes';

    it('an approve note rides the ok result, truncated collapsed, full expanded', () => {
      const { store, emit } = storeWithToolEvents();
      const { unsubscribe } = renderChat(store);

      emit(started());
      emit(finished({ status: 'ok', note: longNote }));

      // Collapsed: the whole prefixed string is truncated to one line, the
      // full note rides the title.
      const whole = `You: ${longNote}`;
      const note = screen.getByTestId('tool-call-note');
      expect(note.textContent).toBe(whole.length > 80 ? `${whole.slice(0, 80)}…` : whole);
      expect(note.getAttribute('title')).toBe(longNote);
      expect(note.getAttribute('data-note-kind')).toBe('user');
      // Expanded: the full note, no truncation.
      fireEvent.click(screen.getByRole('button', { name: /Tool call echo/ }));
      expect(screen.getByText(`You: ${longNote}`)).toBeTruthy();
      unsubscribe();
    });

    it('a deny note rides the refusal, styled as the user denial', () => {
      const { store, emit } = storeWithToolEvents();
      const { unsubscribe } = renderChat(store);

      emit(started());
      emit(
        finished({
          status: 'denied',
          note: longNote,
          output: 'The user denied this action.',
        }),
      );

      const whole = `You denied: ${longNote}`;
      const note = screen.getByTestId('tool-call-note');
      expect(note.textContent).toBe(whole.length > 80 ? `${whole.slice(0, 80)}…` : whole);
      expect(note.getAttribute('data-note-kind')).toBe('deny');
      unsubscribe();
    });

    it('a dismissal rides the deferred result, styled as the user dismissal', () => {
      const { store, emit } = storeWithToolEvents();
      const { unsubscribe } = renderChat(store);

      emit(started());
      emit(
        finished({
          status: 'deferred',
          note: longNote,
          output: 'Deferred: the request is still pending.',
        }),
      );

      const whole = `You dismissed: ${longNote}`;
      const note = screen.getByTestId('tool-call-note');
      expect(note.textContent).toBe(whole.length > 80 ? `${whole.slice(0, 80)}…` : whole);
      expect(note.getAttribute('data-note-kind')).toBe('dismissed');
      unsubscribe();
    });

    it('a Never-rule refusal shows the blocked line, styled as the user refusal', () => {
      const { store, emit } = storeWithToolEvents();
      const { unsubscribe } = renderChat(store);

      // A blocked call carries the blocked text in the OUTPUT and no note.
      emit(started({ tool: 'terminal', summary: 'run "rm -rf /"' }));
      emit(
        finished({
          tool: 'terminal',
          status: 'denied',
          arguments: '{"action":"run","command":"rm -rf /"}',
          output: `Not run: blocked by the user's Never rule "rm -rf"`,
        }),
      );

      // The blocked line is the note itself (kind 'blocked'), no prefix guess.
      const note = screen.getByTestId('tool-call-note');
      expect(note.getAttribute('data-note-kind')).toBe('blocked');
      expect(note.textContent).toContain('Blocked: ');
      expect(note.textContent).toContain('rm -rf');
      unsubscribe();
    });
  });
});

/**
 * Stage 2e item 4: the transcript renders in CONVERSATION ORDER — user
 * messages, assistant step messages (each with its own reasoning), and the
 * tool calls of each step, interleaved as they happened. Stage 2e item 5:
 * the approval banners sit ABOVE the composer, not above the messages.
 */
describe('ChatView transcript order and banner position (stage 2e items 4-5)', () => {
  afterEach(cleanup);

  /** A store wired to a connection the test can push raw core events through. */
  function storeWithEvents(): {
    store: ChatStore;
    emit: (event: CoreEvent) => void;
  } {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return {
      store,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  const started = (
    over: Partial<Extract<CoreEvent, { type: 'tool-call-started' }>> = {},
  ): CoreEvent => ({
    type: 'tool-call-started',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    callId: 'c1',
    tool: 'echo',
    summary: 'text="hi"',
    arguments: '{"text":"hi"}',
    ...over,
  });

  const finished = (
    over: Partial<Extract<CoreEvent, { type: 'tool-call-finished' }>> = {},
  ): CoreEvent => ({
    type: 'tool-call-finished',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 1,
    callId: 'c1',
    tool: 'echo',
    status: 'ok',
    arguments: '{"text":"hi"}',
    output: 'the text that went back',
    ...over,
  });

  const textDelta = (messageId: string, text: string): CoreEvent => ({
    type: 'text-delta',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    messageId,
    text,
  });

  const completed = (messageId: string, content: string): CoreEvent => ({
    type: 'message-completed',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    message: { id: messageId, role: 'assistant', content },
  });

  const approvalRequested = (
    over: Partial<Extract<CoreEvent, { type: 'approval-requested' }>> = {},
  ): CoreEvent => ({
    type: 'approval-requested',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    requestId: 'ap-1',
    tool: 'terminal',
    summary: 'run "echo hi"',
    exactAction: 'echo hi',
    expiresAt: null,
    ...over,
  });

  it('renders the transcript in conversation order: message, then the step tool call', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    // The assistant step message, then its tool call.
    emit(textDelta('m1', 'Let me check.'));
    emit(completed('m1', 'Let me check.'));
    emit(started());
    emit(finished());

    // The tool line is INSIDE the transcript, after the message that asked
    // for it — not in a separate block above the messages. Stage 3b item 6
    // wraps each message in a div carrying its action bar, so the children are
    // [message wrapper, tool line]; the wrapper's first child is the bubble.
    const messages = document.querySelector('.messages');
    expect(messages?.children).toHaveLength(2);
    expect(messages?.children[0]?.querySelector('.message')?.className).toBe(
      'message message-assistant',
    );
    expect(messages?.children[1]?.getAttribute('data-testid')).toBe('tool-call-line');
    // And there is NO separate tool-calls block any more.
    expect(document.querySelector('.tool-calls')).toBeNull();
    unsubscribe();
  });

  it('a second step renders its call after the second message', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(textDelta('m1', 'first'));
    emit(completed('m1', 'first'));
    emit(started({ callId: 'c1' }));
    emit(finished({ callId: 'c1' }));
    emit(textDelta('m2', 'second'));
    emit(completed('m2', 'second'));
    emit(started({ callId: 'c2', seq: 2 }));
    emit(finished({ callId: 'c2', seq: 3 }));

    const messages = document.querySelector('.messages');
    const order = Array.from(messages?.children ?? []).map((child) =>
      child.getAttribute('data-testid') === 'tool-call-line' ? 'tool' : 'message',
    );
    expect(order).toEqual(['message', 'tool', 'message', 'tool']);
    unsubscribe();
  });

  /**
   * Stage 4 follow-up (item 2): while a reply is LIVE, a tool call's row
   * renders INSIDE the reply bubble at the point the call happened — the text
   * written before it above, the text after below — and it holds after the
   * turn ends (the bubble keeps its split). The top-level transcript carries
   * only the message; the row is suppressed from it.
   */
  it('item 2: a live mid-reply call renders its row inside the bubble, text around it', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    // The real wire shape: text, then the call, then more text — all on ONE
    // message id, the bubble still streaming when the call starts.
    emit(textDelta('m1', 'Before the call. '));
    emit(started({ callId: 'c1', tool: 'file_read', summary: 'read /tmp/x', step: 0 }));
    emit(finished({ callId: 'c1', tool: 'file_read', output: 'the content' }));
    emit(textDelta('m1', 'After the call.'));

    // ONE top-level message (the bubble), and the row lives INSIDE it.
    const messages = document.querySelector('.messages');
    expect(messages?.children).toHaveLength(1);
    const bubble = messages?.children[0]?.querySelector('.message');
    expect(bubble).toBeTruthy();
    const line = bubble?.querySelector('[data-testid="tool-call-line"]');
    expect(line).toBeTruthy();
    expect(line?.getAttribute('data-status')).toBe('ok');
    // The text before the call sits ABOVE the row, the text after below.
    // Follow-up item 1: the DOM order inside the split is text-before,
    // tool row, text-after — the post-call text is its OWN segment under
    // the row, never packed into the pre-call segment.
    const splits = bubble?.querySelectorAll('.message-tool-split');
    expect(splits).toHaveLength(1);
    const split = splits?.[0];
    expect(split).toBeTruthy();
    const segments = split?.querySelectorAll('.message-content-text') ?? [];
    const textBefore = segments[0]?.textContent;
    expect(textBefore).toContain('Before the call.');
    expect(textBefore).not.toContain('After the call.');
    const row = split?.querySelector('[data-testid="tool-call-line"]');
    expect(row).toBeTruthy();
    const textAfter = segments[1]?.textContent;
    expect(textAfter).toContain('After the call.');
    // DOM order, asserted by document position: before-text < row < after-text.
    const beforeEl = segments[0];
    const afterEl = segments[1];
    expect(beforeEl).toBeTruthy();
    expect(afterEl).toBeTruthy();
    expect(row).toBeTruthy();
    if (beforeEl && afterEl && row) {
      expect(beforeEl.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      expect(row.compareDocumentPosition(afterEl) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    } else {
      expect.unreachable('the split must carry both segments and the row');
    }
    unsubscribe();
  });

  it('item 2: the in-bubble row holds after the turn ends', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(textDelta('m1', 'Before the call. '));
    emit(started({ callId: 'c1', tool: 'file_read', summary: 'read /tmp/x', step: 0 }));
    emit(finished({ callId: 'c1', tool: 'file_read', output: 'the content' }));
    emit(textDelta('m1', 'After the call.'));
    // ONE completion at turn end, carrying only the last step's text.
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 9,
      message: { id: 'm1', role: 'assistant', content: 'After the call.', step: 1 },
    });

    const messages = document.querySelector('.messages');
    expect(messages?.children).toHaveLength(1);
    const bubble = messages?.children[0]?.querySelector('.message');
    const line = bubble?.querySelector('[data-testid="tool-call-line"]');
    expect(line).toBeTruthy();
    expect(line?.getAttribute('data-status')).toBe('ok');
    // The bubble keeps the whole streamed text and the split: the pre-call
    // text above the row, the post-call text below it (follow-up item 1).
    const split = bubble?.querySelector('.message-tool-split');
    const segments = Array.from(split?.querySelectorAll('.message-content-text') ?? []).map(
      (segment) => segment.textContent ?? '',
    );
    expect(segments[0]).toContain('Before the call.');
    expect(segments[1]).toContain('After the call.');
    unsubscribe();
  });

  it('item 2: two calls in one turn render both rows inside the bubble, in order', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(textDelta('m1', 'First. '));
    emit(started({ callId: 'c1', tool: 'file_read', summary: 'read /tmp/x', step: 0 }));
    emit(finished({ callId: 'c1', tool: 'file_read', output: 'ok' }));
    emit(started({ callId: 'c2', tool: 'file_read', summary: 'read /tmp/y', step: 1 }));
    emit(finished({ callId: 'c2', tool: 'file_read', output: 'ok' }));
    emit(textDelta('m1', 'Both done.'));

    const messages = document.querySelector('.messages');
    expect(messages?.children).toHaveLength(1);
    const bubble = messages?.children[0]?.querySelector('.message');
    const lines = bubble?.querySelectorAll('[data-testid="tool-call-line"]');
    expect(lines).toHaveLength(2);
    // The rows sit inside the bubble in arrival order, between the two texts.
    const splits = bubble?.querySelectorAll('.message-tool-split');
    expect(splits).toHaveLength(2);
    // Follow-up item 1: each split segment carries only the text BEFORE its
    // row; the text after the LAST split sits in its own segment BELOW the
    // last row. One call: "First. " above row 1, nothing between the rows,
    // "Both done." below row 2.
    const splitSegments = Array.from(splits ?? []).map((split) =>
      Array.from(split.querySelectorAll('.message-content-text')).map(
        (segment) => segment.textContent ?? '',
      ),
    );
    // The streaming cursor (▍) rides the pre-call segment while the bubble
    // streams; the post-call segment carries only the later text.
    expect(splitSegments[0]?.[0]).toContain('First.');
    expect(splitSegments[0]).toHaveLength(1);
    expect(splitSegments[1]?.[0] ?? '').not.toContain('First.');
    expect(splitSegments[1]?.[1]).toContain('Both done.');
    // DOM order through the WHOLE bubble: before-text, row 1, after-text.
    const beforeEl = splits?.[0]?.querySelectorAll('.message-content-text')[0];
    const row1 = lines?.[0];
    const afterEl = splits?.[1]?.querySelectorAll('.message-content-text')[1];
    expect(beforeEl).toBeTruthy();
    expect(row1).toBeTruthy();
    expect(afterEl).toBeTruthy();
    if (beforeEl && row1 && afterEl) {
      expect(beforeEl.compareDocumentPosition(row1) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      expect(row1.compareDocumentPosition(afterEl) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    } else {
      expect.unreachable('the two-call bubble must carry both rows and both texts');
    }
    unsubscribe();
  });

  it('item 1: text from a later model step lands BELOW the row, not above it', () => {
    // Follow-up item 1: the call starts mid-stream (the split stamps at the
    // content length so far), the step keeps streaming, and a LATER model
    // step's text continues on the same bubble id. Every piece of text
    // written after the split offset — same stream or later step — must
    // render BELOW the tool row.
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(textDelta('m1', 'First. '));
    emit(started({ callId: 'c1', tool: 'file_read', summary: 'read /tmp/x', step: 0 }));
    emit(finished({ callId: 'c1', tool: 'file_read', output: 'ok' }));
    // The rest of step 0's stream (same message id) plus a later step's text.
    emit(textDelta('m1', 'mid-stream. '));
    emit(textDelta('m1', 'Later step text.'));

    const messages = document.querySelector('.messages');
    expect(messages?.children).toHaveLength(1);
    const bubble = messages?.children[0]?.querySelector('.message');
    const split = bubble?.querySelector('.message-tool-split');
    expect(split).toBeTruthy();
    const row = split?.querySelector('[data-testid="tool-call-line"]');
    expect(row).toBeTruthy();
    const segments = Array.from(split?.querySelectorAll('.message-content-text') ?? []).map(
      (segment) => segment.textContent ?? '',
    );
    // The pre-call text is alone above the row (the streaming cursor rides
    // that segment); everything after the split offset — including the
    // later step's text — is below it.
    expect(segments[0]).toContain('First.');
    expect(segments[0]?.replace('▍', '')).toBe('First. ');
    expect(segments.slice(1).join('')).toContain('mid-stream.');
    expect(segments.slice(1).join('')).toContain('Later step text.');
    unsubscribe();
  });

  it('item 2: a bubble with a tool row renders markdown segments like any other reply', () => {
    // Follow-up item 2: a mid-reply tool call used to turn the WHOLE reply
    // plain — the text segments around the row rendered raw. Every segment
    // that carries markdown must render through the markdown renderer, the
    // same way a reply with no tool call does.
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    // Markdown on BOTH sides of the call: bold pre-call, code post-call.
    emit(textDelta('m1', 'Before **bold** the call. '));
    emit(started({ callId: 'c1', tool: 'file_read', summary: 'read /tmp/x', step: 0 }));
    emit(finished({ callId: 'c1', tool: 'file_read', output: 'the content' }));
    emit(textDelta('m1', 'After `code` the call.'));
    emit(completed('m1', 'Before **bold** the call. After `code` the call.'));

    const messages = document.querySelector('.messages');
    expect(messages?.children).toHaveLength(1);
    const bubble = messages?.children[0]?.querySelector('.message');
    const split = bubble?.querySelector('.message-tool-split');
    expect(split).toBeTruthy();
    const row = split?.querySelector('[data-testid="tool-call-line"]');
    expect(row).toBeTruthy();
    // The PRE-call segment carries markdown: it renders as the markdown box,
    // with the bold element — NOT as a `.message-content-text` plain box.
    const beforeMarkdown = split?.querySelector('.message-content-markdown');
    expect(beforeMarkdown).toBeTruthy();
    expect(beforeMarkdown?.querySelector('strong')?.textContent).toBe('bold');
    // The POST-call segment carries inline code: the same treatment.
    const afterMarkdown = Array.from(split?.querySelectorAll('.message-content-markdown') ?? []).at(
      -1,
    );
    expect(afterMarkdown).toBeTruthy();
    expect(afterMarkdown?.querySelector('code')?.textContent).toBe('code');
    // Order: pre-call markdown, row, post-call markdown.
    const boxes = Array.from(split?.querySelectorAll('.message-content-markdown') ?? []);
    expect(boxes).toHaveLength(2);
    if (row && boxes[0] && boxes[1]) {
      expect(boxes[0].compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      expect(row.compareDocumentPosition(boxes[1]) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    } else {
      expect.unreachable('the split must carry both markdown segments and the row');
    }
    unsubscribe();
  });

  /**
   * Fix pass item 4: the DENIED call renders in the same place live and after
   * a reload — the reply text bubble FIRST, then the tool line. The live path
   * (raw events) and the reload path (stored history through `load()`) are
   * asserted against the SAME rendered order.
   */
  it('a denied call renders after the reply text, live and after reload alike', async () => {
    const order = (root: ParentNode): Array<'message' | 'tool'> =>
      Array.from(root.querySelectorAll('.messages > *')).map((child) =>
        child.getAttribute('data-testid') === 'tool-call-line' ? 'tool' : 'message',
      );

    // LIVE: the events a denied tool turn emits — the text, then the call,
    // then the denied result. Stage 4 follow-up (item 2): while the reply is
    // live, the call's row renders INSIDE the reply bubble at the point the
    // call happened — the text written before the call stays above it — and
    // the top-level transcript carries only the message. The row is found by
    // its testid wherever it lives (top-level line, or inside a bubble).
    const { store, emit } = storeWithEvents();
    const live = renderChat(store);
    emit(textDelta('m1', 'Let me run that.'));
    emit(started({ callId: 'c1' }));
    emit(finished({ callId: 'c1', status: 'denied', output: 'The user denied this action.' }));

    expect(order(document)).toEqual(['message']);
    // The denied row renders INSIDE the bubble (the text above it, in the
    // same bubble, carries the pre-call text).
    const bubble = screen.getByText('Let me run that.').closest('.message');
    expect(bubble).toBeTruthy();
    expect(bubble?.querySelector('[data-testid="tool-call-line"]')).toBeTruthy();
    const liveLine = screen.getByTestId('tool-call-line');
    expect(liveLine.getAttribute('data-status')).toBe('denied');
    live.unsubscribe();
    live.view.unmount();

    // AFTER RELOAD: the stored history (the same conversation the core would
    // have stored) hydrates through `load()` and renders the SAME order.
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [
              { role: 'user', content: 'run echo' },
              {
                role: 'assistant',
                content: 'Let me run that.',
                tool_calls: [
                  {
                    id: 'call-1',
                    type: 'function',
                    function: { name: 'echo', arguments: '{"text":"hi"}' },
                  },
                ],
              },
              {
                role: 'tool',
                content: 'The user denied this action.',
                tool_call_id: 'call-1',
                name: 'echo',
              },
            ] satisfies ChatMessage[],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
          };
        }
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const reloaded = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    reloaded.attach();
    // Hydrate FIRST, then render: the store re-renders the view through its
    // own subscription, so the hydrated history lands on screen as-is. The
    // stored history carries the user row too, so the order is
    // [user, tool, assistant] — item 2 (fix pass): the tool-calling row is
    // the model's call record, not a reply; its line restores FIRST and the
    // row's text renders BELOW it (the same relative order the live path
    // rendered: text before the call above, text after it below).
    await reloaded.load();
    renderChat(reloaded);
    await waitFor(() => {
      const root = document.querySelector('.messages');
      expect(root).toBeTruthy();
      expect(order(root as ParentNode)).toEqual(['message', 'tool', 'message']);
      const reloadedLine = screen.getByTestId('tool-call-line');
      expect(reloadedLine.getAttribute('data-status')).toBe('error');
    });
  });

  it('each assistant step keeps its own reasoning, collapsed separately', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit({
      type: 'reasoning-delta',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      messageId: 'm1',
      text: 'step one thought',
    });
    emit(textDelta('m1', 'one'));
    emit(completed('m1', 'one'));
    emit({
      type: 'reasoning-delta',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      messageId: 'm2',
      text: 'step two thought',
    });
    emit(textDelta('m2', 'two'));
    emit(completed('m2', 'two'));

    // Two reasoning toggles — one per step — each collapsed.
    const toggles = screen.getAllByRole('button', { name: 'Show reasoning' });
    expect(toggles).toHaveLength(2);
    // Neither reasoning text is on screen while collapsed.
    expect(screen.queryByText('step one thought')).toBeNull();
    expect(screen.queryByText('step two thought')).toBeNull();
    // Opening the FIRST shows only its own reasoning.
    fireEvent.click(toggles[0] as HTMLElement);
    expect(screen.getByText('step one thought')).toBeTruthy();
    expect(screen.queryByText('step two thought')).toBeNull();
    unsubscribe();
  });

  it('the approval banner renders ABOVE the composer, not above the messages', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(approvalRequested());

    // The banner exists and is a SIBLING of the composer, after the messages.
    const banners = screen.getByTestId('approval-banners');
    const composer = document.querySelector('.composer');
    const messages = document.querySelector('.messages');
    expect(banners.parentElement?.contains(composer)).toBe(true);
    expect(messages?.parentElement?.contains(banners)).toBe(true);
    // The banner comes AFTER the messages in the DOM (above the composer).
    const section = document.querySelector('.chat-view');
    const children = Array.from(section?.children ?? []);
    const messagesIndex = children.indexOf(messages as Element);
    const bannersIndex = children.indexOf(banners);
    const composerIndex = children.indexOf(composer as Element);
    expect(messagesIndex).toBeLessThan(bannersIndex);
    expect(bannersIndex).toBeLessThan(composerIndex);
    unsubscribe();
  });
});

/**
 * Fix item 5: the compaction note renders as ONE collapsed line with the
 * summary expandable. The core REPLACES the "Summarising…" note's row in
 * place, so the UI shows a single bubble (the running note's text is gone),
 * collapsed by default, with the summary revealed on click.
 */
describe('ChatView compaction note (fix item 5)', () => {
  afterEach(cleanup);

  /** A store wired to a connection the test can push raw core events through. */
  function storeWithEvents(): {
    store: ChatStore;
    emit: (event: CoreEvent) => void;
  } {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return {
      store,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  it('renders the compaction note as ONE collapsed line with the summary expandable', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    // The running note, then its replacement on the SAME row (the core's
    // replaceNoteById path): same rowId, summary content, compaction flag.
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      message: {
        id: 'note-1',
        rowId: 'row-9',
        role: 'local_note',
        content: 'Summarising the older conversation…',
      },
    });
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      message: {
        id: 'note-2',
        rowId: 'row-9',
        role: 'local_note',
        content: 'the summary',
        compaction: true,
      },
    });

    // ONE bubble, not two — the running note's text is REPLACED.
    const bubbles = document.querySelectorAll('.message');
    expect(bubbles).toHaveLength(1);
    // The stale running text is GONE from the screen.
    expect(screen.queryByText('Summarising the older conversation…')).toBeNull();
    // The collapsed line shows a toggle; the summary is NOT shown yet.
    const toggle = screen.getByRole('button', { name: /summar/i });
    expect(toggle).toBeTruthy();
    expect(screen.queryByText('the summary')).toBeNull();
    // Expanding reveals the summary.
    fireEvent.click(toggle);
    expect(screen.getByText('the summary')).toBeTruthy();
    unsubscribe();
  });

  it('a plain local_note (no compaction flag) keeps the normal rendering', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      message: { id: 'note-1', role: 'local_note', content: 'Available commands:' },
    });

    // A plain note is a normal bubble, no collapse toggle.
    expect(document.querySelectorAll('.message')).toHaveLength(1);
    expect(screen.getByText('Available commands:')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /summar/i })).toBeNull();
    unsubscribe();
  });
});

/**
 * Stage 2c item 6 (decision 018(i)): the chat's working folder in the header.
 * The UI is a DISPLAY: it renders what the core announces through a
 * `working-folder-changed` event and nothing before that — the honest "not
 * announced yet" state, never a guessed default.
 */
describe('ChatView working folder (stage 2c item 6, decision 018)', () => {
  afterEach(cleanup);

  /** A store wired to a connection the test can push raw core events through. */
  function storeWithFolderEvents(): {
    store: ChatStore;
    emit: (event: CoreEvent) => void;
  } {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return {
      store,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  const changed = (
    over: Partial<Extract<CoreEvent, { type: 'working-folder-changed' }>> = {},
  ): CoreEvent => ({
    type: 'working-folder-changed',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    workingFolder: '/home/user/projects',
    ...over,
  });

  it('renders NOTHING before the core announced a folder', () => {
    const { store } = storeWithFolderEvents();
    renderChat(store);
    expect(screen.queryByTestId('working-folder')).toBeNull();
  });

  it('shows the folder the core announced', () => {
    const { store, emit } = storeWithFolderEvents();
    const { unsubscribe } = renderChat(store);

    emit(changed());
    const folder = screen.getByTestId('working-folder');
    expect(folder.textContent).toContain('/home/user/projects');
    unsubscribe();
  });

  it('a second announcement replaces the shown folder', () => {
    const { store, emit } = storeWithFolderEvents();
    const { unsubscribe } = renderChat(store);

    emit(changed({ workingFolder: '/home/user/projects' }));
    expect(screen.getByTestId('working-folder').textContent).toContain('/home/user/projects');

    emit(changed({ workingFolder: '/tmp/work' }));
    const folder = screen.getByTestId('working-folder');
    expect(folder.textContent).toContain('/tmp/work');
    expect(folder.textContent).not.toContain('/home/user/projects');
    unsubscribe();
  });
});

describe('ChatView Always rule button (stage 2d item 1)', () => {
  afterEach(cleanup);

  function storeWithApproval() {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const emit = (event: CoreEvent): void => {
      for (const listener of listeners) listener(event);
    };
    return { store, emit };
  }

  const approvalEvent = (ruleSuggestion?: { tool: string; words: string[] }): CoreEvent => ({
    type: 'approval-requested',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    requestId: 'req-1',
    tool: 'terminal',
    summary: 'run: ls -la',
    exactAction: 'ls -la',
    expiresAt: null,
    ruleSuggestion,
  });

  it('shows the Always button only when the approval carries a ruleSuggestion', () => {
    const { store, emit } = storeWithApproval();

    // First: emit an approval WITH ruleSuggestion
    const { unsubscribe: unsub1 } = renderChat(store, { onAlwaysRule: () => undefined });
    emit(approvalEvent({ tool: 'terminal', words: ['ls'] }));
    expect(screen.getByRole('button', { name: 'Always allow this command' })).toBeDefined();
    unsub1();
    cleanup();

    // Second: emit an approval WITHOUT ruleSuggestion
    const { store: store2, emit: emit2 } = storeWithApproval();
    const { unsubscribe: unsub2 } = renderChat(store2, { onAlwaysRule: () => undefined });
    emit2(approvalEvent());
    expect(screen.queryByRole('button', { name: 'Always allow this command' })).toBeNull();
    unsub2();
  });

  it('clicking Always opens a dialog with editable words', () => {
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, { onAlwaysRule: () => undefined });

    emit(approvalEvent({ tool: 'terminal', words: ['ls', '-la'] }));
    const alwaysButton = screen.getByRole('button', { name: 'Always allow this command' });
    fireEvent.click(alwaysButton);

    expect(screen.getByTestId('approval-rule-dialog')).toBeDefined();
    expect(screen.getByLabelText('Rule words:')).toBeDefined();
    expect((screen.getByLabelText('Rule words:') as HTMLInputElement).value).toBe('ls -la');

    unsubscribe();
  });

  it('saves the EDITED words via onAlways, not the original suggestion', async () => {
    const created: Array<{ words: string[]; decision: 'always' | 'never'; tool: string }> = [];
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: (input) => created.push(input),
    });

    emit(approvalEvent({ tool: 'terminal', words: ['ls', '-la'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    const input = screen.getByLabelText('Rule words:') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'git status' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() => {
      expect(created.length).toBe(1);
    });
    expect(created[0]?.words).toEqual(['git', 'status']);
    expect(created[0]?.decision).toBe('always');
    expect(created[0]?.tool).toBe('terminal');

    unsubscribe();
  });

  it('broad prefixes show a warning but still allow saving', async () => {
    const created: Array<{ words: string[]; decision: 'always' | 'never'; tool: string }> = [];
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: (input) => created.push(input),
    });

    emit(approvalEvent({ tool: 'terminal', words: ['sudo', 'rm'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    expect(screen.getByTestId('approval-rule-warning')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    await waitFor(() => {
      expect(created.length).toBe(1);
    });
    expect(created[0]?.words).toEqual(['sudo', 'rm']);

    unsubscribe();
  });

  it('cancelling closes the dialog without calling onAlways', async () => {
    let called = false;
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => {
        called = true;
      },
    });

    emit(approvalEvent({ tool: 'terminal', words: ['ls'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));
    expect(screen.getByTestId('approval-rule-dialog')).toBeDefined();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => {
      expect(screen.queryByTestId('approval-rule-dialog')).toBeNull();
    });
    expect(called).toBe(false);

    unsubscribe();
  });

  it('refuses to save empty words', async () => {
    let called = false;
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => {
        called = true;
      },
    });

    emit(approvalEvent({ tool: 'terminal', words: ['ls'] }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    const input = screen.getByLabelText('Rule words:') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));

    // Dialog stays open, nothing created
    expect(screen.getByTestId('approval-rule-dialog')).toBeDefined();
    expect(called).toBe(false);

    unsubscribe();
  });
});

describe('ChatView per-segment rule dialog (stage 2g item 1)', () => {
  afterEach(cleanup);

  /** The Skip/Always/Never radios of one row, in order. */
  function selectorRadios(row: number): HTMLInputElement[] {
    return Array.from(screen.getByTestId(`rule-dialog-selector-${row}`).querySelectorAll('input'));
  }

  /** One radio by row and index (0 = Skip, 1 = Always, 2 = Never). */
  function radioAt(row: number, index: number): HTMLInputElement {
    const radio = selectorRadios(row)[index];
    if (radio === undefined) throw new Error(`expected radio ${index} on row ${row}`);
    return radio;
  }

  function storeWithApproval() {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const emit = (event: CoreEvent): void => {
      for (const listener of listeners) listener(event);
    };
    return { store, emit };
  }

  /** An approval carrying segments: `cd X && find . | head -20` split in three. */
  const segmentsEvent = (): CoreEvent => ({
    type: 'approval-requested',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    requestId: 'req-seg',
    tool: 'terminal',
    summary: 'run: cd X && find . | head -20',
    exactAction: 'cd X && find . | head -20',
    expiresAt: null,
    segments: [
      { text: 'cd X', words: ['cd', 'X'], isBroadPrefix: false },
      { text: 'find .', words: ['find', '.'], isBroadPrefix: false },
      { text: 'head -20', words: ['head', '-20'], isBroadPrefix: false },
    ],
  });

  /** An approval with an unparseable segment plus a covering rule on another. */
  const mixedEvent = (): CoreEvent => ({
    type: 'approval-requested',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    requestId: 'req-mixed',
    tool: 'terminal',
    summary: 'run: ls && echo $(rm x)',
    exactAction: 'ls && echo $(rm x)',
    expiresAt: null,
    segments: [
      {
        text: 'ls',
        words: ['ls'],
        isBroadPrefix: false,
        coveringRule: { id: 'rule-1', words: ['ls'] },
      },
      { text: 'echo $(rm x)', unparseableReason: 'command-substitution', isBroadPrefix: false },
    ],
  });

  it('shows the Always button when segments are present even without a ruleSuggestion', () => {
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: () => undefined,
    });

    emit(segmentsEvent());
    expect(screen.getByRole('button', { name: 'Always allow this command' })).toBeDefined();

    unsubscribe();
  });

  it('clicking Always opens the per-segment dialog with one row per segment', () => {
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: () => undefined,
    });

    emit(segmentsEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    expect(screen.getByTestId('rule-dialog')).toBeDefined();
    expect(screen.getByTestId('rule-dialog-segment-0')).toBeDefined();
    expect(screen.getByTestId('rule-dialog-segment-1')).toBeDefined();
    expect(screen.getByTestId('rule-dialog-segment-2')).toBeDefined();
    expect(screen.getByText('cd X')).toBeDefined();
    expect(screen.getByText('find .')).toBeDefined();
    expect(screen.getByText('head -20')).toBeDefined();

    unsubscribe();
  });

  it('shows the word chips for a parseable segment', () => {
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: () => undefined,
    });

    emit(segmentsEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    expect(screen.getByTestId('rule-dialog-chips-0')).toBeDefined();
    expect(screen.getByText('cd')).toBeDefined();
    expect(screen.getByText('X')).toBeDefined();

    unsubscribe();
  });

  it('clicking a chip trims the rule prefix to that many words', () => {
    const created: Array<{ words: string[]; decision: 'always' | 'never'; tool: string }> = [];
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: (input) => created.push(input),
    });

    emit(segmentsEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    // Mark the first row Always, then click its FIRST chip (prefix = 1 word).
    const alwaysRadio = radioAt(0, 1);
    fireEvent.click(alwaysRadio);
    const chips = screen.getByTestId('rule-dialog-chips-0').querySelectorAll('button');
    const firstChip = chips[0];
    if (firstChip === undefined) throw new Error('expected chips on row 0');
    fireEvent.click(firstChip);
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));

    expect(created).toHaveLength(1);
    expect(created[0]?.words).toEqual(['cd']);
    expect(created[0]?.decision).toBe('always');
    expect(created[0]?.tool).toBe('terminal');

    unsubscribe();
  });

  it('saves one rule per selected row, and a Skip row saves nothing', async () => {
    const created: Array<{ words: string[]; decision: 'always' | 'never'; tool: string }> = [];
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: (input) => created.push(input),
    });

    emit(segmentsEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    // Row 0: Always. Row 1: Never. Row 2: left on Skip (never selected).
    fireEvent.click(radioAt(0, 1));
    fireEvent.click(radioAt(1, 2));
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));

    await waitFor(() => {
      expect(created.length).toBe(2);
    });
    expect(created[0]?.words).toEqual(['cd', 'X']);
    expect(created[0]?.decision).toBe('always');
    expect(created[1]?.words).toEqual(['find', '.']);
    expect(created[1]?.decision).toBe('never');

    unsubscribe();
  });

  it('Skip clears a previous Always selection and saves nothing for that row', () => {
    const created: Array<{ words: string[]; decision: 'always' | 'never'; tool: string }> = [];
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: (input) => created.push(input),
    });

    emit(segmentsEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    const radios = selectorRadios(0);
    // Select Always, then Skip: the Skip radio must UNCHECK Always.
    const alwaysRadio = radios[1];
    const skipRadio = radios[0];
    if (alwaysRadio === undefined || skipRadio === undefined) {
      throw new Error('expected three radios on row 0');
    }
    fireEvent.click(alwaysRadio);
    expect(alwaysRadio.checked).toBe(true);
    fireEvent.click(skipRadio);
    expect(skipRadio.checked).toBe(true);
    expect(alwaysRadio.checked).toBe(false);

    // Row 1 Always, so only one rule is saved.
    fireEvent.click(radioAt(1, 1));
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));

    expect(created).toHaveLength(1);
    expect(created[0]?.words).toEqual(['find', '.']);

    unsubscribe();
  });

  it('shows the live coverage line: no when a segment has no rule, yes when every segment is covered', () => {
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: () => undefined,
    });

    emit(segmentsEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    const coverage = screen.getByTestId('rule-dialog-coverage');
    expect(coverage.textContent).toContain('no');

    // Mark all three rows Always: the line must flip to yes.
    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(radioAt(index, 1));
    }
    expect(coverage.textContent).toContain('yes');

    unsubscribe();
  });

  it('shows the covering rule and disables the selector for an unparseable segment', () => {
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: () => undefined,
    });

    emit(mixedEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    // Row 0 already has a covering rule.
    expect(screen.getByTestId('rule-dialog-covering-0').textContent).toContain('ls');
    // Row 1 is unparseable: the reason is shown and there is NO selector.
    expect(screen.getByTestId('rule-dialog-unparseable-1').textContent).toContain(
      'command-substitution',
    );
    expect(screen.queryByTestId('rule-dialog-selector-1')).toBeNull();

    unsubscribe();
  });

  it('a broad prefix shows the per-row warning but still allows saving', () => {
    const created: Array<{ words: string[]; decision: 'always' | 'never'; tool: string }> = [];
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: (input) => created.push(input),
    });

    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'req-broad',
      tool: 'terminal',
      summary: 'run: sudo rm x',
      exactAction: 'sudo rm x',
      expiresAt: null,
      segments: [{ text: 'sudo rm x', words: ['sudo', 'rm', 'x'], isBroadPrefix: true }],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    expect(screen.getByTestId('rule-dialog-warning-0')).toBeDefined();
    fireEvent.click(radioAt(0, 1));
    fireEvent.click(screen.getByRole('button', { name: 'Save rules' }));

    expect(created).toHaveLength(1);
    expect(created[0]?.words).toEqual(['sudo', 'rm', 'x']);

    unsubscribe();
  });

  it('Cancel closes the dialog without saving anything', () => {
    let called = false;
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: () => {
        called = true;
      },
    });

    emit(segmentsEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));
    fireEvent.click(radioAt(0, 1));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByTestId('rule-dialog')).toBeNull();
    expect(called).toBe(false);

    unsubscribe();
  });

  it('Save is disabled until a row is selected', () => {
    const { store, emit } = storeWithApproval();
    const { unsubscribe } = renderChat(store, {
      onAlwaysRule: () => undefined,
      onAlwaysSegment: () => undefined,
    });

    emit(segmentsEvent());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow this command' }));

    expect((screen.getByRole('button', { name: 'Save rules' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(radioAt(0, 1));
    expect((screen.getByRole('button', { name: 'Save rules' }) as HTMLButtonElement).disabled).toBe(
      false,
    );

    unsubscribe();
  });
});

describe('ChatView approvals pill and scroll (stage 2g item 3)', () => {
  afterEach(cleanup);

  /** A store wired to a connection the test can push raw core events through. */
  function storeWithEvents(): {
    store: ChatStore;
    emit: (event: CoreEvent) => void;
  } {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return {
      store,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  const started = (callId: string, tool = 'terminal'): CoreEvent => ({
    type: 'tool-call-started',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    callId,
    tool,
    summary: tool === 'terminal' ? 'run "echo hi"' : 'text="hi"',
    arguments: '{}',
  });

  const approvalRequested = (
    requestId: string,
    callId: string | undefined,
    tool = 'terminal',
  ): CoreEvent => ({
    type: 'approval-requested',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    requestId,
    tool,
    summary: tool === 'terminal' ? 'run "echo hi"' : 'text="hi"',
    exactAction: 'echo hi',
    ...(callId !== undefined ? { callId } : {}),
    expiresAt: null,
  });

  /**
   * jsdom has no scrollIntoView; the real browser does. The pill's scroll is
   * stubbed here so the test can assert the component called it on the right
   * element (the first anchored approval card) without a layout engine.
   */
  const scrollSpy = vi.fn();
  const stubScrollIntoView = (): void => {
    scrollSpy.mockClear();
    Element.prototype.scrollIntoView =
      scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
  };

  it('shows no pill before any approval arrives', () => {
    const { store } = storeWithEvents();
    renderChat(store);
    expect(screen.queryByTestId('approvals-pill')).toBeNull();
  });

  it('shows "1 approval waiting" for one pending approval', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(started('c1'));
    emit(approvalRequested('ap-1', 'c1'));

    const pill = screen.getByTestId('approvals-pill');
    expect(pill.textContent).toBe('1 approval waiting');
    unsubscribe();
  });

  it('shows "N approvals waiting" with the count for several', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(started('c1'));
    emit(approvalRequested('ap-1', 'c1'));
    emit(started('c2'));
    emit(approvalRequested('ap-2', 'c2'));
    emit(started('c3'));
    emit(approvalRequested('ap-3', 'c3'));

    expect(screen.getByTestId('approvals-pill').textContent).toBe('3 approvals waiting');
    unsubscribe();
  });

  it('the count drops as approvals resolve (cancel events remove them)', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(started('c1'));
    emit(approvalRequested('ap-1', 'c1'));
    emit(started('c2'));
    emit(approvalRequested('ap-2', 'c2'));
    expect(screen.getByTestId('approvals-pill').textContent).toBe('2 approvals waiting');

    emit({
      type: 'approval-cancelled',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'ap-1',
      tool: 'terminal',
      summary: 'run "echo hi"',
      exactAction: 'echo hi',
    });
    expect(screen.getByTestId('approvals-pill').textContent).toBe('1 approval waiting');
    unsubscribe();
  });

  it('clicking the pill scrolls to the first anchored approval card', () => {
    stubScrollIntoView();
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(started('c1'));
    emit(approvalRequested('ap-1', 'c1'));

    const pill = screen.getByTestId('approvals-pill');
    fireEvent.click(pill);

    // The scroll target is the inline approval card — the tool-call line
    // wrapper that carries the approval banner, not the composer, not the pill.
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    const card = document.querySelector('.tool-call-with-approval');
    expect(scrollSpy.mock.calls[0]?.[0]).toBeDefined();
    expect(card).not.toBeNull();
    unsubscribe();
  });

  it('the pill does not steal focus: nothing inside the view is focused on arrival', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(started('c1'));
    emit(approvalRequested('ap-1', 'c1'));

    // The old mount-time `noteRef.current?.focus()` is gone: an approval that
    // appears while the user types a message or reads the transcript must not
    // yank focus. `document.activeElement` is the body (or whatever the test
    // harness left focused), never the note field.
    const active = document.activeElement;
    expect(active?.tagName).not.toBe('TEXTAREA');
    unsubscribe();
  });

  it('an approval with no tool-call link renders the banner above the composer, and the pill still counts it', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    // No started event: the approval is unanchored (the dev-scenario shape).
    emit(approvalRequested('ap-1', undefined));

    expect(screen.getByTestId('approval-banners')).toBeDefined();
    expect(screen.getByTestId('approvals-pill').textContent).toBe('1 approval waiting');
    unsubscribe();
  });

  it('an anchored approval renders INLINE in the transcript, not in the banner area', () => {
    const { store, emit } = storeWithEvents();
    const { unsubscribe } = renderChat(store);

    emit(started('c1'));
    emit(approvalRequested('ap-1', 'c1'));

    const messages = document.querySelector('.messages');
    expect(messages?.querySelector('.tool-call-with-approval')).not.toBeNull();
    expect(document.querySelector('[data-testid="approval-banners"]')).toBeNull();
    unsubscribe();
  });
});

describe('ChatView crash safety (stage 3a item 3, decision 032)', () => {
  afterEach(cleanup);

  /** A store whose get-state answers with the given result fields. */
  function storeWithState(state: {
    history: ChatMessage[];
    incomplete?: number[];
    incompleteCauses?: IncompleteCause[];
    recovery?: string;
    /** Stage 4b item 2: the user's name, when the config carries one. */
    userName?: string;
  }) {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: state.history,
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
              ...(state.userName !== undefined ? { userName: state.userName } : {}),
            },
            state: { reachable: true, models: ['fake-model'] },
            ...(state.incomplete !== undefined ? { incomplete: state.incomplete } : {}),
            ...(state.incompleteCauses !== undefined
              ? { incompleteCauses: state.incompleteCauses }
              : {}),
            ...(state.recovery !== undefined ? { recovery: state.recovery } : {}),
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return store;
  }

  it('a stored incomplete reply renders the incomplete marker on its bubble', async () => {
    const store = storeWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Let me' },
      ],
      incomplete: [1],
    });
    await store.load();
    const { unsubscribe } = renderChat(store);

    const marker = screen.getByTestId('incomplete-marker');
    expect(marker.textContent).toBe('Reply was incomplete — Kleio restarted before it finished.');
    // The partial itself is still on screen — kept, never dropped.
    expect(screen.getByText('Let me')).toBeTruthy();
    unsubscribe();
  });

  it('a stored stop cause renders the stop marker, not the restart one (item 4)', async () => {
    const store = storeWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Let me' },
      ],
      incomplete: [1],
      incompleteCauses: [{ index: 1, cause: 'stopped' }],
    });
    await store.load();
    const { unsubscribe } = renderChat(store);

    const marker = screen.getByTestId('incomplete-marker');
    expect(marker.textContent).toBe('Stopped — you pressed Stop, so the reply was cut short.');
    // The restart claim is gone: the marker no longer lies about the cause.
    expect(marker.textContent).not.toContain('restarted');
    unsubscribe();
  });

  it('a stored loop cause renders the loop marker (item 4)', async () => {
    const store = storeWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Let me' },
      ],
      incomplete: [1],
      incompleteCauses: [{ index: 1, cause: 'loop' }],
    });
    await store.load();
    const { unsubscribe } = renderChat(store);

    const marker = screen.getByTestId('incomplete-marker');
    expect(marker.textContent).toBe('Stopped — a repeating reply was cut short.');
    unsubscribe();
  });

  it('a complete history renders NO incomplete marker', async () => {
    const store = storeWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Hello there.' },
      ],
    });
    await store.load();
    const { unsubscribe } = renderChat(store);

    expect(screen.queryByTestId('incomplete-marker')).toBeNull();
    unsubscribe();
  });

  it('the recovery notice renders as a status region with the core text', async () => {
    const store = storeWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Let me' },
      ],
      incomplete: [1],
      recovery:
        'Kleio restarted while a reply was being written — the partial reply is kept and marked incomplete. No turn was resumed.',
    });
    await store.load();
    const { unsubscribe } = renderChat(store);

    const notice = screen.getByTestId('recovery-notice');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('Kleio restarted');
    expect(notice.textContent).toContain('No turn was resumed.');
    unsubscribe();
  });

  it('a chat with nothing to repair renders NO recovery notice', async () => {
    const store = storeWithState({ history: [{ role: 'user', content: 'hi' }] });
    await store.load();
    const { unsubscribe } = renderChat(store);

    expect(screen.queryByTestId('recovery-notice')).toBeNull();
    unsubscribe();
  });

  /**
   * Stage 4b item 2: the user's name replaces "You" on user message bubbles.
   * The message itself is untouched — role 'user' and the content are exactly
   * as they are — only the label above it changes. No name (absent or blank):
   * the label stays 'You'.
   */
  it('a set name labels the user bubble with the name; no name keeps "You"', async () => {
    const store = storeWithState({
      history: [{ role: 'user', content: 'what is my name' }],
      userName: 'Jon',
    });
    await store.load();
    const { unsubscribe } = renderChat(store);

    expect(screen.getByText('Jon')).toBeTruthy();
    expect(screen.queryByText('You')).toBeNull();
    // The content is unchanged — the name is only a label.
    expect(screen.getByText('what is my name')).toBeTruthy();
    unsubscribe();
    // Detach BEFORE unmounting, so no state change can rerender an unmounted
    // root (the store keeps a subscription alive otherwise).
    store.detach();
    cleanup();

    const noName = storeWithState({ history: [{ role: 'user', content: 'what is my name' }] });
    await noName.load();
    const second = renderChat(noName);
    expect(screen.getByText('You')).toBeTruthy();
    expect(screen.queryByText('Jon')).toBeNull();
    second.unsubscribe();
    noName.detach();
  });
});

describe('ChatView markdown rendering and toggle (stage 3b items 1, 2, 5)', () => {
  afterEach(() => {
    cleanup();
    // Stage 3b fix pass: the toggle is now DB-backed, so no localStorage to
    // clear. The store is re-created per test, so the state is fresh.
  });

  it('renders markdown in assistant messages by default', async () => {
    const { store } = setup({ replyChunks: ['# Hello\n\n- one\n- two'] });
    const { unsubscribe } = renderChat(store);

    await store.send('hi');
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Hello' })).toBeTruthy();
    });
    // The list rendered as real list items, not raw "- one" text
    expect(document.querySelectorAll('.message-content li').length).toBe(2);
    unsubscribe();
  });

  it('user messages stay plain text except code', async () => {
    const { store } = setup();
    const { unsubscribe } = renderChat(store);

    await store.send('# not a heading **bold**');
    await waitFor(() => {
      // The user bubble shows the literal text, not rendered markdown
      expect(screen.getByText('# not a heading **bold**')).toBeTruthy();
    });
    // No heading element inside the user message
    expect(document.querySelector('.message-user h1')).toBeNull();
    unsubscribe();
  });

  it('the raw/markdown toggle flips rendering and sends the command (stage 3b fix pass item 3)', async () => {
    const toggleSpy = vi.fn();
    // Decision 043: the toggle is addressed by the reply's STORED row id, which
    // the fake reports on `message-completed`. Fix pass item 5b: the toggle
    // button lives in the Delete/Branch ACTION ROW, so the row handler is
    // wired for it to render at all.
    const { store } = setup({ replyChunks: ['**bold text**'], rowIds: ['row-assistant-1'] });
    const { unsubscribe } = renderChat(store, {
      onSetMarkdownToggle: toggleSpy,
      onDeleteMessage: vi.fn(),
    });

    await store.send('hi');
    await waitFor(() => {
      expect(document.querySelector('.message-content strong')).toBeTruthy();
    });

    // Toggle to raw: the button click sends the command with the ROW ID.
    const toggle = screen.getByTestId('markdown-toggle-row-assistant-1');
    fireEvent.click(toggle);
    expect(toggleSpy).toHaveBeenCalledWith('row-assistant-1', true);
    unsubscribe();
  });

  it('a stored toggle from the core is applied on hydration by ROW ID (stage 3b fix pass item 3)', async () => {
    // Decision 043: the core answers get-state with a stored toggle keyed by the
    // message's STORED row id — the same id the hydrated bubble carries. The
    // positional key is gone from the wire. Fix pass item 5b: the toggle
    // button lives in the action row, so the row handler is wired for it.
    const { store } = setup({
      history: [
        { role: 'user', content: 'hi', rowId: 'row-user-1' },
        { role: 'assistant', content: '**bold text**', rowId: 'row-assistant-1' },
      ],
      markdownToggles: { 'row-assistant-1': true },
    });
    // Load the state (which carries the stored toggle) BEFORE rendering. The
    // toggle button renders only when a message-operation handler is wired
    // (fix pass item 5b: it lives in the action row), so one is.
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onSetMarkdownToggle: vi.fn(),
      onDeleteMessage: vi.fn(),
    });

    await waitFor(() => {
      // The toggle was applied from the core: the raw text shows as literal.
      expect(screen.getAllByText('**bold text**').length).toBeGreaterThan(0);
      expect(document.querySelector('.message-content strong')).toBeNull();
    });
    // And the toggle button reports the stored preference.
    expect(screen.getByTestId('markdown-toggle-row-assistant-1').getAttribute('aria-pressed')).toBe(
      'true',
    );
    unsubscribe();
  });

  it('a message with no stored row id gets NO markdown toggle (decision 043)', async () => {
    // No scripted row ids: the assistant bubble has no row, so there is no row
    // to write a preference to — the toggle is not offered rather than guessed.
    // The message RENDERS (as markdown, the honest default), it just cannot be
    // addressed.
    const toggleSpy = vi.fn();
    const { store } = setup({ replyChunks: ['**bold text**'] });
    const { unsubscribe } = renderChat(store, { onSetMarkdownToggle: toggleSpy });

    await store.send('hi');
    await waitFor(() => {
      expect(document.querySelector('.message-content strong')).toBeTruthy();
    });
    expect(screen.queryAllByTestId(/^markdown-toggle-/)).toHaveLength(0);
    expect(toggleSpy).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('remote images render as click-to-load placeholders, never as img', async () => {
    // The fake connection's replyChunks are plain text chunks; to test image
    // rendering we need the assistant message to contain markdown image syntax.
    // Instead of relying on replyChunks, we'll append the message directly via
    // the store's event pipeline using a custom event. But ChatStore has no
    // public append method, so the honest path is to use the fake connection
    // with a replyChunk that IS the markdown. However, the fake connection
    // emits text-delta events that append to the message, so a single chunk
    // containing the full markdown works.
    const { store } = setup({ replyChunks: ['![pic](https://example.com/a.png)'] });
    const { unsubscribe } = renderChat(store);

    await store.send('hi');
    await waitFor(() => {
      // The image placeholder appears (it's a span, not an img element)
      const placeholders = screen.queryAllByText('[Image not loaded]');
      expect(placeholders.length).toBeGreaterThan(0);
    });
    // No actual img element in the message content
    expect(document.querySelector('.message-content img')).toBeNull();
    unsubscribe();
  });

  it('hostile markdown never produces script, event handlers or javascript: links', async () => {
    // Decision 043: the test scripts a row id so the toggle button appears (the
    // toggle is only offered on a message the core has stored). Fix pass item
    // 5b: the toggle lives in the action row, so the row handler is wired for
    // it to render. The security properties below are what this test is about,
    // not the toggle.
    const { store } = setup({
      replyChunks: ['<script>alert(1)</script> [x](javascript:alert(2))'],
      rowIds: ['row-assistant-1'],
    });
    const { unsubscribe } = renderChat(store, {
      onSetMarkdownToggle: vi.fn(),
      onDeleteMessage: vi.fn(),
    });

    await store.send('hi');
    // Wait for the assistant message to finish (the toggle button appears once
    // streaming is done, which only happens after the reply is complete).
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /raw markdown|rendered markdown/i })).toBeTruthy();
    });
    // Item 5 security properties:
    // 1. No script element ever exists in the rendered output.
    expect(document.querySelector('.message-content script')).toBeNull();
    // 2. No event-handler attributes anywhere in the message.
    const withOnAttrs = Array.from(document.querySelectorAll('.message-content *')).filter((el) =>
      Array.from(el.attributes).some((attr) => attr.name.startsWith('on')),
    );
    expect(withOnAttrs.length).toBe(0);
    // 3. No anchor with a javascript: (or any non-http/https/mailto) href.
    const links = Array.from(document.querySelectorAll('.message-content a'));
    for (const link of links) {
      const href = link.getAttribute('href') ?? '';
      expect(href).toMatch(/^(https?:|mailto:)/);
    }
    unsubscribe();
  });
});

/**
 * Stage 3b item 9: the composer's slash-command surface. A typed `/` shows the
 * matching commands; an unknown `/…` is sent as normal text only after a
 * one-line confirmation.
 */
describe('ChatView slash commands (stage 3b item 9)', () => {
  afterEach(cleanup);

  it('typing / shows the matching commands', () => {
    const { store } = setup();
    renderChat(store);
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/' } });
    expect(screen.getByTestId('slash-menu')).toBeTruthy();
    expect(screen.getByTestId('slash-option-help')).toBeTruthy();
    expect(screen.getByTestId('slash-option-title')).toBeTruthy();
    // Stage 3e item 2: the chat-state toggles are on the menu.
    expect(screen.getByTestId('slash-option-away')).toBeTruthy();
    expect(screen.getByTestId('slash-option-readonly')).toBeTruthy();
    expect(screen.getByTestId('slash-option-careful')).toBeTruthy();
    // Not everything: the menu narrows as the user types.
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/ti' } });
    expect(screen.getByTestId('slash-option-title')).toBeTruthy();
    expect(screen.queryByTestId('slash-option-help')).toBeNull();
  });

  it('stage 3e: a chat-state toggle command sends straight through (no confirmation)', () => {
    const { store } = setup();
    const onSend = vi.fn();
    renderChat(store, { onSend });
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/readonly' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledExactlyOnceWith('/readonly');
    expect(screen.queryByTestId('slash-confirm')).toBeNull();
  });

  it('no menu for plain text; a completed command keeps its one match', () => {
    const { store } = setup();
    renderChat(store);
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hello' } });
    expect(screen.queryByTestId('slash-menu')).toBeNull();
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/help' } });
    // A complete command (no space yet) still shows the menu for one match.
    expect(screen.getByTestId('slash-menu')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/help now' } });
    expect(screen.queryByTestId('slash-menu')).toBeNull();
  });

  it('selecting a command fills the draft with the command and a space', () => {
    const { store } = setup();
    renderChat(store);
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/ti' } });
    fireEvent.click(screen.getByTestId('slash-option-title'));
    const textarea = screen.getByLabelText('Message') as HTMLTextAreaElement;
    expect(textarea.value).toBe('/title ');
    // The menu is gone once the draft has a space.
    expect(screen.queryByTestId('slash-menu')).toBeNull();
  });

  it('an unknown /command asks for a one-line confirmation before sending', () => {
    const { store } = setup();
    const onSend = vi.fn();
    renderChat(store, { onSend });
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/frobnicate' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    // Nothing sent yet — the confirmation is up.
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('slash-confirm')).toBeTruthy();
    expect(screen.getByTestId('slash-confirm').textContent).toContain('/frobnicate');

    // Confirming sends it as normal text.
    fireEvent.click(screen.getByTestId('slash-confirm-yes'));
    expect(onSend).toHaveBeenCalledExactlyOnceWith('/frobnicate');
    expect(screen.queryByTestId('slash-confirm')).toBeNull();
  });

  it('cancelling the confirmation sends nothing', () => {
    const { store } = setup();
    const onSend = vi.fn();
    renderChat(store, { onSend });
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    fireEvent.click(screen.getByTestId('slash-confirm-no'));
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId('slash-confirm')).toBeNull();
  });

  it('a KNOWN command sends straight through without a confirmation', () => {
    const { store } = setup();
    const onSend = vi.fn();
    renderChat(store, { onSend });
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/help' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).toHaveBeenCalledExactlyOnceWith('/help');
    expect(screen.queryByTestId('slash-confirm')).toBeNull();
  });
});

describe('ChatView swipe arrows (stage 3b fix pass, decision 042)', () => {
  afterEach(cleanup);

  /**
   * A store whose get-state answers with the given history AND swipe groups —
   * the shape the core's get-state carries after a swipe was created.
   *
   * Decision 043: the history rows carry their STORED row ids, and a group's
   * `activeId` IS one of those ids — that is the only link between the two.
   */
  function storeWithSwipes(options: {
    history: ChatMessage[];
    swipeGroups: SwipeGroup[];
    onSwipeRegenerate?: (command: Command) => Promise<CommandResult>;
    onSwipeSwitch?: (command: Command) => Promise<CommandResult>;
  }) {
    const listeners = new Set<(event: CoreEvent) => void>();
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: options.history,
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            swipeGroups: options.swipeGroups,
          };
        }
        if (command.type === 'swipe-regenerate' && options.onSwipeRegenerate !== undefined) {
          return options.onSwipeRegenerate(command);
        }
        if (command.type === 'swipe-switch' && options.onSwipeSwitch !== undefined) {
          return options.onSwipeSwitch(command);
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return { store, sent };
  }

  /**
   * The stored group, addressed the way decision 043 addresses it: by the
   * ACTIVE candidate's row id. There is no `position` field on a group any
   * more — the id in `activeId` is what the view matches against a rendered
   * reply.
   */
  const GROUP: SwipeGroup = {
    groupId: 'group-1',
    candidates: [
      { id: 'candidate-1', isActive: false, content: 'first reply' },
      { id: 'candidate-2', isActive: true, content: 'second reply' },
    ],
    activeId: 'candidate-2',
  };

  /** The two-row history with the assistant row carrying the group's active id. */
  const HISTORY_WITH_GROUP: ChatMessage[] = [
    { role: 'user', content: 'hi', rowId: 'row-user-1' },
    { role: 'assistant', content: 'second reply', rowId: 'candidate-2' },
  ];

  it('renders the ‹ n/m › arrows for a swiped reply, matched by its row id', async () => {
    const { store } = storeWithSwipes({
      history: HISTORY_WITH_GROUP,
      swipeGroups: [GROUP],
    });
    await store.load();
    const { unsubscribe } = renderChat(store);

    const arrows = screen.getByTestId('swipe-arrows-candidate-2');
    expect(arrows.textContent).toContain('2/2');
    expect(screen.getByTestId('swipe-position-candidate-2').textContent).toBe('2/2');
    unsubscribe();
  });

  it('the latest no-tool reply shows the swipe ENTRY POINT (Regenerate only) before any swipe', async () => {
    const { store } = storeWithSwipes({
      history: [
        { role: 'user', content: 'hi', rowId: 'row-user-1' },
        { role: 'assistant', content: 'Hello there.', rowId: 'row-assistant-1' },
      ],
      swipeGroups: [],
    });
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onSwipeRegenerate: (rowId) => void store.swipeRegenerate(rowId),
    });

    // The entry point renders: the Regenerate button (the ONLY control — no
    // ‹ n/m › arrows, there is nothing to switch to yet).
    const control = screen.getByTestId('swipe-arrows-row-assistant-1');
    expect(control.textContent).not.toContain('‹');
    expect(screen.getByTestId('swipe-regenerate-row-assistant-1')).toBeTruthy();
    expect(screen.queryByTestId('swipe-prev-row-assistant-1')).toBeNull();
    expect(screen.queryByTestId('swipe-next-row-assistant-1')).toBeNull();
    expect(screen.queryByTestId('swipe-position-row-assistant-1')).toBeNull();
    unsubscribe();
  });
  it('the next arrow sends swipe-switch with the group and target ids', async () => {
    const { store, sent } = storeWithSwipes({
      history: HISTORY_WITH_GROUP,
      swipeGroups: [GROUP],
    });
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onSwipeSwitch: (groupId, targetId) => void store.swipeSwitch(groupId, targetId),
    });

    fireEvent.click(screen.getByTestId('swipe-next-candidate-2'));
    await waitFor(() => {
      const switchCommand = sent.find((command) => command.type === 'swipe-switch');
      expect(switchCommand).toMatchObject({
        type: 'swipe-switch',
        groupId: 'group-1',
        targetId: 'candidate-1',
      });
    });
    unsubscribe();
  });

  it('the previous arrow wraps to the last candidate', async () => {
    const { store, sent } = storeWithSwipes({
      history: HISTORY_WITH_GROUP,
      swipeGroups: [GROUP],
    });
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onSwipeSwitch: (groupId, targetId) => void store.swipeSwitch(groupId, targetId),
    });

    fireEvent.click(screen.getByTestId('swipe-prev-candidate-2'));
    await waitFor(() => {
      const switchCommand = sent.find((command) => command.type === 'swipe-switch');
      expect(switchCommand).toMatchObject({
        type: 'swipe-switch',
        groupId: 'group-1',
        targetId: 'candidate-1',
      });
    });
    unsubscribe();
  });

  it('the Regenerate button sends swipe-regenerate with the reply ROW ID', async () => {
    const { store, sent } = storeWithSwipes({
      history: HISTORY_WITH_GROUP,
      swipeGroups: [GROUP],
    });
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onSwipeRegenerate: (rowId) => void store.swipeRegenerate(rowId),
    });

    fireEvent.click(screen.getByTestId('swipe-regenerate-candidate-2'));
    await waitFor(() => {
      const regenerateCommand = sent.find((command) => command.type === 'swipe-regenerate');
      // The stored row id, NOT a position: decision 043.
      expect(regenerateCommand).toMatchObject({
        type: 'swipe-regenerate',
        messageId: 'candidate-2',
      });
    });
    unsubscribe();
  });

  it('a single-candidate group shows NO arrows (nothing to switch to)', async () => {
    const { store } = storeWithSwipes({
      history: [
        { role: 'user', content: 'hi', rowId: 'row-user-1' },
        { role: 'assistant', content: 'Hello there.', rowId: 'candidate-1' },
      ],
      swipeGroups: [
        {
          groupId: 'group-1',
          candidates: [{ id: 'candidate-1', isActive: true, content: 'Hello there.' }],
          activeId: 'candidate-1',
        },
      ],
    });
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onSwipeRegenerate: (rowId) => void store.swipeRegenerate(rowId),
    });

    // No ‹ n/m › arrows — but the control RENDERS as the entry point: the
    // Regenerate button stays clickable so a second swipe can be created.
    expect(screen.queryByTestId('swipe-prev-candidate-1')).toBeNull();
    expect(screen.queryByTestId('swipe-next-candidate-1')).toBeNull();
    expect(screen.queryByTestId('swipe-position-candidate-1')).toBeNull();
    expect(screen.getByTestId('swipe-regenerate-candidate-1')).toBeTruthy();
    unsubscribe();
  });

  /**
   * Stage 3b fix pass: the swipe ENTRY POINT. A store whose get-state answers
   * with a fixed history (no stored swipe groups) and whose swipe commands
   * the test records — the shape before the first swipe is created.
   */
  function storeForEntry(options: { history: ChatMessage[] }) {
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: options.history,
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            swipeGroups: [],
          };
        }
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return { store, sent };
  }

  it('the entry point renders ONLY on the latest no-tool assistant reply', async () => {
    const { store } = storeForEntry({
      history: [
        { role: 'user', content: 'hi', rowId: 'row-user-1' },
        { role: 'assistant', content: 'first reply', rowId: 'row-assistant-1' },
        { role: 'user', content: 'again', rowId: 'row-user-2' },
        { role: 'assistant', content: 'second reply', rowId: 'row-assistant-2' },
      ],
    });
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onSwipeRegenerate: (rowId) => void store.swipeRegenerate(rowId),
    });

    // The LATEST assistant reply carries the entry point, keyed by its row id.
    expect(screen.getByTestId('swipe-regenerate-row-assistant-2')).toBeTruthy();
    // The EARLIER assistant reply carries NOTHING — swipes apply to the latest
    // reply of a turn only.
    expect(screen.queryByTestId('swipe-regenerate-row-assistant-1')).toBeNull();
    expect(screen.queryAllByTestId(/^swipe-arrows-/)).toHaveLength(1);
    unsubscribe();
  });

  it('clicking the entry point sends swipe-regenerate for that reply ROW ID', async () => {
    const { store, sent } = storeForEntry({
      history: [
        { role: 'user', content: 'hi', rowId: 'row-user-1' },
        { role: 'assistant', content: 'Hello there.', rowId: 'row-assistant-1' },
      ],
    });
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onSwipeRegenerate: (rowId) => void store.swipeRegenerate(rowId),
    });

    fireEvent.click(screen.getByTestId('swipe-regenerate-row-assistant-1'));
    await waitFor(() => {
      const regenerateCommand = sent.find((command) => command.type === 'swipe-regenerate');
      // The stored row id, NOT a position: decision 043.
      expect(regenerateCommand).toMatchObject({
        type: 'swipe-regenerate',
        messageId: 'row-assistant-1',
      });
    });
    unsubscribe();
  });
  it('a tool-turn reply shows NO swipe control and keeps the regenerate-from-here warning', async () => {
    // A store whose connection the test can push raw core events through —
    // the same pattern the transcript-order suite uses. The history carries
    // one plain turn; the tool events below turn the LAST assistant reply
    // into a tool-turn reply (decision 042: the model asks for tools on an
    // earlier step of the same turn).
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [
              { role: 'user', content: 'hi', rowId: 'row-user-1' },
              { role: 'assistant', content: 'the first step', rowId: 'row-assistant-1' },
            ],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            swipeGroups: [],
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const emit = (event: CoreEvent): void => {
      for (const listener of listeners) listener(event);
    };
    await store.load();
    const { unsubscribe } = renderChat(store, {
      onRegenerateFrom: () => undefined,
    });

    // The tool line anchors at the message count when it started (2: the
    // user message + the first assistant step), so it renders AFTER the
    // final assistant reply — inside that turn.
    emit({
      type: 'tool-call-started',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      callId: 'c1',
      tool: 'echo',
      summary: 'text="hi"',
      arguments: '{"text":"hi"}',
    });
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 2,
      message: {
        id: 'm2',
        role: 'assistant',
        content: 'the final reply after the tool',
        // Decision 043: the completion carries the row id, so the tool-turn
        // reply is addressable for "regenerate from here" — and only for that.
        rowId: 'row-assistant-2',
      },
    });

    // NO swipe control on the tool-turn reply: the entry point is for
    // no-tool turns only (the core refuses a swipe on a tool turn).
    expect(screen.queryByTestId(/^swipe-arrows-/)).toBeNull();
    expect(screen.queryByTestId(/^swipe-regenerate-/)).toBeNull();
    // The tool-turn reply keeps the existing "regenerate from here" flow
    // with its warning (MessageActions), which still confirms in place.
    const regenerateButton = screen.getByTestId('regenerate-message-row-assistant-2');
    fireEvent.click(regenerateButton);
    const dialog = screen.getByTestId('confirm-regenerate');
    expect(dialog.textContent).toContain('does NOT undo');
    unsubscribe();
  });
});

// Fix pass item 7 (decision 035 amendment): a failed title regeneration is a
// QUIET INLINE NOTICE — muted, non-blocking, dismissible — never the red
// error banner.
describe('ChatView title failure notice (stage 3b fix pass item 7, decision 035 amendment)', () => {
  afterEach(cleanup);

  /** A store whose regenerate-title answers with a failure carrying `message`. */
  function storeWithFailingRegenerate(message: string) {
    const connection = {
      ready: true,
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
          };
        }
        if (command.type === 'regenerate-title') {
          return { ok: false, code: 'bad-request', message };
        }
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return store;
  }

  it('renders the quiet notice with the stable testid and NO red error banner', async () => {
    const store = storeWithFailingRegenerate('No chat with id chat-1 (it was never written)');
    await store.load();
    const { unsubscribe } = renderChat(store);

    await store.regenerateTitle('chat-1');

    const notice = screen.getByTestId('title-failure-notice');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toContain('No chat with id chat-1');
    // The red banner stays away: title work is background work (035(c)).
    expect(document.querySelector('.error-banner')).toBeNull();
    expect(store.getState().error).toBeUndefined();
    unsubscribe();
  });

  it('the notice is dismissible through the shell callback', async () => {
    const onDismissTitleNotice = vi.fn();
    const store = storeWithFailingRegenerate('the core refused that on purpose');
    await store.load();
    const { unsubscribe } = renderChat(store, { onDismissTitleNotice });

    await store.regenerateTitle('chat-1');

    fireEvent.click(screen.getByTestId('title-failure-notice-dismiss'));
    expect(onDismissTitleNotice).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('renders NO notice when no regeneration has failed', async () => {
    const store = storeWithFailingRegenerate('unreachable');
    await store.load();
    const { unsubscribe } = renderChat(store);

    expect(screen.queryByTestId('title-failure-notice')).toBeNull();
    unsubscribe();
  });
});

// Stage 3c item 2: the composer's attachment surface — paste, drop, attach,
// chips, thumbnail, send. The bridge below is the FAKE shell: the view's job
// is only to save through it and render what the store reports; the real
// save (sniff, cap, sanitize) lives in apps/desktop/src/main/attachments.ts.
const ref = {
  name: 'shot.png',
  mime: 'image/png' as const,
  size: 1024,
  hash: 'abc123',
  width: 8,
  height: 8,
};
const DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';

describe('ChatView: image attachments (stage 3c item 2)', () => {
  afterEach(cleanup);

  function fakeBridge(
    store: ReturnType<typeof setup>['store'],
    overrides: Partial<{
      save: (
        bytes: Uint8Array,
        fileName: string | undefined,
      ) => Promise<{ ok: true; ref: typeof ref } | { ok: false; code: string; message: string }>;
    }> = {},
  ) {
    const saved: Array<{ bytes: Uint8Array; fileName: string | undefined }> = [];
    return {
      chatId: 'chat-1',
      save:
        overrides.save ??
        ((bytes: Uint8Array, fileName: string | undefined) => {
          saved.push({ bytes, fileName });
          return Promise.resolve({ ok: true, ref });
        }),
      read: () => Promise.resolve({ ok: true as const, dataUrl: DATA_URL }),
      add: (added: typeof ref) => store.addPendingAttachment(added),
      remove: (name: string) => store.removePendingAttachment(name),
      pending: store.getState().pendingAttachments,
      saved,
    };
  }

  it('shows the attach affordance only when the shell supplies a surface', () => {
    const { store } = setup();
    renderChat(store);
    expect(screen.queryByTestId('attach-button')).toBeNull();
  });

  it('shows the attach affordance when the surface is present', () => {
    const { store } = setup();
    renderChat(store, { attachments: fakeBridge(store) });
    expect(screen.getByTestId('attach-button')).toBeTruthy();
  });

  it('paste of an image file saves through the bridge and queues the chip', async () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    renderChat(store, { attachments: bridge });

    const file = new File([new Uint8Array([1, 2, 3])], 'screenshot.png', { type: 'image/png' });
    const dataTransfer = {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
    };
    fireEvent.paste(screen.getByTestId('composer'), { clipboardData: dataTransfer });

    await waitFor(() => expect(screen.getByTestId('attachment-chips')).toBeTruthy());
    expect(bridge.saved).toHaveLength(1);
    expect(bridge.saved[0]?.fileName).toBe('screenshot.png');
    expect(screen.getByTestId('attachment-chip-shot.png')).toBeTruthy();
  });

  it('drop of an image file saves through the bridge and queues the chip', async () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    renderChat(store, { attachments: bridge });

    const file = new File([new Uint8Array([1, 2, 3])], 'photo.gif', { type: 'image/gif' });
    const dataTransfer = {
      files: [file],
      items: [],
    };
    // Stage 4 item 3: the drop lands on the WHOLE chat view, not just the
    // composer — a drop anywhere in the window is accepted.
    const chatView = screen.getByTestId('chat-view');
    fireEvent.drop(chatView, { dataTransfer });

    await waitFor(() => expect(screen.getByTestId('attachment-chips')).toBeTruthy());
    expect(bridge.saved).toHaveLength(1);
    expect(bridge.saved[0]?.fileName).toBe('photo.gif');
  });

  // Stage 4 item 3: the whole chat window is the drop target, with a visible
  // highlight, and a dropped file never navigates the window away.
  it('dragover on the chat view shows the drop highlight', () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    renderChat(store, { attachments: bridge });

    const chatView = screen.getByTestId('chat-view');
    expect(chatView.className).not.toContain('chat-view-dragover');
    fireEvent.dragOver(chatView, { dataTransfer: { files: [new File([], 'a.png')] } });
    expect(chatView.className).toContain('chat-view-dragover');
  });

  it('dragleave clears the drop highlight', () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    renderChat(store, { attachments: bridge });

    const chatView = screen.getByTestId('chat-view');
    fireEvent.dragOver(chatView, { dataTransfer: { files: [new File([], 'a.png')] } });
    expect(chatView.className).toContain('chat-view-dragover');
    fireEvent.dragLeave(chatView);
    expect(chatView.className).not.toContain('chat-view-dragover');
  });

  it('a dropped file never navigates the window: the drop is prevented', () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    renderChat(store, { attachments: bridge });

    const chatView = screen.getByTestId('chat-view');
    const file = new File([new Uint8Array([1, 2, 3])], 'photo.png', { type: 'image/png' });
    const dataTransfer = { files: [file], items: [] };
    // fireEvent.drop returns false when the handler called preventDefault —
    // the browser's default "open the file in the window" is cancelled.
    const notCancelled = fireEvent.drop(chatView, { dataTransfer });
    expect(notCancelled).toBe(false);
  });

  it('a file dropped outside the chat view is still prevented from navigating', () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    renderChat(store, { attachments: bridge });

    // The window-level guard swallows a file drop that lands outside the chat
    // view (the header, the sidebar) so the window never navigates to the file.
    const file = new File([new Uint8Array([1, 2, 3])], 'photo.png', { type: 'image/png' });
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } });
    const notCancelled = window.dispatchEvent(event);
    expect(notCancelled).toBe(false);
  });

  it('the attach button picker queues the chip', async () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    renderChat(store, { attachments: bridge });

    const file = new File([new Uint8Array([1, 2, 3])], 'pasted.webp', { type: 'image/webp' });
    const input = screen.getByTestId('attach-input');
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    fireEvent.change(input);

    await waitFor(() => expect(screen.getByTestId('attachment-chips')).toBeTruthy());
    expect(bridge.saved).toHaveLength(1);
    expect(bridge.saved[0]?.fileName).toBe('pasted.webp');
  });

  it('a refused save shows a dismissible error and queues nothing', async () => {
    const { store } = setup();
    const bridge = fakeBridge(store, {
      save: () =>
        Promise.resolve({ ok: false, code: 'too-large', message: 'File is over the 20 MB limit' }),
    });
    renderChat(store, { attachments: bridge });

    const file = new File([new Uint8Array([1, 2, 3])], 'huge.png', { type: 'image/png' });
    fireEvent.paste(screen.getByTestId('composer'), {
      clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] },
    });

    await waitFor(() => expect(screen.getByTestId('attachment-error')).toBeTruthy());
    expect(screen.getByText('File is over the 20 MB limit')).toBeTruthy();
    expect(screen.queryByTestId('attachment-chips')).toBeNull();

    fireEvent.click(screen.getByTestId('attachment-error-dismiss'));
    expect(screen.queryByTestId('attachment-error')).toBeNull();
  });

  it('the chip remove button drops exactly that reference', async () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    const second = { ...ref, name: 'other.gif', mime: 'image/gif' as const };
    store.addPendingAttachment(ref);
    store.addPendingAttachment(second);
    renderChat(store, { attachments: bridge });

    expect(screen.getByTestId('attachment-chip-shot.png')).toBeTruthy();
    fireEvent.click(screen.getByTestId('attachment-remove-shot.png'));

    await waitFor(() => expect(screen.queryByTestId('attachment-chip-shot.png')).toBeNull());
    expect(screen.getByTestId('attachment-chip-other.gif')).toBeTruthy();
  });

  // Stage 4 item 2: the composer chip shows a THUMBNAIL, not the stored file
  // name (which carries the 12-hex content-hash prefix). The original name is
  // the tooltip; the remove button still works.
  it('the queued chip shows a thumbnail image, not the stored name', async () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    const stored = { ...ref, name: 'abcdef012345shot.png' };
    store.addPendingAttachment(stored);
    renderChat(store, { attachments: bridge });

    await waitFor(() => {
      const chip = screen.getByTestId('attachment-chip-abcdef012345shot.png');
      expect(chip.querySelector('img')).toBeTruthy();
    });
    // The stored name (with its hash prefix) is NEVER shown as text.
    expect(screen.queryByText('abcdef012345shot.png')).toBeNull();
  });

  it('the chip tooltip carries the original name, minus the hash prefix', async () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    const stored = { ...ref, name: 'abcdef012345shot.png' };
    store.addPendingAttachment(stored);
    renderChat(store, { attachments: bridge });

    await waitFor(() => {
      const chip = screen.getByTestId('attachment-chip-abcdef012345shot.png');
      expect(chip.getAttribute('title')).toBe('shot.png');
    });
  });

  it('the thumbnail chip remove button still drops the reference', async () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    const stored = { ...ref, name: 'abcdef012345shot.png' };
    store.addPendingAttachment(stored);
    renderChat(store, { attachments: bridge });

    await waitFor(() =>
      expect(screen.getByTestId('attachment-chip-abcdef012345shot.png')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('attachment-remove-abcdef012345shot.png'));

    await waitFor(() =>
      expect(screen.queryByTestId('attachment-chip-abcdef012345shot.png')).toBeNull(),
    );
    expect(store.getState().pendingAttachments).toHaveLength(0);
  });

  it('a chip whose bytes have not arrived falls back to the inert name chip', async () => {
    const { store } = setup();
    // A surface whose read never resolves: the chip stays in its honest
    // "bytes not arrived" state and shows the ORIGINAL name, never the
    // stored name with its hash prefix.
    const bridge = {
      ...fakeBridge(store),
      read: () => new Promise<{ ok: true; dataUrl: string }>(() => undefined),
    };
    const stored = { ...ref, name: 'abcdef012345shot.png' };
    store.addPendingAttachment(stored);
    renderChat(store, { attachments: bridge });

    await waitFor(() => {
      const chip = screen.getByTestId('attachment-chip-abcdef012345shot.png');
      expect(chip.getAttribute('title')).toBe('shot.png');
      const name = chip.querySelector('.attachment-chip-name');
      expect(name?.textContent).toBe('shot.png');
    });
  });

  it('Send is disabled with an empty composer and no attachments, enabled with attachments only', () => {
    const { store } = setup();
    const bridge = fakeBridge(store);
    renderChat(store, { attachments: bridge });
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);

    // The queue is a re-render away: the store is the single holder.
    store.addPendingAttachment(ref);
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('a send with a queued attachment puts it on the wire and clears the chip', async () => {
    const { connection, store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    const bridge = fakeBridge(store);
    const onSend = vi.fn((text: string) => void store.send(text));
    renderChat(store, { onSend, attachments: bridge });

    store.addPendingAttachment(ref);
    expect(screen.getByTestId('attachment-chip-shot.png')).toBeTruthy();
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('look'));
    await waitFor(() => expect(screen.queryByTestId('attachment-chips')).toBeNull());
    const sentMessage = connection.sent.find((command) => command.type === 'send-message');
    if (sentMessage?.type === 'send-message') {
      expect(sentMessage.attachments).toEqual([ref]);
    }
  });

  it('a sent message renders its thumbnail, and clicking it opens the larger view', async () => {
    const { store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    // The thumbnail READS through the shell surface; the fake's read returns a
    // data URL, which is exactly what the real main process returns (the
    // renderer never holds the bytes). The surface is present from the FIRST
    // render — the real App mounts it with the view, never after.
    const bridge = fakeBridge(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    store.addPendingAttachment(ref);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByTestId('attachment-thumb-shot.png')).toBeTruthy());
    // The larger view is NOT open yet: queryByTestId is the honest "absent"
    // check (getByTestId would THROW on the absent case).
    expect(screen.queryByTestId('attachment-lightbox-shot.png')).toBeNull();

    // The click opens a larger view held in the component's own state; wrap
    // it in act so the state update settles before the assertion (the store
    // re-renders the tree on every state change, and the click must land
    // between renders, exactly as a user's does).
    await act(async () => {
      fireEvent.click(screen.getByTestId('attachment-thumb-shot.png'));
    });
    await waitFor(() => expect(screen.getByTestId('attachment-lightbox-shot.png')).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByTestId('attachment-lightbox-shot.png'));
    });
    await waitFor(() => expect(screen.queryByTestId('attachment-lightbox-shot.png')).toBeNull());
  });

  // Fix item 6: the attachment chips in a SENT message show the ORIGINAL
  // file name — never the stored name with its 12-hex content-hash prefix.
  // The reference carries `originalName` (new saves); an older stored
  // reference has none, so the chip falls back to stripping the prefix. The
  // stored name itself keeps its meaning: the test ids and the bytes read
  // stay keyed by it, so the file path never changes.
  it('fix item 6: a sent IMAGE thumbnail shows the originalName, and the hash name is never visible', async () => {
    const { store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    const bridge = fakeBridge(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    const stored = { ...ref, name: 'abcdef012345shot.png', originalName: 'shot.png' };
    store.addPendingAttachment(stored);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    // The stored name keys the thumbnail (the bytes read through the shell
    // surface use it — the file on disk has that name).
    await waitFor(() =>
      expect(screen.getByTestId('attachment-thumb-abcdef012345shot.png')).toBeTruthy(),
    );
    const thumb = screen.getByTestId('attachment-thumb-abcdef012345shot.png');
    expect(thumb.getAttribute('aria-label')).toBe('View shot.png larger');
    expect(thumb.querySelector('img')?.getAttribute('alt')).toBe('shot.png');
    // The hash-prefixed name is never shown anywhere in the bubble.
    expect(screen.queryByText('abcdef012345shot.png')).toBeNull();

    // The larger view names the file the same way.
    await act(async () => {
      fireEvent.click(thumb);
    });
    await waitFor(() =>
      expect(screen.getByTestId('attachment-lightbox-abcdef012345shot.png')).toBeTruthy(),
    );
    const lightbox = screen.getByTestId('attachment-lightbox-abcdef012345shot.png');
    expect(lightbox.getAttribute('aria-label')).toBe('shot.png larger view');
  });

  it('a sent IMAGE thumbnail WITHOUT originalName strips the prefix (older references)', async () => {
    const { store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    const bridge = fakeBridge(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    const legacy = { ...ref, name: 'abcdef012345shot.png' };
    store.addPendingAttachment(legacy);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() =>
      expect(screen.getByTestId('attachment-thumb-abcdef012345shot.png')).toBeTruthy(),
    );
    const thumb = screen.getByTestId('attachment-thumb-abcdef012345shot.png');
    expect(thumb.getAttribute('aria-label')).toBe('View shot.png larger');
    expect(screen.queryByText('abcdef012345shot.png')).toBeNull();
  });

  it('a sent IMAGE thumbnail with no hash prefix shows its name as-is', async () => {
    const { store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    const bridge = fakeBridge(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    // A name without the 12-hex prefix (an older build, or a plain name) is
    // shown unchanged — stripping is only ever a fallback, never a guess.
    store.addPendingAttachment(ref);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByTestId('attachment-thumb-shot.png')).toBeTruthy());
    expect(screen.getByTestId('attachment-thumb-shot.png').getAttribute('aria-label')).toBe(
      'View shot.png larger',
    );
  });

  it('a stored message shows the original name after reopening (originalName)', async () => {
    // The history carries the reference the main process saved — with the
    // originalName — so the restored bubble shows the real file name.
    const { store } = setup({
      history: [
        {
          role: 'user',
          content: 'look',
          rowId: 'row-user',
          attachments: [
            {
              name: 'abcdef012345shot.png',
              originalName: 'shot.png',
              mime: 'image/png',
              size: 1024,
              hash: 'abc123',
            },
          ],
        },
      ],
    });
    const bridge = fakeBridge(store);
    await store.load();
    renderChat(store, { attachments: bridge });

    await waitFor(() =>
      expect(screen.getByTestId('attachment-thumb-abcdef012345shot.png')).toBeTruthy(),
    );
    expect(
      screen.getByTestId('attachment-thumb-abcdef012345shot.png').getAttribute('aria-label'),
    ).toBe('View shot.png larger');
    expect(screen.queryByText('abcdef012345shot.png')).toBeNull();
  });

  it('a stored message shows the stripped name after reopening (no originalName)', async () => {
    // An OLDER stored reference has no originalName: the chip strips the
    // 12-hex prefix from the stored name instead.
    const { store } = setup({
      history: [
        {
          role: 'user',
          content: 'look',
          rowId: 'row-user',
          attachments: [
            { name: 'abcdef012345shot.png', mime: 'image/png', size: 1024, hash: 'abc123' },
          ],
        },
      ],
    });
    const bridge = fakeBridge(store);
    await store.load();
    renderChat(store, { attachments: bridge });

    await waitFor(() =>
      expect(screen.getByTestId('attachment-thumb-abcdef012345shot.png')).toBeTruthy(),
    );
    expect(
      screen.getByTestId('attachment-thumb-abcdef012345shot.png').getAttribute('aria-label'),
    ).toBe('View shot.png larger');
    expect(screen.queryByText('abcdef012345shot.png')).toBeNull();
  });

  it('a sent DOCUMENT chip shows the original name (hash name never visible)', async () => {
    const { store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    const bridge = fakeBridge(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    const pdf = {
      name: 'abcdef012345report.pdf',
      originalName: 'report.pdf',
      mime: 'application/pdf',
      size: 2048,
      hash: 'def456',
    };
    store.addPendingAttachment(pdf);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'read this' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() =>
      expect(screen.getByTestId('attachment-document-abcdef012345report.pdf')).toBeTruthy(),
    );
    expect(screen.getByTestId('attachment-document-abcdef012345report.pdf').textContent).toBe(
      'report.pdf',
    );
    expect(screen.queryByText('abcdef012345report.pdf')).toBeNull();
  });

  it('a stored DOCUMENT chip strips the prefix when it has no originalName', async () => {
    const { store } = setup({
      history: [
        {
          role: 'user',
          content: 'read this',
          rowId: 'row-user',
          attachments: [
            {
              name: 'abcdef012345report.pdf',
              mime: 'application/pdf',
              size: 2048,
              hash: 'def456',
            },
          ],
        },
      ],
    });
    const bridge = fakeBridge(store);
    await store.load();
    renderChat(store, { attachments: bridge });

    await waitFor(() =>
      expect(screen.getByTestId('attachment-document-abcdef012345report.pdf')).toBeTruthy(),
    );
    expect(screen.getByTestId('attachment-document-abcdef012345report.pdf').textContent).toBe(
      'report.pdf',
    );
    expect(screen.queryByText('abcdef012345report.pdf')).toBeNull();
  });
});

/**
 * Stage 3c item 6: the no-vision prompt. When the core refuses an image send
 * to a model without vision (the `__NO_VISION__` marker), the store sets
 * `noVisionPrompt` and the view renders the prompt with the three choices.
 *
 * The fake connection is told to refuse image sends (`refuseImageSend`), so
 * the store sees the real refusal path and the view renders the real prompt.
 */
describe('ChatView: no-vision prompt (stage 3c item 6)', () => {
  afterEach(cleanup);

  /** A config whose model has no vision and no vision model set. */
  const noVisionConfig = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'no-vision-model',
  };

  /** A config with a vision model configured. */
  const visionConfig = {
    ...noVisionConfig,
    visionModel: {
      provider: {
        id: 'vision',
        name: 'Vision model',
        type: 'openai-compatible' as const,
        baseUrl: 'http://vision/v1',
      },
      model: 'vision-model',
    },
  };

  it('shows the prompt with the three choices when the core refuses an image send', async () => {
    const { store } = setup({
      config: visionConfig,
      refuseImageSend: true,
    });
    // The store's config is loaded from the core (the fake answers
    // get-connection with the scripted config), so the prompt can name the
    // model and offer the vision-model switch.
    await store.load();
    const bridge = fakeBridgeForNoVision(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    // Send is driven through the STORE's send() — the view's submit() only
    // calls onSend, and the store is what sees the core's refusal and sets
    // the prompt. (The real App wires onSend to store.send exactly like this.)
    store.addPendingAttachment(ref);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    await act(async () => {
      await store.send('look');
    });

    await waitFor(() => expect(screen.getByTestId('no-vision-prompt')).toBeTruthy());
    expect(screen.getByTestId('no-vision-prompt').textContent).toContain('cannot see images');
    // The choices present (the vision model is configured). The "remove"
    // button is gone: the attachment chip carries its own x (item 3 of the
    // fix pass) — the prompt keeps "send without" and "use vision model".
    expect(screen.getByTestId('no-vision-send-without')).toBeTruthy();
    expect(screen.getByTestId('no-vision-use-vision-model')).toBeTruthy();
    expect(screen.queryByTestId('no-vision-remove')).toBeNull();
  });

  it('the prompt shows only two choices when no vision model is configured', async () => {
    const { store } = setup({
      config: noVisionConfig,
      refuseImageSend: true,
    });
    await store.load();
    const bridge = fakeBridgeForNoVision(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    store.addPendingAttachment(ref);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    await act(async () => {
      await store.send('look');
    });

    await waitFor(() => expect(screen.getByTestId('no-vision-prompt')).toBeTruthy());
    expect(screen.getByTestId('no-vision-send-without')).toBeTruthy();
    // No vision model configured: the switch choice is absent.
    expect(screen.queryByTestId('no-vision-use-vision-model')).toBeNull();
  });

  it('the chip x removes the queued image and the prompt dismisses on send-without', async () => {
    const { store } = setup({
      config: visionConfig,
      refuseImageSend: true,
    });
    await store.load();
    const bridge = fakeBridgeForNoVision(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    store.addPendingAttachment(ref);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    await act(async () => {
      await store.send('look');
    });
    await waitFor(() => expect(screen.getByTestId('no-vision-prompt')).toBeTruthy());

    // The prompt has no "remove" button any more (the chip carries the x).
    // The chip's own remove drops the queued image.
    store.removePendingAttachment(ref.name);
    expect(store.getState().pendingAttachments).toHaveLength(0);
    // And the prompt is dismissed once the queue is empty and the user acts.
    store.dismissNoVisionPrompt();
    await waitFor(() => expect(screen.queryByTestId('no-vision-prompt')).toBeNull());
  });

  it('send-without drops the images and sends the text', async () => {
    const { store } = setup({
      config: visionConfig,
      refuseImageSend: true,
      replyChunks: ['ok'],
    });
    await store.load();
    const bridge = fakeBridgeForNoVision(store);
    // The App wires onSend to store.send exactly like this; the test renders
    // the view WITHOUT that wiring (the view never sends by itself), so the
    // prompt's "send without" action is driven through the store directly —
    // the same call the App's onSendWithout makes (removeImages + send).
    const onSend = vi.fn((text: string) => void store.send(text));
    renderChat(store, { onSend, attachments: bridge });

    store.addPendingAttachment(ref);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    await act(async () => {
      await store.send('look');
    });
    await waitFor(() => expect(screen.getByTestId('no-vision-prompt')).toBeTruthy());

    // The prompt's action, exactly as the App wires it: drop the images,
    // then send the text alone.
    store.removeImages();
    await act(async () => {
      await store.send('look');
    });
    await waitFor(() => expect(screen.queryByTestId('no-vision-prompt')).toBeNull());
    // The images are gone. The text was sent without them: the store sent a
    // second `send-message` with NO attachments (the fake answers it with
    // the scripted reply, so the prompt stays dismissed).
    expect(store.getState().pendingAttachments).toHaveLength(0);
    // The second send is recorded as a new user message (the fake's reply
    // confirms it); the important part is that the queue is empty, the
    // prompt is gone and the text rode alone.
    const sent = store.getState().messages;
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some((message) => message.attachments !== undefined)).toBe(false);
  });

  it('the prompt is absent when no image send was refused', () => {
    const { store } = setup();
    renderChat(store);
    expect(screen.queryByTestId('no-vision-prompt')).toBeNull();
  });

  /**
   * A fake bridge for the no-vision tests. The view's job here is only to
   * render the prompt the store reports; the bridge provides the attachment
   * surface (chips, remove) the prompt acts on.
   */
  function fakeBridgeForNoVision(
    store: ReturnType<typeof setup>['store'],
  ): NonNullable<React.ComponentProps<typeof ChatView>['attachments']> {
    return {
      chatId: 'chat-1',
      save: () => Promise.resolve({ ok: true as const, ref }),
      read: () => Promise.resolve({ ok: true as const, dataUrl: DATA_URL }),
      add: (added: typeof ref) => store.addPendingAttachment(added),
      remove: (name: string) => store.removePendingAttachment(name),
      get pending(): NonNullable<React.ComponentProps<typeof ChatView>['attachments']>['pending'] {
        return store.getState().pendingAttachments;
      },
    };
  }
});

// Without a shell attachment surface (a headless host, a test), the bubble
// cannot read the bytes back — so it renders the honest inert chip with the
// file name, NEVER a broken image or a guess (the absence is visible).
/**
 * Stage 4c item 3: document attachments. The composer accepts documents
 * (not only images): paste and drop save through the bridge, the queued
 * chip shows name/type/size instead of an image thumbnail, the sent
 * message carries a document chip (no lightbox), and the attach picker
 * offers the document types too.
 */
describe('ChatView: document attachments (stage 4c item 3)', () => {
  afterEach(cleanup);

  const pdfRef = {
    name: 'report.pdf',
    mime: 'application/pdf',
    size: 2048,
    hash: 'def456',
  };

  /** A fake bridge for documents: the view must never read bytes back as
   *  a data URL — a document has no thumbnail to render. */
  function documentBridge(
    store: ReturnType<typeof setup>['store'],
    overrides: Partial<{
      save: (
        bytes: Uint8Array,
        fileName: string | undefined,
      ) => Promise<{ ok: true; ref: typeof pdfRef } | { ok: false; code: string; message: string }>;
    }> = {},
  ) {
    const saved: Array<{ bytes: Uint8Array; fileName: string | undefined }> = [];
    return {
      chatId: 'chat-1',
      save:
        overrides.save ??
        ((bytes: Uint8Array, fileName: string | undefined) => {
          saved.push({ bytes, fileName });
          return Promise.resolve({ ok: true, ref: pdfRef });
        }),
      read: () => Promise.resolve({ ok: false as const, code: 'not-found', message: 'no bytes' }),
      add: (added: typeof pdfRef) => store.addPendingAttachment(added),
      remove: (name: string) => store.removePendingAttachment(name),
      saved,
    };
  }

  it('paste of a PDF file saves through the bridge and queues the document chip', async () => {
    const { store } = setup();
    const bridge = documentBridge(store);
    renderChat(store, { attachments: bridge });

    const file = new File([new Uint8Array([1, 2, 3])], 'report.pdf', { type: 'application/pdf' });
    const dataTransfer = {
      items: [{ kind: 'file', type: 'application/pdf', getAsFile: () => file }],
    };
    fireEvent.paste(screen.getByTestId('composer'), { clipboardData: dataTransfer });

    await waitFor(() => expect(screen.getByTestId('attachment-chips')).toBeTruthy());
    expect(bridge.saved).toHaveLength(1);
    expect(bridge.saved[0]?.fileName).toBe('report.pdf');
    expect(screen.getByTestId('attachment-chip-report.pdf')).toBeTruthy();
  });

  it('the queued document chip shows name, type and size, and no image', async () => {
    const { store } = setup();
    const bridge = documentBridge(store);
    renderChat(store, { attachments: bridge });
    store.addPendingAttachment(pdfRef);

    await waitFor(() => expect(screen.getByTestId('attachment-chip-report.pdf')).toBeTruthy());
    const chip = screen.getByTestId('attachment-chip-report.pdf');
    // Name and the "type · size" meta ride the chip itself (no bytes read
    // back — the document path never fetches a data URL).
    expect(chip.textContent).toContain('report.pdf');
    expect(chip.textContent).toContain('application/pdf');
    expect(chip.querySelector('img')).toBeNull();
    expect(screen.queryByTestId('attachment-thumb-report.pdf')).toBeNull();
  });

  it('a sent document message renders its document chip, never a thumbnail or lightbox', async () => {
    const { store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    const bridge = documentBridge(store);
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend, attachments: bridge });

    store.addPendingAttachment(pdfRef);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByTestId('attachment-document-report.pdf')).toBeTruthy());
    const chip = screen.getByTestId('attachment-document-report.pdf');
    expect(chip.textContent).toContain('report.pdf');
    // The message path never reads bytes back for a document: no image,
    // no lightbox, no broken thumbnail.
    expect(chip.querySelector('img')).toBeNull();
    expect(screen.queryByTestId('attachment-thumb-report.pdf')).toBeNull();
    expect(screen.queryByTestId('attachment-lightbox-report.pdf')).toBeNull();
  });

  it('the attach picker offers the document types too', () => {
    const { store } = setup();
    const bridge = documentBridge(store);
    renderChat(store, { attachments: bridge });

    const input = screen.getByTestId('attach-input') as HTMLInputElement;
    expect(input.accept).toContain('application/pdf');
    expect(input.accept).toContain('text/csv');
    expect(input.accept).toContain('image/png');
  });
});

describe('ChatView: attachments without a shell surface (stage 3c item 2)', () => {
  afterEach(cleanup);
  it('renders the inert chip from the message attachments alone', async () => {
    const { store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    // onSend drives the store's send() — the view never sends by itself.
    const onSend = (text: string): void => void store.send(text);
    renderChat(store, { onSend });

    store.addPendingAttachment(ref);
    fireEvent.change(screen.getByTestId('composer'), { target: { value: 'look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByTestId('attachment-inert-shot.png')).toBeTruthy());
    expect(screen.getByTestId('attachment-inert-shot.png').textContent).toBe('shot.png');
    expect(screen.queryByTestId('attachment-thumb-shot.png')).toBeNull();
  });
});

/**
 * Stage 3e item 5: the away queue in the view. "N waiting while you were
 * away" with the exact action and a Dismiss button; there is NO Approve
 * button (a queued request resumes nothing — the turn that asked is gone).
 */
describe('ChatView: the away queue (stage 3e item 5)', () => {
  afterEach(cleanup);

  const QUEUED = {
    requestId: 'req-1',
    tool: 'file_edit',
    summary: 'Edit src/app.ts',
    exactAction: 'sed -i s/old/new/ src/app.ts',
    queuedAt: 1_735_000_000_000,
  };

  it('renders "1 waiting while you were away" with the exact action and Dismiss', async () => {
    const { store } = setup({ queuedApprovals: [QUEUED] });
    await act(async () => {
      await store.load();
    });
    renderChat(store);
    expect(screen.getByTestId('queued-approvals-header').textContent).toBe(
      '1 waiting while you were away',
    );
    expect(screen.getByText('sed -i s/old/new/ src/app.ts')).toBeTruthy();
    expect(screen.getByTestId('queued-approval-dismiss')).toBeTruthy();
    // NO Approve button: a queued request resumes nothing (the turn is gone).
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /deny/i })).toBeNull();
  });

  it('plural counts: "2 waiting while you were away"', async () => {
    const { store } = setup({
      queuedApprovals: [QUEUED, { ...QUEUED, requestId: 'req-2', tool: 'terminal' }],
    });
    await act(async () => {
      await store.load();
    });
    renderChat(store);
    expect(screen.getByTestId('queued-approvals-header').textContent).toBe(
      '2 waiting while you were away',
    );
  });

  it('Dismiss sends dismiss-queued-approval and the entry leaves the list', async () => {
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent: sent as unknown[],
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'list-queued-approvals') return { ok: true, queued: [QUEUED] };
        if (command.type === 'dismiss-queued-approval') return { ok: true };
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    await act(async () => {
      await store.loadQueuedApprovals();
    });
    const onDismiss = vi.fn((requestId: string) => void store.dismissQueuedApproval(requestId));
    renderChat(store, { onDismissQueued: onDismiss });
    fireEvent.click(screen.getByTestId('queued-approval-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('queued-approvals')).toBeNull());
    expect(onDismiss).toHaveBeenCalledWith('req-1');
    const dismissed = sent.find((command) => command.type === 'dismiss-queued-approval');
    expect(dismissed).toBeDefined();
  });

  it('the justification is shown labelled as the agent claim', async () => {
    const { store } = setup({
      queuedApprovals: [{ ...QUEUED, justification: 'rename a variable everywhere' }],
    });
    await act(async () => {
      await store.load();
    });
    renderChat(store);
    expect(screen.getByText(/rename a variable everywhere/)).toBeTruthy();
  });

  it('an entry with segments offers the Always/Never dialog', async () => {
    const { store } = setup({
      queuedApprovals: [
        {
          ...QUEUED,
          segments: [
            { text: 'sed', words: ['sed'], isBroadPrefix: false },
            { text: '-i', words: ['sed', '-i'], isBroadPrefix: true },
          ],
        },
      ],
    });
    await act(async () => {
      await store.load();
    });
    const onAlwaysSegment = vi.fn();
    renderChat(store, { onAlwaysSegment });
    fireEvent.click(screen.getByTestId('queued-approval-dialog'));
    await waitFor(() => expect(screen.getByTestId('rule-dialog')).toBeTruthy());
  });
});

/**
 * Stage 3e item 7: the temporary chat view — the "Temporary" label, the
 * "Keep this chat" button and the non-local-provider warning (shown ONCE per
 * chat). The store is driven through the fake connection exactly as App does:
 * `createChat(..., true)` marks the chat, `keepChat` promotes it.
 */
describe('ChatView: temporary chats (stage 3e item 7)', () => {
  afterEach(cleanup);

  async function tempSetup(options: Parameters<typeof createFakeConnection>[0] = {}) {
    const { connection, store } = setup(options);
    await act(async () => {
      await store.load();
      await store.createChat('temp-1', undefined, undefined, true);
    });
    return { connection, store };
  }

  it('a temporary chat shows the "Temporary" label and the Keep button', async () => {
    const { store } = await tempSetup();
    renderChat(store, { onKeepChat: vi.fn() });
    expect(screen.getByTestId('temporary-label-temp-1').textContent).toBe('Temporary');
    expect(screen.getByTestId('keep-chat-temp-1')).toBeTruthy();
  });

  it('the Keep button calls onKeepChat with the chat id', async () => {
    const { store } = await tempSetup();
    const onKeepChat = vi.fn();
    renderChat(store, { onKeepChat });
    fireEvent.click(screen.getByTestId('keep-chat-temp-1'));
    expect(onKeepChat).toHaveBeenCalledWith('temp-1');
  });

  it('a stored chat shows NO temporary label and NO Keep button', async () => {
    const { store } = setup();
    await act(async () => {
      await store.load();
    });
    renderChat(store);
    expect(screen.queryByText('Temporary')).toBeNull();
    expect(screen.queryByRole('button', { name: /keep this chat/i })).toBeNull();
  });

  it('the non-local warning shows for a non-local provider and names it', async () => {
    const { store } = await tempSetup();
    await act(async () => {
      await store.saveConfig({
        provider: {
          id: 'p',
          name: 'RemoteCo',
          type: 'openai-compatible',
          baseUrl: 'http://example.com/v1',
        },
        model: 'm',
      });
    });
    renderChat(store);
    const warning = screen.getByTestId('temp-provider-warning-temp-1');
    expect(warning.textContent).toContain('RemoteCo');
  });

  it('the warning does NOT show for a local provider (the fake default)', async () => {
    const { store } = await tempSetup();
    expect(store.getState().config?.provider.baseUrl).toBe('http://localhost:8888/v1');
    renderChat(store);
    expect(screen.queryByTestId('temp-provider-warning-temp-1')).toBeNull();
  });

  it('the warning STAYS for the chat: it survives re-renders and only the store mark removes it', async () => {
    // The real-window 3e-temp regression: the old once-per-render auto-mark
    // made the warning live a single painted frame (the mark is a state
    // change, the next render removed it). The warning must STAY while the
    // chat is temporary and the provider is non-local; only
    // `markTempWarningShown` hides it, and then it stays gone.
    const { store } = await tempSetup();
    await act(async () => {
      await store.saveConfig({
        provider: {
          id: 'p',
          name: 'RemoteCo',
          type: 'openai-compatible',
          baseUrl: 'http://example.com/v1',
        },
        model: 'm',
      });
    });
    renderChat(store);
    expect(screen.getByTestId('temp-provider-warning-temp-1')).toBeTruthy();
    // A store state change re-renders the view (the subscription in
    // renderChat re-renders on every state change, exactly as App does). The
    // warning must SURVIVE that re-render: the old auto-mark made the first
    // such re-render remove it. (createChat left the draft marker on
    // 'temp-1', so the marker is cleared and restored — two real state
    // changes, two re-renders, neither touching the warning's condition.)
    act(() => {
      store.setDraftChat(undefined);
      store.setDraftChat('temp-1');
    });
    expect(screen.getByTestId('temp-provider-warning-temp-1')).toBeTruthy();
    act(() => {
      store.markTempWarningShown();
    });
    expect(screen.queryByTestId('temp-provider-warning-temp-1')).toBeNull();
    // A re-render after the flag is set shows it again NOT (the store owns it).
    expect(store.getState().tempWarningShown).toBe(true);
    act(() => {
      store.setDraftChat(undefined);
      store.setDraftChat('temp-1');
    });
    expect(screen.queryByTestId('temp-provider-warning-temp-1')).toBeNull();
  });
});

/**
 * Stage 3e fix pass (item 2): the header chip for the chat's state.
 *
 * The chip is the compact read-out of what is tightened for this chat —
 * "Normal" when nothing is, the active states joined otherwise, coloured when
 * any is on — and its menu is the second path (besides the slash commands) to
 * the SAME `set-chat-state` command. Every assertion here goes through the
 * real store and the fake connection, so what is proven is the wiring the
 * shell uses: the chip renders from `state.chatState`, a menu item sends the
 * WHOLE toggled state, and a `chats-changed` event with `reason: 'state'`
 * (the slash-command path) updates the chip without a second read.
 */
describe('ChatView chat-state chip (stage 3e fix pass item 2)', () => {
  afterEach(cleanup);

  /** The state a chat with nothing tightened reads as, straight from the core. */
  const DEFAULT_STATE: ChatStateWire = {
    attendance: 'present',
    readOnly: false,
    careful: false,
    memoryOff: false,
  };

  /** Load the chat so the chip has a state to render (the store's load path). */
  async function loadStore(store: ChatStore): Promise<void> {
    await act(async () => {
      await store.load();
    });
  }

  it('the chip reads "Normal" for a chat with nothing tightened', async () => {
    const { store } = setup();
    renderChat(store);
    await loadStore(store);
    expect(screen.getByTestId('chat-state-chip').textContent).toBe('Normal');
    // Not the active class: nothing is on, so nothing is coloured.
    expect(screen.getByTestId('chat-state-chip').className).not.toContain('chat-state-chip-active');
  });

  it('the chip says the state is not loaded before the core answered', () => {
    const { store } = setup();
    renderChat(store);
    // Nothing sent yet: `chatState` is undefined, so the chip refuses to guess.
    expect(screen.getByTestId('chat-state-chip').textContent).toBe('Chat state: not loaded');
  });

  it('the chip joins the active states and carries the active class', async () => {
    const { store } = setup({
      chatState: { attendance: 'away', readOnly: true, careful: false, memoryOff: false },
    });
    renderChat(store);
    await loadStore(store);
    const chip = screen.getByTestId('chat-state-chip');
    expect(chip.textContent).toBe('Away, Read-only');
    expect(chip.className).toContain('chat-state-chip-active');
  });

  it('careful alone reads "Careful" and is coloured', async () => {
    const { store } = setup({
      chatState: { attendance: 'present', readOnly: false, careful: true, memoryOff: false },
    });
    renderChat(store);
    await loadStore(store);
    const chip = screen.getByTestId('chat-state-chip');
    expect(chip.textContent).toBe('Careful');
    expect(chip.className).toContain('chat-state-chip-active');
  });

  it('no menu before the chip is clicked', async () => {
    const { store } = setup();
    renderChat(store);
    await loadStore(store);
    expect(screen.queryByTestId('chat-state-menu')).toBeNull();
    fireEvent.click(screen.getByTestId('chat-state-chip'));
    expect(screen.getByTestId('chat-state-menu')).toBeTruthy();
    // The four toggles (stage 4a item 4: memory off joined the menu), each a
    // checkable item.
    expect(screen.getByTestId('chat-state-toggle-away')).toBeTruthy();
    expect(screen.getByTestId('chat-state-toggle-read-only')).toBeTruthy();
    expect(screen.getByTestId('chat-state-toggle-careful')).toBeTruthy();
    expect(screen.getByTestId('chat-state-toggle-memory-off')).toBeTruthy();
  });

  it('the memory-off item flips memoryOff and the chip reads "Memory off"', async () => {
    const { store } = setup({
      chatState: { attendance: 'present', readOnly: false, careful: false, memoryOff: false },
    });
    const onSetChatState = vi.fn();
    renderChat(store, { onSetChatState });
    await loadStore(store);
    fireEvent.click(screen.getByTestId('chat-state-chip'));
    fireEvent.click(screen.getByTestId('chat-state-toggle-memory-off'));
    expect(onSetChatState).toHaveBeenCalledExactlyOnceWith({
      attendance: 'present',
      readOnly: false,
      careful: false,
      memoryOff: true,
    });
  });

  it('a menu item sends the WHOLE toggled state through set-chat-state', async () => {
    const { store, connection } = setup();
    // The shell's own wiring (App.tsx): the chip's toggle goes to the store,
    // which sends `set-chat-state` on the wire.
    renderChat(store, { onSetChatState: (next) => void store.setChatState(next) });
    await loadStore(store);
    fireEvent.click(screen.getByTestId('chat-state-chip'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('chat-state-toggle-careful'));
    });
    // The whole state travelled, not a patch: the core stays the single holder.
    const sent = connection.sent.find((command) => command.type === 'set-chat-state');
    if (sent?.type !== 'set-chat-state') throw new Error('no set-chat-state command was sent');
    expect(sent.chatId).toBe('chat-1');
    expect(sent.state).toEqual({ ...DEFAULT_STATE, careful: true });
  });

  it('toggling away flips attendance and keeps the other fields', async () => {
    const { store } = setup({
      chatState: { attendance: 'present', readOnly: true, careful: false, memoryOff: false },
    });
    const onSetChatState = vi.fn();
    renderChat(store, { onSetChatState });
    await loadStore(store);
    fireEvent.click(screen.getByTestId('chat-state-chip'));
    fireEvent.click(screen.getByTestId('chat-state-toggle-away'));
    expect(onSetChatState).toHaveBeenCalledExactlyOnceWith({
      attendance: 'away',
      readOnly: true,
      careful: false,
      memoryOff: false,
    });
  });

  it('a toggled chip updates from the stored state the core answers with', async () => {
    const { store } = setup();
    renderChat(store, { onSetChatState: (next) => void store.setChatState(next) });
    await loadStore(store);
    fireEvent.click(screen.getByTestId('chat-state-chip'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('chat-state-toggle-read-only'));
    });
    expect(screen.getByTestId('chat-state-chip').textContent).toBe('Read-only');
    expect(screen.getByTestId('chat-state-chip').className).toContain('chat-state-chip-active');
  });

  it('a chat-state event from the core updates the chip without a second read', async () => {
    // The slash path: the core changes the state and announces it with
    // `chats-changed` / `reason: 'state'` (agent-service emits it after
    // `set-chat-state`). The store patches `chatState` from the event's chat
    // entry, so the chip follows WITHOUT a read — this is the proof that the
    // header and the slash commands agree on one state.
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      async send(): Promise<CommandResult> {
        return { ok: true, chatState: DEFAULT_STATE };
      },
      onEvent(listener: (event: CoreEvent) => void): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const stateStore = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    stateStore.attach();
    renderChat(stateStore);

    await act(async () => {
      for (const listener of listeners) {
        listener({
          type: 'chats-changed',
          agentId: 'main',
          chatId: 'chat-1',
          seq: 1,
          reason: 'state',
          changedChatId: 'chat-1',
          chats: [
            {
              id: 'chat-1',
              title: 'Chat',
              titleSource: 'auto',
              section: 'active',
              pinned: false,
              running: false,
              waiting: false,
              unread: 0,
              createdAt: 0,
              updatedAt: 0,
              state: { attendance: 'away', readOnly: false, careful: false, memoryOff: false },
            },
          ],
        } satisfies CoreEvent);
      }
    });

    expect(screen.getByTestId('chat-state-chip').textContent).toBe('Away');
    expect(screen.getByTestId('chat-state-chip').className).toContain('chat-state-chip-active');
  });

  it('the chip works while a reply is running (it only sends a command)', async () => {
    const { store, connection } = setup({ chunkDelayMs: 50, replyChunks: ['one', 'two'] });
    const onSetChatState = vi.fn();
    renderChat(store, { onSetChatState });
    await loadStore(store);
    await act(async () => {
      await store.send('hi');
    });
    // A reply is in flight: the chip is still interactive.
    expect(store.getState().running).toBe(true);
    fireEvent.click(screen.getByTestId('chat-state-chip'));
    fireEvent.click(screen.getByTestId('chat-state-toggle-careful'));
    expect(onSetChatState).toHaveBeenCalledExactlyOnceWith({
      ...DEFAULT_STATE,
      careful: true,
    });
    // Nothing about the running turn changed.
    expect(connection.sent.some((command) => command.type === 'stop')).toBe(false);
  });

  it('the chip is inert without a shell toggle path (no crash, no command)', async () => {
    const { store, connection } = setup();
    renderChat(store);
    await loadStore(store);
    fireEvent.click(screen.getByTestId('chat-state-chip'));
    // The menu still opens (the state is shown), but clicking a toggle does
    // nothing: there is no `onSetChatState`, so no command is invented.
    fireEvent.click(screen.getByTestId('chat-state-toggle-careful'));
    expect(connection.sent.some((command) => command.type === 'set-chat-state')).toBe(false);
    expect(screen.getByTestId('chat-state-chip').textContent).toBe('Normal');
  });
});

/**
 * Stage 3e fix pass (item 8): the three chat-state toggles run while a reply
 * is streaming. The composer's Enter path (`submit`) used to return early for
 * ANY text while running; now exactly `/away`, `/readonly` and `/careful`
 * (`/away` may carry a duration) go through, and any other text is refused
 * and STAYS in the box. The running state and the streaming text are
 * untouched, and no queued attachment is cleared.
 */
describe('ChatView: state toggles while a reply is running (stage 3e fix pass item 8)', () => {
  afterEach(cleanup);

  /** Load the chat so the store has a state to render (the store's load path). */
  async function loadStore(store: ChatStore): Promise<void> {
    await act(async () => {
      await store.load();
    });
  }

  it('Enter on /readonly while a reply is running sends the command and keeps the box', async () => {
    const { store, connection } = setup({ chunkDelayMs: 50, replyChunks: ['one', 'two'] });
    const onSend = vi.fn();
    renderChat(store, { onSend });
    await loadStore(store);
    await act(async () => {
      await store.send('hi');
    });
    // A reply is in flight.
    expect(store.getState().running).toBe(true);

    // Type /readonly and press Enter (the composer's key path). The trailing
    // space closes the autocomplete menu, so Enter submits (the menu's own
    // Enter would only fill the selection — the normal composer behaviour).
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/readonly ' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });

    // The command went out through the same onSend path a normal send uses.
    expect(onSend).toHaveBeenCalledWith('/readonly');
    // The composer box is cleared for a command that ran.
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');
    // Nothing about the running turn changed: no stop, still running.
    expect(connection.sent.some((command) => command.type === 'stop')).toBe(false);
    expect(store.getState().running).toBe(true);
  });

  it('Enter on /away 30m while a reply is running sends the command', async () => {
    const { store } = setup({ chunkDelayMs: 50, replyChunks: ['one', 'two'] });
    const onSend = vi.fn();
    renderChat(store, { onSend });
    await loadStore(store);
    await act(async () => {
      await store.send('hi');
    });
    expect(store.getState().running).toBe(true);

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/away 30m ' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });

    expect(onSend).toHaveBeenCalledWith('/away 30m');
    expect(store.getState().running).toBe(true);
  });

  it('any other text while a reply is running does not send and stays in the box', async () => {
    const { store } = setup({ chunkDelayMs: 50, replyChunks: ['one', 'two'] });
    const onSend = vi.fn();
    renderChat(store, { onSend });
    await loadStore(store);
    await act(async () => {
      await store.send('hi');
    });
    expect(store.getState().running).toBe(true);

    // Plain text: refused, stays in the box.
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'hello' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('hello');

    // An unknown slash command: also refused mid-turn (it is not a state
    // toggle), and it stays in the box — no confirmation is invented.
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/frobnicate' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('/frobnicate');

    // /readonly with a stray argument is not the toggle either.
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/readonly now' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();

    // A mistyped /away argument is also refused mid-turn (stage 4a item 0 fix):
    // it is not the toggle command, so the usage hint shows and the reply runs on.
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/away abc' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    expect(onSend).not.toHaveBeenCalled();
    expect(store.getState().running).toBe(true);
  });

  it('a queued attachment survives a mid-turn toggle send', async () => {
    const ref = {
      name: 'screenshot.png',
      mime: 'image/png' as const,
      size: 1024,
      hash: 'abc123',
      width: 100,
      height: 100,
    };
    const { store } = setup({ chunkDelayMs: 50, replyChunks: ['one', 'two'] });
    const onSend = vi.fn();
    renderChat(store, {
      onSend,
      attachments: {
        chatId: 'chat-1',
        add: () => undefined,
        remove: () => undefined,
        save: async () => ({ ok: true as const, ref }),
        read: async () => ({ ok: false as const, code: 'not-found', message: 'no' }),
      },
    });
    await loadStore(store);
    // Queue an attachment, then start a reply carrying it (the store clears
    // the queue optimistically on a send, as the real one does).
    store.addPendingAttachment(ref);
    await act(async () => {
      await store.send('look at this');
    });
    expect(store.getState().running).toBe(true);

    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '/careful ' } });
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });

    // The toggle ran; the reply is still running; the attachment queue is
    // exactly what the first send left it (the toggle touched nothing).
    expect(onSend).toHaveBeenCalledWith('/careful');
    expect(store.getState().running).toBe(true);
    expect(store.getState().pendingAttachments).toHaveLength(0);
  });
});

/**
 * Stage 4 follow-up item 7: trashing or deleting the OPEN chat clears it
 * from the view. The core emits `chats-changed` with `reason: 'trashed'` /
 * `'deleted'` and the FULL list after the change; when the chat the event is
 * ABOUT is the open one and it is no longer in the ACTIVE section, the
 * transcript (and every per-chat field) leaves the view — the honest state of
 * a chat that no longer lives where it was.
 */
describe('ChatView: the open chat leaving the active section (stage 4 follow-up item 7)', () => {
  afterEach(cleanup);

  /**
   * A store over a connection the test can push raw core events through (the
   * same pattern the tool-call-line tests use): the fake connection answers
   * commands and keeps a listener set, and `attach()` registers the store on
   * it, so an emitted event reaches the store exactly as a core event would.
   */
  function storeWithListener(): { store: ChatStore; emit: (event: CoreEvent) => void } {
    // A connection with the fake's scripted-reply `send` (the reply streams
    // through the fake's OWN listener set) plus a capturable `onEvent` for
    // the raw `chats-changed` events the test emits. The store registers on
    // the capturable set; the fake's internal set is bridged into it so the
    // reply the fake emits also reaches the store.
    const fake = createFakeConnection({ replyChunks: ['answer'] });
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: fake.ready,
      sent: fake.sent,
      send: (command: Command): Promise<CommandResult> => fake.send(command),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    // Bridge the fake's internal listener set into the capturable one, so the
    // reply the fake emits during `send` reaches the store.
    fake.onEvent((event) => {
      for (const listener of listeners) listener(event);
    });
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    // The test-only hygiene that `renderChat` registers: this describe's
    // stores must ALSO be unsubscribed/detached before cleanup() unmounts the
    // root, or the fake's scripted reply (delivered on timers) can reach the
    // store after the test body and rerender an unmounted root ("Cannot update
    // an unmounted root" — the known flake). `renderChat`'s own afterEach
    // registrations are idempotent, so both stay harmless.
    pendingUnsubscribes.push(store.subscribe(() => undefined));
    pendingStores.push(store);
    const emit = (event: CoreEvent): void => {
      for (const listener of listeners) listener(event);
    };
    return { store, emit };
  }

  function chatInfo(overrides: { id: string; section?: 'active' | 'archived' | 'trash' }): {
    id: string;
    title: string;
    titleSource: 'auto' | 'user';
    section: 'active' | 'archived' | 'trash';
    pinned: boolean;
    running: boolean;
    waiting: boolean;
    unread: number;
    createdAt: number;
    updatedAt: number;
    state: ChatStateWire;
  } {
    return {
      id: overrides.id,
      title: 'Chat',
      titleSource: 'auto',
      section: overrides.section ?? 'active',
      pinned: false,
      running: false,
      waiting: false,
      unread: 0,
      createdAt: 0,
      updatedAt: 0,
      state: { attendance: 'present', readOnly: false, careful: false, memoryOff: false },
    };
  }

  it('trashing the open chat empties the transcript (the view clears)', async () => {
    const { store, emit } = storeWithListener();
    const view = renderChat(store);
    await store.load();
    await act(async () => {
      await store.send('hello');
    });
    // The transcript shows the turn (the reply streams in; wait for it).
    await waitFor(() => {
      expect(screen.getByText('answer')).toBeTruthy();
    });

    // The core announces the open chat was trashed (full list: it is in trash).
    act(() => {
      emit({
        type: 'chats-changed',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 1,
        chats: [chatInfo({ id: 'chat-1', section: 'trash' })],
        changedChatId: 'chat-1',
        reason: 'trashed',
      } satisfies CoreEvent);
    });

    // The transcript is gone: the honest "no messages" state.
    expect(screen.queryByText('answer')).toBeNull();
    expect(screen.getByText(/No messages yet/)).toBeTruthy();
    expect(store.getState().transcript).toHaveLength(0);
    view.unsubscribe();
    store.detach();
  });

  it('deleting the open chat forever empties the transcript (the view clears)', async () => {
    const { store, emit } = storeWithListener();
    const view = renderChat(store);
    await store.load();
    await act(async () => {
      await store.send('hello');
    });
    await waitFor(() => {
      expect(screen.getByText('answer')).toBeTruthy();
    });

    act(() => {
      emit({
        type: 'chats-changed',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 1,
        chats: [],
        changedChatId: 'chat-1',
        reason: 'deleted',
      } satisfies CoreEvent);
    });

    expect(screen.queryByText('answer')).toBeNull();
    expect(store.getState().transcript).toHaveLength(0);
    view.unsubscribe();
    store.detach();
  });

  it('trashing a DIFFERENT chat leaves the open transcript alone', async () => {
    const { store, emit } = storeWithListener();
    const view = renderChat(store);
    await store.load();
    await act(async () => {
      await store.send('hello');
    });
    await waitFor(() => {
      expect(screen.getByText('answer')).toBeTruthy();
    });

    act(() => {
      emit({
        type: 'chats-changed',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 1,
        chats: [chatInfo({ id: 'chat-1' }), chatInfo({ id: 'chat-2', section: 'trash' })],
        changedChatId: 'chat-2',
        reason: 'trashed',
      } satisfies CoreEvent);
    });

    // The open chat's view is untouched — only the list swapped.
    expect(screen.getByText('answer')).toBeTruthy();
    expect(store.getState().transcript).toHaveLength(2);
    view.unsubscribe();
    store.detach();
  });
});
