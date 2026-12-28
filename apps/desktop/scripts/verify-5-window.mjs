/**
 * Drive the BUILT Kleio desktop app through the item-5 UI cleanup checks
 * over Chrome DevTools Protocol. This follows `verify-3b-fix-window.mjs`
 * exactly as its model: build, launch with `env -u ELECTRON_RUN_AS_NODE pnpm
 * exec electron apps/desktop/out/main/index.cjs --remote-debugging-port=N`,
 * poll http://127.0.0.1:N/json, raw WebSocket CDP, real Input.dispatchMouseEvent /
 * Input.dispatchKeyEvent only — never element.click() — Runtime.evaluate for
 * state snapshots, screenshots into a shots dir, named checks, PASS/FAIL only
 * when observed, NOT OBSERVED when not.
 *
 * THE FIVE CHECKS (item 5 UI cleanup)
 *
 * - 5a-regenerate-one-button: the latest no-tool reply shows exactly ONE
 *   Regenerate button (the swipe-regenerate one), not the old action-bar one.
 * - 5b-raw-in-action-row: the Raw/Rendered toggle button sits in the
 *   Delete/Branch action row (`.message-actions`), not in the bubble.
 * - 5c-no-draft-notice-with-messages: a draft chat with messages shows NO
 *   "nothing is stored" notice (the draft-empty-state notice is gone).
 * - 5d-branch-title: branching a chat titles the new chat "<original> (branch)"
 *   in the chat list panel.
 * - 5e-no-h-scroll: the chat list has no horizontal scrollbar (scrollWidth <= clientWidth).
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts`. One process per
 * check in a fresh temp folder, exactly as the 3b driver. Screenshots go to
 * `KLEIO_5_SHOT_DIR` (default /tmp/kleio-5-shots) and the server
 * logs are copied into the shot dir before the temp folder is removed.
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
  process.env.KLEIO_5_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-3-fix-pass');
/** The checks, in the order the fix pass lists them. */
const ALL_CHECKS = [
  '5a-regenerate-one-button',
  '5b-raw-in-action-row',
  '5c-no-draft-notice-with-messages',
  '5d-branch-title',
  '5e-no-h-scroll',
];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-3b-fix-window.mjs)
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
 * the transcript (roles, content), the message action buttons, the draft
 * notice, the chat list, and overflow info for the chat list.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  hasSend: !!document.querySelector('button.send'),
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    var content = m.querySelector('.message-content');
    return {
      role: m.classList.contains('message-user') ? 'user'
           : m.classList.contains('message-assistant') ? 'assistant' : 'unknown',
      content: content ? content.textContent : '',
      hasMarkdown: !!m.querySelector('.message-content-markdown'),
    };
  }),
  actions: Array.prototype.map.call(document.querySelectorAll('.message-actions button'), function (b) {
    return b.getAttribute('data-testid');
  }),
  // Fix pass item 5a: count EVERY Regenerate button in the document (the
  // swipe control's entry point AND the action bar's own), so "exactly ONE"
  // is measured over all of them, not just the ones in one row.
  regenerateButtons: Array.prototype.map.call(
    document.querySelectorAll('button'),
    function (b) {
      var testid = b.getAttribute('data-testid') || '';
      if (testid.indexOf('swipe-regenerate-') === 0) return 'swipe:' + testid;
      if (testid.indexOf('regenerate-message-') === 0) return 'action:' + testid;
      return null;
    },
  ).filter(function (t) {
    return t !== null;
  }),
  draftNotice: (function () {
    var el = document.querySelector('.draft-chat-notice');
    return el ? el.textContent : null;
  })(),
  chatList: (function () {
    var el = document.querySelector('.chats-list');
    if (!el) return null;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      hasHScroll: el.scrollWidth > el.clientWidth,
      chatTitles: Array.prototype.map.call(el.querySelectorAll('button.chat-title'), function (b) {
        return b.textContent;
      }),
    };
  })(),
  error: (function () {
    var el = document.querySelector('.error-banner');
    return el ? el.textContent : null;
  })(),
  overlay: document.querySelectorAll('.settings-overlay').length,
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`. Same two rules as the 3a driver: own-text matching
 * and scrollIntoView + visible-in-viewport.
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
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete' });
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
  ':': { code: 'Semicolon', key: ':', vk: 186 },
  ';': { code: 'Semicolon', key: ';', vk: 186 },
  '/': { code: 'Slash', key: '/', vk: 191 },
  '-': { code: 'Minus', key: '-', vk: 189 },
  _: { code: 'Minus', key: '_', vk: 189, shift: true },
  '?': { code: 'Slash', key: '?', vk: 191, shift: true },
  '=': { code: 'Equal', key: '=', vk: 187 },
  '+': { code: 'Equal', key: '+', vk: 187, shift: true },
  '(': { code: 'Digit9', key: '(', vk: 57, shift: true },
  ')': { code: 'Digit0', key: ')', vk: 48, shift: true },
  '[': { code: 'BracketLeft', key: '[', vk: 219 },
  ']': { code: 'BracketRight', key: ']', vk: 221 },
  '{': { code: 'BracketLeft', key: '{', vk: 219, shift: true },
  '}': { code: 'BracketRight', key: '}', vk: 221, shift: true },
  '<': { code: 'Comma', key: '<', vk: 188, shift: true },
  '>': { code: 'Period', key: '>', vk: 190, shift: true },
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
  '`': { code: 'Backquote', key: '`', vk: 192 },
  '~': { code: 'Backquote', key: '~', vk: 192, shift: true },
  '\\': { code: 'Backslash', key: '\\', vk: 220 },
  '|': { code: 'Backslash', key: '|', vk: 220, shift: true },
};

function keyFor(character) {
  const known = KEY_CODES[character];
  if (known) return known;
  if (character >= '0' && character <= '9') {
    return { code: `Digit${character}`, key: character, vk: 48 + Number(character) };
  }
  if (/[a-z]/.test(character)) {
    return {
      code: `Key${character.toUpperCase()}`,
      key: character,
      vk: character.toUpperCase().charCodeAt(0),
    };
  }
  if (/[A-Z]/.test(character)) {
    return {
      code: `Key${character}`,
      key: character,
      vk: character.charCodeAt(0),
      shift: true,
    };
  }
  throw new Error(`no key mapping for ${JSON.stringify(character)}; extend KEY_CODES`);
}

/** Type into an element with real key events, replacing whatever it holds. */
async function typeInto(send, selector, contains, text) {
  const box = await boxOf(send, selector, contains);
  if (!box) throw new Error(`element not found: ${selector}`);
  await clearInput(send, selector, contains);
  for (const character of text) {
    const mapped = keyFor(character);
    const modifiers = mapped.shift ? 8 : 0; // Shift
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: mapped.key,
      code: mapped.code,
      text: mapped.key,
      modifiers,
      windowsVirtualKeyCode: mapped.vk,
      nativeVirtualKeyCode: mapped.vk,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: mapped.key,
      code: mapped.code,
      modifiers,
      windowsVirtualKeyCode: mapped.vk,
    });
  }
}

/** Press Enter (the composer send). */
async function pressEnter(send) {
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-5-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Process management: one fake server + one Electron app per check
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
    if (app.child.exitCode !== null) {
      throw new Error(`electron exited early: ${app.output().slice(-800)}`);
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
    const current = await state(send);
    if (current.overlay > 0) break;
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
    const current = await state(send);
    if (current.overlay === 0) return;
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
// The scenario harness (same shape as verify-3b-fix-window.mjs runScenario)
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-5-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 3b driver never uses (9700s): a parallel run cannot collide with it.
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
      writeFileSync(`${SHOT_DIR}/kleio-5-${name}-server.log`, log);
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
 * Check 5a — regenerate-one-button: the latest no-tool reply shows exactly ONE
 * Regenerate button (the swipe-regenerate one), not the old action-bar one.
 */
async function checkRegenerateOneButton(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // Send a message to get a reply.
  await sendAndWait(send, 'hello');
  // WAIT for the swipe control's Regenerate entry point to render. The
  // assistant's `message-completed` (which carries the stored row id the
  // entry point is keyed by) lands shortly after the turn reaches Ready, so
  // a state read at "Ready" can still show no button yet.
  const atReply = await waitFor(send, (s) => s.regenerateButtons.length > 0 && !s.hasStop, 30000);
  const shotTurn1 = await screenshot(send, '5a-regenerate-one-button');

  // The latest no-tool reply should have exactly ONE Regenerate button.
  const regenerateButtons = atReply.regenerateButtons.filter((t) => t.startsWith('swipe:'));
  const actionBarRegenerate = atReply.regenerateButtons.filter((t) => t.startsWith('action:'));
  const onlyOneRegenerate = regenerateButtons.length === 1 && actionBarRegenerate.length === 0;

  const passed = onlyOneRegenerate;
  record('5a-regenerate-one-button', passed ? 'PASS' : 'FAIL', {
    regenerateButtons,
    actionBarRegenerate,
    onlyOneRegenerate,
    screenshots: [shotTurn1],
    note:
      'PASS requires: the latest no-tool reply shows exactly ONE Regenerate button ' +
      '(the swipe-regenerate one), not the old action-bar one.',
  });
}

/**
 * Check 5b — raw-in-action-row: the Raw/Rendered toggle button sits in the
 * Delete/Branch action row (`.message-actions`), not in the bubble.
 */
async function checkRawInActionRow(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // Send a message with markdown content.
  await sendAndWait(send, 'show me markdown');
  await waitFor(
    send,
    (s) => s.messages.some((m) => m.role === 'assistant' && m.hasMarkdown) && !s.hasStop,
    30000,
  );
  const shotBeforeToggle = await screenshot(send, '5b-raw-in-action-row-before');

  // The Raw/Rendered toggle should be in the .message-actions row.
  const markdownToggleInActions = await evaluate(
    send,
    '(function(){ var el = document.querySelector("button.markdown-toggle");' +
      ' if (!el) return "no-toggle";' +
      ' var actions = el.closest(".message-actions");' +
      ' return actions ? "in-actions" : "not-in-actions"; })()',
  );
  const shotAfterToggle = await screenshot(send, '5b-raw-in-action-row-after');

  const passed = markdownToggleInActions === 'in-actions';
  record('5b-raw-in-action-row', passed ? 'PASS' : 'FAIL', {
    markdownToggleInActions,
    screenshots: [shotBeforeToggle, shotAfterToggle],
    note:
      'PASS requires: the Raw/Rendered toggle button sits in the Delete/Branch action row ' +
      '(.message-actions), not in the bubble.',
  });
}

/**
 * Check 5c — no-draft-notice-with-messages: a draft chat with messages shows NO
 * "nothing is stored" notice (the draft-empty-state notice is gone).
 */
async function checkNoDraftNoticeWithMessages(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // Send a message in a new chat (the default state is a draft chat).
  await sendAndWait(send, 'hello');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length >= 1 && !s.hasStop,
    30000,
  );
  const shotAfterSend = await screenshot(send, '5c-no-draft-notice-with-messages');

  // The draft notice should be GONE (the chat now has messages).
  const atChat = await state(send);
  const draftNoticeGone = atChat.draftNotice === null;

  const passed = draftNoticeGone;
  record('5c-no-draft-notice-with-messages', passed ? 'PASS' : 'FAIL', {
    draftNotice: atChat.draftNotice,
    draftNoticeGone,
    screenshots: [shotAfterSend],
    note:
      'PASS requires: a draft chat with messages shows NO "nothing is stored" notice ' +
      '(the draft-empty-state notice is gone).',
  });
}

/**
 * Check 5d — branch-title: branching a chat titles the new chat
 * "<original> (branch)" in the chat list panel.
 */
async function checkBranchTitle(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // Send a message to have a chat with content.
  await sendAndWait(send, 'hello');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'assistant').length >= 1 && !s.hasStop,
    30000,
  );
  const shotBeforeBranch = await screenshot(send, '5d-branch-title-before');

  // The chat should have a REAL title now (the core generates it through the
  // title flow). Wait for a title that is NOT the "New chat" placeholder —
  // branching an untitled chat would otherwise compare against the placeholder.
  const atChat = await waitFor(
    send,
    (s) =>
      s.chatList !== null &&
      s.chatList.chatTitles.length > 0 &&
      s.chatList.chatTitles.some((t) => t.length > 0 && t !== 'New chat'),
    15000,
  );
  const originalTitle =
    atChat.chatList?.chatTitles.find((t) => t.length > 0 && t !== 'New chat') ?? null;
  if (originalTitle === null) {
    record('5d-branch-title', 'FAIL', { reason: 'no chat title found' });
    return;
  }

  // Branch the chat: click the first message's action row, find Branch button.
  // The branch button is in the message actions row (testid `branch-message-<rowId>`).
  const branchButton = await evaluate(
    send,
    '(function(){ var btns = document.querySelectorAll(".message-actions button");' +
      ' for (var i = 0; i < btns.length; i++) {' +
      '   var testid = btns[i].getAttribute("data-testid") || "";' +
      '   if (testid.indexOf("branch-message-") === 0) {' +
      '     btns[i].scrollIntoView({ block: "center" });' +
      '     var r = btns[i].getBoundingClientRect();' +
      '     return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.width > 0 && r.height > 0 };' +
      '   }' +
      ' }' +
      ' return null; })()',
  );
  if (branchButton === null || !branchButton.visible) {
    record('5d-branch-title', 'FAIL', { reason: 'no branch button found' });
    return;
  }
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: branchButton.x,
      y: branchButton.y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    await sleep(30);
  }
  await sleep(600);
  const shotAfterBranch = await screenshot(send, '5d-branch-title-after');

  // The chat list should now have a new chat titled "<original> (branch)".
  const atBranch = await waitFor(
    send,
    (s) => s.chatList !== null && s.chatList.chatTitles.some((t) => t.includes('(branch)')),
    10000,
  );
  const branchTitle = atBranch.chatList?.chatTitles.find((t) => t.includes('(branch)')) ?? null;
  const expectedTitle = `${originalTitle} (branch)`;
  const titleMatches = branchTitle === expectedTitle;

  const passed = titleMatches;
  record('5d-branch-title', passed ? 'PASS' : 'FAIL', {
    originalTitle,
    branchTitle,
    expectedTitle,
    titleMatches,
    screenshots: [shotBeforeBranch, shotAfterBranch],
    note:
      'PASS requires: branching a chat titles the new chat "<original> (branch)" ' +
      'in the chat list panel.',
  });
}

/**
 * Check 5e — no-h-scroll: the chat list has no horizontal scrollbar
 * (scrollWidth <= clientWidth).
 */
async function checkNoHScroll(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // Send a message to have a chat with content (the chat list should show it).
  await sendAndWait(send, 'hello');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'assistant').length >= 1 && !s.hasStop,
    30000,
  );
  const shotChatList = await screenshot(send, '5e-no-h-scroll');

  // The chat list should have no horizontal overflow.
  const atChat = await state(send);
  const noHScroll = atChat.chatList !== null && !atChat.chatList.hasHScroll;

  const passed = noHScroll;
  record('5e-no-h-scroll', passed ? 'PASS' : 'FAIL', {
    chatList: atChat.chatList,
    noHScroll,
    screenshots: [shotChatList],
    note: 'PASS requires: the chat list has no horizontal scrollbar (scrollWidth <= clientWidth).',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  '5a-regenerate-one-button': {
    scenario: 'plain',
    drive: checkRegenerateOneButton,
  },
  '5b-raw-in-action-row': {
    scenario: 'markdown',
    drive: checkRawInActionRow,
  },
  '5c-no-draft-notice-with-messages': {
    scenario: 'plain',
    drive: checkNoDraftNoticeWithMessages,
  },
  '5d-branch-title': {
    scenario: 'plain',
    drive: checkBranchTitle,
  },
  '5e-no-h-scroll': {
    scenario: 'plain',
    drive: checkNoHScroll,
  },
};

if (command === 'all') {
  for (const name of ALL_CHECKS) {
    const check = CHECKS[name];
    console.log(`\n########## ${name} ##########`);
    try {
      await runScenario(name, check);
    } catch (error) {
      record(name, 'FAIL', {
        reason: `the scenario run threw: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
} else if (command === 'check' && rest[0] !== undefined) {
  const name = rest[0];
  const check = CHECKS[name];
  if (check === undefined) {
    console.log(`unknown check: ${name}. Known: ${ALL_CHECKS.join(', ')}`);
    process.exitCode = 1;
  } else {
    await runScenario(name, check);
  }
} else {
  console.log(
    `usage: node ${process.argv[1]} <all|check> [name]\n` + `checks: ${ALL_CHECKS.join(', ')}`,
  );
  process.exitCode = command === undefined ? 1 : 0;
}

console.log('\n--- summary ---');
for (const entry of report) console.log(`${entry.verdict.padEnd(12)} ${entry.name}`);

process.exit(report.some((entry) => entry.verdict === 'FAIL') ? 1 : 0);
