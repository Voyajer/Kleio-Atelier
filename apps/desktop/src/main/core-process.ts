import { utilityProcess, type UtilityProcess } from 'electron';

import { connectionConfigSchema, eventEnvelopeSchema, rpcRequestSchema } from '@kleio/protocol';
import type { Command, CommandResult, ConnectionConfig, CoreEvent } from '@kleio/protocol';

interface HostResponse {
  type: 'response';
  id: number;
  result: CommandResult;
}

/** Synthetic events are addressed to the main chat, as the task specified. */
const MAIN_AGENT_ID = 'main';
const MAIN_CHAT_ID = 'main';

/**
 * Owns the core `utilityProcess`. The renderer never talks to the core directly;
 * it sends a command here and receives events on the IPC channel.
 */
export interface CoreProcessOptions {
  /**
   * Commands the core must receive before any UI command can act on state —
   * e.g. `apply-settings` carrying the persisted connection config. They are
   * posted in order right after the fork, ahead of anything the renderer sends.
   */
  initialCommands?: Command[];
  /**
   * Called by the core host when the connection config changes (user save or
   * the startup apply), so the main process can persist it.
   */
  onConfigChanged?: (config: ConnectionConfig) => void;
}

export class CoreProcess {
  private process: UtilityProcess | null = null;
  private readonly pending = new Map<number, (result: CommandResult) => void>();
  /** Monotonic counter for synthetic events emitted by the main process itself. */
  private syntheticSeq = 0;
  /** Commands posted to the core immediately after it is forked, in order. */
  private readonly initialCommands: Command[];
  private readonly onConfigChanged: ((config: ConnectionConfig) => void) | undefined;

  constructor(
    private readonly hostPath: string,
    private readonly onEvent: (event: CoreEvent) => void,
    options: CoreProcessOptions = {},
  ) {
    this.initialCommands = options.initialCommands ? [...options.initialCommands] : [];
    this.onConfigChanged = options.onConfigChanged;
  }

  /** Fork the core. Must be called after app is ready. */
  start(): void {
    if (this.process) return;
    this.process = utilityProcess.fork(this.hostPath, [], {
      serviceName: 'kleio-core',
      stdio: 'pipe',
    });
    for (const command of this.initialCommands) {
      this.process.postMessage({ id: nextInitialId(), command });
    }

    this.process.on('message', (message: unknown) => this.handleMessage(message));
    this.process.on('exit', (code) => {
      this.process = null;
      // Surface the death in the UI instead of failing silently.
      this.emitSyntheticError(`The core stopped unexpectedly (exit code ${String(code)})`);
      for (const [id, resolve] of this.pending) {
        resolve({
          ok: false,
          code: 'unknown',
          message: `The core stopped unexpectedly (exit code ${String(code)})`,
        });
        this.pending.delete(id);
      }
    });
    this.process.stdout?.on('data', (chunk: Buffer) => {
      console.log(`[core] ${chunk.toString().trim()}`);
    });
    this.process.stderr?.on('data', (chunk: Buffer) => {
      console.error(`[core] ${chunk.toString().trim()}`);
    });
  }

  private handleMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return;
    const record = message as { type?: unknown };

    if (record.type === 'response') {
      const response = message as HostResponse;
      const resolve = this.pending.get(response.id);
      if (resolve) {
        resolve(response.result);
        this.pending.delete(response.id);
      }
      return;
    }

    if (record.type === 'event') {
      const parsed = eventEnvelopeSchema.safeParse(message);
      if (parsed.success) this.onEvent(parsed.data.event);
      return;
    }

    // The core host reports connection-config changes here so the main process
    // can persist them. Validated before use: a malformed message is ignored.
    if (record.type === 'config-changed') {
      const parsed = connectionConfigSchema.safeParse((message as { config?: unknown }).config);
      if (parsed.success) this.onConfigChanged?.(parsed.data);
    }
  }

  /** Send one command to the core and wait for its answer. */
  async send(request: unknown): Promise<CommandResult> {
    const parsed = rpcRequestSchema.safeParse(request);
    if (!parsed.success) {
      return { ok: false, code: 'invalid-command', message: 'Malformed request' };
    }
    if (!this.process) {
      // Surface the failure in the UI instead of failing silently.
      this.emitSyntheticError('The core is not running');
      return { ok: false, code: 'unknown', message: 'The core is not running' };
    }

    return new Promise<CommandResult>((resolve) => {
      this.pending.set(parsed.data.id, resolve);
      this.process?.postMessage(parsed.data);
    });
  }

  /**
   * Emit a synthetic error CoreEvent so the renderer's error banner shows it.
   * Uses a monotonic counter for seq to satisfy the schema.
   */
  private emitSyntheticError(message: string): void {
    const errorEvent: CoreEvent = {
      type: 'error',
      agentId: MAIN_AGENT_ID,
      chatId: MAIN_CHAT_ID,
      seq: ++this.syntheticSeq,
      code: 'unknown',
      message,
      retryable: false,
    };
    this.onEvent(errorEvent);
  }

  stop(): void {
    this.process?.kill();
    this.process = null;
  }
}

/**
 * Ids for the startup commands. They live in a namespace far away from the
 * renderer's small increasing ids so a response can never be confused with a
 * renderer request.
 */
let initialCommandId = -1_000_000;
function nextInitialId(): number {
  initialCommandId += 1;
  return initialCommandId;
}
