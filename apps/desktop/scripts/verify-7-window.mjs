/**
 * Drive the BUILT Kleio desktop app through the fix item 7 checks over Chrome
 * DevTools Protocol. Same model as `verify-4-item3-window.mjs`: launch the
 * built app with the local electron binary, poll http://127.0.0.1:N/json, raw
 * WebSocket CDP, Runtime.evaluate for state snapshots, screenshots into a
 * shots dir, named checks, PASS/FAIL only when observed, NOT OBSERVED when
 * not.
 *
 * THE CHECKS (fix item 7: blank gaps around headings/lists/tables)
 *
 * The bug: `.message-content` sets `white-space: pre-wrap` to keep the model's
 * line breaks, and the markdown box INHERITED it. The markdown renderer emits
 * its own newlines between block elements (a heading, a list, a table), so
 * every block carried an extra blank line — visible gaps around every
 * heading, list and table. The fix: the markdown box is `white-space: normal`
 * (block spacing comes from the UA stylesheets), while code blocks and the
 * PLAIN text boxes keep `pre-wrap`.
 *
 * - 7-markdown-before: the PRE-FIX bundle (KLEIO_7_BEFORE=1) — the markdown
 *   box must still inherit pre-wrap (the bug) and the screenshot must show
 *   the gaps. PASS proves the driver observes the bug on the old bundle.
 * - 7-markdown-after: the FIXED bundle — the markdown box must be
 *   `white-space: normal`, code blocks and the plain `.message-content-text`
 *   must stay `pre-wrap`, and the screenshot must show no blank gaps.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`markdown` scenario:
 * heading, list, table, code fence, math, link). One process per check in a
 * fresh temp folder. Screenshots go to `KLEIO_7_SHOT_DIR` (default
 * docs/screenshots/fix-item7) and the server/app logs are copied into the
 * shot dir before the temp folder is removed.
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
  process.env.KLEIO_7_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'fix-item7');
/** The checks, in the order the task lists them. */
const ALL_CHECKS = ['7-markdown-before', '7-markdown-after'];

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
 * The observable state this check needs: the markdown box's computed
 * white-space, the code block's, the plain text box's, the status, and the
 * transcript roles. Every assertion reads this shape — the driver never
 * reaches into the app's internals.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    var content = m.querySelector('.message-content');
    return {
      role: m.classList.contains('message-user') ? 'user'
           : m.classList.contains('message-assistant') ? 'assistant' : 'unknown',
      content: content ? content.textContent : '',
      hasMarkdown: !!m.querySelector('.message-content-markdown'),
    };
  }),
  markdownWhiteSpace: (function () {
    var el = document.querySelector('.message-content-markdown');
    return el ? getComputedStyle(el).whiteSpace : null;
  })(),
  codeWhiteSpace: (function () {
    var el = document.querySelector('.message-content-markdown pre, .message-content-markdown code');
    return el ? getComputedStyle(el).whiteSpace : null;
  })(),
  plainWhiteSpace: (function () {
    // The PLAIN text box: the user bubble's content (raw text, no markdown).
    // It must keep pre-wrap so the user's line breaks survive the fix.
    var el = document.querySelector('.message-user .message-content');
    return el ? getComputedStyle(el).whiteSpace : null;
  })(),
  markdownShape: (function () {
    var el = document.querySelector('.message-content-markdown');
    if (!el) return null;
    return {
      headings: el.querySelectorAll('h1, h2, h3').length,
      lists: el.querySelectorAll('ul, ol').length,
      table: el.querySelectorAll('table').length,
      code: el.querySelectorAll('pre code, code').length,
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

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-7-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Typing helpers (same shape as verify-3b-window.mjs: real key events)
// ---------------------------------------------------------------------------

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

/** The centre box of the first element matching `selector`. */
async function boxOf(send, selector) {
  const expression = `(function () {
    var el = document.querySelector(${JSON.stringify(selector)});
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
 * Focus an input by clicking it, then clear it with a real select-all +
 * delete. `value = ...` from script would not fire the input event a
 * controlled React field listens for.
 */
async function clearInput(send, selector) {
  const box = await boxOf(send, selector);
  if (!box) throw new Error(`element not found: ${selector}`);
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

/** Type into an element with real key events, replacing whatever it holds. */
async function typeInto(send, selector, text) {
  await clearInput(send, selector);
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

/**
 * Send one chat message with real key events and a real Enter, and wait for
 * the turn to reach a terminal state (no Stop button, status back to Ready).
 */
async function sendAndWait(send, text, { timeoutMs = 40000 } = {}) {
  await typeInto(send, 'textarea', text);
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

// ---------------------------------------------------------------------------
// Launching the app and the fake server (same shape as the 4-item3 driver)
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
        join(SHOT_DIR, `kleio-7-${name}-${logName}`),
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
  const base = mkdtempSync(join(tmpdir(), `kleio-7-${name}-`));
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
 * Run one markdown check: seed settings at the `markdown` fake server,
 * launch the app, send "show me markdown", wait for the turn, then observe
 * the computed styles and screenshot. `expect` decides PASS/FAIL: 'before'
 * requires the markdown box to STILL inherit pre-wrap (the bug); 'after'
 * requires it to be `normal` with code and plain boxes kept at `pre-wrap`.
 */
async function runMarkdownCheck(checkName, expect) {
  const { base, home, runtime, data } = makeFolders(checkName);
  const port = 9800 + (hashName(checkName) % 90) * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const server = await startFakeServer(port, 'markdown', [], join(base, 'server.log'));
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model');
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    await sendAndWait(send, 'show me markdown');
    // The markdown box must exist with the full shape before observing.
    const ready = await waitFor(
      send,
      (s) =>
        s.messages.some((m) => m.role === 'assistant' && m.hasMarkdown) &&
        s.markdownShape !== null &&
        s.markdownShape.headings > 0 &&
        s.markdownShape.lists > 0 &&
        s.markdownShape.table > 0,
      30000,
    );
    const observed = await state(send);
    const shot = await screenshot(send, expect === 'before' ? 'before-gaps' : 'after-no-gaps');
    const alive = await evaluate(send, '1 + 1');

    const markdownOk =
      expect === 'before'
        ? observed.markdownWhiteSpace === 'pre-wrap'
        : observed.markdownWhiteSpace === 'normal';
    const codeKept = observed.codeWhiteSpace === 'pre-wrap';
    const plainKept = observed.plainWhiteSpace === 'pre-wrap';
    const verdict =
      markdownOk && codeKept && plainKept && alive === 2 && ready.status === 'Ready'
        ? 'PASS'
        : 'FAIL';
    record(checkName, verdict, {
      seededSettings: seeded,
      seededFile: readFileSync(seeded, 'utf8').replace(/\s+/g, ' ').slice(0, 200),
      expect,
      markdownWhiteSpace: observed.markdownWhiteSpace,
      codeWhiteSpace: observed.codeWhiteSpace,
      plainWhiteSpace: observed.plainWhiteSpace,
      markdownShape: observed.markdownShape,
      assistantMessages: observed.messages.filter((m) => m.role === 'assistant').length,
      appAlive: alive === 2,
      screenshots: [shot],
      note:
        expect === 'before'
          ? 'PASS requires: on the PRE-FIX bundle the markdown box STILL inherits pre-wrap (the bug) — the gaps are visible in the screenshot.'
          : 'PASS requires: on the FIXED bundle the markdown box is white-space:normal (no blank gaps around headings/lists/tables), while code blocks and the plain text boxes keep pre-wrap (line breaks preserved).',
    });
    if (verdict !== 'PASS') {
      process.exitCode = 1;
    }
  } finally {
    close();
    await app.kill();
    await server.kill();
    copyLogs(base, checkName);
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
    const expect = name === '7-markdown-before' ? 'before' : 'after';
    await runMarkdownCheck(name, expect);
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
