import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createControlSocket, type ControlSocket } from './control-socket.js';

/**
 * Stage 2a item 1: the control socket. These tests prove the socket exists,
 * has the right permissions, and that `stop` reaches the handler.
 */

describe('control socket (stage 2a item 1)', () => {
  let runtimeDir: string;
  let socket: ControlSocket | null = null;
  let stopCalled = false;

  beforeEach(() => {
    runtimeDir = mkdtempSync(join(tmpdir(), 'kleio-test-'));
    stopCalled = false;
  });

  afterEach(async () => {
    if (socket) {
      await socket.close();
      socket = null;
    }
    rmSync(runtimeDir, { recursive: true, force: true });
  });

  it('creates the socket in $XDG_RUNTIME_DIR/kleio/ with mode 0600', async () => {
    socket = await createControlSocket({
      runtimeDir,
      onStop: () => {
        stopCalled = true;
      },
    });

    expect(socket.path).toBe(join(runtimeDir, 'kleio', 'control.sock'));

    // The socket file must exist and have mode 0600.
    const { statSync } = await import('node:fs');
    const stats = statSync(socket.path);
    // Mode 0600 = owner read/write only. The low 9 bits are 0o600.
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('calls onStop when it receives "stop"', async () => {
    const created = await createControlSocket({
      runtimeDir,
      onStop: () => {
        stopCalled = true;
      },
    });
    socket = created;

    // Connect and send "stop".
    await new Promise<void>((resolve, reject) => {
      const client = connect(created.path, () => {
        client.write('stop\n');
      });

      client.on('data', (data: Buffer) => {
        const response = data.toString('utf8').trim();
        expect(response).toBe('ok');
        client.end();
        resolve();
      });

      client.on('error', reject);
    });

    expect(stopCalled).toBe(true);
  });

  it('replaces a stale socket from a crashed run', async () => {
    // Create a stale socket file first. The kleio directory must exist.
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const kleioDir = join(runtimeDir, 'kleio');
    mkdirSync(kleioDir, { recursive: true });
    const stalePath = join(kleioDir, 'control.sock');
    writeFileSync(stalePath, 'stale');

    // The new socket must replace it without error.
    const created = await createControlSocket({
      runtimeDir,
      onStop: () => {},
    });
    socket = created;

    // Verify the new socket works.
    await new Promise<void>((resolve, reject) => {
      const client = connect(created.path, () => {
        client.write('stop\n');
      });
      client.on('data', () => {
        client.end();
        resolve();
      });
      client.on('error', reject);
    });
  });

  it('throws when XDG_RUNTIME_DIR is not set', async () => {
    await expect(
      createControlSocket({
        runtimeDir: '',
        onStop: () => {},
      }),
    ).rejects.toThrow('XDG_RUNTIME_DIR is not set');
  });
});
