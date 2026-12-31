/**
 * Drive the BUILT Kleio desktop app through the stage 4a memory checks over
 * Chrome DevTools Protocol. This follows `verify-3e-window.mjs` exactly as
 * its model: build, launch with a temp HOME / XDG_RUNTIME_DIR /
 * KLEIO_DATA_DIR, poll http://127.0.0.1:N/json, raw WebSocket CDP, real
 * Input.dispatchMouseEvent / Input.dispatchKeyEvent only — never
 * element.click() — Runtime.evaluate for state snapshots, screenshots into
 * a shots dir, named checks, PASS/FAIL only when observed, NOT OBSERVED
 * when not.
 *
 * THE CHECKS (stage 4a item 6)
 *
 * - 4a-memory-save: the `memory-save` scenario's first turn asks the
 *   `memory` tool to SAVE; the save ASKS (the approval banner shows the
 *   exact text "language: The user prefers the reply language English.");
 *   approving runs it and the memory lands in the sqlite file (one row,
 *   the source chat recorded); the Memory page shows it.
 * - 4a-memory-recall: a NEW chat (the "+ New" button) sends a message; the
 *   request the fake server logs must carry BOTH the `memory` tool AND
 *   the saved CORE memory's content — the core facts layer ("Notes about
 *   the user … - language: The user prefers the reply language English.")
 *   rides the new chat's request because the memory was saved with
 *   core: true (stage 4a bug fix 7: the tool being advertised alone is
 *   not recall).
 * - 4a-memory-off: `/nomemory` in the composer toggles memory off — the
 *   chip shows "Memory off", the sqlite row carries memory_off=1, and the
 *   NEXT request's log line carries NO `memory` tool (the tool is removed,
 *   not merely ignored).
 * - 4a-memory-page: the Memory page lists the saved memory (subject,
 *   content, scope, source chat) — the page the item-5 commit built.
 * - 4a-memory-edit-delete (stage 4a bug fix 3): the Memory page EDITS a
 *   memory (new content + subject through the inline form), MARKS it core
 *   and DELETES it — each through a real click, with NO error banner at any
 *   step (the broken FTS5 delete/update triggers threw "SQL logic error"
 *   here before migration 13). The sqlite file proves each step: edited
 *   row, core=1, then the row gone.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`memory-save`
 * scenario: the first fresh turn asks the memory tool to save, later
 * requests answer plain). One process in a fresh temp folder per check,
 * exactly as the 3e driver. Screenshots go to `KLEIO_4A_SHOT_DIR`
 * (default docs/screenshots/stage-4a) and the server log is copied into
 * the shot dir before the temp folder is removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it,
 * because running it needs a display, a built app and usually a server.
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
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

/** The repo root (this file lives in apps/desktop/scripts/). */
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR =
  process.env.KLEIO_4A_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-4a');
/** The checks, in the order item 6 lists them. */
const ALL_CHECKS = [
  '4a-memory-save',
  '4a-memory-recall',
  '4a-memory-off',
  '4a-memory-page',
  '4a-memory-edit-delete',
];
/** The memory the `memory-save` scenario saves (the server scripts it). */
const SAVED_CONTENT = 'The user prefers the reply language English.';
const SAVED_SUBJECT = 'language';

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
 * the transcript, the tool-call rows, the approval banners, the chip, and
 * the memory page when it is open.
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
    };
  }),
  toolRows: Array.prototype.map.call(document.querySelectorAll('.tool-call'), function (row) {
    return {
      name: (row.querySelector('.tool-call-name') || {}).textContent || null,
      status: (row.querySelector('.tool-call-status') || {}).textContent || null,
    };
  }),
  banners: Array.prototype.map.call(document.querySelectorAll('.approval-banner'), function (b) {
    return b.textContent || '';
  }),
  bannerText: (document.querySelector('.approval-banner') || {}).textContent || null,
  error: (function () {
    var b = document.querySelector('.error-banner');
    return b ? b.textContent : null;
  })(),
  pageText: (function () {
    var p = document.querySelector('[data-testid="memory-page"]');
    return p ? p.textContent : null;
  })(),
  composerValue: (document.querySelector('[data-testid="composer"]') || {}).value ?? null,
  composerCleared: (function () {
    var t = document.querySelector('[data-testid="composer"]');
    return t === null || t.value.trim() === '';
  })(),
  slashMenuOpen: !!document.querySelector('.slash-menu'),
  chip: (document.querySelector('[data-testid="chat-state-chip"]') || {}).textContent || null,
  memoryPage: (function () {
    var page = document.querySelector('[data-testid="memory-page"]');
    if (!page) return null;
    return {
      editing: !!page.querySelector('.memory-edit'),
      items: Array.prototype.map.call(page.querySelectorAll('.memory-item'), function (item) {
        return {
          subject: (item.querySelector('.memory-subject') || {}).textContent || null,
          content: (item.querySelector('.memory-content') || {}).textContent || null,
          scope: (item.querySelector('.memory-scope') || {}).textContent || null,
          core: !!item.querySelector('.memory-core'),
          source: (item.querySelector('[data-testid="memory-source"]') || {}).textContent || null,
        };
      }),
    };
  })(),
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`. Same two rules as the 3e driver: own-text matching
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

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-4a-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Launching the app and the fake server (same shape as verify-3e-window.mjs)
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
async function startFakeServer(port, scenario, serverArgs = [], logPath) {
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
    // Stage 4a bug fix 7: log the FULL request content, not the truncated
    // 200-char form — the core facts layer is a system message the recall
    // check must read from the log.
    '--full-log-content',
    ...serverArgs,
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
  await typeInto(send, '[data-testid="composer"]', null, text);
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

/** The id of the currently open chat, read from the sqlite file (newest row). */
function currentChatId(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db
      .prepare('SELECT id FROM chats ORDER BY updated_at DESC, rowid DESC LIMIT 1')
      .get();
    return row?.id ?? null;
  } finally {
    db.close();
  }
}

/** The core flag of the newest memory row (the mark-core step's proof). */
function memoryCoreOfNewest(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db
      .prepare('SELECT core FROM memories ORDER BY updated_at DESC, rowid DESC LIMIT 1')
      .get();
    return row?.core ?? null;
  } finally {
    db.close();
  }
}

/** The memory rows of the sqlite file (the save's proof). */
function memoryRows(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare('SELECT id, content, subject, scope, source_chat_id FROM memories').all();
  } finally {
    db.close();
  }
}

/** The stored memory_off flag of the newest chat row. */
function memoryOffOfNewestChat(dbPath) {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db
      .prepare('SELECT memory_off FROM chats ORDER BY updated_at DESC, rowid DESC LIMIT 1')
      .get();
    return row?.memory_off ?? null;
  } finally {
    db.close();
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

// ---------------------------------------------------------------------------
// The scenario harness (same shape as verify-3e-window.mjs runScenario)
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-4a-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port pair per check, in a range the other drivers never use (9700s):
  // a parallel run cannot collide with them.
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
      writeFileSync(`${SHOT_DIR}/kleio-4a-${name}-server.log`, log);
    } catch {
      /* nothing to copy */
    }
    if (process.env.KLEIO_4A_KEEP !== '1') rmSync(base, { recursive: true, force: true });
    else console.log(`[driver] kept temp folder for inspection: ${base}`);
  }
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/**
 * Check 4a-memory-save: the save ASKS (the approval banner carries the exact
 * text), approving runs it, and the memory lands in the sqlite file with the
 * source chat recorded.
 */
async function checkMemorySave(ctx) {
  const { send, baseUrl, data } = ctx;
  const dbPath = join(data, 'kleio.db');
  await configureFakeServer(send, baseUrl);

  // Send the message and wait for the SAVE ASK: the approval banner holds
  // the turn open, so the driver must NOT wait for the turn to finish here
  // (that would block until the deadline while the banner is up).
  await typeInto(send, '[data-testid="composer"]', null, 'remember this');
  await pressEnter(send);
  const asked = await waitFor(
    send,
    (s) => s.banners.some((text) => text.includes(`${SAVED_SUBJECT}: ${SAVED_CONTENT}`)),
    20000,
  );
  const shotAsked = await screenshot(send, 'memory-save-asked');
  const askedOk = asked.banners.some((text) => text.includes(`${SAVED_SUBJECT}: ${SAVED_CONTENT}`));

  // Approve with a real click; the save runs and the turn finishes.
  await rawClick(send, 'button[aria-label="Approve this action"]');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  await sleep(500);

  // The memory landed: one row, the source chat recorded.
  const rows = memoryRows(dbPath);
  const chatId = currentChatId(dbPath);
  const shotAfter = await screenshot(send, 'memory-save-after');
  const savedOk =
    rows.length === 1 &&
    rows[0].content === SAVED_CONTENT &&
    rows[0].subject === SAVED_SUBJECT &&
    chatId !== null &&
    rows[0].source_chat_id === chatId;

  const passed = askedOk && savedOk;
  record('4a-memory-save', passed ? 'PASS' : 'FAIL', {
    bannerCarriesExactText: askedOk,
    bannerTexts: asked.banners,
    memoryRows: rows,
    currentChatId: chatId,
    sourceChatRecorded: rows[0]?.source_chat_id === chatId,
    screenshots: [shotAsked, shotAfter],
    note: 'PASS requires: the approval banner carries "language: <content>", Approve runs the save, and the sqlite file holds exactly one memory row with the source chat recorded.',
  });
}
/**
 * Check 4a-memory-recall (stage 4a bug fix 7): a NEW chat's request must
 * carry BOTH the `memory` tool AND the saved CORE memory's content — the
 * core facts layer ("Notes about the user … - language: <content>") is
 * proof the memory itself was recalled into the new chat, not merely that
 * the tool was advertised. The fake server logs every request's message
 * history (full content), so both proofs are read from its own log.
 */
async function checkMemoryRecall(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // The first chat's save ask is approved so the chat is a normal one, not
  // an abandoned approval: wait for the banner (the ask holds the turn
  // open), approve, and only then wait for the turn to finish.
  await typeInto(send, '[data-testid="composer"]', null, 'remember this');
  await pressEnter(send);
  await waitFor(send, (s) => s.banners.some((text) => text.includes(SAVED_SUBJECT)), 20000);
  await rawClick(send, 'button[aria-label="Approve this action"]');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);

  // A NEW chat through the "+ New" button, then a message: the request of
  // the new chat must carry the memory tool AND the core fact content.
  await rawClick(send, 'button.chats-new-button', '+ New');
  await sleep(400);
  await sendAndWait(send, 'hello there');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  await sleep(400);

  // The server log: every line of one request carries its own "chat
  // request #N" tag (messages AND the summary), so a request is exactly
  // the lines with one tag. (The old block split started a block AT the
  // summary line and appended everything after, so the first block
  // swallowed every later request — the bug-fix-3 all-mode run matched
  // the TITLE request #3, which carries the user message but no tools
  // and no core layer, and failed on it while the real proof held.)
  // The NEW chat's request is the tagged set that carries its user
  // message ("hello there").
  const log = readFileSync(join(ctx.base, 'server.log'), 'utf-8');
  const lines = log.split('\n');
  const tagOf = (line) => line.match(/chat request #(\d+)/)?.[1];
  const byRequest = new Map();
  for (const line of lines) {
    const tag = tagOf(line);
    if (tag === undefined) continue;
    const bucket = byRequest.get(tag) ?? [];
    bucket.push(line);
    byRequest.set(tag, bucket);
  }
  const newChatBlock = [...byRequest.values()].find((block) =>
    block.some((line) => line.includes('"hello there"')),
  );
  const blockText = newChatBlock === undefined ? [] : newChatBlock;
  // Proof 1: the request advertises the memory tool.
  const toolLine = blockText.find((line) => line.includes('tools=[')) ?? '';
  const toolMatch = toolLine.match(/tools=\[([^\]]*)\]/);
  const carriesMemoryTool = toolMatch?.[1]?.split(',').includes('memory') === true;
  // Proof 2: the request body carries the core facts layer with the saved
  // content — the core facts ride AFTER the system prompts as one system
  // message, so its content appears verbatim in a logged message line.
  const carriesCoreContent = blockText.some((line) =>
    line.includes(`- ${SAVED_SUBJECT}: ${SAVED_CONTENT}`),
  );
  const shot = await screenshot(send, 'memory-recall');

  // (The old negative — "the old chat's requests carry no core layer" — was
  // dropped in the bug-fix-3 pass: request #3 is the UTILITY model's TITLE
  // request ("You name chats…"), which legitimately carries the user message
  // and so matched the old filter; the all-mode run failed on it while every
  // real proof held. The positives below are the recall proof; the title
  // request is not a chat request and carries no core layer of its own.)
  const passed = newChatBlock !== undefined && carriesMemoryTool && carriesCoreContent;
  record('4a-memory-recall', passed ? 'PASS' : 'FAIL', {
    newChatRequestFound: newChatBlock !== undefined,
    carriesMemoryTool,
    carriesCoreContent,
    toolLine,
    coreLines: blockText.filter((line) => line.includes(`- ${SAVED_SUBJECT}:`)),
    screenshots: [shot],
    note: "PASS requires: the NEW chat's request (the one carrying 'hello there') advertises the `memory` tool AND carries the saved CORE memory's content in the core facts layer — the memory itself was recalled, not just the tool.",
  });
}

/**
 * Check 4a-memory-off: `/nomemory` in the composer toggles memory off — the
 * chip shows "Memory off", the sqlite row carries memory_off=1, and the NEXT
 * request's log line carries NO `memory` tool.
 */
async function checkMemoryOff(ctx) {
  const { send, baseUrl, data } = ctx;
  const dbPath = join(data, 'kleio.db');
  await configureFakeServer(send, baseUrl);

  // `/nomemory` through the composer (the slash command, sent straight
  // through — no confirmation) BEFORE any chat message: the toggle is a
  // command, not a message, so the chat row is created by the toggle
  // itself (the state write creates the row, stage 3e item 1).
  //
  // The SAME sequence the 3e driver proved (sendCommandAndWait): while the
  // draft is a bare `/command` the slash menu is open and a plain Enter
  // selects the menu entry instead of submitting — so the draft is typed,
  // the menu is awaited away, and the Send BUTTON submits it. A fixed sleep
  // after the Enter raced the menu's re-render and the command never reached
  // the core (the first 4a run proved it: the composer still held
  // "/nomemory" and the chip stayed "Normal").
  await typeInto(send, '[data-testid="composer"]', null, '/nomemory');
  const typed = await state(send);
  if (typed.composerValue !== '/nomemory') {
    throw new Error(
      `typing "/nomemory" did not land: composer holds ${JSON.stringify(typed.composerValue)}`,
    );
  }
  await pressEnter(send);
  await waitFor(send, (s) => !s.slashMenuOpen, 5000);
  await rawClick(send, 'button.send');
  const cleared = await waitFor(send, (s) => s.composerCleared, 10000);
  if (!cleared.composerCleared) {
    throw new Error('"/nomemory" never submitted: the composer still holds text');
  }
  // The toggle landed when the chip flips (the core emits the state change;
  // the chip rides it). The note ("Memory off.") and the stored flag follow.
  const afterToggle = await waitFor(send, (s) => (s.chip ?? '').includes('Memory off'), 10000);
  const chipOk = (afterToggle.chip ?? '').includes('Memory off');
  const shotChip = await screenshot(send, 'memory-off-chip');

  // The stored flag.
  const storedOff = memoryOffOfNewestChat(dbPath);

  // The NEXT request must carry no memory tool: send another message and
  // read the server log's tools lines after the toggle.
  await sendAndWait(send, 'still here');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  await sleep(400);

  const log = readFileSync(join(ctx.base, 'server.log'), 'utf-8');
  const toolLines = log
    .split('\n')
    .filter((line) => line.includes('scenario=memory-save'))
    .map((line) => {
      const match = line.match(/tools=\[([^\]]*)\]/);
      return match === null ? '' : (match[1] ?? '');
    })
    .filter((tools) => tools.length > 0);
  // The memory-off chat's request is the LAST one; it must not carry memory.
  const lastTools = toolLines.at(-1) ?? '';
  const lastRequestHasNoMemory = !lastTools.split(',').includes('memory');
  const shot = await screenshot(send, 'memory-off-after');

  const passed = chipOk && storedOff === 1 && lastRequestHasNoMemory;
  record('4a-memory-off', passed ? 'PASS' : 'FAIL', {
    chip: afterToggle.chip,
    chipShowsMemoryOff: chipOk,
    storedMemoryOff: storedOff,
    lastRequestTools: lastTools,
    lastRequestHasNoMemory,
    screenshots: [shotChip, shot],
    note: 'PASS requires: the chip shows "Memory off", the sqlite row carries memory_off=1, and the next request\'s tools list carries no `memory`.',
  });
}

/**
 * Check 4a-memory-page: the Memory page lists the saved memory — subject,
 * content, scope and the source chat — through the header's Memory button.
 */
async function checkMemoryPage(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // Save a memory first (the same ask-and-approve path as 4a-memory-save):
  // wait for the banner (the ask holds the turn open), approve, then the
  // turn finishes.
  await typeInto(send, '[data-testid="composer"]', null, 'remember this');
  await pressEnter(send);
  await waitFor(send, (s) => s.banners.some((text) => text.includes(SAVED_SUBJECT)), 20000);
  await rawClick(send, 'button[aria-label="Approve this action"]');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  await sleep(400);

  // Open the Memory tab in the sidebar (the tab replaces the old header
  // button). The click also kicks off the async `list-memories` load, so the
  // page renders the honest empty state first and the rows land a moment
  // later: the check waits for the SAVED row to appear, not for the page
  // element (which is there before the load lands — the first 4a run read
  // the empty state and called it a fail).
  await rawClick(send, '[data-testid="sidebar-tab-memory"]');
  const at = await waitFor(
    send,
    (s) => s.memoryPage !== null && s.memoryPage.items.length > 0,
    10000,
  );
  const shot = await screenshot(send, 'memory-page');
  if (at.memoryPage === null || at.memoryPage.items.length === 0) {
    // The page opened but stayed empty: capture the store error (a failed
    // list-memories would show here) before failing the check.
    const diag = await state(send);
    throw new Error(
      `Memory page shows no items: memoryPage=${JSON.stringify(at.memoryPage)} ` +
        `pageText=${JSON.stringify(diag.pageText)} error=${JSON.stringify(diag.error)} ` +
        `status=${JSON.stringify(diag.status)}`,
    );
  }

  const items = at.memoryPage?.items ?? [];
  const listed =
    items.length === 1 &&
    items[0].subject === SAVED_SUBJECT &&
    items[0].content === SAVED_CONTENT &&
    items[0].scope === 'agent' &&
    (items[0].source ?? '').includes('From ');

  const passed = listed;
  record('4a-memory-page', passed ? 'PASS' : 'FAIL', {
    items,
    listed,
    error: at.error,
    screenshots: [shot],
    note: 'PASS requires: the Memory page shows the saved memory with its subject, content, scope and source chat.',
  });
}

/**
 * Check 4a-memory-edit-delete (stage 4a bug fix 3): from the Memory page,
 * EDIT the saved memory (new content and subject through the inline form),
 * MARK it core, then DELETE it — every step a real click, with no error
 * banner at any point. The broken migration-12 triggers made the edit and
 * the delete throw "SQL logic error"; migration 13 fixed them, and this
 * check is the real-window proof. The sqlite file is read after every step
 * so each observation is on-disk, not just on-screen.
 */
async function checkMemoryEditDelete(ctx) {
  const { send, baseUrl, data } = ctx;
  const dbPath = join(data, 'kleio.db');
  await configureFakeServer(send, baseUrl);

  // Save a memory first (the same ask-and-approve path as 4a-memory-save).
  await typeInto(send, '[data-testid="composer"]', null, 'remember this');
  await pressEnter(send);
  await waitFor(send, (s) => s.banners.some((text) => text.includes(SAVED_SUBJECT)), 20000);
  await rawClick(send, 'button[aria-label="Approve this action"]');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  await sleep(400);

  // Open the Memory tab and wait for the saved row.
  await rawClick(send, '[data-testid="sidebar-tab-memory"]');
  const opened = await waitFor(
    send,
    (s) => s.memoryPage !== null && s.memoryPage.items.length > 0,
    10000,
  );
  if (opened.memoryPage === null || opened.memoryPage.items.length === 0) {
    throw new Error(`Memory page shows no items after save: ${JSON.stringify(opened)}`);
  }
  const shotPage = await screenshot(send, 'memory-edit-delete-1-page');

  const EDITED_CONTENT = 'The user prefers replies in French now.';
  const EDITED_SUBJECT = 'language-v2';

  // EDIT: open the inline form, replace both fields, Save.
  await rawClick(send, '.memory-item button', 'Edit');
  const editing = await waitFor(send, (s) => s.memoryPage?.editing === true, 5000);
  if (!editing.memoryPage?.editing) throw new Error('the inline edit form never opened');
  await typeInto(send, '.memory-edit input[aria-label="Subject"]', null, EDITED_SUBJECT);
  await typeInto(send, '.memory-edit textarea[aria-label="Content"]', null, EDITED_CONTENT);
  await rawClick(send, '.memory-edit button', 'Save');
  const edited = await waitFor(
    send,
    (s) =>
      s.memoryPage !== null &&
      s.memoryPage.items.length === 1 &&
      !s.memoryPage.editing &&
      s.memoryPage.items[0].content === EDITED_CONTENT &&
      s.memoryPage.items[0].subject === EDITED_SUBJECT,
    10000,
  );
  const shotEdited = await screenshot(send, 'memory-edit-delete-2-edited');
  const editOk =
    edited.error === null &&
    edited.memoryPage !== null &&
    edited.memoryPage.items[0]?.content === EDITED_CONTENT &&
    edited.memoryPage.items[0]?.subject === EDITED_SUBJECT;
  const editedRows = memoryRows(dbPath);
  const editInDbOk =
    editedRows.length === 1 &&
    editedRows[0].content === EDITED_CONTENT &&
    editedRows[0].subject === EDITED_SUBJECT;
  // The tool call carries core=true, so the saved row is ALREADY core: the
  // mark-core step below toggles it OFF and back ON (an even number of
  // clicks), so the row ends core — the state the check proves on disk.
  const coreAfterEditOk = memoryCoreOfNewest(dbPath) === 1;

  // MARK CORE: click the action button (its label flips between "Mark core"
  // and "Unmark core", so match the actions row by position, not the text),
  // wait for the flip to land on screen, then click again so the row ends
  // core. Every click is a real write through the edit-memory command — the
  // migration-12 triggers threw "SQL logic error" on every one of them.
  await rawClick(send, '.memory-actions button:nth-of-type(2)');
  const unmarked = await waitFor(send, (s) => s.memoryPage?.items[0]?.core === false, 10000);
  await rawClick(send, '.memory-actions button:nth-of-type(2)');
  const marked = await waitFor(send, (s) => s.memoryPage?.items[0]?.core === true, 10000);
  const shotCore = await screenshot(send, 'memory-edit-delete-3-core');
  const coreOk =
    unmarked.error === null &&
    unmarked.memoryPage?.items[0]?.core === false &&
    marked.error === null &&
    marked.memoryPage?.items[0]?.core === true;
  const coreInDbOk = memoryCoreOfNewest(dbPath) === 1;

  // DELETE: the row leaves the page and the sqlite file holds no memories.
  await rawClick(send, '.memory-item button', 'Delete');
  const deleted = await waitFor(
    send,
    (s) => s.memoryPage !== null && s.memoryPage.items.length === 0,
    10000,
  );
  const shotDeleted = await screenshot(send, 'memory-edit-delete-4-deleted');
  const deleteOk =
    deleted.error === null && deleted.memoryPage !== null && deleted.memoryPage.items.length === 0;
  const goneInDbOk = memoryRows(dbPath).length === 0;

  const noErrors = [edited, unmarked, marked, deleted].every((s) => s.error === null);
  const passed =
    editOk &&
    editInDbOk &&
    coreAfterEditOk &&
    coreOk &&
    coreInDbOk &&
    deleteOk &&
    goneInDbOk &&
    noErrors;
  record('4a-memory-edit-delete', passed ? 'PASS' : 'FAIL', {
    editOk,
    editInDbOk,
    editedRow: editedRows[0] ?? null,
    coreAfterEditOk,
    coreOk,
    coreInDbOk,
    deleteOk,
    goneInDbOk,
    errorsSeen: [edited.error, marked.error, deleted.error].filter((e) => e !== null),
    screenshots: [shotPage, shotEdited, shotCore, shotDeleted],
    note: 'PASS requires: the page edits (content + subject), toggles core (off then on — the tool saved it core already) and deletes with no error banner, and the sqlite file shows the edited row, core=1, then no rows.',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  '4a-memory-save': {
    scenario: 'memory-save',
    drive: checkMemorySave,
  },
  '4a-memory-recall': {
    scenario: 'memory-save',
    drive: checkMemoryRecall,
  },
  '4a-memory-off': {
    scenario: 'memory-save',
    drive: checkMemoryOff,
  },
  '4a-memory-page': {
    scenario: 'memory-save',
    drive: checkMemoryPage,
  },
  '4a-memory-edit-delete': {
    scenario: 'memory-save',
    drive: checkMemoryEditDelete,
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
