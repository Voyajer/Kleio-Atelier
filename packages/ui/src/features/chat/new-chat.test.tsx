// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { ChatStore } from '../../state/chat-store.js';
import { createFakeConnection } from '../../connection/fake-connection.js';
import { ChatView } from './ChatView.js';
import { ChatsPanel } from './ChatsPanel.js';

const ids = { agentId: 'main', chatId: 'chat-1' };
const DRAFT_ID = 'chat-draft';

function setup(options: Parameters<typeof createFakeConnection>[0] = {}) {
  const connection = createFakeConnection(options);
  const store = new ChatStore(connection, ids);
  store.attach();
  return { connection, store };
}

/**
 * Render a ChatView wired to a store, re-rendering on every state change.
 * Mirrors the pattern in chat-view.test.tsx.
 */
function renderChat(store: ChatStore, props: { draftChatId?: string } = {}) {
  const view = render(
    <ChatView
      state={store.getState()}
      draftChatId={props.draftChatId}
      onSend={() => undefined}
      onRetry={() => undefined}
      onStop={() => undefined}
      onOpenSettings={() => undefined}
      onOpenTerminal={() => undefined}
      onOpenContext={() => undefined}
      onAnswerApproval={() => undefined}
      onUpdateApprovalNote={() => undefined}
      onPauseApprovalTimer={() => undefined}
      onResumeApprovalTimer={() => undefined}
    />,
  );
  const unsubscribe = store.subscribe((state) =>
    view.rerender(
      <ChatView
        state={state}
        draftChatId={props.draftChatId}
        onSend={() => undefined}
        onRetry={() => undefined}
        onStop={() => undefined}
        onOpenSettings={() => undefined}
        onOpenTerminal={() => undefined}
        onOpenContext={() => undefined}
        onAnswerApproval={() => undefined}
        onUpdateApprovalNote={() => undefined}
        onPauseApprovalTimer={() => undefined}
        onResumeApprovalTimer={() => undefined}
      />,
    ),
  );
  return { view, unsubscribe: () => unsubscribe() };
}

describe('item 5 clauses 2 + 3: composer focus and highlighted draft row', () => {
  afterEach(cleanup);

  it('CLAUSE 2: "+ New" focuses the composer (document.activeElement is the textarea)', () => {
    const { store } = setup();
    // Start in a draft state: the store has a draftChatId set.
    store.setDraftChat(DRAFT_ID);
    renderChat(store, { draftChatId: DRAFT_ID });

    // The composer textarea must be the focused element.
    const composer = screen.getByTestId('composer');
    expect(document.activeElement).toBe(composer);
  });

  it('CLAUSE 2: switching back to the draft re-focuses the composer', () => {
    const { store } = setup();
    store.setDraftChat(DRAFT_ID);
    const { view, unsubscribe } = renderChat(store, {
      draftChatId: DRAFT_ID,
    });

    const composer = screen.getByTestId('composer');
    expect(document.activeElement).toBe(composer);

    // Simulate the user clicking away (blur), then switching to another chat
    // and back — the layout effect on `draftChatId` must re-focus.
    (composer as HTMLTextAreaElement).blur();
    expect(document.activeElement).not.toBe(composer);

    view.rerender(
      <ChatView
        state={store.getState()}
        draftChatId={undefined}
        onSend={() => undefined}
        onRetry={() => undefined}
        onStop={() => undefined}
        onOpenSettings={() => undefined}
        onOpenTerminal={() => undefined}
        onOpenContext={() => undefined}
        onAnswerApproval={() => undefined}
        onUpdateApprovalNote={() => undefined}
        onPauseApprovalTimer={() => undefined}
        onResumeApprovalTimer={() => undefined}
      />,
    );
    view.rerender(
      <ChatView
        state={store.getState()}
        draftChatId={DRAFT_ID}
        onSend={() => undefined}
        onRetry={() => undefined}
        onStop={() => undefined}
        onOpenSettings={() => undefined}
        onOpenTerminal={() => undefined}
        onOpenContext={() => undefined}
        onAnswerApproval={() => undefined}
        onUpdateApprovalNote={() => undefined}
        onPauseApprovalTimer={() => undefined}
        onResumeApprovalTimer={() => undefined}
      />,
    );
    expect(document.activeElement).toBe(composer);
    unsubscribe();
  });

  it('CLAUSE 3: a highlighted draft row appears in the panel with a stable testid', () => {
    const { store } = setup();
    store.setDraftChat(DRAFT_ID);
    // The panel needs the state with draftChatId set.
    const state = store.getState();
    render(
      <ChatsPanel
        state={state}
        activeChatId={DRAFT_ID}
        onLoad={() => undefined}
        onCreate={() => undefined}
        onOpen={() => undefined}
        onRename={() => undefined}
        onPin={() => undefined}
        onArchive={() => undefined}
        onTrash={() => undefined}
        onDelete={() => undefined}
      />,
    );

    // The draft row must be present with the stable testid.
    const draftRow = screen.getByTestId(`draft-chat-row-${DRAFT_ID}`);
    expect(draftRow).toBeDefined();
    // It must carry the highlight classes.
    expect(draftRow.className).toContain('chat-row-draft');
    expect(draftRow.className).toContain('chat-row-active');
    // It must show the draft title and badge.
    expect(screen.getByText('New chat')).toBeDefined();
    expect(screen.getByText('✎')).toBeDefined();
  });

  it('CLAUSE 3: the draft row disappears once the chat has content (the core list contains it)', () => {
    const { store } = setup();
    store.setDraftChat(DRAFT_ID);
    // Simulate the core list now containing the draft chat (first message sent).
    const stateWithChat = {
      ...store.getState(),
      chats: [
        {
          id: DRAFT_ID,
          title: 'New chat',
          titleSource: 'auto' as const,
          section: 'active' as const,
          pinned: false,
          running: false,
          waiting: false,
          unread: 0,
          createdAt: 1000,
          updatedAt: 2000,
          state: {
            attendance: 'present' as const,
            readOnly: false,
            careful: false,
            memoryOff: false,
          },
        },
      ],
    };
    render(
      <ChatsPanel
        state={stateWithChat}
        activeChatId={DRAFT_ID}
        onLoad={() => undefined}
        onCreate={() => undefined}
        onOpen={() => undefined}
        onRename={() => undefined}
        onPin={() => undefined}
        onArchive={() => undefined}
        onTrash={() => undefined}
        onDelete={() => undefined}
      />,
    );

    // The draft row must NOT be present — the regular chat row takes over.
    expect(screen.queryByTestId(`draft-chat-row-${DRAFT_ID}`)).toBeNull();
  });

  it('CLAUSE 1 (DOM side): a draft chat shows the empty-state notice and the draft transcript placeholder', () => {
    const { store } = setup();
    store.setDraftChat(DRAFT_ID);
    renderChat(store, { draftChatId: DRAFT_ID });

    // The draft notice must be visible.
    const notice = screen.getByTestId(`draft-chat-${DRAFT_ID}`);
    expect(notice).toBeDefined();
    expect(notice.textContent).toContain('nothing is stored until you send the first message');

    // The empty transcript placeholder for a draft.
    const emptyPlaceholder = screen.getByTestId('draft-empty-transcript');
    expect(emptyPlaceholder).toBeDefined();
    expect(emptyPlaceholder.textContent).toContain('This chat is empty');
  });

  it('CLAUSE 1 (DOM side): a stored chat with no transcript shows the plain empty state, NOT the draft one', () => {
    const { store } = setup();
    // No draftChatId — a plain stored chat.
    renderChat(store, {});

    // The draft notice must NOT be present.
    expect(screen.queryByTestId(`draft-chat-${DRAFT_ID}`)).toBeNull();
    // The draft empty placeholder must NOT be present.
    expect(screen.queryByTestId('draft-empty-transcript')).toBeNull();
    // The plain empty state IS present.
    const empty = screen.getByText(/No messages yet|Start the conversation/i);
    expect(empty).toBeDefined();
  });

  /**
   * Fix pass item 5c: the "New chat — nothing is stored until you send the
   * first message" notice is a DRAFT-chat affordance. A chat that already has
   * messages must NOT carry it — the notice would lie once the first message
   * has been stored.
   */
  it('fix item 5c: a draft chat WITH messages shows no "nothing is stored" notice', async () => {
    const { store } = setup({ replyChunks: ['Sure.'] });
    store.setDraftChat(DRAFT_ID);
    renderChat(store, { draftChatId: DRAFT_ID });

    // The notice is there while the transcript is empty.
    expect(screen.getByTestId(`draft-chat-${DRAFT_ID}`)).toBeDefined();

    // The first message lands: the transcript is no longer empty.
    await store.send('hello');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The notice is GONE (the chat has messages now), and the draft empty
    // placeholder is gone with it.
    expect(screen.queryByTestId(`draft-chat-${DRAFT_ID}`)).toBeNull();
    expect(screen.queryByTestId('draft-empty-transcript')).toBeNull();
    // And the message itself rendered.
    expect(screen.getByText('Sure.')).toBeDefined();
  });
});
