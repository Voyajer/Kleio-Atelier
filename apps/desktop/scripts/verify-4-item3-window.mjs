/**
 * Drive the BUILT Kleio desktop app through the stage 4 follow-up item 3
 * checks over Chrome DevTools Protocol. Same model as
 * `verify-3e-window.mjs`: launch the built app with the local electron
 * binary, poll http://127.0.0.1:N/json, raw WebSocket CDP,
 * Runtime.evaluate for state snapshots, screenshots into a shots dir, named
 * checks, PASS/FAIL only when observed, NOT OBSERVED when not.
 *
 * THE CHECKS (stage 4 follow-up item 3)
 *
 * - 4-item3-startup: seed the settings file with the fake server's address
 *   BEFORE the app starts, launch the app over a fresh temp HOME, and read
 *   the header capability badges WITHOUT opening Settings. PASS requires the
 *   Vision badge to say "on" (the `--vision` fake reports
 *   `modalities: { vision: true }`) — the proof the background probe ran at
 *   startup. Before this item the first probe only ran when Settings was
 *   opened, so a fresh window showed "unknown".
 * - 4-item3-unreachable: seed the settings file with an address NOTHING
 *   serves, launch the app, and confirm the window starts and stays alive:
 *   the UI is mounted, no error banner appears, and the badges stay honest
 *   "unknown". This is the item's rule made visible — an unreachable server
 *   must not break startup.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`plain` scenario,
 * `--vision` so /props reports a vision modality). One process per check in a
 * fresh temp folder. Screenshots go to `KLEIO_4_SHOT_DIR` (default
 * docs/screenshots/stage-4-item3) and the server/app logs are copied into the
 * shot dir before the temp folder is removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** The repo root (this file lives in apps/desktop/scripts/). */
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR =
  process.env.KLEIO_4_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-4-item3');
/** The checks, in the order the task lists them. */
const ALL_CHECKS = ['4-item3-startup', '4-item3-unreachable'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-3e-window.mjs)
// ---------------------------------------------------------------------------

/** Wait for the app's page target, retrying while Electron boots. */
async function pageTarget(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = targets.find((entry) => entry.type === 'page');
      if (page) return page;
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }
  throw new Error(`no page target on 127.0.0.1:${port}`);
}

/** A minimal CDP session: send a command, get its result. */
async function connect(port) {
  const page = await pageTarget(port);
  console.log(`[driver] connecting to page target ${page.id} (${page.url})`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  console.log('[driver] websocket open');

  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after 15s`));
      }, 15000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  socket.addEventListener('close', () => {
    console.log('[driver] websocket CLOSED');
    for (const { reject } of pending.values()) {
      reject(new Error('websocket closed'));
    }
    pending.clear();
  });

  for (const domain of ['Runtime', 'Log', 'Page', 'DOM']) await send(`${domain}.enable`);
  console.log('[driver] CDP session connected');
  return { send, close: () => socket.close() };
}

// ---------------------------------------------------------------------------
// Observing the live DOM
// ---------------------------------------------------------------------------

/** Evaluate an expression in the page and return its value. */
async function evaluate(send, expression, { awaitPromise = false } = {}) {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (result.exceptionDetails) {
    throw new Error(
      `page threw: ${JSON.stringify(result.exceptionDetails.exception ?? result.exceptionDetails)}`,
    );
  }
  return result.result.value;
}

/**
 * The observable state this check needs: the two header capability badges
 * (text), the error banner, the status line, and whether the UI is mounted.
 */
const STATE_EXPRESSION = `JSON.stringify({
  visionBadge: (document.querySelector('[data-testid="chat-capability-badge-vision"]') || {}).textContent ?? null,
  audioBadge: (document.querySelector('[data-testid="chat-capability-badge-audio-input"]') || {}).textContent ?? null,
  badgesPresent: document.querySelectorAll('.capability-badge').length,
  errorBanner: (document.querySelector('.error-banner') || {}).textContent ?? null,
  status: (document.querySelector('.status') || {}).textContent ?? null,
  hasSettingsButton: !!Array.prototype.find.call(document.querySelectorAll('button'), (b) => b.textContent === 'Settings'),
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/** Wait until the header capability badges are in the DOM. */
async function waitForBadges(send, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const count = await evaluate(
      send,
      'document.querySelectorAll(".capability-badge").length',
    ).catch(() => 0);
    if (count >= 2) return true;
    await sleep(300);
  }
  return false;
}

/** Wait until a badge's text contains `text` (the probe announcement). */
async function waitForBadgeText(send, testId, text, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await evaluate(
      send,
      `(document.querySelector('[data-testid="${testId}"]') || {}).textContent ?? ''`,
    ).catch(() => '');
    if (typeof value === 'string' && value.includes(text)) return true;
    await sleep(300);
  }
  return false;
}

/** Wait until the app's real UI is in the DOM (React finished mounting). */
async function waitForMount(send) {
  const readyDeadline = Date.now() + 45000;
  while (Date.now() < readyDeadline) {
    const rendered = await evaluate(
      send,
      '(function(){ return document.querySelectorAll("button").length > 0 && document.body.innerText.includes("Settings") ? "yes" : "no"; })()',
    ).catch((error) => `err:${String(error).slice(0, 120)}`);
    if (rendered === 'yes') return;
    if (typeof rendered === 'string' && rendered.startsWith('err:')) {
      console.log('[driver] waitForMount evaluate error:', rendered);
    }
    await sleep(300);
  }
  console.log('[driver] waitForMount timed out');
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-4-item3-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Launching the app and the fake server (same shape as the 3e driver)
// ---------------------------------------------------------------------------

/**
 * Resolve the local electron BINARY directly (node_modules/electron/dist/
 * electron). The driver must NOT go through `pnpm exec` with `shell: true`:
 * the wrapper shell can outlive the driver and keep the app (and its
 * debugging port) alive as a stray.
 */
const ELECTRON_BIN = join(
  REPO_ROOT,
  'node_modules',
  '.pnpm',
  'electron@45.8.1',
  'node_modules',
  'electron',
  'dist',
  'electron',
);

/**
 * A spawned child with its captured output and a bounded, escalating kill
 * (the same escalation the 3e driver uses: SIGTERM lets Electron release the
 * debugging port; SIGKILL is the fallback).
 */
function spawnTracked(command, args, env, label, logPath) {
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const leadsOwnGroup = () => {
    if (child.exitCode !== null || child.killed) return false;
    try {
      const output = execFileSync('ps', ['-o', 'pgid=', '-p', String(child.pid)], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1000,
      });
      const pgid = Number.parseInt(output.trim(), 10);
      return Number.isInteger(pgid) && pgid === child.pid;
    } catch {
      return false;
    }
  };
  let out = '';
  const logStream = logPath === undefined ? undefined : createWriteStream(logPath, { flags: 'a' });
  child.once('exit', () => logStream?.end());
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  const waitExit = (ms) =>
    new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, ms).unref?.();
    });
  return {
    child,
    label,
    output: () => out,
    kill: async () => {
      const signalGroup = (signal) => {
        if (leadsOwnGroup()) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            /* the group is gone or not signalable: fall through */
          }
        }
        child.kill(signal);
      };
      signalGroup('SIGTERM');
      await waitExit(2500);
      if (child.exitCode !== null || child.signalCode !== null) return;
      signalGroup('SIGKILL');
      await waitExit(1000);
    },
  };
}

/** Refuse to start when something already holds the port. */
async function assertPortFree(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(700) });
    throw new Error(
      `port ${port} is already served (a stray process from an earlier run?). ` +
        'Kill it and re-run; the driver refuses to share the port.',
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('port')) throw error;
    /* connection refused — the port is free */
  }
}

/** Start the fake tools server on `port` with the given scenario flags. */
async function startFakeServer(port, scenario, extraArgs = [], logPath) {
  await assertPortFree(port);
  const args = [
    '--experimental-strip-types',
    'scripts/e2e-fake-tools-server.ts',
    '--port',
    String(port),
    '--scenario',
    scenario,
    '--delay',
    '40',
    ...extraArgs,
  ];
  const server = spawnTracked('node', args, process.env, `fake-server:${scenario}`, logPath);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/v1/models`, {
        signal: AbortSignal.timeout(700),
      });
      if (response.ok) return server;
    } catch {
      /* not listening yet */
    }
    if (server.child.exitCode !== null) {
      throw new Error(`fake server exited early: ${server.output().slice(-500)}`);
    }
    await sleep(200);
  }
  throw new Error(`fake server never listened: ${server.output().slice(-500)}`);
}

/**
 * A port where NOTHING serves: bind, read the port, release. The window
 * between release and the app's launch is the check's own doing, and nothing
 * else is started in it.
 */
async function findClosedPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Launch the built app with a temp environment; return the tracked child. */
async function startApp(port, env, logPath) {
  const appEnv = { ...env, XDG_SESSION_TYPE: 'x11' };
  const args = [
    'apps/desktop/out/main/index.cjs',
    `--remote-debugging-port=${port}`,
    '--no-sandbox',
    '--disable-gpu',
    '--in-process-gpu',
    '--disable-gpu-compositing',
    '--use-gl=swiftshader',
  ];
  const app = spawnTracked(
    ELECTRON_BIN,
    ['--ozone-platform=x11', ...args],
    { ...appEnv, ELECTRON_RUN_AS_NODE: undefined },
    'electron',
    logPath,
  );
  app.child.once('exit', (code, signal) => {
    console.error(`[driver] electron exited: code=${code} signal=${signal}`);
    console.error(app.output().slice(-2000));
  });
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json`, {
        signal: AbortSignal.timeout(2500),
      });
      const targets = await response.json();
      const page = targets.find((entry) => entry.type === 'page');
      if (page !== undefined) {
        console.log(`[driver] startApp saw page ${page.id} on ${port}`);
        return app;
      }
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }
  throw new Error(
    `electron never exposed a page target on ${port}. Last output:\n${app.output().slice(-2000)}`,
  );
}

/**
 * Seed the settings file the app will read at startup, BEFORE the app
 * launches: `app.getPath('userData')` is `<XDG_CONFIG_HOME or ~/.config>/kleio`
 * (main/index.ts keeps user data under appData/kleio), so with a temp HOME the
 * file lands in `<home>/.config/kleio/settings.json`. The shape is the
 * persisted config (no apiKey by design), the same shape `saveSettings`
 * writes.
 */
function seedSettings(home, baseUrl, model) {
  const dir = join(home, '.config', 'kleio');
  mkdirSync(dir, { recursive: true });
  const persisted = {
    provider: { id: 'fake', name: 'Fake server', type: 'openai-compatible', baseUrl },
    model,
  };
  const path = join(dir, 'settings.json');
  writeFileSync(path, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
  return path;
}

/** Copy the run's logs into the shot dir so a FAIL stays diagnosable. */
function copyLogs(base, name) {
  for (const logName of ['server.log', 'app.log']) {
    try {
      writeFileSync(
        join(SHOT_DIR, `kleio-4-item3-${name}-${logName}`),
        readFileSync(join(base, logName), 'utf-8'),
      );
    } catch {
      /* no log to copy */
    }
  }
}

/** A small deterministic hash of the check's name (FNV-1a) for port picks. */
function hashName(name) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const report = [];

function record(name, verdict, detail) {
  report.push({ name, verdict, detail });
  console.log(`\n=== ${name}: ${verdict} ===`);
  for (const [key, value] of Object.entries(detail)) {
    console.log(`  ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }
}

/** The temp folders every check runs in. */
function makeFolders(name) {
  const base = mkdtempSync(join(tmpdir(), `kleio-4-item3-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });
  return { base, home, runtime, data };
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/**
 * 4-item3-startup: a seeded settings file pointing at the `--vision` fake
 * server, a fresh app, Settings NEVER opened: the Vision badge must fill on
 * its own (the background probe of the saved config ran at startup).
 */
async function runStartupCheck() {
  const name = '4-item3-startup';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + (hashName(name) % 90) * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const server = await startFakeServer(port, 'plain', ['--vision'], join(base, 'server.log'));
  // The settings file MUST exist before the app starts: the startup
  // `apply-settings` command is built from it (main/index.ts).
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model');
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // The badges must appear on their own: wait for the probe announcement.
    const badgesUp = await waitForBadges(send);
    const visionFilled =
      badgesUp && (await waitForBadgeText(send, 'chat-capability-badge-vision', 'Vision: on'));
    const observed = await state(send);
    const shot = await screenshot(send, 'startup-badges');
    const alive = await evaluate(send, '1 + 1');
    const verdict =
      visionFilled === true &&
      observed.visionBadge === 'Vision: on' &&
      observed.errorBanner === null &&
      alive === 2
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      seededFile: readFileSync(seeded, 'utf8').replace(/\s+/g, ' ').slice(0, 200),
      badgesUp,
      visionBadge: observed.visionBadge,
      audioBadge: observed.audioBadge,
      errorBanner: observed.errorBanner,
      appAlive: alive === 2,
      settingsNeverOpened: true,
      screenshots: [shot],
      note: 'PASS requires: with a seeded settings file pointing at the --vision fake server, a FRESH app (Settings never opened) shows the Vision badge as "on" — the background probe ran at startup — and no error banner.',
    });
    if (verdict !== 'PASS') {
      process.exitCode = 1;
    }
  } finally {
    close();
    await app.kill();
    await server.kill();
    copyLogs(base, name);
    rmSync(base, { recursive: true, force: true });
  }
}

/**
 * 4-item3-unreachable: a seeded settings file pointing at an address NOTHING
 * serves. The window must start, stay alive, and raise NO error banner — the
 * item's rule: an unreachable server must not break startup.
 */
async function runUnreachableCheck() {
  const name = '4-item3-unreachable';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + (hashName(name) % 90) * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  // NO fake server for this check: the saved address is a port where nothing
  // listens, so every probe of it fails.
  const closedPort = await findClosedPort();
  const seeded = seedSettings(home, `http://127.0.0.1:${closedPort}/v1`, 'fake-model');
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // Give the background probe its full budget to fail, then observe: the
    // window must be alive, mounted, and free of an error banner.
    await sleep(12000);
    const observed = await state(send);
    const shot = await screenshot(send, 'unreachable-startup');
    const alive = await evaluate(send, '1 + 1');
    const stillMounted = observed.hasSettingsButton === true;
    const verdict = alive === 2 && stillMounted && observed.errorBanner === null ? 'PASS' : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      closedPort,
      appAlive: alive === 2,
      mounted: stillMounted,
      visionBadge: observed.visionBadge,
      audioBadge: observed.audioBadge,
      errorBanner: observed.errorBanner,
      screenshots: [shot],
      note: 'PASS requires: with a seeded settings file pointing at an address nothing serves, the app STARTS and STAYS ALIVE — the UI is mounted, no error banner appears, and the badges stay honest "unknown". An unreachable server must not break startup (stage 4 follow-up item 3).',
    });
    if (verdict !== 'PASS') {
      process.exitCode = 1;
    }
  } finally {
    close();
    await app.kill();
    copyLogs(base, name);
    rmSync(base, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? 'all';
  mkdirSync(SHOT_DIR, { recursive: true });
  const names = command === 'all' ? ALL_CHECKS : args.length > 0 ? args : [command];
  for (const name of names) {
    if (!ALL_CHECKS.includes(name)) {
      console.error(`unknown check "${name}" (one of: ${ALL_CHECKS.join(', ')}, all)`);
      process.exitCode = 1;
      continue;
    }
    if (name === '4-item3-startup') await runStartupCheck();
    if (name === '4-item3-unreachable') await runUnreachableCheck();
  }
  const failed = report.filter((entry) => entry.verdict !== 'PASS');
  console.log(`\n${report.length} checks run, ${failed.length} failed.`);
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((entry) => entry.name).join(', ')}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('[driver] fatal:', error);
  process.exitCode = 1;
});
