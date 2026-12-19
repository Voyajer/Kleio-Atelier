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

  /** The error half of a failed turn: an error event and nothing else. */
  const emitFailure = (code: ErrorCode, message: string): void => {
    emitFor({ type: 'error', code, message, retryable: true });
  };

  /**
   * The success half: reasoning, then text, then the two closing events.
   * `messageId` is the id the caller already announced, so the deltas and the
   * completion agree on one message.
   */
  const emitReply = async (
    messageId: string,
    stopped: () => boolean,
  ): Promise<{ text: string; stopped: boolean }> => {
    emitFor({ type: 'status', status: 'streaming' });
    let text = '';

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
      message: { id: messageId, role: 'assistant', content: text },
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
