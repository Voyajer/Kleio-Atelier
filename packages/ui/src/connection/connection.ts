import type { Command, CommandResult, CoreEvent } from '@kleio/protocol';

/**
 * The only way the UI reaches the core. The desktop app supplies an IPC
 * implementation; a phone browser would supply a WebSocket one. The UI never
 * imports Node, Electron or the core (DESIGN.md section 3).
 */
export interface Connection {
  /** Send one command and wait for its answer. */
  send(command: Command): Promise<CommandResult>;
  /** Subscribe to core events. Returns an unsubscribe function. */
  onEvent(listener: (event: CoreEvent) => void): () => void;
  /** True once the underlying transport is ready. */
  readonly ready: boolean;
}

/** Convenience: send a command and fail loudly if the core said no. */
export async function expectOk<T extends CommandResult>(
  connection: Connection,
  command: Command,
  pick: (result: T) => boolean,
): Promise<T> {
  const result = await connection.send(command);
  if (!result.ok || !pick(result as T)) {
    const message = result.ok ? 'Unexpected response from the core' : result.message;
    throw new Error(message);
  }
  return result as T;
}
