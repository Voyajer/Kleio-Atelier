#!/usr/bin/env node
/**
 * Standalone script to send the `stop` command to the Kleio control socket
 * (stage 2a item 2). Equivalent to `kleio --stop` but runnable directly:
 *
 *   node --experimental-strip-types scripts/send-stop.ts
 *
 * Connects to `$XDG_RUNTIME_DIR/kleio/control.sock` and sends `stop\n`.
 * The protocol is line-based: the server answers `ok` or `error: ...`.
 */

import { connect } from 'node:net';
import { join } from 'node:path';

const runtimeDir = process.env.XDG_RUNTIME_DIR;
if (!runtimeDir) {
  console.error('Error: XDG_RUNTIME_DIR is not set.');
  process.exit(1);
}

const socketPath = join(runtimeDir, 'kleio', 'control.sock');

const client = connect(socketPath, () => {
  client.write('stop\n');
});

// Timeout if no response within 5 seconds.
const timer = setTimeout(() => {
  console.error('Timeout: no response from control socket.');
  client.destroy();
  process.exit(1);
}, 5000);

client.on('data', (data: Buffer) => {
  clearTimeout(timer);
  const response = data.toString('utf8').trim();
  if (response === 'ok') {
    console.log('Stop command sent successfully.');
  } else {
    console.error(`Unexpected response: ${response}`);
    process.exit(1);
  }
  client.end();
});

client.on('error', (err: Error) => {
  clearTimeout(timer);
  if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
    console.error(`Error: Control socket not found at ${socketPath}`);
    console.error('Is Kleio running?');
  } else {
    console.error(`Error connecting to control socket: ${err.message}`);
  }
  process.exit(1);
});

client.on('close', () => {
  clearTimeout(timer);
  process.exit(0);
});
