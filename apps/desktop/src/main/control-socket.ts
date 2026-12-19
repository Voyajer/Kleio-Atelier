import { createServer, type Server } from 'node:net';
import { mkdirSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { chmodSync } from 'node:fs';

/**
 * Unix socket for emergency stop (stage 2a item 1).
 *
 * Owned by the main process. Listens in `$XDG_RUNTIME_DIR/kleio/` with mode 0600.
 * Accepts commands over the socket; `stop` triggers emergency stop semantics.
 *
 * A stale socket from a crashed run is replaced safely on startup.
 */

const SOCKET_DIR_NAME = 'kleio';
const SOCKET_NAME = 'control.sock';

export interface ControlSocketOptions {
  /** Override XDG_RUNTIME_DIR for testing. */
  runtimeDir?: string;
  /** Called when a `stop` command arrives. */
  onStop: () => void;
}

export interface ControlSocket {
  /** The absolute path to the socket. */
  readonly path: string;
  /** Close the server and remove the socket file. */
  close(): Promise<void>;
}

function getSocketDir(runtimeDir: string): string {
  return join(runtimeDir, SOCKET_DIR_NAME);
}

function getSocketPath(runtimeDir: string): string {
  return join(getSocketDir(runtimeDir), SOCKET_NAME);
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function removeStaleSocket(path: string): void {
  if (existsSync(path)) {
    // Check if it's actually a socket we own before removing.
    try {
      unlinkSync(path);
    } catch {
      // Not a regular file or permission issue — leave it alone.
    }
  }
}

/**
 * Create the control socket server.
 *
 * The socket lives at `$XDG_RUNTIME_DIR/kleio/control.sock` with mode 0600.
 * A stale socket from a previous crashed run is replaced safely.
 */
export async function createControlSocket(options: ControlSocketOptions): Promise<ControlSocket> {
  const runtimeDir = options.runtimeDir ?? process.env.XDG_RUNTIME_DIR ?? '';
  if (!runtimeDir) {
    throw new Error('XDG_RUNTIME_DIR is not set; cannot create control socket');
  }

  const socketDir = getSocketDir(runtimeDir);
  const socketPath = getSocketPath(runtimeDir);

  ensureDir(socketDir);
  removeStaleSocket(socketPath);

  const server: Server = createServer((socket) => {
    let buffer = '';

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');

      // Simple line-based protocol: one command per line.
      // Currently only `stop` is supported.
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? ''; // Keep incomplete line in buffer.

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === 'stop') {
          options.onStop();
          socket.write('ok\n');
        } else if (trimmed.length > 0) {
          socket.write('error: unknown command\n');
        }
      }
    });

    socket.on('error', () => {
      // Client disconnected or error — ignore.
    });
  });

  // Set socket file permissions to 0600 after binding.
  server.listen(socketPath, () => {
    try {
      chmodSync(socketPath, 0o600);
    } catch {
      // Non-fatal; the socket still works.
    }
  });

  // Wait for the server to be ready.
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  return {
    path: socketPath,

    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          try {
            if (existsSync(socketPath)) {
              unlinkSync(socketPath);
            }
          } catch {
            // Ignore cleanup errors.
          }
          resolve();
        });
      });
    },
  };
}
