// Verification script for the README socat command (stage 2a item 3 docs).
// Starts the real control socket in a temp dir, sends `stop` via socat, and
// checks that the callback fires and `ok` comes back.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { createControlSocket } = await import(
  new URL('../apps/desktop/src/main/control-socket.ts', import.meta.url).href
);

const dir = mkdtempSync(join(tmpdir(), 'kleio-verify-'));
let stopped = false;

const socket = await createControlSocket({
  runtimeDir: dir,
  onStop: () => {
    stopped = true;
  },
});

console.log('socket path:', socket.path);

// Spawn socat, write `stop`, wait for the reply. execFileSync with piped
// stdin can exit before the server reads, so use spawn with explicit waits.
const child = spawn('socat', ['-', `UNIX-CONNECT:${socket.path}`], {
  stdio: ['pipe', 'pipe', 'pipe'],
});
let out = '';
child.stdout.on('data', (d) => {
  out += d.toString();
});
child.stdin.write('stop\n');
await new Promise((resolve) => setTimeout(resolve, 800));
child.stdin.end();
await new Promise((resolve) => setTimeout(resolve, 300));

console.log('socat output:', JSON.stringify(out));
console.log('onStop called:', stopped);

await socket.close();
rmSync(dir, { recursive: true, force: true });

if (!stopped || !out.includes('ok')) {
  console.error('VERIFICATION FAILED');
  process.exit(1);
}
console.log('VERIFICATION PASSED');
