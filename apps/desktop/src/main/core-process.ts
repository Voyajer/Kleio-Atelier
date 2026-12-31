import { utilityProcess, type UtilityProcess } from 'electron';

import type { Rule } from '@kleio/core';
import { z } from 'zod';

import {
  commandSchema,
  connectionConfigSchema,
  eventEnvelopeSchema,
  rpcRequestSchema,
  ruleSchema,
} from '@kleio/protocol';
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
  /**
   * Stage 2d item 2: called by the core host when the Always/Never rules
   * change (a rule created, edited or deleted in the core), so the main
   * process can persist them. Same boundary as settings: the core never
   * touches Node fs; the main process owns the rules file.
   */
  onRulesChanged?: (rules: Rule[]) => void;
  /**
   * Called every time the core process is (re)started, after the initial
   * commands are posted. The main process uses this to re-push the API key
   * from the keyring so it survives a core-host restart instead of the user
   * getting a confusing 401.
   */
  onStarted?: () => void;
}

export class CoreProcess {
  private process: UtilityProcess | null = null;
  private readonly pending = new Map<number, (result: CommandResult) => void>();
  /** Monotonic counter for synthetic events emitted by the main process itself. */
  private syntheticSeq = 0;
  /**
   * Commands to post once the core says it is listening, in order. Held back
   * from `start()` because a message posted straight after `fork()` can reach a
   * child that has not registered its `message` listener yet.
   */
  private queuedInitialCommands: Command[];
  private readonly onConfigChanged: ((config: ConnectionConfig) => void) | undefined;
  private readonly onRulesChanged: ((rules: Rule[]) => void) | undefined;
  private readonly onStarted: (() => void) | undefined;

  constructor(
    private readonly hostPath: string,
    private readonly onEvent: (event: CoreEvent) => void,
    options: CoreProcessOptions = {},
  ) {
    this.queuedInitialCommands = options.initialCommands ? [...options.initialCommands] : [];
    this.onConfigChanged = options.onConfigChanged;
    this.onRulesChanged = options.onRulesChanged;
    this.onStarted = options.onStarted;
  }

  /**
   * Fork the core. Must be called after app is ready.
   *
   * The initial commands are NOT posted here. `utilityProcess.fork` returns
   * before the child has run its own module, so a message posted synchronously
   * after the fork can reach a child that has not registered its `message`
   * listener yet and is dropped on the floor — which is how the persisted
   * settings silently stopped being applied on every start (stage 1.5 item 8,
   * found by driving the real window). Instead the core announces itself with a
   * `ready` message and the queued commands are flushed when it arrives.
   */
  start(): void {
    if (this.process) return;
    this.process = utilityProcess.fork(this.hostPath, [], {
      serviceName: 'kleio-core',
      stdio: 'pipe',
    });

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

  /**
   * Flush the commands queued before the core was ready, in order. Called when
   * the core announces that it is listening, so nothing is posted into a child
   * that cannot receive it yet.
   */
  private flushInitialCommands(): void {
    const queued = this.queuedInitialCommands;
    this.queuedInitialCommands = [];
    for (const command of queued) {
      this.process?.postMessage({ id: nextInitialId(), command });
    }
    // Out-of-band state (the API key) goes out only once the core can accept
    // it, so a core restart cannot leave the user with a confusing 401.
    this.onStarted?.();
  }

  private handleMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return;
    const record = message as { type?: unknown };

    // The core host says it is listening. Everything queued for startup goes
    // out now; see `start()`.
    if (record.type === 'ready') {
      this.flushInitialCommands();
      return;
    }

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
      // The core host posts `{type: 'event', envelope: {event}}`, so the event
      // lives under `envelope`. Validating the whole message against
      // `eventEnvelopeSchema` (which is `{event}`) never matched, so EVERY core
      // event was silently dropped and the UI never saw a single delta — found
      // by driving the real window against the e2e fake server.
      const parsed = eventEnvelopeSchema.safeParse((message as { envelope?: unknown }).envelope);
      if (parsed.success) this.onEvent(parsed.data.event);
      return;
    }

    // The core host reports a failed database open/migration here so the REAL
    // reason reaches the screen (a generic "could not open" is useless when a
    // newer database asks the user to update the app).
    if (record.type === 'database-failed') {
      const parsed = z.string().safeParse((message as { message?: unknown }).message);
      if (parsed.success) {
        this.emitSyntheticError(parsed.data);
      }
      return;
    }

    // The core host reports connection-config changes here so the main process
    // can persist them. Validated before use: a malformed message is ignored.
    if (record.type === 'config-changed') {
      const parsed = connectionConfigSchema.safeParse((message as { config?: unknown }).config);
      if (parsed.success) this.onConfigChanged?.(parsed.data);
      return;
    }

    // Stage 2d item 2: the core host reports rule changes here so the main
    // process can persist them. Validated before use: a malformed message is
    // ignored. The wire shape is the ruleSchema array (same as apply-rules).
    if (record.type === 'rules-changed') {
      const parsed = z.array(ruleSchema).safeParse((message as { rules?: unknown }).rules);
      if (parsed.success) this.onRulesChanged?.(parsed.data);
    }
  }

  /**
   * Post one validated command WITHOUT waiting for its answer. Used for the
   * out-of-band `set-api-key` delivery: the main process never needs the
   * result (it is always `{ok: true}` and must never carry the key), and the
   * id namespace stays far away from the renderer's so a late response can
   * never resolve a renderer promise.
   */
  notify(command: unknown): boolean {
    const parsed = commandSchema.safeParse(command);
    if (!parsed.success) return false;
    if (!this.process) return false;
    this.process.postMessage({ id: nextNotifyId(), command: parsed.data });
    return true;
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
   *
   * KNOWN LIMITATION (stage 1.6 item 7): this is a SEPARATE counter from the
   * core's per-chat one in packages/core/src/agent/event-seq.ts, and it cannot
   * be merged. It fires precisely when the core is NOT running, so there is no
   * core sink to route it through, and it lives in a different process anyway.
   * A synthetic `seq` of 1 can therefore coincide with the core's first event on
   * the same chat. Nothing reads `seq` today, so this is recorded rather than
   * fixed here; unifying it is a protocol-level change.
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
/**
 * Ids for the startup commands, in their own namespace far from the renderer's.
 *
 * These MUST be non-negative: `rpcRequestSchema` declares `id` as
 * `z.number().int().nonnegative()`, and the core host parses every inbound
 * message with that schema. A negative id made the whole `apply-settings`
 * command fail validation, so the core answered "Malformed request sent to the
 * core" and the persisted config was silently discarded on every start — which
 * is why saved settings did not survive a restart (stage 1.5 item 8, found by
 * driving the real window). The namespace sits between the renderer's
 * (from 0) and the notifications' (from 2_000_000).
 */
let initialCommandId = 1_000_000;
function nextInitialId(): number {
  initialCommandId += 1;
  return initialCommandId;
}

/**
 * Ids for fire-and-forget notifications (the `set-api-key` push). Positive
 * and far above the renderer's small counter; the core's response to one is
 * simply dropped because no promise is pending under it.
 */
let notifyId = 2_000_000;
function nextNotifyId(): number {
  notifyId += 1;
  return notifyId;
}
