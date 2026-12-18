import {
  commandSchema,
  connectionConfigSchema,
  coreEventSchema,
  type ApplySettingsCommand,
  type Command,
  type CommandResult,
  type ConnectionConfig,
  type ConnectionState,
  type CoreEvent,
} from '@kleio/protocol';

import { createInMemoryHistory, type History } from '../history/in-memory-history.js';
import { ModelError, type ModelClient } from '../model/client.js';
import { createOpenAiClient } from '../model/openai-client.js';
import { toConnectionConfig } from '../settings/settings-store.js';
import { runTurn } from './run-turn.js';

/** One chat's worth of state. Stage 1 keeps everything in memory. */
interface ChatState {
  history: History;
  controller: AbortController | null;
  seq: number;
}

export interface AgentServiceOptions {
  /** Where events go. The desktop host forwards them over IPC. */
  emit: (event: CoreEvent) => void;
  /** Injected in tests; defaults to a real OpenAI-compatible client. */
  createClient?: (config: ConnectionConfig) => ModelClient;
  agentId?: string;
  /**
   * Called after the connection config changes (user save, or the startup
   * `apply-settings` from the main process). The host uses this to persist the
   * new config; the core itself never touches the file.
   */
  onConfigChange?: (config: ConnectionConfig) => void;
  /**
   * The API key, delivered out-of-band by the main process (from the system
   * keyring) over a dedicated `set-api-key` instruction — never through the
   * command channel, the persisted config, an event or a result (DESIGN.md
   * section 4; stage 1.5 item 2). `undefined` means no key is set. Held in
   * memory only; the core never persists it.
   */
  apiKey?: string;
}

export interface AgentService {
  /** Validate and dispatch one command. Never throws for bad input. */
  handle(raw: unknown): Promise<CommandResult>;
  /** Current connection settings, or undefined before the first save. */
  getConfig(): ConnectionConfig | undefined;
  /**
   * Deliver the API key out-of-band (the main process posts a `set-api-key`
   * instruction at startup and whenever the keyring value changes). An empty
   * value clears it. The key is never returned by any method and never
   * appears in an event or a command result.
   */
  setApiKey(value: string | undefined): void;
  /** Whether a key is currently held. Exposed as a boolean only — never the key. */
  hasApiKey(): boolean;
  stop(chatId: string): void;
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
 * Ties commands to the turn runner. Deliberately small: stage 1 has one provider,
 * in-memory history and no tools. The shape (command in, events out) is what later
 * stages grow into.
 */
export function createAgentService(options: AgentServiceOptions): AgentService {
  const emit = options.emit;
  const agentId = options.agentId ?? 'main';
  const chats = new Map<string, ChatState>();
  let config: ConnectionConfig = DEFAULT_CONFIG;
  let state: ConnectionState = { reachable: false, models: [] };
  // In-memory only. Set by the main process at startup and on keyring change;
  // never persisted, never emitted, never in a result.
  let apiKey: string | undefined = options.apiKey;
  if (apiKey !== undefined && apiKey.length === 0) apiKey = undefined;

  const applyConfig = (next: ConnectionConfig): void => {
    config = next;
    options.onConfigChange?.(next);
  };

  const chatState = (chatId: string): ChatState => {
    const existing = chats.get(chatId);
    if (existing) return existing;
    const created: ChatState = { history: createInMemoryHistory(), controller: null, seq: 0 };
    chats.set(chatId, created);
    return created;
  };

  const nextSeq = (chatId: string): number => {
    const chat = chatState(chatId);
    chat.seq += 1;
    return chat.seq;
  };

  /**
   * Emit an event that already carries its own `type`. The payload is validated
   * against the protocol schema, so a malformed event fails here instead of
   * crossing the IPC boundary.
   */
  /**
   * `Omit` does not distribute over a union, so strip the identity fields per
   * member instead. The result is the event payload without agentId/chatId/seq.
   */
  type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
  type EventPayload = DistributiveOmit<CoreEvent, 'agentId' | 'chatId' | 'seq'>;

  const emitFor = (chatId: string, event: EventPayload): void => {
    const full = { ...event, agentId, chatId, seq: nextSeq(chatId) };
    // Validate on the way out: a bad event should fail here, not in the UI.
    emit(coreEventSchema.parse(full));
  };

  const clientFor = (cfg: ConnectionConfig): ModelClient => {
    if (options.createClient) return options.createClient(cfg);
    return createOpenAiClient({
      baseUrl: cfg.provider.baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(cfg.idleTimeoutSeconds !== undefined
        ? { idleTimeoutSeconds: cfg.idleTimeoutSeconds }
        : {}),
    });
  };

  const probe = async (chatId: string, cfg: ConnectionConfig): Promise<ConnectionState> => {
    const controller = new AbortController();
    try {
      const client = clientFor(cfg);
      const models = await client.listModels(controller.signal);
      const detectedContextSize = await client
        .detectContextSize(cfg.model, controller.signal)
        .catch(() => undefined);
      const next: ConnectionState = {
        reachable: true,
        models,
        ...(detectedContextSize ? { detectedContextSize } : {}),
        ...(detectedContextSize === undefined ? { contextSizeDetectionFailed: true } : {}),
      };
      state = next;
      return next;
    } catch (error) {
      const kind = error instanceof ModelError ? error.kind : 'unknown';
      const message = error instanceof Error ? error.message : String(error);
      // A probe that TIMED OUT means the server is reachable but busy (it may
      // be processing a long prompt), which is a different story for the user
      // than a refused connection. Flagged separately so the UI can say so
      // (stage 1.5 item 4).
      const timedOut = kind === 'server-slow';
      const next: ConnectionState = {
        reachable: false,
        models: [],
        error: message,
        contextSizeDetectionFailed: true,
        ...(timedOut ? { probeTimedOut: true } : {}),
      };
      state = next;
      emitFor(chatId, {
        type: 'error',
        code: kind === 'unknown' ? 'unknown' : kind,
        message,
        retryable: error instanceof ModelError ? error.retryable : false,
      });
      return next;
    }
  };

  const runChat = async (chatId: string, text: string): Promise<CommandResult> => {
    const chat = chatState(chatId);
    if (chat.controller) {
      return {
        ok: false,
        code: 'bad-request',
        message: 'A reply is already running. Stop it first.',
      };
    }

    const controller = new AbortController();
    chat.controller = controller;
    chat.history.append({ role: 'user', content: text });

    const messageId = `msg-${chat.seq + 1}`;
    emitFor(chatId, { type: 'status', status: 'connecting' });

    const result = await runTurn({
      client: clientFor(config),
      history: chat.history,
      model: config.model,
      ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
      agentId,
      chatId,
      messageId,
      emit: (event: CoreEvent) => emit(event),
      signal: controller.signal,
    });

    chat.controller = null;
    void result;
    return { ok: true };
  };

  /**
   * Apply the result of reading the persisted settings file (see
   * applySettingsCommandSchema). A valid payload replaces the defaults; a
   * corrupt or unreadable one keeps them and raises a notice instead of
   * throwing. Extracted from `handle` to keep its cognitive complexity down.
   */
  const applySettings = (chatId: string, result: ApplySettingsCommand['result']): CommandResult => {
    if ('settingsProblem' in result) {
      emitFor(chatId, { type: 'settings-load-failed', problem: result.settingsProblem });
      return { ok: true };
    }
    // Re-validate the persisted payload before trusting it, then build the
    // live config. The persisted shape is a strict subset of the config.
    const loaded = toConnectionConfig(result.settings);
    if ('settingsProblem' in loaded) {
      emitFor(chatId, { type: 'settings-load-failed', problem: loaded.settingsProblem });
      return { ok: true };
    }
    applyConfig(
      connectionConfigSchema.parse({
        provider: loaded.settings.provider,
        model: loaded.settings.model,
        ...(loaded.settings.temperature !== undefined
          ? { temperature: loaded.settings.temperature }
          : {}),
        ...(loaded.settings.contextSize !== undefined
          ? { contextSize: loaded.settings.contextSize }
          : {}),
        ...(loaded.settings.idleTimeoutSeconds !== undefined
          ? { idleTimeoutSeconds: loaded.settings.idleTimeoutSeconds }
          : {}),
      }),
    );
    return { ok: true };
  };

  const handle = async (raw: unknown): Promise<CommandResult> => {
    const parsed = commandSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        code: 'invalid-command',
        message: parsed.error.issues.map((issue) => issue.message).join('; ') || 'Invalid command',
      };
    }

    const command: Command = parsed.data;
    const chatId = command.chatId;

    switch (command.type) {
      case 'send-message':
        return runChat(chatId, command.text);

      case 'stop': {
        const chat = chatState(chatId);
        if (chat.controller) {
          chat.controller.abort();
          emitFor(chatId, { type: 'status', status: 'stopped' });
        }
        return { ok: true };
      }

      case 'get-connection':
        return { ok: true, config, state };

      case 'set-connection': {
        const parsedConfig = connectionConfigSchema.safeParse(command.config);
        if (!parsedConfig.success) {
          return {
            ok: false,
            code: 'invalid-command',
            message: 'Connection settings are invalid',
          };
        }
        applyConfig(parsedConfig.data);
        const nextState = await probe(chatId, config);
        return { ok: true, config, state: nextState };
      }

      case 'apply-settings':
        return applySettings(chatId, command.result);

      case 'set-api-key':
        // Out-of-band key delivery from the main process (never in a result
        // or event). Empty value clears it; the result is the plain {ok: true}.
        apiKey = command.value.length > 0 ? command.value : undefined;
        return { ok: true };

      case 'test-connection': {
        const nextState = await probe(chatId, config);
        return { ok: true, config, state: nextState };
      }

      case 'list-models': {
        const controller = new AbortController();
        try {
          const models = await clientFor(config).listModels(controller.signal);
          return { ok: true, models };
        } catch (error) {
          const kind = error instanceof ModelError ? error.kind : 'unknown';
          return {
            ok: false,
            code: kind,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }

      case 'get-state': {
        const chat = chatState(chatId);
        return {
          ok: true,
          history: chat.history.snapshot(),
          running: chat.controller !== null,
          config,
          state,
        };
      }

      case 'reset-history': {
        const chat = chatState(chatId);
        chat.history.replaceAll(command.history);
        return { ok: true };
      }

      default: {
        const exhaustive: never = command;
        return {
          ok: false,
          code: 'invalid-command',
          message: `Unknown command ${JSON.stringify(exhaustive)}`,
        };
      }
    }
  };

  return {
    handle,
    getConfig: (): ConnectionConfig | undefined => config,
    setApiKey(value: string | undefined): void {
      apiKey = value !== undefined && value.length > 0 ? value : undefined;
    },
    hasApiKey(): boolean {
      return apiKey !== undefined;
    },
    stop(chatId: string): void {
      chatState(chatId).controller?.abort();
    },
  };
}
