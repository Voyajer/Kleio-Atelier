import {
  coreEventSchema,
  type ApplySettingsCommand,
  type ErrorCode,
  type Command,
  type CommandResult,
  type ConnectionConfig,
  type ConnectionState,
  type CoreEvent,
} from '@kleio/protocol';

/**
 * An in-memory Connection for tests and for running the UI without the desktop
 * shell. It replays a scripted reply so streaming and stop can be exercised.
 */
export interface FakeConnectionOptions {
  config?: ConnectionConfig;
  state?: ConnectionState;
  models?: string[];
  /** Text chunks the scripted reply emits, in order. */
  replyChunks?: string[];
  /** Reasoning chunks emitted before the text. */
  reasoningChunks?: string[];
  /** Emit an error event instead of a reply. */
  failWith?: { code: ErrorCode; message: string };
  /** Milliseconds between chunks. */
  chunkDelayMs?: number;
  /**
   * Usage the scripted `turn-finished` carries (stage 1.5 item 6). Absent by
   * default, mirroring a server that reports nothing — the store must then
   * record no usage rather than zeros.
   */
  usage?: { inputTokens?: number; outputTokens?: number };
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

export function createFakeConnection(options: FakeConnectionOptions = {}): FakeConnection {
  const listeners = new Set<(event: CoreEvent) => void>();
  const sent: Command[] = [];
  let config: ConnectionConfig = options.config ?? DEFAULT_CONFIG;
  let state: ConnectionState = options.state ?? { reachable: false, models: [] };
  let seq = 0;
  let currentAgentId = 'main';
  let currentChatId = 'chat-1';
  let running = false;
  let abortCurrent: (() => void) | null = null;
  let pending: Promise<void> = Promise.resolve();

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

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  const runReply = async (): Promise<void> => {
    running = true;
    let stopped = false;
    abortCurrent = () => {
      stopped = true;
    };

    emitFor({ type: 'status', status: 'connecting' });

    if (options.failWith) {
      emitFor({
        type: 'error',
        code: options.failWith.code,
        message: options.failWith.message,
        retryable: true,
      });
      running = false;
      abortCurrent = null;
      return;
    }

    emitFor({ type: 'status', status: 'streaming' });
    const messageId = `msg-${nextSeq()}`;
    let text = '';

    for (const chunk of options.reasoningChunks ?? []) {
      if (stopped) break;
      await sleep(options.chunkDelayMs ?? 0);
      emitFor({ type: 'reasoning-delta', messageId, text: chunk });
    }
    for (const chunk of options.replyChunks ?? []) {
      if (stopped) break;
      await sleep(options.chunkDelayMs ?? 0);
      text += chunk;
      emitFor({ type: 'text-delta', messageId, text: chunk });
    }

    emitFor({
      type: 'message-completed',
      message: { id: messageId, role: 'assistant', content: text },
    });
    emitFor({
      type: 'turn-finished',
      messageId,
      reason: stopped ? 'stopped' : 'done',
      // Omitted entirely when the fake has no usage, so the "absent stays
      // absent" path is exercised by default.
      ...(options.usage ? { usage: options.usage } : {}),
    });
    emitFor({ type: 'status', status: stopped ? 'stopped' : 'idle' });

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
      };
    } else {
      emitFor({ type: 'settings-load-failed', problem: command.result.settingsProblem });
    }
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
        case 'send-message': {
          if (running) {
            return { ok: false, code: 'bad-request', message: 'A reply is already running.' };
          }
          pending = runReply();
          return { ok: true };
        }
        case 'stop': {
          abortCurrent?.();
          return { ok: true };
        }
        case 'get-connection':
          return { ok: true, config, state };
        case 'set-connection': {
          config = command.config;
          state = { reachable: true, models: options.models ?? ['fake-model'] };
          return { ok: true, config, state };
        }
        case 'test-connection':
          // The fake mirrors the core (stage 1.6 item 1): a DRAFT is probed and
          // returned WITHOUT becoming the fake's config, so a UI test can assert
          // that testing does not save. `config` in the result stays the saved one.
          state = { reachable: true, models: options.models ?? ['fake-model'] };
          return { ok: true, config, state };
        case 'list-models':
          return { ok: true, models: options.models ?? ['fake-model'] };
        case 'get-state':
          return { ok: true, history: [], running, config, state };
        case 'reset-history':
          return { ok: true };
        case 'apply-settings':
          return applySettingsCommand(command);
        default:
          return { ok: false, code: 'invalid-command', message: 'Unknown command' };
      }
    },

    onEvent(listener: (event: CoreEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async settled(): Promise<void> {
      await pending;
    },
  };

  return connection;
}
