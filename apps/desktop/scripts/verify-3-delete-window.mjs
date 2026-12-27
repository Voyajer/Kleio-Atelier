/**
 * Drive the BUILT Kleio desktop app through the STAGE 3 DELETE (Part A)
 * real-window checks over Chrome DevTools Protocol. This follows
 * `verify-3-fix-window.mjs` exactly as its model: build, launch with
 * `env -u ELECTRON_RUN_AS_NODE apps/desktop/out/main/index.cjs
 * --remote-debugging-port=N`, poll http://127.0.0.1:N/json, raw WebSocket
 * CDP, real Input.dispatchMouseEvent / Input.dispatchKeyEvent only — never
 * element.click() — Runtime.evaluate for state snapshots, screenshots into
 * the shot dir, named checks, PASS/FAIL only when observed, NOT OBSERVED
 * when not.
 *
 * THE THREE CHECKS (stage 3 delete, items A1-A3, decision 044)
 *
 * - delete-only-chosen: the Delete action removes ONLY the addressed row.
 *   On a chat with a tool step plus later turns, deleting the turn-2 user
 *   message removes exactly that row; the tool group survives and nothing
 *   is orphaned (node:sqlite reads before/after). The confirmation dialog
 *   appears BEFORE anything is deleted, and for a message whose step ran
 *   tools it warns that deleting does NOT undo what the step did on the
 *   computer. Delete is keyed by the stored row id (decision 043).
 * - delete-from-here: a SEPARATE menu action with its OWN confirmation
 *   (its own dialog, its own "does NOT undo" warning). Confirming removes
 *   the addressed row AND everything after it; a later "Delete" on a
 *   remaining message removes only that one. Edit and Regenerate are
 *   untouched by the new action.
 * - send-after-delete: the next model request stays VALID after any
 *   deletion. After deleting a MIDDLE user message and sending a new one,
 *   the fake server's request log carries a well-formed request: no two
 *   user messages in a row, no assistant message before the first user
 *   message, no orphaned tool result — the repair merges what the deletion
 *   left adjacent. The stored rows and the transcript keep their shape.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (the `title`
 * scenario + the dev-tools gate gives the echo tool turn). One process per
 * check in a fresh temp folder, exactly as the 3-fix driver. Screenshots go
 * to `KLEIO_3_DELETE_SHOT_DIR` (default /tmp/kleio-3-delete-shots) and the
 * server logs are copied into the shot dir before the temp folder is
 * removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import {
  copyFileSync,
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
const SHOT_DIR = process.env.KLEIO_3_DELETE_SHOT_DIR ?? '/tmp/kleio-3-delete-shots';
/** The checks, in the order the delete task lists them (A1-A3). */
const ALL_CHECKS = ['delete-only-chosen', 'delete-from-here', 'send-after-delete'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-3-fix-window.mjs)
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
 * the transcript (roles, content), the message action buttons, the open
 * confirmation dialogs (their testid and text), the error banner. Every
 * assertion in this driver reads this shape — the driver never reaches into
 * the app's internals.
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
    };
  }),
  overlay: document.querySelectorAll('.settings-overlay').length,
  actions: Array.prototype.map.call(document.querySelectorAll('.message-actions button'), function (b) {
    return b.getAttribute('data-testid');
  }),
  confirmations: Array.prototype.map.call(document.querySelectorAll('.message-confirm'), function (c) {
    return { testid: c.getAttribute('data-testid'), text: c.textContent };
  }),
  error: (function () {
    var el = document.querySelector('.error-banner');
    return el ? el.textContent : null;
  })(),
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
  const path = `${SHOT_DIR}/kleio-3-delete-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// node:sqlite reads of the stored database (the second proof, decision 043)
// ---------------------------------------------------------------------------

/**
 * Open the app's database read-only. The app writes to
 * `<KLEIO_DATA_DIR>/kleio.db`; the driver's env points KLEIO_DATA_DIR at the
 * temp `data` dir, so the file is right here. node:sqlite ships with the Node
 * this driver runs on (>= 22), so no extra dependency is needed.
 */
async function openDb(dataDir) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(join(dataDir, 'kleio.db'), { readOnly: true });
}

/** The stored message rows of one chat, in `ORDER BY seq`. */
function storedRows(db, chatId) {
  const rows = db
    .prepare(
      `SELECT id, seq, role, parent_id, is_active, status, markdown_toggle, parts_json
         FROM messages WHERE chat_id = ? ORDER BY seq`,
    )
    .all(chatId);
  return rows.map((row) => ({
    id: String(row['id']),
    seq: typeof row['seq'] === 'number' ? row['seq'] : 0,
    role: String(row['role']),
    parentId:
      row['parent_id'] === null || row['parent_id'] === undefined ? null : String(row['parent_id']),
    isActive: typeof row['is_active'] === 'number' ? row['is_active'] : null,
    status: String(row['status']),
    markdownToggle:
      typeof row['markdown_toggle'] === 'number' ? Number(row['markdown_toggle']) : null,
    partsJson: String(row['parts_json']),
  }));
}

/** The chat id of the MOST RECENT chat (the driver's chat, always the last). */
function latestChatId(db) {
  const row = db.prepare('SELECT id FROM chats ORDER BY created_at DESC LIMIT 1').get();
  return row === undefined ? null : String(row['id']);
}

/**
 * The no-orphan invariant (decision 039's group semantics, which decision 044
 * keeps): after ANY operation the stored rows must be self-consistent — every
 * tool_call id asked for has exactly one tool row answering it, and every tool
 * row answers a call that was asked for.
 */
function assertNoOrphans(db, chatId) {
  const rows = storedRows(db, chatId);
  const askedFor = new Map();
  const answered = new Map();
  for (const row of rows) {
    const parts = JSON.parse(row.partsJson);
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (row.role === 'assistant' && part.kind === 'tool_call') askedFor.set(part.callId, row.id);
      if (row.role === 'tool' && part.kind === 'tool_result') answered.set(part.callId, row.id);
    }
  }
  const orphans = [];
  for (const [callId, assistantRowId] of askedFor) {
    if (!answered.has(callId))
      orphans.push(`orphaned tool_call ${callId} (asked by ${assistantRowId})`);
  }
  for (const [callId] of answered) {
    if (!askedFor.has(callId)) orphans.push(`orphaned tool_result ${callId}`);
  }
  return orphans;
}

/** The text of a stored row's parts (the parts' `text` fields, newline-joined). */
function rowText(row) {
  const parts = JSON.parse(row.partsJson);
  if (!Array.isArray(parts)) return '';
  return parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('\n');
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
 * Send one chat message with real key events and a real Enter, approving
 * EVERY pending approval until the turn reaches a terminal state (no Stop
 * button, status back to Ready). This is the 3-fix driver's `sendTurn`
 * loop: a fresh echo ask per turn must be answered or its tool row stays
 * orphaned.
 */
async function sendTurn(send, text, { timeoutMs = 40000 } = {}) {
  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await state(send);
    // The approval banner's Approve button is a plain class selector
    // (`.approval-approve`), exactly as the 3-fix driver's sendTurn clicks it.
    const approve = await boxOf(send, '.approval-approve', null);
    if (approve !== null && approve.visible) {
      await rawClick(send, '.approval-approve', null);
      await sleep(300);
      continue;
    }
    if (!current.hasStop && current.status === 'Ready') return current;
    await sleep(250);
  }
  return state(send);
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

/** The stored row id behind an action testid (decision 043). */
function rowIdOfAction(snapshot, prefix) {
  const found = (snapshot.actions ?? []).find(
    (testid) => typeof testid === 'string' && testid.startsWith(prefix),
  );
  return found === undefined ? null : found.slice(prefix.length);
}

/** The stored row id of the LAST action testid with the prefix (decision 043). */
function rowIdOfLastAction(snapshot, prefix) {
  for (let i = (snapshot.actions ?? []).length - 1; i >= 0; i -= 1) {
    const testid = snapshot.actions[i];
    if (typeof testid === 'string' && testid.startsWith(prefix)) return testid.slice(prefix.length);
  }
  return null;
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
// The scenario harness (same shape as verify-3-fix-window.mjs runScenario)
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-3-delete-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 3a/3b/3b-fix/3-fix drivers never use (9800s): a parallel run cannot
  // collide.
  const port = 9800 + (ALL_CHECKS.indexOf(name) + 1) * 7;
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
      copyFileSync(join(base, 'server.log'), `${SHOT_DIR}/kleio-3-delete-${name}-server.log`);
    } catch {
      /* nothing to copy */
    }
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The checks (items A1-A3)
// ---------------------------------------------------------------------------

/**
 * Check A1 (decision 044) — the Delete action removes ONLY the addressed
 * row. On a chat with a tool step plus a later turn, deleting the turn-2
 * user message removes exactly that row: the turn-1 tool group survives,
 * nothing is orphaned, and the confirmation dialog appears BEFORE anything
 * is deleted and warns (for a message whose step ran tools) that deleting
 * does NOT undo what the step did on the computer.
 */
async function checkDeleteOnlyChosen(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Turn 1: a tool turn (the `title` scenario + the dev-tools gate gives
  // the echo tool). Approve the ask so the turn completes with a tool call,
  // a tool result and the reply — the rows a later delete must not orphan. ---
  const turn1 = await sendTurn(send, 'first turn with a tool');
  if (turn1.hasStop || !turn1.messages.some((m) => m.role === 'assistant')) {
    record('delete-only-chosen', 'FAIL', { reason: 'the first turn never completed' });
    return;
  }
  const shotToolTurn = await screenshot(send, 'delete-1-tool-turn');

  // --- Turn 2: a LATER user message, so rows exist AFTER the tool turn. Its
  // own fresh echo ask is approved the same way. ---
  await sendTurn(send, 'a follow-up after the tool turn');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 2 && !s.hasStop,
    30000,
  );
  const shotTurn2 = await screenshot(send, 'delete-2-after-turn2');

  // --- The database BEFORE the delete (node:sqlite, the stored truth). ---
  const db = await openDb(data);
  const chatId = latestChatId(db);
  if (chatId === null) {
    record('delete-only-chosen', 'FAIL', { reason: 'no chat in the database' });
    db.close();
    return;
  }
  const beforeRows = storedRows(db, chatId);
  const beforeOrphans = assertNoOrphans(db, chatId);
  const hasToolRows = beforeRows.some((row) => row.role === 'tool');

  // --- DELETE the turn-2 user message: the LAST delete-message id (the
  // latest user bubble — its row id the store stamped live). The Delete
  // confirmation must appear BEFORE anything is deleted; for a message whose
  // step ran tools it must warn that deleting does NOT undo computer actions. ---
  const atDelete = await waitFor(send, (s) => rowIdOfAction(s, 'delete-message-') !== null, 15000);
  const deleteId = rowIdOfLastAction(atDelete, 'delete-message-');
  if (deleteId === null) {
    record('delete-only-chosen', 'FAIL', { reason: 'no delete-message action in the DOM' });
    db.close();
    return;
  }
  await rawClick(send, `[data-testid="delete-message-${deleteId}"]`, null);
  await sleep(200);
  const atConfirm = await state(send);
  const confirm = atConfirm.confirmations.find((c) => c.testid === 'confirm-delete');
  const confirmShown = confirm !== undefined;
  const toolWarningShown = confirm !== undefined && confirm.text.includes('does NOT undo');
  const shotConfirm = await screenshot(send, 'delete-3-confirm-dialog');

  // Confirm: the row goes away, and ONLY that row.
  await rawClick(send, '[data-testid="confirm-yes-delete"]', null);
  await sleep(800);
  const shotAfterDelete = await screenshot(send, 'delete-4-after-delete');

  const afterRows = storedRows(db, chatId);
  const afterOrphans = assertNoOrphans(db, chatId);
  const deleteRemoved = !afterRows.some((row) => row.id === deleteId);
  // EVERY other row survived untouched (decision 044: delete removes only the
  // chosen message — no truncation, no collateral).
  const othersSurvived = beforeRows
    .filter((row) => row.id !== deleteId)
    .every((row) => afterRows.some((kept) => kept.id === row.id && kept.seq === row.seq));
  const toolRowsAfter = afterRows.filter((row) => row.role === 'tool');
  const toolGroupSurvived = toolRowsAfter.length > 0;
  db.close();

  const passed =
    confirmShown &&
    toolWarningShown &&
    deleteRemoved &&
    othersSurvived &&
    toolGroupSurvived &&
    beforeOrphans.length === 0 &&
    afterOrphans.length === 0 &&
    hasToolRows;
  record('delete-only-chosen', passed ? 'PASS' : 'FAIL', {
    deleteId,
    confirmShown,
    toolWarningShown,
    deleteRemoved,
    othersSurvived,
    toolGroupSurvived,
    hasToolRows,
    beforeOrphans,
    afterOrphans,
    beforeCount: beforeRows.length,
    afterCount: afterRows.length,
    screenshots: [shotToolTurn, shotTurn2, shotConfirm, shotAfterDelete],
    note:
      'PASS requires: on a chat with a tool step plus a later turn, the Delete confirmation ' +
      'appears BEFORE anything is deleted and warns that deleting does NOT undo computer ' +
      'actions; confirming removes EXACTLY the addressed row (every other row survives with ' +
      'its seq), the tool group survives, and node:sqlite reads before/after prove no ' +
      'orphaned tool_call / tool_result (decision 044).',
  });
}

/**
 * Check A2 (decision 044) — "Delete from here" is a SEPARATE menu action
 * with its OWN confirmation (its own dialog, its own "does NOT undo"
 * warning). Confirming removes the addressed row AND everything after it;
 * a later Delete on a remaining message removes only that one. Edit and
 * Regenerate are untouched by the new action.
 */
async function checkDeleteFromHere(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Turn 1, then a SECOND turn, so rows exist after the delete target. ---
  await sendTurn(send, 'the first message');
  await waitFor(send, (s) => s.messages.some((m) => m.role === 'assistant') && !s.hasStop, 30000);
  await sendTurn(send, 'a second message');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 2 && !s.hasStop,
    30000,
  );
  const shotBefore = await screenshot(send, 'delete-from-1-before');

  // --- The database BEFORE the delete. ---
  const db = await openDb(data);
  const chatId = latestChatId(db);
  if (chatId === null) {
    record('delete-from-here', 'FAIL', { reason: 'no chat in the database' });
    db.close();
    return;
  }
  const beforeRows = storedRows(db, chatId);

  // --- Delete the SECOND user message with "Delete from here": its own
  // dialog (its own testid, its own warning), then confirm. The addressed
  // row AND everything after it must go; the rows before it stay (a cut at
  // the very first row would delete the whole chat and prove nothing about
  // "everything after"). ---
  const atDelete = await waitFor(
    send,
    (s) => rowIdOfAction(s, 'delete-from-here-') !== null,
    15000,
  );
  // The SECOND delete-from-here id: the second user bubble (seq 2), not the
  // first (seq 0) — a cut at the first row would delete the whole chat and
  // prove nothing about "everything after".
  const deleteFromIds = (atDelete.actions ?? []).filter(
    (testid) => typeof testid === 'string' && testid.startsWith('delete-from-here-'),
  );
  const deleteFromId =
    deleteFromIds[1] === undefined ? null : deleteFromIds[1].slice('delete-from-here-'.length);
  if (deleteFromId === null) {
    record('delete-from-here', 'FAIL', { reason: 'no delete-from-here action in the DOM' });
    db.close();
    return;
  }
  await rawClick(send, `[data-testid="delete-from-here-${deleteFromId}"]`, null);
  await sleep(200);
  const atConfirm = await state(send);
  const confirm = atConfirm.confirmations.find((c) => c.testid === 'confirm-delete-from');
  const ownDialogShown = confirm !== undefined;
  const ownWarningShown =
    confirm !== undefined &&
    confirm.text.includes('does NOT undo') &&
    confirm.text.includes('everything after it');
  // The PLAIN delete dialog must NOT be open at the same time: the two
  // actions have separate confirmations.
  const noPlainDialog = !atConfirm.confirmations.some((c) => c.testid === 'confirm-delete');
  const shotConfirm = await screenshot(send, 'delete-from-2-confirm');

  await rawClick(send, '[data-testid="confirm-yes-delete-from"]', null);
  await sleep(800);
  const shotAfter = await screenshot(send, 'delete-from-3-after');

  // Re-open the database AFTER the delete: node:sqlite's WAL reader can hold
  // a snapshot, and the delete must be visible to the proof (decision 030:
  // WAL mode). Closing and re-opening gives a fresh read.
  db.close();
  const db2 = await openDb(data);
  const afterRows = storedRows(db2, chatId);
  const addressedSeq = beforeRows.find((row) => row.id === deleteFromId)?.seq ?? -1;
  // The addressed row AND every later row are gone; nothing before it moves.
  const truncatedExactly = afterRows.every((row) => row.seq < addressedSeq);
  const laterGone = !afterRows.some((row) => row.seq >= addressedSeq);
  const orphans = assertNoOrphans(db2, chatId);

  // --- A LATER Delete on a remaining message removes ONLY that one (the
  // delete-from-here action did not break the delete-one semantics). ---
  const atLater = await waitFor(send, (s) => rowIdOfAction(s, 'delete-message-') !== null, 15000);
  const laterDeleteId = rowIdOfAction(atLater, 'delete-message-');
  let laterDeleteRemovedOnly = false;
  let laterDeleteShown = false;
  if (laterDeleteId !== null) {
    await rawClick(send, `[data-testid="delete-message-${laterDeleteId}"]`, null);
    await sleep(200);
    laterDeleteShown =
      (await state(send)).confirmations.some((c) => c.testid === 'confirm-delete') !== false;
    await rawClick(send, '[data-testid="confirm-yes-delete"]', null);
    await sleep(800);
    db2.close();
    const db3 = await openDb(data);
    const finalRows = storedRows(db3, chatId);
    laterDeleteRemovedOnly =
      !finalRows.some((row) => row.id === laterDeleteId) &&
      finalRows.length === afterRows.length - 1;
    db3.close();
  } else {
    db2.close();
  }

  const passed =
    ownDialogShown &&
    ownWarningShown &&
    noPlainDialog &&
    truncatedExactly &&
    laterGone &&
    orphans.length === 0 &&
    laterDeleteShown &&
    laterDeleteRemovedOnly;
  record('delete-from-here', passed ? 'PASS' : 'FAIL', {
    deleteFromId,
    ownDialogShown,
    ownWarningShown,
    noPlainDialog,
    truncatedExactly,
    laterGone,
    orphans,
    laterDeleteShown,
    laterDeleteRemovedOnly,
    beforeCount: beforeRows.length,
    afterCount: afterRows.length,
    screenshots: [shotBefore, shotConfirm, shotAfter],
    note:
      'PASS requires: "Delete from here" has its OWN dialog (its own testid, its own "does NOT ' +
      'undo" warning, and the plain Delete dialog is NOT shown at the same time); confirming ' +
      'removes the addressed row AND everything after it (node:sqlite proof); a later Delete on ' +
      'a remaining message still removes ONLY that one (decision 044).',
  });
}

/**
 * Extract the LAST request block from the fake server's log. The server
 * prefixes every log line with "[fake-tools] " and writes one line per
 * message: `chat request #N message[i] role: "content" tool_calls=[id, ...]`.
 * Returns the lines of the last request block (empty when the log is absent
 * or carries no request).
 */
function lastRequestBlock(log) {
  const requestBlocks = [];
  let currentBlock = [];
  for (const line of log.split('\n')) {
    const match = line.match(/^\[fake-tools\] chat request #(\d+) message\[(\d+)\] (.*)$/);
    if (match !== null) {
      const index = Number(match[2]);
      if (index !== currentBlock.length) {
        if (currentBlock.length > 0) requestBlocks.push(currentBlock);
        currentBlock = [];
      }
      currentBlock[index] = match[3];
    } else if (line.startsWith('[fake-tools] chat request #')) {
      if (currentBlock.length > 0) requestBlocks.push(currentBlock);
      currentBlock = [];
    }
  }
  if (currentBlock.length > 0) requestBlocks.push(currentBlock);
  return requestBlocks.at(-1) ?? [];
}

/**
 * Parse one server history line into `{ role, content, toolCallIds }`. The
 * server's line format is `role: "content" tool_calls=[id, ...]`; the tool id
 * rides in the content as `tool_call_id`-free (the log does not carry it), so
 * the orphan check only runs when tool_calls are present to compare against.
 */
function parseHistoryLine(line) {
  const roleMatch = line.match(/^(\w+):/);
  const contentMatch = line.match(/: "((?:[^"\\]|\\.)*)"/);
  const callsMatch = line.match(/tool_calls=\[([^\]]*)\]/);
  return {
    role: roleMatch === null ? '?' : roleMatch[1],
    content: contentMatch === null ? '' : contentMatch[1],
    toolCallIds:
      callsMatch === null || callsMatch[1] === ''
        ? []
        : callsMatch[1].split(',').map((id) => id.trim()),
  };
}

/**
 * Classify a parsed request for well-formedness: consecutive user messages,
 * an assistant message before the first user message, and orphan tool results
 * (a `tool` line following an assistant with NO tool_calls — the shape a
 * deleted call leaves). The server rejects malformed requests with a distinct
 * reason, so a well-formed log means the repair worked.
 */
function analyseRequestShape(parsed) {
  const firstUserIndex = parsed.findIndex((m) => m.role === 'user');
  // An assistant message BEFORE the first user message (a chat that starts
  // with an assistant row after a deletion). System prompts may legally lead.
  const assistantBeforeFirstUser =
    firstUserIndex !== -1 && parsed.slice(0, firstUserIndex).some((m) => m.role === 'assistant');
  let consecutiveUsers = false;
  for (let i = 1; i < parsed.length; i += 1) {
    if (parsed[i]?.role === 'user' && parsed[i - 1]?.role === 'user') consecutiveUsers = true;
  }
  let orphanToolResults = 0;
  let lastAssistantHadCalls = false;
  for (const message of parsed) {
    if (message.role === 'assistant') lastAssistantHadCalls = message.toolCallIds.length > 0;
    if (message.role === 'tool' && !lastAssistantHadCalls) orphanToolResults += 1;
  }
  return { consecutiveUsers, assistantBeforeFirstUser, orphanToolResults };
}

/**
 * Check A3 (decision 044) — the next model request stays VALID after any
 * deletion. After deleting a MIDDLE user message and sending a new one, the
 * fake server's request log carries a well-formed request: no two user
 * messages in a row, no assistant message before the first user message, no
 * orphaned tool result. The stored rows and the transcript keep their shape
 * (the repair is request-time only).
 */
async function checkSendAfterDelete(ctx) {
  const { send, baseUrl, data, base } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Three turns: first, second, third. ---
  await sendTurn(send, 'first');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 1 && !s.hasStop,
    30000,
  );
  await sendTurn(send, 'second');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 2 && !s.hasStop,
    30000,
  );
  await sendTurn(send, 'third');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 3 && !s.hasStop,
    30000,
  );

  // --- The database BEFORE the delete. ---
  const db = await openDb(data);
  const chatId = latestChatId(db);
  if (chatId === null) {
    record('send-after-delete', 'FAIL', { reason: 'no chat in the database' });
    db.close();
    return;
  }
  const beforeRows = storedRows(db, chatId);

  // --- Delete the MIDDLE user message ("second"). ---
  const middleUser = beforeRows.find(
    (row) => row.role === 'user' && rowText(row).includes('second'),
  );
  if (middleUser === undefined) {
    record('send-after-delete', 'FAIL', { reason: 'no middle user row found' });
    db.close();
    return;
  }
  await rawClick(send, `[data-testid="delete-message-${middleUser.id}"]`, null);
  await sleep(200);
  await rawClick(send, '[data-testid="confirm-yes-delete"]', null);
  await sleep(800);

  const afterDeleteRows = storedRows(db, chatId);
  const deleteRemoved = !afterDeleteRows.some((row) => row.id === middleUser.id);
  const neighboursStored =
    afterDeleteRows.some((row) => rowText(row).includes('first')) &&
    afterDeleteRows.some((row) => rowText(row).includes('third'));

  // --- Send a NEW message: the request built for it must be well-formed. ---
  await sendTurn(send, 'fourth');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 3 && !s.hasStop,
    30000,
  );
  const shotAfterSend = await screenshot(send, 'delete-after-1-after-send');

  // --- The proof: the fake server's request log. The LAST request carries
  // the repaired sequence. Well-formed means: no two consecutive user
  // messages, no assistant message before the first user message, no tool
  // result whose call is missing. The log lines are the server's own
  // `describeHistory` format: `chat request #N message[i] role: "content"
  // tool_calls=[id, ...]` — NOT raw JSON, so the parse is a line parse. ---
  let log = '';
  try {
    log = readFileSync(join(base, 'server.log'), 'utf-8');
  } catch {
    /* no log */
  }
  const lastRequest = lastRequestBlock(log);
  const parsed = lastRequest.map(parseHistoryLine);
  const { consecutiveUsers, assistantBeforeFirstUser, orphanToolResults } =
    analyseRequestShape(parsed);
  const requestWellFormed =
    !consecutiveUsers &&
    !assistantBeforeFirstUser &&
    orphanToolResults === 0 &&
    lastRequest.length > 0;
  db.close();

  const passed = deleteRemoved && neighboursStored && requestWellFormed && lastRequest.length > 0;
  record('send-after-delete', passed ? 'PASS' : 'FAIL', {
    deleteRemoved,
    neighboursStored,
    requestWellFormed,
    consecutiveUsers,
    assistantBeforeFirstUser,
    orphanToolResults,
    lastRequestMessageCount: lastRequest.length,
    lastRequestRoles: parsed.map((m) => m.role),
    screenshots: [shotAfterSend],
    note:
      'PASS requires: after deleting a MIDDLE user message, sending a new message produces a ' +
      'request the fake server receives that is well-formed — no two consecutive user messages, ' +
      'no assistant message before the first user message, no orphaned tool result (the repair ' +
      'merges what the deletion left adjacent) — while the stored rows keep their shape ' +
      '(decision 044, request-time-only repair).',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'delete-only-chosen': {
    // The `title` scenario + the dev-tools gate gives the echo tool turn.
    scenario: 'title',
    appEnv: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9857' },
    drive: checkDeleteOnlyChosen,
  },
  'delete-from-here': {
    scenario: 'plain',
    drive: checkDeleteFromHere,
  },
  'send-after-delete': {
    scenario: 'plain',
    drive: checkSendAfterDelete,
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
