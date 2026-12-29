/**
 * Drive the BUILT Kleio desktop app through the Fix B checks over Chrome
 * DevTools Protocol: user messages are right-aligned with their action
 * buttons under them, assistant/notes stay left, and at a 750px-wide
 * window NOTHING scrolls sideways — including a long unbroken token run,
 * a long unbroken code line and a wide image (the `overflow` scenario).
 * This follows `verify-4-item4-window.mjs` exactly as its model: build,
 * launch with `env -u ELECTRON_RUN_AS_NODE pnpm exec electron
 * apps/desktop/out/main/index.cjs --remote-debugging-port=N`, poll
 * http://127.0.0.1:N/json, raw WebSocket CDP, real Input events only —
 * never element.click() — Runtime.evaluate for state snapshots,
 * screenshots into a shots dir, named checks, PASS/FAIL only when
 * observed, NOT OBSERVED when not.
 *
 * THE CHECKS (Fix B)
 *
 * - fixb-layout: at 750px the user message row is right-aligned and the
 *   assistant row is left-aligned, and neither the messages area nor the
 *   window has a horizontal scrollbar (scrollWidth <= clientWidth on both).
 * - fixb-overflow: after the `overflow` reply (long unbroken token, long
 *   unbroken code line, wide image) at 750px, no horizontal scrollbar on
 *   the messages area or the window.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`overflow`
 * scenario). One process per check in a fresh temp folder, exactly as the
 * 4 driver. Screenshots go to `KLEIO_FIXB_SHOT_DIR` (default
 * docs/screenshots/stage-3e-fixb) and the server log is copied into the
 * shot dir before the temp folder is removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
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
  process.env.KLEIO_FIXB_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-3e-fixb');
/** The checks, in the order the task lists them. */
const ALL_CHECKS = ['fixb-layout', 'fixb-overflow'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-4-item4-window.mjs)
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
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  const logs = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    } else if (message.method === 'Runtime.consoleAPICalled') {
      logs.push(
        `[console.${message.type}] ` +
          message.params.args
            .map((arg) => arg.value ?? arg.description ?? JSON.stringify(arg.preview ?? arg))
            .join(' '),
      );
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  for (const domain of ['Runtime', 'Log', 'Page', 'DOM']) await send(`${domain}.enable`);
  return { send, logs, close: () => socket.close() };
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
 * The whole observable state of the window as one JSON string: the status,
 * the message rows (role, alignment, box), the overflow info for the
 * messages area and the window.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  messagesBox: (function () {
    var el = document.querySelector('.messages');
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
  })(),
  rows: Array.prototype.map.call(document.querySelectorAll('.message-row'), function (row) {
    var style = getComputedStyle(row);
    var bubble = row.querySelector('.message');
    var box = row.getBoundingClientRect();
    return {
      user: row.classList.contains('message-row-user'),
      assistant: row.classList.contains('message-row-assistant'),
      alignSelf: style.alignSelf,
      alignItems: style.alignItems,
      bubbleTextAlign: bubble ? getComputedStyle(bubble).textAlign : null,
      rowLeft: Math.round(box.left),
      rowRight: Math.round(box.right),
      rowWidth: Math.round(box.width),
      bubbleWidth: bubble ? Math.round(bubble.getBoundingClientRect().width) : null,
    };
  }),
  messagesOverflow: (function () {
    var el = document.querySelector('.messages');
    if (!el) return null;
    return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
  })(),
  windowOverflow: (function () {
    var el = document.documentElement;
    return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
  })(),
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`. Same two rules as the 4 driver: own-text matching and
 * scrollIntoView + visible-in-viewport.
 */
async function boxOf(send, selector, contains) {
  const expression = `(function () {
    var all = document.querySelectorAll(${JSON.stringify(selector)});
    var want = ${JSON.stringify(contains ?? null)};
    var el = null;
    for (var i = 0; i < all.length; i++) {
      var node = all[i];
      var own = '';
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) own += c.nodeValue;
      }
      if (want === null || own.indexOf(want) !== -1) { el = node; break; }
    }
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    var r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height,
             visible: r.width > 0 && r.height > 0 &&
                      r.top >= 0 && r.bottom <= innerHeight &&
                      r.left >= 0 && r.right <= innerWidth };
  })()`;
  return evaluate(send, expression);
}

/**
 * Focus an input by clicking it, then clear it with a real select-all + delete.
 * `value = ...` from script would not fire the input event a controlled React
 * field listens for.
 */
async function clearInput(send, selector, contains) {
  await rawClick(send, selector, contains);
  await sleep(80);
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'a',
    code: 'KeyA',
    modifiers: 2, // Ctrl
    windowsVirtualKeyCode: 65,
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 });
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    code: 'Delete',
    windowsVirtualKeyCode: 46,
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    code: 'Delete',
    windowsVirtualKeyCode: 46,
  });
}

/**
 * A REAL mouse click: coordinates dispatched through the browser's input
 * pipeline, so hit-testing runs exactly as it does for a user.
 */
async function rawClick(send, selector, contains) {
  const box = await boxOf(send, selector, contains);
  if (!box) throw new Error(`element not found: ${selector}${contains ? ` "${contains}"` : ''}`);
  if (!box.visible) throw new Error(`element not visible: ${selector}`);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: box.x,
      y: box.y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    await sleep(30);
  }
  return { x: Math.round(box.x), y: Math.round(box.y) };
}

/**
 * The virtual key code and text for one character, for a real key event.
 * Same table and rules as verify-3a-window.mjs.
 */
const KEY_CODES = {
  ' ': { code: 'Space', key: ' ', vk: 32 },
  ',': { code: 'Comma', key: ',', vk: 188 },
  '.': { code: 'Period', key: '.', vk: 190 },
  ':': { code: 'Semicolon', key: ';', vk: 186 },
  ';': { code: 'Semicolon', key: ';', vk: 186 },
  '/': { code: 'Slash', key: '/', vk: 191 },
  '-': { code: 'Minus', key: '-', vk: 189 },
  _: { code: 'Minus', key: '_', vk: 189, shift: true },
  '?': { code: 'Slash', key: '?', vk: 191, shift: true },
  '=': { code: 'Equal', key: '=', vk: 187 },
  '+': { code: 'Equal', key: '+', vk: 187, shift: true },
  '(': { code: 'Digit9', key: '(', vk: 57, shift: true },
  ')': { code: 'Digit0', key: ')', vk: 48, shift: true },
  '[': { code: 'BracketLeft', key: '[', vk: 219, shift: true },
  ']': { code: 'BracketRight', key: ']', vk: 221, shift: true },
  '{': { code: 'BracketLeft', key: '{', vk: 219, shift: true },
  '}': { code: 'BracketRight', key: '}', vk: 221, shift: true },
  '<': { code: 'Comma', key: ',', vk: 188, shift: true },
  '>': { code: 'Period', key: '.', vk: 190, shift: true },
  '!': { code: 'Digit1', key: '!', vk: 49, shift: true },
  '@': { code: 'Digit2', key: '@', vk: 50, shift: true },
  '#': { code: 'Digit3', key: '#', vk: 51, shift: true },
  $: { code: 'Digit4', key: '$', vk: 52, shift: true },
  '%': { code: 'Digit5', key: '%', vk: 53, shift: true },
  '^': { code: 'Digit6', key: '^', vk: 54, shift: true },
  '&': { code: 'Digit7', key: '&', vk: 55, shift: true },
  '*': { code: 'Digit8', key: '*', vk: 56, shift: true },
  '"': { code: 'Quote', key: '"', vk: 222, shift: true },
  "'": { code: 'Quote', key: "'", vk: 222 },
  '`': { code: 'Backquote', key: '`', vk: 192, shift: true },
  '~': { code: 'Backquote', key: '~', vk: 192, shift: true },
  '\\': { code: 'Backslash', key: '\\', vk: 220 },
  '|': { code: 'Backslash', key: '|', vk: 220, shift: true },
};

/** Type into an element with real key events, replacing whatever it holds. */
async function typeInto(send, selector, contains, text) {
  await rawClick(send, selector, contains);
  await clearInput(send, selector, contains);
  for (const ch of text) {
    const mapped = KEY_CODES[ch] ?? {
      code: `Key${ch.toUpperCase()}`,
      key: ch,
      vk: ch.toUpperCase().charCodeAt(0),
    };
    const modifiers = mapped.shift ? 8 : 0; // Shift
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: mapped.key,
      code: mapped.code,
      windowsVirtualKeyCode: mapped.vk,
      nativeVirtualKeyCode: mapped.vk,
      modifiers,
      text: mapped.shift ? undefined : ch,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: mapped.key,
      code: mapped.code,
      windowsVirtualKeyCode: mapped.vk,
      nativeVirtualKeyCode: mapped.vk,
      modifiers,
    });
    await sleep(15);
  }
}

/** Press Enter with a real key event. */
async function pressEnter(send) {
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
}

/** Resize the window to the 750px check width. */
async function setWindowSize(send, width, height) {
  await send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-fixb-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Launching the app and the fake server (same shape as verify-4-window.mjs)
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

/** A spawned child with its captured output and a bounded kill. */
function spawnTracked(command, args, env, label, logPath) {
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Own process group: the kill can then take out the whole tree.
    detached: true,
  });
  let out = '';
  const logStream = logPath === undefined ? undefined : createWriteStream(logPath, { flags: 'a' });
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  return {
    child,
    label,
    output: () => out,
    kill: async () => {
      const signalGroup = () => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      };
      signalGroup();
      await new Promise((resolve) => {
        child.once('close', resolve);
        setTimeout(resolve, 2000).unref?.();
      });
      signalGroup();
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

/** Launch the built app with a temp environment; return the tracked child. */
async function startApp(port, env) {
  // Force X11: the session env may carry XDG_SESSION_TYPE=wayland, and then
  // Electron tries Wayland first (with the temp HOME there is no Wayland
  // socket) and exits.
  const appEnv = { ...env, XDG_SESSION_TYPE: 'x11' };
  const args = [
    'apps/desktop/out/main/index.cjs',
    `--remote-debugging-port=${port}`,
    '--no-sandbox',
  ];
  const app = spawnTracked(
    ELECTRON_BIN,
    ['--ozone-platform=x11', ...args],
    { ...appEnv, ELECTRON_RUN_AS_NODE: undefined },
    'electron',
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
      if (targets.some((entry) => entry.type === 'page')) return app;
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }
  throw new Error(
    `electron never exposed a page target on ${port}. Last output:\n${app.output().slice(-2000)}`,
  );
}

/** Wait until the app's real UI is in the DOM (React finished mounting). */
async function waitForMount(send) {
  const readyDeadline = Date.now() + 20000;
  while (Date.now() < readyDeadline) {
    const rendered = await evaluate(
      send,
      '(function(){ return document.querySelectorAll("button").length > 0 && document.body.innerText.includes("Settings") ? "yes" : "no"; })()',
    ).catch(() => 'no');
    if (rendered === 'yes') return;
    await sleep(300);
  }
}

// ---------------------------------------------------------------------------
// The app-facing helpers
// ---------------------------------------------------------------------------

/** Point the app at the fake server through the Settings form. */
async function configureFakeServer(send, baseUrl) {
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const overlay = await evaluate(send, 'document.querySelectorAll(".settings-overlay").length');
    if (overlay > 0) break;
    await sleep(150);
  }
  await typeInto(send, '.settings-form label:nth-of-type(1) input', null, baseUrl);
  await sleep(150);
  await rawClick(send, '.settings-form footer button', 'Test connection');
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const listed = await evaluate(
      send,
      '(function(){ var f = document.querySelector(".settings-form");' +
        ' if (!f) return "no";' +
        ' return /The server listed \\d+ model/.test(f.innerText) ? "yes" : "no"; })()',
    );
    if (listed === 'yes') break;
    await sleep(250);
  }
  await sleep(400);
  await rawClick(send, '.settings-form footer button', 'Save');
  await sleep(600);
  await rawClick(send, '.settings-form footer button', 'Close');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const overlay = await evaluate(send, 'document.querySelectorAll(".settings-overlay").length');
    if (overlay === 0) return;
    await sleep(150);
  }
  throw new Error('the Settings overlay did not close after Save');
}

/**
 * Send one chat message with real key events and a real Enter, and wait for
 * the turn to reach a terminal state (no Stop button, status back to Ready).
 */
async function sendAndWait(send, text, { timeoutMs = 40000 } = {}) {
  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);

  let current = await state(send);
  const deadline = Date.now() + timeoutMs;
  let started = false;
  while (Date.now() < deadline) {
    current = await state(send);
    if (
      !started &&
      (current.hasStop || current.status === 'Replying…' || current.status === 'Connecting…')
    ) {
      started = true;
    }
    if (started && !current.hasStop && current.status === 'Ready') return current;
    await sleep(250);
  }
  return current;
}

/** Wait until `predicate(state)` holds, or the deadline passes. */
async function waitFor(send, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let current = await state(send);
  while (Date.now() < deadline) {
    current = await state(send);
    if (predicate(current)) return current;
    await sleep(250);
  }
  return current;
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

// ---------------------------------------------------------------------------
// The scenario harness (same shape as verify-4-item4-window.mjs runScenario)
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-fixb-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 4 driver never uses (9700s): a parallel run cannot collide with it.
  const port = 9700 + (ALL_CHECKS.indexOf(name) + 1) * 7;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
    ...extraAppEnv,
  };

  const server = await startFakeServer(port, scenario, serverArgs, join(base, 'server.log'));
  const app = await startApp(appPort, env);
  const { send, close, logs } = await connect(appPort);

  await waitForMount(send);

  try {
    await drive({
      send,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      home,
      runtime,
      data,
      base,
      logs,
    });
  } finally {
    close();
    await sleep(300);
    await app.kill();
    await server.kill();
    // Preserve the evidence: the server log goes into the shot dir BEFORE
    // the temp folder is removed.
    try {
      const log = readFileSync(join(base, 'server.log'), 'utf-8');
      writeFileSync(`${SHOT_DIR}/kleio-fixb-${name}-server.log`, log);
    } catch {
      /* nothing to copy */
    }
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/**
 * Check fixb-layout: at 750px the user message row is right-aligned and the
 * assistant row is left-aligned, and neither the messages area nor the
 * window has a horizontal scrollbar.
 */
async function checkLayout(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  await sendAndWait(send, 'hello there');
  await waitFor(send, (s) => s.rows.length >= 2 && !s.hasStop, 30000);

  // Resize to the 750px-wide check window and let the layout settle.
  await setWindowSize(send, 750, 600);
  await sleep(400);

  const at = await state(send);
  const shot = await screenshot(send, 'fixb-layout');

  const userRow = at.rows.find((row) => row.user);
  const assistantRow = at.rows.find((row) => row.assistant);
  const pane = at.messagesBox;
  // `.messages` has 16px of padding on every side, so a row pinned to one side
  // sits 16px inside that edge: the user row's right edge lines up with the
  // pane's right edge minus the padding, the assistant row's left edge with the
  // pane's left edge plus it. Both rows must also be narrower than the pane.
  const userRightAligned =
    userRow !== undefined &&
    pane !== null &&
    Math.abs(pane.right - 16 - userRow.rowRight) <= 2 &&
    userRow.rowWidth < pane.width - 32;
  const assistantLeftAligned =
    assistantRow !== undefined &&
    pane !== null &&
    Math.abs(pane.left + 16 - assistantRow.rowLeft) <= 2 &&
    assistantRow.rowWidth < pane.width - 32;
  const bubbleTextLeft = userRow?.bubbleTextAlign === 'left';
  const messagesFit =
    at.messagesOverflow !== null &&
    at.messagesOverflow.scrollWidth <= at.messagesOverflow.clientWidth;
  const windowFits = at.windowOverflow.scrollWidth <= at.windowOverflow.clientWidth;

  const passed =
    userRightAligned && assistantLeftAligned && bubbleTextLeft && messagesFit && windowFits;
  record('fixb-layout', passed ? 'PASS' : 'FAIL', {
    viewport: '750x600',
    rows: at.rows,
    messagesOverflow: at.messagesOverflow,
    windowOverflow: at.windowOverflow,
    userRightAligned,
    assistantLeftAligned,
    bubbleTextLeft,
    messagesFit,
    windowFits,
    screenshots: [shot],
    note: 'PASS requires: the user row aligns flex-end on the right of the pane, the assistant row aligns flex-start on the left, bubble text is left-aligned, and no horizontal scrollbar on the messages area or the window at 750px.',
  });
}

/**
 * Check fixb-overflow: after the `overflow` reply (long unbroken token,
 * long unbroken code line, wide image) at 750px, no horizontal scrollbar on
 * the messages area or the window.
 */
async function checkOverflow(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // The `overflow` scenario streams the worst-case content.
  await sendAndWait(send, 'show me the worst case');
  await waitFor(send, (s) => s.rows.length >= 2 && !s.hasStop, 40000);

  // Resize to the 750px-wide check window and let the layout settle.
  await setWindowSize(send, 750, 600);
  await sleep(500);

  const at = await state(send);
  const shot = await screenshot(send, 'fixb-overflow');

  const messagesFit =
    at.messagesOverflow !== null &&
    at.messagesOverflow.scrollWidth <= at.messagesOverflow.clientWidth;
  const windowFits = at.windowOverflow.scrollWidth <= at.windowOverflow.clientWidth;

  const passed = messagesFit && windowFits && at.rows.length >= 2;
  record('fixb-overflow', passed ? 'PASS' : 'FAIL', {
    viewport: '750x600',
    rows: at.rows.length,
    messagesOverflow: at.messagesOverflow,
    windowOverflow: at.windowOverflow,
    messagesFit,
    windowFits,
    screenshots: [shot],
    note: 'PASS requires: after the overflow reply (long unbroken token, long unbroken code line, wide image) the messages area and the window both have scrollWidth <= clientWidth at 750px.',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'fixb-layout': {
    scenario: 'plain',
    drive: checkLayout,
  },
  'fixb-overflow': {
    scenario: 'overflow',
    drive: checkOverflow,
  },
};

async function main() {
  const names = command === 'all' ? ALL_CHECKS : rest.length > 0 ? rest : [command];
  for (const name of names) {
    const check = CHECKS[name];
    if (check === undefined) {
      console.error(`unknown check "${name}" (one of: ${ALL_CHECKS.join(', ')}, all)`);
      process.exitCode = 1;
      continue;
    }
    console.log(`\n>>> running ${name} (scenario: ${check.scenario})`);
    await runScenario(name, check);
  }

  const failed = report.filter((entry) => entry.verdict !== 'PASS');
  console.log(`\n=== summary: ${report.length - failed.length}/${report.length} PASS ===`);
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((entry) => entry.name).join(', ')}`);
    process.exitCode = 1;
  }
}

await main();
