/**
 * Kleio CLI entry point (stage 2a item 2, stage 2d fix pass).
 *
 * This source is bundled to out/main/cli.cjs. The root `kleio` script runs
 * that bundle with Electron's Node runtime, so node-pty uses the same ABI as
 * the app instead of the developer shell's plain Node ABI.
 *
 * Currently supports:
 *   kleio --stop    Send the emergency stop command to the running instance.
 *   kleio doctor    Run read-only system checks.
 *
 * It connects to the control socket the main process created at
 * `$XDG_RUNTIME_DIR/kleio/control.sock` and writes `stop\n`. The protocol is
 * line-based: the server answers `ok` or `error: ...` on one line.
 */

import { connect } from 'node:net';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runAllChecks } from './doctor.js';

// `pnpm kleio -- --stop` passes a literal `--` separator before the command;
// skip it so both `kleio --stop` and `pnpm kleio -- --stop` work.
const args = process.argv.slice(2).filter((arg) => arg !== '--');

function printUsage(): void {
  console.log(`Kleio CLI

Usage:
  kleio --stop       Send emergency stop to the running instance
  kleio doctor       Run read-only system checks
  kleio --version    Print the CLI runtime and native module versions

Environment:
  XDG_RUNTIME_DIR    Must be set (used to locate the control socket)
`);
}

/**
 * Runtime evidence for the built CLI. The version command exists so the
 * end-to-end test can prove the spawned process is running under Electron's
 * Node runtime and can resolve node-pty from that runtime.
 */
function printVersion(): void {
  const require = createRequire(import.meta.url);
  let nodePtyVersion = 'unavailable';
  try {
    const nodePty = require('node-pty/package.json') as { version?: unknown };
    if (typeof nodePty.version === 'string') nodePtyVersion = nodePty.version;
  } catch {
    // The doctor check reports the real load failure; this line stays honest.
  }

  console.log(
    JSON.stringify({
      runtime: process.versions.electron ? `electron:${process.versions.electron}` : 'node',
      node: process.versions.node,
      nodePty: nodePtyVersion,
      electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE === '1',
    }),
  );
}

/**
 * Connect to the control socket, send `stop`, and wait for one line of
 * answer. Resolves true when the server answered `ok`. Never throws: every
 * failure is reported once here and turned into a false result, so the caller
 * only sets the exit code.
 */
function sendStop(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const client = connect(socketPath, () => {
      client.write('stop\n');
    });

    // Timeout if no response within 5 seconds.
    const timer = setTimeout(() => {
      console.error('Timeout: no response from control socket.');
      client.destroy();
      finish(false);
    }, 5000);

    client.on('data', (data: Buffer) => {
      const response = data.toString('utf8').trim();
      clearTimeout(timer);
      if (response === 'ok') {
        console.log('Stop command sent successfully.');
        finish(true);
      } else {
        console.error(`Unexpected response: ${response}`);
        finish(false);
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
      finish(false);
    });

    client.on('close', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

/**
 * Stage 2d item 3: doctor command — read-only system checks.
 * Never installs anything; only reports what is present and what is missing,
 * with the exact fix command for each failure.
 */
async function runDoctor(): Promise<number> {
  const checks = await runAllChecks();

  // Print results
  console.log('Kleio Doctor — System Checks\n');
  let allOk = true;
  for (const check of checks) {
    const status = check.ok ? '✓' : '✗';
    console.log(`${status} ${check.name}: ${check.detail}`);
    if (!check.ok) {
      allOk = false;
      if (check.fix) {
        console.log(`  Fix: ${check.fix}`);
      }
    }
  }
  console.log('');
  if (allOk) {
    console.log('All checks passed.');
  } else {
    console.log('Some checks failed. See above for fix commands.');
  }

  return allOk ? 0 : 1;
}

async function main(): Promise<number> {
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printUsage();
    return args.length === 0 ? 1 : 0;
  }

  const command = args[0];

  if (command === 'doctor') {
    return await runDoctor();
  }

  if (command === '--version') {
    printVersion();
    return 0;
  }

  if (command !== '--stop') {
    console.error(`Unknown command: ${command}`);
    printUsage();
    return 1;
  }

  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (!runtimeDir) {
    console.error('Error: XDG_RUNTIME_DIR is not set.');
    return 1;
  }

  const ok = await sendStop(join(runtimeDir, 'kleio', 'control.sock'));
  return ok ? 0 : 1;
}

void main().then((code) => {
  process.exitCode = code;
});
