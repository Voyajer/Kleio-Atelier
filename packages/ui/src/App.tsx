import { useCallback, useEffect, useState } from 'react';

import type { ConnectionConfig } from '@kleio/protocol';

import { ChatsPanel } from './features/chat/ChatsPanel.js';
import { ChatView } from './features/chat/ChatView.js';
import { ContextView } from './features/chat/ContextView.js';
import { MemoryPage } from './features/memory/MemoryPage.js';
import { SettingsForm } from './features/settings/SettingsForm.js';
import { readSecretBackend, secretBackendWarning } from './features/settings/secret-backend.js';
import { TerminalView } from './features/terminal/TerminalView.js';
import type { AttachmentRefUi, ChatStore, ChatStoreState } from './state/chat-store.js';

export interface AppProps {
  store: ChatStore;
  /**
   * Stage 2d fix item 3: the doctor bridge for running system checks.
   * This is the SAME module the CLI uses, so the Settings page and CLI share
   * one implementation.
   */
  doctor?: {
    runDoctor(): Promise<Array<{ name: string; ok: boolean; detail: string; fix?: string }>>;
  };
  /**
   * Stage 2g item 5: the Konsole theme import surface. Reads the user's Konsole
   * profile and colorscheme, converts them to a terminal theme. The UI only sets
   * the DRAFT; the user must still Save to apply and persist.
   */
  konsoleImport?: () => Promise<{
    ok: boolean;
    theme?: {
      fontFamily: string;
      fontSize: number;
      colors: {
        background: string;
        foreground: string;
        cursor: string;
        selection: string;
        black: string;
        red: string;
        green: string;
        yellow: string;
        blue: string;
        magenta: string;
        cyan: string;
        white: string;
        brightBlack: string;
        brightRed: string;
        brightGreen: string;
        brightYellow: string;
        brightBlue: string;
        brightMagenta: string;
        brightCyan: string;
        brightWhite: string;
      };
    };
    message?: string;
  }>;
  /**
   * Stage 3b item 8: export the ACTIVE chat through the shell. The shell
   * (desktop main process) owns the save dialog and the filesystem; the UI
   * only asks. Optional so a shell without an export surface still works.
   */
  exportChat?: (chatId: string, format: 'markdown' | 'json') => Promise<{ ok: boolean }>;
  /**
   * Stage 3c item 2: the attachment surface of the desktop shell. Paste,
   * drop and the attach button hand the image BYTES here; the shell goes
   * through the preload to the main process, which sniffs the type, enforces
   * the 20 MB cap, sanitizes the name, hashes and stores it under
   * `<data>/attachments/<chat id>/` and returns the reference. The renderer
   * never writes files. Optional so a shell without it still works — the
   * composer then shows no attach affordance.
   */
  attachments?: {
    save(
      chatId: string,
      bytes: Uint8Array,
      fileName: string | undefined,
    ): Promise<{ ok: true; ref: AttachmentRefUi } | { ok: false; code: string; message: string }>;
    read(
      chatId: string,
      name: string,
    ): Promise<{ ok: true; dataUrl: string } | { ok: false; code: string; message: string }>;
    removeChatAttachments(chatId: string): Promise<{ ok: boolean }>;
  };
}

/**
 * Stage 4 follow-up (sidebar tabs): the sidebar's tab registry. Adding a tab
 * is ONE entry here — the id, the label, and how the body renders — and the
 * strip renders itself from the list. Only the tabs the product wants are
 * registered (no empty placeholders).
 *
 * The "chats" tab owns the chat list: the App renders it inline (it needs the
 * chat actions wired above), so its `body` is a marker the JSX switches on.
 * Every OTHER tab is a self-contained body component here.
 */
type SidebarTabId = 'chats' | 'memory';

interface SidebarTab {
  id: SidebarTabId;
  label: string;
  /**
   * Render the tab's body, or `null` for a tab the App renders inline (the
   * chats tab). Called with the store and the latest state.
   */
  body: (props: { store: ChatStore; state: ChatStoreState }) => React.ReactNode | null;
}

const SIDEBAR_TABS: SidebarTab[] = [
  { id: 'chats', label: 'Chats', body: () => null },
  {
    id: 'memory',
    label: 'Memory',
    body: ({ store, state }) => (
      <MemoryPage
        memories={state.memories}
        chats={state.chats}
        hits={state.memoryHits.length > 0 ? state.memoryHits : undefined}
        onSearch={(query) => void store.searchMemories(query)}
        onEdit={(id, input) => void store.editMemory(id, input)}
        onDelete={(id) => void store.deleteMemory(id)}
        onMarkCore={(id, core) => void store.markMemoryCore(id, core)}
        onMakeGlobal={(id) => void store.makeMemoryGlobal(id)}
      />
    ),
  },
];

/**
 * Wires the store to the views. Stage 1 has one chat and a settings panel; the
 * docked workspace and chat list arrive in later stages.
 */
export function App({
  store,
  doctor,
  konsoleImport,
  exportChat,
  attachments,
}: AppProps): React.ReactNode {
  const [state, setState] = useState<ChatStoreState>(() => store.getState());
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Stage 4 follow-up (sidebar tabs): the left sidebar has TWO tabs —
  // "Chats" and "Memory" — and the active one fills the sidebar. The tabs are
  // a registry (SIDEBAR_TABS below) so a future tab is one entry; the active
  // tab is pure UI state: switching never touches the store, the open chat or
  // a running reply (the core owns the turn, not this component).
  const [sidebarTab, setSidebarTab] = useState<SidebarTabId>('chats');
  const [terminalOpen, setTerminalOpen] = useState(false);
  // Stage 4b fix pass item 4: the context panel — the right-hand slot. The
  // context button WORKS while the terminal is open and REPLACES it (the
  // panel wins the slot; closing the panel returns the slot empty).
  const [contextOpen, setContextOpen] = useState(false);
  const [hasApiKey, setHasApiKey] = useState(false);
  const [secretWarning, setSecretWarning] = useState<string | undefined>(undefined);
  // Stage 3a item 5 (decision 034): the chat the view shows. The store's own
  // chatId is the anchor; the panel opens other chats through the store.
  const [activeChatId, setActiveChatId] = useState<string>('chat-1');
  // Follow-up item 3: whether the store's chat list has been LOADED yet.
  // The first-send adoption below must not clobber the view before the list
  // arrives (an unloaded list would make every chat look "missing").
  const [chatsLoaded, setChatsLoaded] = useState(false);
  // Stage 3b fix pass (item 5): ChatView focuses its composer whenever the
  // visible chat BECOMES a draft (the layout effect on `draftChatId`), so no
  // nonce is needed — the prop change itself is the signal.

  useEffect(() => {
    store.attach();
    const unsubscribe = store.subscribe(setState);
    void store.load();
    // Follow-up item 3: the chats list is what decides "is the visible chat
    // in the list at all" — load it at startup so the adoption below can run.
    void store.loadChats().then(() => setChatsLoaded(true));
    // Terminal tab discovery (decision 016): a window that opens late lists
    // the terminals that already exist; the lifecycle events cover the rest.
    void store.listTerminals();
    void store.hasApiKey().then(setHasApiKey);
    // The bridge reply is UNTRUSTED input (stage 1.6 item 8): the desktop shell
    // sends JSON, but a store with no bridge returns the plain string
    // `'basic_text'`, and a malformed reply used to throw inside this `.then` as
    // an unhandled rejection — so the warning never appeared. `readSecretBackend`
    // never throws; `secretBackendWarning` decides what, if anything, to show.
    void store.secretBackend().then((backend) => {
      setSecretWarning(secretBackendWarning(readSecretBackend(backend)));
    });
    return () => {
      unsubscribe();
      store.detach();
    };
  }, [store]);

  // Follow-up item 3: a chat started by SENDING (no "+ New", no open-chat)
  // never passes through the handlers that move `activeChatId`, so the panel
  // kept highlighting the initial chat while the view showed the first-send
  // one. The store's anchor (`commandChatId`) is the authoritative "chat the
  // commands carry" — it only moves on create/open (which already adopt via
  // their own handlers), so it can differ from the visible chat exactly when
  // the visible chat is a first-send one: its row appears lazily in the list
  // after the first append (decision 034(b)). Once the anchor IS in the loaded
  // list, the view adopts it: the chat the user is writing into IS the view,
  // the panel highlights it, and no unread badge rides it. A chat not in the
  // list is never adopted — the marker cannot point at a phantom row.
  useEffect(() => {
    if (!chatsLoaded) return;
    const anchor = state.commandChatId;
    if (anchor === activeChatId) return;
    if (!state.chats.some((chat) => chat.id === anchor)) return;
    setActiveChatId(anchor);
  }, [chatsLoaded, state.commandChatId, state.chats, activeChatId]);

  const saveConfig = (config: ConnectionConfig): void => {
    void store.saveConfig(config);
  };

  /**
   * Probe the settings the form holds (stage 1.6 item 1). A key typed for the
   * test is handed to the core out-of-band for that probe only — it is not
   * written to the keyring and not saved, so `hasApiKey` is left alone.
   */
  const testConnection = async (config: ConnectionConfig, apiKey?: string): Promise<void> => {
    await store.setProbeApiKey(apiKey);
    await store.testConnection(config);
  };

  const setApiKey = (value: string): void => {
    void store.setApiKey(value).then(setHasApiKey);
  };

  const clearApiKey = (): void => {
    void store.clearApiKey().then(setHasApiKey);
  };

  // Stage 3a item 5: the chats panel actions. Each one is a command through
  // the store; the list itself arrives via `chats-changed` events (full list).
  const loadChats = useCallback(() => void store.loadChats(), [store]);
  /**
   * Stage 3b fix pass (item 5): "+ New" — switch to a VISIBLY EMPTY chat.
   *
   * The core allocates the id and writes NOTHING (decision 034(b): creation
   * writes no row; the row appears through `ensureChat` on the first append),
   * so this cannot store anything by itself. What it does do is make the empty
   * chat VISIBLE: the store's `draftChatId` marks it, the panel renders a
   * highlighted draft row for it, and the view renders an empty transcript
   * with a draft affordance — the visible proof that something changed, which
   * is the bug report ("'+ New' appears to do nothing").
   *
   * An ABANDONED draft vanishes: nothing was written, so there is no row to
   * clean up, and `openChat` (or another "+ New") drops the draft marker.
   * Running chats are untouched — a turn in flight belongs to its own chat and
   * keeps running (the core owns the turn, not this component).
   */
  const createChat = useCallback(() => {
    void store
      .createChat(`chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
      .then((result) => {
        if (result.ok && 'chatId' in result) {
          setActiveChatId(result.chatId);
          store.setDraftChat(result.chatId);
        }
      });
  }, [store]);
  /**
   * Stage 3e item 7: "+ Temp" — create a TEMPORARY chat. The core allocates
   * the id and remembers it in memory only; the row never appears until the
   * user promotes the chat ("Keep this chat"). The view labels it and shows
   * the one-per-chat non-local warning when the provider is not local.
   */
  const createTemporaryChat = useCallback(() => {
    void store
      .createChat(
        `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        undefined,
        undefined,
        true,
      )
      .then((result) => {
        if (result.ok && 'chatId' in result) {
          setActiveChatId(result.chatId);
          store.setDraftChat(result.chatId);
        }
      });
  }, [store]);
  /** Stage 3e item 7: "Keep this chat" — promote the current temporary chat. */
  const keepChat = useCallback(
    (chatId: string) => {
      void store.keepChat(chatId);
    },
    [store],
  );
  /**
   * Open a chat: the store loads it AND puts its transcript in the store
   * (amendment to decision 034, stage 3b fix pass item 5), so the rendered
   * view follows the visible chat — the old chat's transcript, approvals,
   * notices and terminal tabs leave the view and come back intact.
   */
  const openChat = useCallback(
    (chatId: string) => {
      void store.openChat(chatId).then(() => {
        setActiveChatId(chatId);
        store.setDraftChat(undefined);
      });
    },
    [store],
  );
  const renameChat = useCallback(
    (chatId: string, title: string) => {
      void store.renameChat(chatId, title);
    },
    [store],
  );
  const regenerateTitle = useCallback(
    (chatId: string) => {
      void store.regenerateTitle(chatId);
    },
    [store],
  );
  const pinChat = useCallback(
    (chatId: string, pinned: boolean) => {
      void store.pinChat(chatId, pinned);
    },
    [store],
  );
  const archiveChat = useCallback(
    (chatId: string, archived: boolean) => {
      void store.archiveChat(chatId, archived);
    },
    [store],
  );
  const trashChat = useCallback(
    (chatId: string, trashed: boolean) => {
      void store.trashChat(chatId, trashed);
    },
    [store],
  );
  const deleteChat = useCallback(
    (chatId: string) => {
      void store.deleteChat(chatId);
    },
    [store],
  );
  // Stage 4 follow-up item 6: empty the WHOLE trash from the panel's button.
  const emptyTrash = useCallback(() => {
    void store.emptyTrash();
  }, [store]);
  // Stage 3a item 7 (decision 036): search the stored history. The result
  // lands in `state.searchResults` (the store swaps it in); clicking a hit
  // opens its chat through the same `openChat` path.
  const searchChats = useCallback(
    (
      query: string,
      options: { includeToolOutput?: boolean; includeArchived?: boolean; limit?: number },
    ) => {
      void store.search(query, options);
    },
    [store],
  );
  /**
   * Stage 4 follow-up (sidebar tabs): switch the sidebar's active tab. Pure UI
   * state — the store, the open chat and any running reply are untouched. The
   * Memory tab loads the list when it becomes active (the same "load when it
   * opens" rule the side panel had).
   */
  const selectSidebarTab = useCallback(
    (tabId: SidebarTabId) => {
      setSidebarTab(tabId);
      if (tabId === 'memory') {
        void store.loadMemories();
      }
    },
    [store],
  );

  return (
    <main className="app">
      <div className="app-main-row">
        <div className="sidebar">
          <div className="sidebar-tabs" role="tablist" aria-label="Sidebar tabs">
            {SIDEBAR_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`sidebar-tab-${tab.id}`}
                aria-selected={sidebarTab === tab.id}
                aria-controls="sidebar-body"
                data-testid={`sidebar-tab-${tab.id}`}
                className={`sidebar-tab${sidebarTab === tab.id ? ' sidebar-tab-active' : ''}`}
                onClick={() => selectSidebarTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div className="sidebar-body" id="sidebar-body" role="tabpanel">
            {sidebarTab === 'chats' ? (
              <ChatsPanel
                state={state}
                activeChatId={activeChatId}
                onLoad={loadChats}
                onCreate={createChat}
                onCreateTemporary={createTemporaryChat}
                onOpen={openChat}
                onRename={renameChat}
                onRegenerateTitle={regenerateTitle}
                onPin={pinChat}
                onArchive={archiveChat}
                onTrash={trashChat}
                onDelete={deleteChat}
                onEmptyTrash={emptyTrash}
                onSearch={searchChats}
              />
            ) : (
              SIDEBAR_TABS.find((tab) => tab.id === sidebarTab)?.body({ store, state })
            )}
          </div>
        </div>
        <ChatView
          state={state}
          // Stage 3b fix pass (item 5): the draft chat's visible identity and
          // the composer focus. Only set while the visible chat is a draft.
          draftChatId={state.draftChatId === activeChatId ? state.draftChatId : undefined}
          // Stage 3e item 7: the TEMPORARY chat's identity and the promotion.
          // Only set while the visible chat is the temporary one; the view
          // renders the "Temporary" label, the "Keep this chat" button and
          // the one-per-chat non-local warning for it.
          temporaryChatId={
            state.temporaryChatId === activeChatId ? state.temporaryChatId : undefined
          }
          onKeepChat={
            state.temporaryChatId === activeChatId && state.temporaryChatId !== undefined
              ? () => keepChat(state.temporaryChatId as string)
              : undefined
          }
          // Stage 3e fix pass (item 2): the header chip's toggles. The chip
          // sends the WHOLE new state through the store's `setChatState` — the
          // same `set-chat-state` command the /away, /readonly and /careful
          // slash commands use — so the core stays the single holder of the
          // state and the chip updates from the result or the `chats-changed`
          // event, never from a local guess.
          onSetChatState={(next) => void store.setChatState(next)}
          // Stage 3e item 7 (real-window fix): the view no longer marks the
          // non-local warning "shown" on first render — the warning STAYS for
          // the chat (the old auto-mark made it live one painted frame, which
          // is why the real-window check never saw it). The store's
          // `tempWarningShown` flag remains the mechanism that hides it; the
          // store tests cover `markTempWarningShown` on its own.
          onSend={(text) => {
            // Stage 4b fix pass item 4: `/context` opens the panel — the core
            // still answers the usage text, and the view opens alongside it so
            // the user sees the breakdown the command describes.
            if (text.trim() === '/context') setContextOpen(true);
            void store.send(text);
          }}
          // Stage 3c item 6: the no-vision prompt. Set when the core refuses a
          // send that carries images to a model without vision; the view
          // renders the choices. The prompt lives in the store (`noVisionPrompt`)
          // so the choices act on the store's state and the attachments queue.
          // Item 1: Added `unknown` field and `onSendAnyway` for when vision is unknown.
          // Item 3: Removed `onRemoveImages` (the chip has an x).
          noVisionPrompt={
            state.noVisionPrompt === undefined
              ? undefined
              : {
                  visible: true,
                  model: state.noVisionPrompt.model,
                  unknown: state.noVisionPrompt.unknown,
                  ...(state.noVisionPrompt.visionModel !== undefined
                    ? { visionModel: state.noVisionPrompt.visionModel }
                    : {}),
                  onSendWithout: () => {
                    store.removeImages();
                    // Send the queued text without the images. The store's
                    // `send` reads the (now empty) pending queue, so the text
                    // rides alone.
                    const text = state.messages.at(-1)?.content ?? '';
                    void store.send(text);
                  },
                  onSendAnyway: () => {
                    // Send the text WITH the images anyway (when vision is unknown).
                    // The store's `send` reads the pending queue, so the images ride along.
                    const text = state.messages.at(-1)?.content ?? '';
                    void store.send(text);
                    store.dismissNoVisionPrompt();
                  },
                  onUseVisionModel: () => {
                    store.dismissNoVisionPrompt();
                    // The images stay queued; the user switches the model in
                    // Settings (the prompt only dismisses here — the switch
                    // itself is the settings form's job, stage 3c item 6).
                  },
                }
          }
          // Stage 3c item 2: the attachment surface. The queue lives in the
          // store (`pendingAttachments`) so a send carries it and a failed
          // send keeps it; the shell owns the bytes (never the renderer).
          // The id the files are stored under is the store's COMMAND id
          // (`commandChatId`), NOT `activeChatId`: the core's wire reader
          // resolves a reference against the chat id the `send-message`
          // command carries, so a file saved under any other id is unreadable
          // and fails closed (the image never reaches the wire — the 3c
          // attach-image failure, stage 3c item 8).
          attachments={
            attachments === undefined
              ? undefined
              : {
                  chatId: state.commandChatId,
                  pending: state.pendingAttachments,
                  save: (bytes, fileName) => attachments.save(state.commandChatId, bytes, fileName),
                  read: (name) => attachments.read(state.commandChatId, name),
                  add: (ref) => store.addPendingAttachment(ref),
                  remove: (name) => store.removePendingAttachment(name),
                }
          }
          onExport={
            exportChat === undefined ? undefined : (format) => void exportChat(activeChatId, format)
          }
          // Decision 043: every message operation is addressed by the message's
          // STORED row id (`messages.id`). The view only offers an operation on
          // a message that HAS one, so no id is ever invented here.
          onEditMessage={(rowId, content) => void store.editMessage(rowId, content)}
          onDeleteMessage={(rowId) => void store.deleteMessage(rowId)}
          onDeleteFromHere={(rowId) => void store.deleteFromHere(rowId)}
          onRegenerateFrom={(rowId) => void store.regenerateFrom(rowId)}
          onBranchFrom={(rowId) => void store.branchFrom(rowId)}
          onSwipeRegenerate={(rowId) => void store.swipeRegenerate(rowId)}
          onSwipeSwitch={(groupId, targetId) => void store.swipeSwitch(groupId, targetId)}
          onSetMarkdownToggle={(rowId, showRaw) => void store.setMarkdownToggle(rowId, showRaw)}
          onDismissTitleNotice={() => store.dismissTitleNotice()}
          onDismissQueued={(requestId) => void store.dismissQueuedApproval(requestId)}
          onRetry={() => void store.retry()}
          onStop={() => void store.stop()}
          onOpenSettings={() => setSettingsOpen(true)}
          // Stage 4b fix pass item 4: the context button works while the
          // terminal is open and REPLACES it — opening the panel closes the
          // terminal (the slot is one at a time, the panel wins). Opening
          // either button closes the other: the right-hand slot holds ONE
          // workspace at a time, and the LAST button pressed is the one that
          // shows.
          onOpenTerminal={() => {
            setContextOpen(false);
            setTerminalOpen((open) => !open);
          }}
          onOpenContext={() => {
            setTerminalOpen(false);
            setContextOpen((open) => !open);
          }}
          onAnswerApproval={(requestId, decision, note) =>
            void store.answerApproval(requestId, decision, note)
          }
          onUpdateApprovalNote={(requestId, note) => store.updateApprovalNote(requestId, note)}
          onPauseApprovalTimer={(requestId) => void store.pauseApprovalTimer(requestId)}
          onResumeApprovalTimer={(requestId) => void store.resumeApprovalTimer(requestId)}
          onAlwaysRule={(input) => void store.createRule(input)}
          onAlwaysSegment={(input) => void store.createRule(input)}
        />
        {terminalOpen && !contextOpen && (
          <TerminalView store={store} state={state} theme={state.config?.terminalTheme} />
        )}
        {contextOpen && <ContextView store={store} state={state} />}
      </div>
      {settingsOpen && (
        <SettingsForm
          config={state.config}
          models={state.models}
          detectedContextSize={state.connectionState?.detectedContextSize}
          connectionState={state.connectionState}
          contextSizeDetectionFailed={state.connectionState?.contextSizeDetectionFailed}
          probeStatus={state.probeStatus}
          // Stage 4 follow-up item 3: the store probes the saved connection on
          // load and on chat open (and the core probes in the background at
          // startup), so the form no longer re-probes when it opens.
          hasApiKey={hasApiKey}
          warning={secretWarning}
          onSave={saveConfig}
          onTest={(config, apiKey) => void testConnection(config, apiKey)}
          onRefreshModels={() => void store.listModels()}
          onSetApiKey={setApiKey}
          onClearApiKey={clearApiKey}
          // Stage 2d fix item 2: the rules management UI. The store holds the
          // list and sends the commands; the form renders and edits.
          rules={state.rules}
          onLoadRules={() => void store.loadRules()}
          onEditRule={(id, input) => void store.editRule(id, input)}
          onDeleteRule={(id) => void store.deleteRule(id)}
          onRunDoctor={doctor?.runDoctor}
          // Stage 2g item 5: Konsole theme import.
          onImportKonsoleTheme={konsoleImport}
          onClose={() => setSettingsOpen(false)}
        />
      )}
    </main>
  );
}
