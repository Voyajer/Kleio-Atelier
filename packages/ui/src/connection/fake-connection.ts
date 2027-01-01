import {
  coreEventSchema,
  type ApplySettingsCommand,
  type ChatInfo,
  type ChatMessage,
  type ChatStateWire,
  type Command,
  type ContextPin,
  type CommandResult,
  type Memory,
  type QueuedApproval,
  type ConnectionConfig,
  type ConnectionState,
  type CoreEvent,
  type DetectedCapabilities,
  type ErrorCode,
  type SearchHit,
  type SwipeGroup,
  type TerminalInfoResult,
} from '@kleio/protocol';

/**
 * Stage 3e fix pass (item 2): the default chat state the fake reports when a
 * test did not script one. A chat with no stored row reads as this (the core's
 * own rule — `chatStore.getState` returns the default), and it is what a fresh
 * chat looks like: present, nothing tightened. `memoryOff` is false here even
 * though a TEMPORARY chat defaults it to true: this default answers
 * `get-chat-state` for the fake's one chat, and a test that needs the
 * temporary default scripts `chatState`.
 */
const DEFAULT_CHAT_STATE: ChatStateWire = {
  attendance: 'present',
  readOnly: false,
  careful: false,
  memoryOff: false,
};

/**
 * An in-memory Connection for tests and for running the UI without the desktop
 * shell. It replays a scripted reply so streaming and stop can be exercised.
 */
export interface FakeConnectionOptions {
  config?: ConnectionConfig;
  state?: ConnectionState;
  models?: string[];
  /**
   * Stage 3c item 1: the capabilities a probe of this fake reports. Absent by
   * default — the honest "the server said nothing" case, which is also what a
   * server without a `/props` modalities block looks like.
   */
  detectedCapabilities?: DetectedCapabilities;
  /** Text chunks the scripted reply emits, in order. */
  replyChunks?: string[];
  /** Reasoning chunks emitted before the text. */
  reasoningChunks?: string[];
  /**
   * Emit an error event instead of a reply. `afterChunks` (stage 1.6 item 6)
   * emits that many text chunks FIRST, then fails: the shape of a reply that
   * broke mid-stream, which is the case a failed turn must handle by dropping
   * the partial text rather than persisting it.
   */
  failWith?: { code: ErrorCode; message: string; afterChunks?: number };
  /** Milliseconds between chunks. */
  chunkDelayMs?: number;
  /**
   * Usage the scripted `turn-finished` carries (stage 1.5 item 6). Absent by
   * default, mirroring a server that reports nothing — the store must then
   * record no usage rather than zeros.
   *
   * An EMPTY object is a third shape a real server produces: the field is sent
   * but carries no counters (stage 1.6 item 8). That must behave exactly like
   * omitting it.
   */
  usage?: { inputTokens?: number; outputTokens?: number };
  /**
   * Send `usage: {}` on `turn-finished` — the field present, the counters not.
   * Separate from `usage` so a test can ask for this shape explicitly instead of
   * relying on `usage: {}` being truthy-checked the same way as a real report.
   */
  emptyUsage?: boolean;
  /**
   * Stage 2c item 4 (decision 016): the terminals `terminal-list` answers with.
   * Absent by default — an empty list is the honest answer for a chat with no
   * terminals, the same "empty is not an error" rule as `list-models`.
   */
  terminals?: TerminalInfoResult[];
  /**
   * Stage 3a item 7 (decision 036): the hits `search` answers with. Absent by
   * default — an empty list is the honest "nothing found", the same rule as
   * `list-models` and `terminal-list`.
   */
  searchHits?: SearchHit[];
  /**
   * Stage 3b fix pass (decision 042): the swipe groups `get-state` answers
   * with. Absent by default — an empty list is the honest "nothing swiped",
   * the same rule as `list-models`. A test that needs the arrows drives the
   * real core in `apps/desktop/src/core-host/swipe-candidates.test.ts`.
   */
  swipeGroups?: SwipeGroup[];
  /**
   * Stage 3b fix pass (item 3): the per-message markdown/raw toggles
   * `get-state` answers with.
   *
   * Decision 043: keyed by the message's STORED row id (`messages.id`), NOT by
   * a position — the positional key is gone from the wire and from the store.
   * Absent by default — an empty record is the honest "no preference set", the
   * same rule as `list-models`. A test that needs the real persistence drives
   * the real core in `apps/desktop/src/core-host/`.
   */
  markdownToggles?: Record<string, boolean>;
  /**
   * Decision 043: the row ids the fake reports for its OWN scripted messages,
   * in the order they appear. A scripted reply's `message-completed` carries
   * the row id at this index (and the `get-state` history carries them too),
   * so a test can address a rendered bubble by the id the core would have sent.
   *
   * ABSENT by default, which is the honest "not stored yet" case: the fake then
   * reports NO row id and the view offers no message operation for those
   * bubbles — exactly what a message the core has not stored looks like.
   */
  rowIds?: string[];
  /**
   * Decision 043: the stored history `get-state` answers with. Absent by
   * default — an empty history is the honest "nothing stored". A test that
   * needs a hydrated transcript with row ids drives this.
   */
  history?: ChatMessage[];
  /**
   * Decision 043: message-operation commands the fake REFUSES with this
   * message, mirroring the core's "unknown id is an error and changes nothing"
   * rule. Absent by default: the fake accepts the command (its job in a UI test
   * is to record what was sent).
   */
  unknownMessageId?: string;
  /**
   * Stage 3c item 6: when set, a `send-message` that carries attachments is
   * REFUSED with the no-vision marker (`__NO_VISION__`), exactly like the
   * real core refuses an image send to a model without vision. The store
   * then sets `noVisionPrompt` and the view renders the prompt. Absent by
   * default — the fake accepts the send (the UI's job is to record what was
   * sent).
   */
  refuseImageSend?: boolean;
  /**
   * Stage 3e item 5: the entries `list-queued-approvals` answers with. Absent
   * by default — an empty list is the honest "nothing waiting", the same rule
   * as `list-models` and `terminal-list`. A test that needs the real queue
   * drives the real core in `apps/desktop/src/core-host/db-history.test.ts`.
   */
  queuedApprovals?: QueuedApproval[];
  /**
   * Stage 4a item 5: the memories `list-memories` answers with. Absent by
   * default — an empty list is the honest "no memories yet", the same rule as
   * `list-models` and `terminal-list`. A test that needs the real store drives
   * the real core in `apps/desktop/src/core-host/db-memories.test.ts`.
   */
  memories?: Memory[];
  /**
   * Follow-up item 3: the chat list `list-chats` answers with. Absent by
   * default — an empty list is the honest "no chats yet" (the same rule as
   * `list-models`). A test that needs a chat list (the panel rows, the
   * first-send adoption in App) drives the fake with this.
   */
  chats?: ChatInfo[];
  /**
   * Stage 3e fix pass (item 2): the state `get-chat-state` answers with, and
   * the state `set-chat-state` starts from. Absent by default — the fake then
   * answers with the default state (present, nothing on), which is what a chat
   * with no stored row reads as in the real core. A test that needs a chat
   * that is already away / read-only scripts it here; the header chip and the
   * store then read it through the real command path.
   */
  chatState?: ChatStateWire;
  /**
   * Stage 4b item 5: the context pins the fake answers `get-state` with.
   * Absent by default — an empty list is the honest "nothing pinned", the
   * same rule as `list-models`. The fake's `set-context-pins` handler swaps
   * its own list in when the command arrives, so a test can pin, re-read and
   * assert.
   */
  contextPins?: ContextPin[];
}

export interface FakeConnection {
  send(command: Command): Promise<CommandResult>;
  onEvent(listener: (event: CoreEvent) => void): () => void;
  readonly ready: boolean;
  /** Commands received, in order. */
  readonly sent: Command[];
  /** Abort the running reply, as the stop button does. */
  stop(): void;
  /** Wait until all scripted chunks have been delivered. */
  settled(): Promise<void>;
  /** Stage 2c item 4: emit `terminal-created` (and register the terminal). */
  announceTerminalCreated(chatId: string, terminal: FakeTerminal): void;
  /** Stage 2c item 4: emit `terminal-closed` (and drop the terminal). */
  announceTerminalClosed(chatId: string, terminalId: string): void;
  /** Stage 2c item 4: replace the fake's terminal registry for a chat. */
  setTerminals(chatId: string, terminals: FakeTerminal[]): void;
  /**
   /** Stage 2c item 6 (decision 018): emit `working-folder-changed` — the event
    * a real core emits after a successful `set-working-folder`. The UI's job
    * is only to render what the core reports, so a test that needs the store
    * to show a folder drives this.
    */
  announceWorkingFolderChanged(chatId: string, workingFolder: string): void;
  /**
   * Stage 4 follow-up item 3: emit `connection-changed` — the event a real
   * core emits when its BACKGROUND probe of the saved config lands (startup,
   * or after a model change). The UI's job is only to render what the core
   * reports, so a test that needs the store to show a probe result drives
   * this. The fake also keeps the announced state as its own, so a later
   * get-connection / get-state answers with it.
   */
  announceConnectionChanged(chatId: string, state: ConnectionState): void;
}

const DEFAULT_CONFIG: ConnectionConfig = {
  provider: {
    id: 'unsloth',
    name: 'Unsloth Studio',
    type: 'openai-compatible',
    baseUrl: 'http://localhost:8888/v1',
  },
  model: '',
};

/**
 * Stage 2c item 4 (decision 016): one scripted terminal of the fake. The fake
 * keeps a tiny ring of output so `terminal-read` can answer the late-tab
 * catch-up path (cursor → data, with the honest truncation flag) exactly as
 * the core's manager does.
 */
export interface FakeTerminal {
  id: string;
  cwd: string;
  running: boolean;
  lastExitCode: number | null;
  sudoPromptPending?: boolean;
  inputLocked?: boolean;
  /** The bytes the fake ring holds (what `terminal-read` replays). */
  output?: string;
  /** When set, a read reports `truncated: true` (the honest gap). */
  truncated?: boolean;
}

function infoOf(chatId: string, terminal: FakeTerminal): TerminalInfoResult {
  return {
    id: terminal.id,
    chatId,
    cwd: terminal.cwd,
    running: terminal.running,
    lastExitCode: terminal.lastExitCode,
    cursor: terminal.output?.length ?? 0,
    sudoPromptPending: terminal.sudoPromptPending ?? false,
    inputLocked: terminal.inputLocked ?? false,
  };
}

export function createFakeConnection(options: FakeConnectionOptions = {}): FakeConnection {
  const listeners = new Set<(event: CoreEvent) => void>();
  const sent: Command[] = [];
  /**
   * Decision 043: how many scripted messages the fake has already given a row
   * id to. The counter is per-connection and monotonic, so the ids a test sees
   * are stable for the run of a turn — the same property a real database gives
   * a row.
   */
  let rowIdCursor = 0;
  /**
   * The row id for the next scripted assistant message, or `undefined` when the
   * fake scripted none (the honest "no row yet" case). The counter advances only
   * when an id is handed out, so the ids stay in the order they were scripted.
   */
  const nextRowId = (): string | undefined => {
    const scripted = options.rowIds;
    if (scripted === undefined) return undefined;
    const id = scripted[rowIdCursor];
    if (id === undefined) return undefined;
    rowIdCursor += 1;
    return id;
  };
  let config: ConnectionConfig = options.config ?? DEFAULT_CONFIG;
  let state: ConnectionState = options.state ?? { reachable: false, models: [] };
  let seq = 0;
  let currentAgentId = 'main';
  let currentChatId = 'chat-1';
  let running = false;
  // Stage 2c item 4: the fake's terminal registry, keyed by chat. Populated by
  // `FakeConnectionOptions.terminals`; the lifecycle events below keep it in
  // step so a test can emit `terminal-created` / `terminal-closed` and still
  // see a consistent list.
  const terminalsByChat = new Map<string, FakeTerminal[]>();
  const terminalsFor = (chatId: string): FakeTerminal[] => terminalsByChat.get(chatId) ?? [];
  const setTerminalsFor = (chatId: string, terminals: FakeTerminal[]): void => {
    terminalsByChat.set(chatId, terminals);
  };
  let abortCurrent: (() => void) | null = null;
  let pending: Promise<void> = Promise.resolve();
  // Stage 3e fix pass (item 2): the fake's one chat state. Mirrors the core's
  // rule that the CORE is the single holder — the fake keeps what it was last
  // told (`set-chat-state`), answers reads with it (`get-chat-state`), and the
  // store updates only from those results and events, never from a guess.
  let chatState: ChatStateWire = options.chatState ?? DEFAULT_CHAT_STATE;
  // Stage 4b item 5: the fake's context pins. Seeded from the options so a
  // test can pin in the setup; `set-context-pins` swaps the list in when the
  // command arrives (the core is the single holder in the real app — the fake
  // mirrors that with its own list).
  let contextPins: ContextPin[] = options.contextPins ?? [];

  const emit = (event: CoreEvent): void => {
    for (const listener of listeners) listener(event);
  };

  const nextSeq = (): number => {
    seq += 1;
    return seq;
  };

  /** `Omit` does not distribute over a union, so strip identity fields per member. */
  type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
  type EventPayload = DistributiveOmit<CoreEvent, 'agentId' | 'chatId' | 'seq'>;

  const emitFor = (event: EventPayload): void => {
    const full = { ...event, agentId: currentAgentId, chatId: currentChatId, seq: nextSeq() };
    emit(coreEventSchema.parse(full));
  };

  /**
   * Yield to the macrotask queue only when a real delay is configured. A
   * 0-delay fake must NOT yield: `setTimeout(resolve, 0)` still lets a
   * scripted delta land after the test body has finished, and a late delta
   * reaching the store mid-cleanup rerenders an unmounted root ("Cannot update
   * an unmounted root" — the known flake in chat-view.test.tsx). Tests that
   * need the interleaving set `chunkDelayMs`, which keeps this yield.
   */
  const sleep = (ms: number): Promise<void> =>
    ms > 0
      ? new Promise((resolve) => {
          setTimeout(resolve, ms);
        })
      : Promise.resolve();

  /** The error half of a failed turn: an error event and nothing else. */
  const emitFailure = (code: ErrorCode, message: string): void => {
    emitFor({ type: 'error', code, message, retryable: true });
  };

  /**
   * Decision 043: the refusal the REAL core answers an unknown message id
   * with (`agent-service.ts`'s `unknownMessageIdResult`) — the same code and
   * shape, so a UI test that drives a refusal sees exactly what the core sends.
   */
  const unknownMessageIdResult = (): CommandResult => ({
    ok: false,
    code: 'bad-request',
    message: 'No message with that id in this chat',
  });

  /**
   * The success half: reasoning, then text, then the two closing events.
   * `messageId` is the id the caller already announced, so the deltas and the
   * completion agree on one message.
   *
   * Stage 3c item 2: when the `send-message` command carried attachment
   * references, the fake answers like the real core does — the USER message it
   * just stored gets its own `message-completed` (carrying the references and
   * the row id), and the scripted reply follows. The optimistic bubble is
   * already on screen, so the completion only has to confirm it.
   */
  const emitReply = async (
    messageId: string,
    stopped: () => boolean,
  ): Promise<{ text: string; stopped: boolean }> => {
    emitFor({ type: 'status', status: 'streaming' });
    let text = '';
    // Decision 043: the row id this reply will carry, taken ONCE so the
    // completion cannot disagree with the deltas about which row it is.
    const rowId = nextRowId();

    for (const chunk of options.reasoningChunks ?? []) {
      if (stopped()) break;
      await sleep(options.chunkDelayMs ?? 0);
      emitFor({ type: 'reasoning-delta', messageId, text: chunk });
    }
    for (const chunk of options.replyChunks ?? []) {
      if (stopped()) break;
      await sleep(options.chunkDelayMs ?? 0);
      text += chunk;
      emitFor({ type: 'text-delta', messageId, text: chunk });
    }

    emitFor({
      type: 'message-completed',
      message: {
        id: messageId,
        role: 'assistant',
        content: text,
        // Decision 043: the completion is where a streamed bubble learns its
        // stored row id. Absent when the scripted row ids run out (or when the
        // test scripted none), which is the "no row yet" case.
        ...(rowId === undefined ? {} : { rowId }),
      },
    });
    return { text, stopped: stopped() };
  };

  /**
   * The `usage` field of `turn-finished`, in one of its three honest shapes
   * (stage 1.5 item 6, stage 1.6 item 8):
   *  - absent entirely, the default, which is what a server that ignores
   *    `stream_options` produces — the "absent stays absent" path;
   *  - present with counters, from `options.usage`;
   *  - present but EMPTY, from `options.emptyUsage`, which a server that sends
   *    the field with no counters produces. That must read as no report at all.
   * Extracted so `runReply` stays under the complexity limit.
   */
  const usagePayload = (): { usage?: { inputTokens?: number; outputTokens?: number } } => {
    if (options.emptyUsage) return { usage: {} };
    return options.usage ? { usage: options.usage } : {};
  };

  const runReply = async (): Promise<void> => {
    running = true;
    let stopped = false;
    abortCurrent = () => {
      stopped = true;
    };

    emitFor({ type: 'status', status: 'connecting' });
    const messageId = `msg-${nextSeq()}`;

    // A failure AFTER some chunks is the mid-stream break (stage 1.6 item 6):
    // the UI painted those chunks, so it must drop them when the turn fails,
    // exactly as the core drops the partial reply from history.
    const afterChunks = options.failWith?.afterChunks;
    if (options.failWith && afterChunks !== undefined && afterChunks > 0) {
      emitFor({ type: 'status', status: 'streaming' });
      for (const chunk of (options.replyChunks ?? []).slice(0, afterChunks)) {
        if (stopped) break;
        await sleep(options.chunkDelayMs ?? 0);
        emitFor({ type: 'text-delta', messageId, text: chunk });
      }
      if (!stopped) {
        emitFailure(options.failWith.code, options.failWith.message);
        running = false;
        abortCurrent = null;
        return;
      }
    } else if (options.failWith) {
      emitFailure(options.failWith.code, options.failWith.message);
      running = false;
      abortCurrent = null;
      return;
    }

    const reply = await emitReply(messageId, () => stopped);
    emitFor({
      type: 'turn-finished',
      messageId,
      reason: reply.stopped ? 'stopped' : 'done',
      ...usagePayload(),
    });
    emitFor({ type: 'status', status: reply.stopped ? 'stopped' : 'idle' });

    running = false;
    abortCurrent = null;
  };

  /**
   * The real core applies the persisted config (or reports the load problem)
   * here. The fake mirrors that: a valid payload replaces the config, a
   * problem emits the settings-load-failed event. Extracted from `send` to
   * keep its cognitive complexity down.
   */
  const applySettingsCommand = (command: ApplySettingsCommand): CommandResult => {
    currentAgentId = command.agentId;
    currentChatId = command.chatId;
    if ('settings' in command.result) {
      const persisted = command.result.settings;
      config = {
        provider: { ...persisted.provider },
        model: persisted.model,
        ...(persisted.temperature !== undefined ? { temperature: persisted.temperature } : {}),
        // Only a manual override survives the file; a detected size is probe
        // output and is never persisted (stage 1.6 item 2).
        ...(persisted.contextSizeOverride !== undefined
          ? { contextSizeOverride: persisted.contextSizeOverride }
          : {}),
        ...(persisted.idleTimeoutSeconds !== undefined
          ? { idleTimeoutSeconds: persisted.idleTimeoutSeconds }
          : {}),
        // Stage 2a gap 4: the approval deadline is a user preference, so the
        // fake carries it too. A field missing from this explicit spread would
        // be dropped in the fake only, which is worse than dropping it in both.
        ...(persisted.approvalTimeoutSeconds !== undefined
          ? { approvalTimeoutSeconds: persisted.approvalTimeoutSeconds }
          : {}),
      };
    } else {
      emitFor({ type: 'settings-load-failed', problem: command.result.settingsProblem });
    }
    return { ok: true };
  };

  /**
   * The terminal commands (`terminal-list`, `terminal-read`, `terminal-resize`,
   * `terminal-input`). Extracted from `send` to keep its cognitive complexity
   * down; each case's semantics are unchanged.
   */
  const terminalCommandResult = (command: Command): CommandResult | undefined => {
    switch (command.type) {
      case 'terminal-list': {
        // An empty chat answers with an empty list — not an error (the
        // "empty is not an error" rule, same as `list-models`).
        const terminals = terminalsFor(command.chatId).map((terminal) =>
          infoOf(command.chatId, terminal),
        );
        return { ok: true, terminals };
      }
      case 'terminal-read': {
        // The late-tab catch-up path (decision 013): replay the fake ring
        // since the cursor, with the honest truncation flag. An unknown
        // terminal is an error, exactly as the core's manager reports it.
        const terminal = terminalsFor(command.chatId).find(
          (entry) => entry.id === command.terminalId,
        );
        if (!terminal) {
          return {
            ok: false,
            code: 'invalid-command',
            message: `Unknown terminal ${command.terminalId}`,
          };
        }
        const output = terminal.output ?? '';
        const truncated = terminal.truncated ?? false;
        const data = truncated ? output : output.slice(command.cursor);
        return { ok: true, data, cursor: output.length, truncated };
      }
      case 'terminal-resize': {
        // The fake has no pty; recording the request is the point (the UI's
        // job is only to SEND it). An unknown terminal is an error.
        const terminal = terminalsFor(command.chatId).find(
          (entry) => entry.id === command.terminalId,
        );
        if (!terminal) {
          return {
            ok: false,
            code: 'invalid-command',
            message: `Unknown terminal ${command.terminalId}`,
          };
        }
        return { ok: true };
      }
      case 'terminal-input': {
        // Decision 013: typed bytes travel ONLY on this command — the fake
        // records the command (via `sent`) and keeps nothing else, mirroring
        // the core: no log, no event, no history.
        return { ok: true };
      }
      default:
        return undefined;
    }
  };

  /**
   * The message-row commands the fake answers without stored rows of its own
   * (swipe and row-id addressing, decision 043): the command is recorded (via
   * `sent`), and a scripted unknown id is refused the way the core refuses it.
   */
  const rowCommandResult = (command: Command): CommandResult | undefined => {
    switch (command.type) {
      case 'swipe-regenerate':
      case 'swipe-switch': {
        // The fake has no stored rows of its own: it answers with the
        // scripted groups (the UI's job is only to SEND the command and
        // render what comes back), mirroring the search case above. An
        // unknown id is refused the way the core refuses it (decision 043).
        if (options.unknownMessageId !== undefined) return unknownMessageIdResult();
        return { ok: true, swipeGroups: options.swipeGroups ?? [] };
      }
      case 'set-markdown-toggle': {
        // Stage 3b fix pass (item 3): the fake accepts the command (the UI's
        // job here is only to SEND it and render what the core reports back).
        // A test that needs the real persistence drives the real core.
        // Decision 043: the id is the stored row id, and an unknown one is an
        // error that changes nothing.
        if (options.unknownMessageId !== undefined) return unknownMessageIdResult();
        return { ok: true };
      }
      case 'edit-message':
      case 'delete-message':
      case 'delete-from-here':
      case 'regenerate-from':
      case 'branch-from': {
        // Decision 043: the fake has no stored rows, so it records the
        // command (which is what a UI test asserts — the id it SENT) and,
        // when the test asked for a refusal, refuses it like the core does.
        if (options.unknownMessageId !== undefined) return unknownMessageIdResult();
        return { ok: true };
      }
      default:
        return undefined;
    }
  };

  /**
   * The `send-message` command: the busy guard, the scripted image refusal
   * (stage 3c item 6), the user-message completion mirror (stage 3c item 2)
   * and the scripted reply kickoff. Extracted from `send` for complexity.
   */
  const sendMessageResult = (
    command: Extract<Command, { type: 'send-message' }>,
  ): CommandResult => {
    if (running) {
      return { ok: false, code: 'bad-request', message: 'A reply is already running.' };
    }
    // Stage 3c item 6: a fake refusal of an image send — the real core
    // refuses it with the no-vision marker when the model lacks vision.
    if (
      options.refuseImageSend === true &&
      command.attachments !== undefined &&
      command.attachments.length > 0
    ) {
      return { ok: false, code: 'bad-request', message: '__NO_VISION__' };
    }
    // Stage 3c item 2: a send that carried attachment references is
    // mirrored by the real core's user-message completion — one
    // `message-completed` for the stored user message (references and
    // row id included) BEFORE the scripted assistant reply starts. The
    // optimistic bubble the store appended is confirmed by it, never
    // duplicated (finishMessage matches it by role/content).
    if (command.attachments !== undefined && command.attachments.length > 0) {
      emitFor({
        type: 'message-completed',
        message: {
          id: `msg-${nextSeq()}`,
          role: 'user',
          content: command.text,
          ...(options.rowIds !== undefined ? { rowId: nextRowId() } : {}),
          attachments: command.attachments,
        },
      });
    }
    pending = runReply();
    return { ok: true };
  };

  const connection: FakeConnection = {
    get ready(): boolean {
      return true;
    },
    sent,

    async stop(): Promise<void> {
      abortCurrent?.();
    },

    async send(command: Command): Promise<CommandResult> {
      sent.push(command);
      if (command.type === 'send-message' || command.type === 'stop') {
        currentAgentId = command.agentId;
        currentChatId = command.chatId;
      }

      switch (command.type) {
        case 'send-message':
          return sendMessageResult(command);
        case 'stop': {
          abortCurrent?.();
          return { ok: true };
        }
        case 'get-connection':
          return { ok: true, config, state };
        case 'set-connection': {
          config = command.config;
          state = {
            reachable: true,
            models: options.models ?? ['fake-model'],
            ...(options.detectedCapabilities !== undefined
              ? { detectedCapabilities: options.detectedCapabilities }
              : {}),
          };
          return { ok: true, config, state };
        }
        case 'test-connection':
          // The fake mirrors the core (stage 1.6 item 1): a DRAFT is probed and
          // returned WITHOUT becoming the fake's config, so a UI test can assert
          // that testing does not save. `config` in the result stays the saved one.
          state = {
            reachable: true,
            models: options.models ?? ['fake-model'],
            ...(options.detectedCapabilities !== undefined
              ? { detectedCapabilities: options.detectedCapabilities }
              : {}),
          };
          return { ok: true, config, state };
        case 'list-models':
          return { ok: true, models: options.models ?? ['fake-model'] };
        case 'get-state':
          return {
            ok: true,
            history: options.history ?? [],
            running,
            config,
            state,
            swipeGroups: options.swipeGroups ?? [],
            markdownToggles: options.markdownToggles ?? {},
            // Stage 4b item 5: the stored pins ride the same result — the
            // panel renders them after a reload without a second read.
            ...(contextPins.length > 0 ? { contextPins } : {}),
          };
        case 'set-context-pins': {
          // Stage 4b item 5: the fake mirrors the core — the pins are stored
          // in the fake's list, the UI's job is only to SEND the command and
          // render what comes back. An identity-less pin is refused like the
          // core refuses it.
          if (
            command.pins.some(
              (pin) =>
                pin.rowId === undefined &&
                pin.callId === undefined &&
                pin.attachmentName === undefined,
            )
          ) {
            return {
              ok: false,
              code: 'bad-request',
              message: 'A pin must name a message, tool call or attachment',
            };
          }
          contextPins = command.pins;
          return { ok: true, pins: command.pins };
        }
        case 'reset-history':
          return { ok: true };
        case 'apply-settings':
          return applySettingsCommand(command);
        case 'answer-approval':
        case 'pause-approval-timer':
        case 'resume-approval-timer':
          // Stage 2a gap fix: the UI sends these to the CORE, which owns the
          // approval deadline, pause state and expiry. The fake has no approval
          // registry of its own, so it accepts the command (the UI's job here is
          // only to SEND it and render what the core reports back); a test that
          // needs the core's behaviour drives the real registry in
          // `packages/core/src/approvals/approvals.test.ts`.
          return { ok: true };
        case 'set-working-folder': {
          // Stage 2c item 6 (decision 018): the fake mirrors the core's
          // command — the UI's job is only to SEND it. The fake has no fs
          // host to validate against, so it accepts the command (a test that
          // needs the validation drives the real core in
          // `packages/core/src/agent/agent-service.test.ts`); the fake can
          // also announce the event itself via `announceWorkingFolderChanged`.
          return { ok: true };
        }
        case 'search': {
          // Stage 3a item 7 (decision 036): the fake mirrors the core's
          // command — the UI's job is only to SEND it and render what comes
          // back. The fake answers with the scripted `searchHits` (default:
          // the honest empty list); a test that needs the real index drives
          // the real core in `apps/desktop/src/core-host/db-search.test.ts`.
          return { ok: true, hits: options.searchHits ?? [] };
        }
        case 'list-queued-approvals': {
          // Stage 3e item 5: the fake mirrors the core's command — the UI's
          // job is only to SEND it and render what comes back. The fake
          // answers with the scripted `queuedApprovals` (default: the honest
          // empty list); a test that needs the real queue drives the real
          // core in `apps/desktop/src/core-host/db-history.test.ts`.
          return { ok: true, queued: options.queuedApprovals ?? [] };
        }
        case 'list-memories': {
          // Stage 4a item 5: the fake mirrors the core's command — the UI's
          // job is only to SEND it and render what comes back. The fake
          // answers with the scripted `memories` (default: the honest empty
          // list); a test that needs the real store drives the real core in
          // `apps/desktop/src/core-host/db-memories.test.ts`.
          return { ok: true, memories: options.memories ?? [] };
        }
        case 'dismiss-queued-approval': {
          // Stage 3e item 5: the fake mirrors the core's command — the row
          // goes in the core, the UI's job is only to SEND it. The fake has
          // no stored queue of its own; it accepts the command (the store's
          // list shrinks when the core confirms).
          return { ok: true };
        }
        case 'list-chats': {
          // Follow-up item 3: the fake mirrors the core's command — the UI's
          // job is only to SEND it and render what comes back. The fake
          // answers with the scripted `chats` (default: the honest empty
          // list); a test that needs the real badge logic drives the real
          // core in `apps/desktop/src/core-host/db-history.test.ts`.
          return { ok: true, chats: options.chats ?? [] };
        }
        case 'create-chat': {
          // Stage 3e item 7: the fake mirrors the core's command — the core
          // allocates the id and remembers a TEMPORARY chat in memory. The
          // UI's job is only to SEND it and render what comes back; the fake
          // answers with the allocated id and echoes the temporary flag, so a
          // UI test can assert the label and the warning.
          return {
            ok: true,
            chatId: command.newChatId,
            ...(command.temporary === true ? { temporary: true } : {}),
          };
        }
        case 'keep-chat': {
          // Stage 3e item 7: the fake mirrors the core's command — the core
          // promotes the temporary chat into the database. The UI's job is
          // only to SEND it; the fake answers with the promoted chat id.
          return { ok: true, chatId: command.chatId };
        }
        case 'get-chat-state': {
          // Stage 3e fix pass (item 2): the fake mirrors the core's command —
          // the state lives in the core (here: the fake's one variable), so a
          // read answers with what was last stored. A test that needs the
          // real persistence drives the real core in
          // `apps/desktop/src/core-host/db-chats.test.ts`.
          return { ok: true, chatState };
        }
        case 'set-chat-state': {
          // Stage 3e fix pass (item 2): the fake mirrors the core's command —
          // it stores the WHOLE state it is given and answers with it as
          // stored, exactly as the real `handleSetChatState` does (and without
          // the `chats-changed` event: the fake has no chat list, and the
          // store updates from this result). The UI's job is only to SEND it
          // and render what comes back.
          chatState = command.state;
          return { ok: true, chatState };
        }
        default: {
          const delegated = terminalCommandResult(command) ?? rowCommandResult(command);
          return delegated ?? { ok: false, code: 'invalid-command', message: 'Unknown command' };
        }
      }
    },

    onEvent(listener: (event: CoreEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /**
     * Stage 2c item 4 (decision 016): emit the terminal lifecycle events a
     * real core emits when the terminal tool opens / kills a shell. The fake's
     * registry is updated in the same call, so a test that emits `created`
     * and then lists sees the new terminal.
     */
    announceTerminalCreated(chatId: string, terminal: FakeTerminal): void {
      const terminals = terminalsFor(chatId);
      if (!terminals.some((entry) => entry.id === terminal.id)) {
        setTerminalsFor(chatId, [...terminals, terminal]);
      }
      emitFor({
        type: 'terminal-created',
        terminalId: terminal.id,
        cwd: terminal.cwd,
        cursor: terminal.output?.length ?? 0,
      });
    },

    announceTerminalClosed(chatId: string, terminalId: string): void {
      setTerminalsFor(
        chatId,
        terminalsFor(chatId).filter((entry) => entry.id !== terminalId),
      );
      emitFor({ type: 'terminal-closed', terminalId });
    },

    /** Replace the fake's terminal registry for a chat (scripted setup). */
    setTerminals(chatId: string, terminals: FakeTerminal[]): void {
      setTerminalsFor(chatId, terminals);
    },

    /**
     * Stage 2c item 6 (decision 018): emit `working-folder-changed` — the
     * event a real core emits after a successful `set-working-folder`. The
     * fake keeps no folder of its own (the core owns it); this only announces
     * what a test scripts.
     */
    announceWorkingFolderChanged(chatId: string, workingFolder: string): void {
      currentChatId = chatId;
      emitFor({ type: 'working-folder-changed', workingFolder });
    },

    /**
     * Stage 4 follow-up item 3: emit `connection-changed` — the event a real
     * core emits when its background probe of the saved config lands. The fake
     * keeps the announced state as its own, so a later get-connection /
     * get-state answers with it (the same truth the core publishes).
     */
    announceConnectionChanged(chatId: string, announced: ConnectionState): void {
      currentChatId = chatId;
      state = announced;
      emitFor({ type: 'connection-changed', state: announced });
    },

    async settled(): Promise<void> {
      await pending;
    },
  };

  return connection;
}
