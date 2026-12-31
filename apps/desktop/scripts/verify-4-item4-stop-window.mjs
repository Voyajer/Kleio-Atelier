/**
 * Drive the BUILT Kleio desktop app through the stage 4 follow-up item 4
 * checks over Chrome DevTools Protocol: a user STOP mid-reply must show an
 * honest marker — "Stopped — you pressed Stop, so the reply was cut short."
 * — and the marker must SURVIVE a reopen (close the chat, open it back),
 * because the cause is persisted on the row (migration 14), not in the event
 * that ended the turn. This follows `verify-4-item3-window.mjs` exactly as
 * its model: launch the built app over a fresh temp HOME with a seeded
 * settings file, poll http://127.0.0.1:N/json, raw WebSocket CDP, real
 * Input.dispatchMouseEvent only (never element.click()), screenshots into a
 * shots dir, named checks, PASS/FAIL only when observed, NOT OBSERVED when
 * not.
 *
 * THE CHECKS (stage 4 follow-up item 4)
 *
 * - 4-item4-stop-live: seed the settings file with the fake server's address
 *   BEFORE the app starts, launch the app over a fresh temp HOME, send a
 *   message (the `plain` scenario with a long delay streams a slow reply),
 *   press the real Stop button, and read the incomplete marker: it must say
 *   the user stopped (the item-4 text), NOT the old "Kleio restarted" lie.
 * - 4-item4-stop-persists: after the stop, reopen the chat (create a second
 *   chat, switch back) so the transcript is rebuilt from the STORED rows, and
 *   read the marker again: it must still say the user stopped — the cause
 *   survived the reopen because it lives in the database.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`plain` scenario,
 * `--delay` long enough that the stop lands mid-reply). One process per
 * check in a fresh temp folder. Screenshots go to `KLEIO_4_SHOT_DIR`
 * (default docs/screenshots/stage-4-item4) and the server/app logs are copied
 * into the shot dir before the temp folder is removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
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
  process.env.KLEIO_4_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-4-item4');
/** The checks, in the order the task lists them. */
const ALL_CHECKS = ['4-item4-stop-live', '4-item4-stop-persists'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-4-item3-window.mjs)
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
 * The observable state this check needs: the incomplete marker's text, how
 * many incomplete markers exist, the status line, the error banner, whether
 * the UI is mounted, and the LAST assistant bubble's shape (text length and
 * whether it is incomplete) — the driver uses the latter to prove the turn
 * really streamed a partial before the stop.
 */
const STATE_EXPRESSION = `JSON.stringify({
  markers: Array.prototype.map.call(
    document.querySelectorAll('.message-incomplete-marker'),
    (el) => (el.textContent ?? '').trim(),
  ),
  incompleteRows: document.querySelectorAll('.message-incomplete').length,
  errorBanner: (document.querySelector('.error-banner') || {}).textContent ?? null,
  status: (document.querySelector('.status') || {}).textContent ?? null,
  hasSettingsButton: !!Array.prototype.find.call(document.querySelectorAll('button'), (b) => b.textContent === 'Settings'),
  lastAssistant: (function(){
    const bubbles = document.querySelectorAll('.message-assistant');
    if (bubbles.length === 0) return null;
    const last = bubbles[bubbles.length - 1];
    return {
      textLength: (last.textContent ?? '').length,
      incomplete: last.getAttribute('data-incomplete') === 'true',
    };
  })(),
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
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

/** Wait until the Stop button is present (a turn is running). */
async function waitForStopButton(send, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await evaluate(send, '!!document.querySelector("button.stop")').catch(
      () => false,
    );
    if (found) return true;
    await sleep(200);
  }
  return false;
}

/** Wait until the Stop button is gone (the turn ended). */
async function waitForStopGone(send, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await evaluate(send, '!!document.querySelector("button.stop")').catch(
      () => false,
    );
    if (!found) return true;
    await sleep(200);
  }
  return false;
}

/** Wait until an assistant bubble with text is on screen (the partial is real). */
async function waitForAssistantText(send, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const length = await evaluate(
      send,
      `(function(){
        const bubbles = document.querySelectorAll('.message-assistant');
        if (bubbles.length === 0) return 0;
        const last = bubbles[bubbles.length - 1];
        return (last.textContent ?? '').trim().length;
      })()`,
    ).catch(() => 0);
    if (typeof length === 'number' && length > 0) return true;
    await sleep(250);
  }
  return false;
}

/**
 * Wait until an incomplete marker with the given text is in the DOM.
 * Returns true when found.
 */
async function waitForMarkerText(send, text, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await evaluate(
      send,
      `Array.prototype.find.call(document.querySelectorAll('.message-incomplete-marker'), (el) => (el.textContent ?? '').trim() === ${JSON.stringify(text)}) !== undefined`,
    ).catch(() => false);
    if (found) return true;
    await sleep(300);
  }
  return false;
}

/** Click the centre of the real Stop button through CDP input events. */
async function clickStop(send) {
  const box = await evaluate(
    send,
    `JSON.stringify((function(){
      const b = document.querySelector('button.stop');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })())`,
  );
  if (box === null) return false;
  const { x, y } = JSON.parse(box);
  const point = { x, y, button: 'left', clickCount: 1 };
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  return true;
}

/** Type `text` into the composer through CDP key events, then Enter. */
async function sendMessage(send, text) {
  // Focus the composer textarea, type, submit. The composer is the only
  // textarea in the app; the send button is not needed (Enter submits).
  await evaluate(
    send,
    `JSON.stringify((function(){
      const t = document.querySelector('textarea');
      if (!t) return null;
      t.focus();
      return { focused: document.activeElement === t };
    })())`,
  );
  for (const char of text) {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: char,
      code: `Key${char.toUpperCase()}`,
      text: char,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: char,
      code: `Key${char.toUpperCase()}`,
    });
  }
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
}

/**
 * Click a stored chat row. The chat list's rows are `.chat-row`; a draft
 * (unsaved) row is `.chat-row-draft` and is skipped. With
 * `options.notCurrent: true` the click picks a stored row that is NOT the
 * active one (the switch-away); with `{}` it picks the first stored row
 * (the switch-back).
 */
async function clickFirstStoredChat(send, options) {
  const notCurrent = options.notCurrent === true;
  const box = await evaluate(
    send,
    `(function(){
      const rows = document.querySelectorAll('.chat-row:not(.chat-row-draft)');
      for (const el of rows) {
        ${notCurrent ? 'if (el.classList.contains("chat-row-active")) continue;' : ''}
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
        }
      }
      return null;
    })()`,
  );
  if (box === null) return false;
  const { x, y } = JSON.parse(box);
  await sendMouseEvent(send, x, y);
  return true;
}

/** Send a real mouse press + release at a viewport point. */
async function sendMouseEvent(send, x, y) {
  const point = { x, y, button: 'left', clickCount: 1 };
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-4-item4-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Launching the app and the fake server (same shape as the item-3 driver)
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
 * (the same escalation the item-3 driver uses: SIGTERM lets Electron release
 * the debugging port; SIGKILL is the fallback).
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

/** Start the fake tools server on `port` with the given scenario flags. */
async function startFakeServer(port, scenario, extraArgs = [], logPath) {
  const args = [
    '--experimental-strip-types',
    'scripts/e2e-fake-tools-server.ts',
    '--port',
    String(port),
    '--scenario',
    scenario,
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
 * launches: `app.getPath('userData')` is `<XDG_CONFIG_HOME or ~/.config>/kleio`,
 * so with a temp HOME the file lands in `<home>/.config/kleio/settings.json`.
 * The shape is the persisted config (no apiKey by design), the same shape
 * `saveSettings` writes.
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
        join(SHOT_DIR, `kleio-4-item4-${name}-${logName}`),
        readFileSync(join(base, logName), 'utf-8'),
      );
    } catch {
      /* no log to copy */
    }
  }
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
  const base = mkdtempSync(join(tmpdir(), `kleio-4-item4-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });
  return { base, home, runtime, data };
}

/** The honest stop-marker text the app renders (ChatView incompleteText). */
const STOP_MARKER_TEXT = 'Stopped — you pressed Stop, so the reply was cut short.';

/**
 * Send a message over the slow `plain` fake server and press Stop while the
 * reply is streaming. Returns the observed state after the stop.
 *
 * The `plain` scenario's reply is 4 content frames at the chunk delay, so a
 * delay of 3000 ms leaves a ~9 s window: the driver waits for the first
 * chunk to land (the partial is real content) and then presses Stop, which
 * lands mid-stream. The Stop click goes through the real button (CDP input
 * events); the store's emergency path posts `stop-all` to the core, the
 * turn aborts, and the store marks the last bubble incomplete WITH the
 * stopped cause (chat-store applyTurnFinished).
 */
async function driveStop(send, { label }) {
  // The composer is focused by the app; type and submit the message.
  await sendMessage(send, 'tell me a long story');
  // Wait for the Stop button: the turn is running (the fake streams slowly).
  const running = await waitForStopButton(send);
  if (!running) {
    console.log('[driver] no Stop button appeared: the turn never started');
    return { running: false };
  }
  // Wait until the first chunk has landed on screen (the partial is real
  // content the user saw being written) — the last assistant bubble exists.
  const streamed = await waitForAssistantText(send, 10000);
  if (!streamed) {
    console.log('[driver] no assistant bubble appeared before the stop');
  }
  const clicked = await clickStop(send);
  if (!clicked) {
    console.log('[driver] could not find the Stop button to click');
    return { running: true, clicked: false };
  }
  // The turn must end: the Stop button goes away.
  await waitForStopGone(send);
  await sleep(800);
  const observed = await state(send);
  const markerFound = await waitForMarkerText(send, STOP_MARKER_TEXT, 5000);
  console.log(`[driver] ${label}: observed ${JSON.stringify(observed)}`);
  return { running: true, clicked: true, streamed, observed, markerFound };
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/**
 * 4-item4-stop-live: a seeded settings file pointing at the slow `plain`
 * fake server, a fresh app, a message sent and STOPPED mid-reply: the
 * incomplete marker must say the user stopped — not "Kleio restarted".
 */
async function runStopLiveCheck() {
  const name = '4-item4-stop-live';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + 7 * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  // The `plain` scenario with a LONG delay: the stream is slow enough that
  // the stop lands while there is still a reply in flight (the partial is
  // real content the user saw being written).
  const server = await startFakeServer(
    port,
    'plain',
    ['--delay', '3000'],
    join(base, 'server.log'),
  );
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model');
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    const outcome = await driveStop(send, { label: name });
    const shot = await screenshot(send, 'stop-live');
    const observed = outcome.observed ?? { markers: [], incompleteRows: 0 };
    const alive = await evaluate(send, '1 + 1');
    const verdict =
      outcome.running === true &&
      outcome.clicked === true &&
      outcome.streamed === true &&
      outcome.markerFound === true &&
      observed.markers.length === 1 &&
      observed.incompleteRows === 1 &&
      observed.lastAssistant !== null &&
      observed.lastAssistant.incomplete === true &&
      observed.lastAssistant.textLength > 0 &&
      observed.errorBanner === null &&
      alive === 2
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      stopClicked: outcome.clicked === true,
      partialStreamed: outcome.streamed === true,
      markers: observed.markers,
      incompleteRows: observed.incompleteRows,
      lastAssistant: observed.lastAssistant,
      errorBanner: observed.errorBanner,
      appAlive: alive === 2,
      screenshots: [shot],
      note: 'PASS requires: after a user Stop mid-reply, the incomplete marker reads "Stopped — you pressed Stop, so the reply was cut short." (the item-4 text), exactly one incomplete row whose last assistant bubble carries the partial text, no error banner, app alive.',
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
 * 4-item4-stop-persists: after the stop, reopen the chat (new chat, switch
 * back) so the transcript is rebuilt from the STORED rows — the marker must
 * still say the user stopped. The cause lives in the database (migration
 * 14), so a reopen must not turn it back into the restart lie.
 */
async function runStopPersistsCheck() {
  const name = '4-item4-stop-persists';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + 8 * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const server = await startFakeServer(
    port,
    'plain',
    ['--delay', '3000'],
    join(base, 'server.log'),
  );
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model');
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // Stop a reply on the first chat.
    const outcome = await driveStop(send, { label: `${name} (first pass)` });
    if (outcome.markerFound !== true) {
      console.log('[driver] the first pass never showed the stop marker');
    }
    const shotBefore = await screenshot(send, 'stop-persists-before');

    // Reopen: switch to ANOTHER chat so the transcript is torn down, then
    // back — the chat list shows every stored chat; the stopped one is the
    // first stored row. Switching away and back forces a rebuild from the
    // STORED rows (openChat → get-state), which is the persistence proof.
    const switchedAway = await clickFirstStoredChat(send, { notCurrent: true });
    await sleep(1200);
    const switchedBack = await clickFirstStoredChat(send, {});
    await sleep(1500);

    const observed = await state(send);
    const markerFound = await waitForMarkerText(send, STOP_MARKER_TEXT, 8000);
    const shotAfter = await screenshot(send, 'stop-persists-after');
    const alive = await evaluate(send, '1 + 1');
    const verdict =
      outcome.running === true &&
      switchedAway === true &&
      switchedBack === true &&
      markerFound === true &&
      observed.markers.length >= 1 &&
      observed.markers.every((text) => text === STOP_MARKER_TEXT) &&
      observed.errorBanner === null &&
      alive === 2
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      stopClicked: outcome.clicked === true,
      firstPassMarkers: outcome.observed?.markers ?? [],
      reopenedMarkers: observed.markers,
      errorBanner: observed.errorBanner,
      appAlive: alive === 2,
      screenshots: [shotBefore, shotAfter],
      note: 'PASS requires: after a user Stop mid-reply, reopening the chat (switch away and back) rebuilds the transcript from the stored rows and the incomplete marker STILL reads "Stopped — you pressed Stop, so the reply was cut short." — the cause survived the reopen (migration 14), not the restart lie.',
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
    if (name === '4-item4-stop-live') await runStopLiveCheck();
    if (name === '4-item4-stop-persists') await runStopPersistsCheck();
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
