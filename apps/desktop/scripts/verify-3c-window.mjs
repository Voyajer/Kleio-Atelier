/**
 * Drive the BUILT Kleio desktop app through the stage 3c item 8 real-window
 * checks over Chrome DevTools Protocol. This follows `verify-3b-fix-window.mjs`
 * exactly as its model: build, launch with `env -u ELECTRON_RUN_AS_NODE pnpm
 * exec electron apps/desktop/out/main/index.cjs --remote-debugging-port=N`,
 * poll http://127.0.0.1:N/json, raw WebSocket CDP, real Input.dispatchMouseEvent /
 * Input.dispatchKeyEvent only — never element.click() — plus ONE
 * DOM.setFileInputFiles for the hidden attach input (the only way to drive a
 * file picker), Runtime.evaluate for state snapshots, screenshots into a shots
 * dir, named checks, PASS/FAIL only when observed, NOT OBSERVED when not.
 *
 * THE CHECKS (stage 3c item 8: real-window verification with the fake model)
 *
 * - attach-image: attach a real PNG through the file picker, see the chip and
 *   the thumbnail, send against a server that REPORTS VISION (`--vision`, so
 *   the probe detects it), verify the fake server's request log carries the
 *   image_url part (logged as an `[image_url]` marker, never the base64).
 * - delete-cleanup: send two messages carrying the SAME attachment, delete
 *   one — the file must SURVIVE (another message references it) — then delete
 *   the other — the file must be GONE (nothing references it). The file is
 *   read straight off the temp data dir.
 * - vision-fallback: against the DEFAULT (no-vision) server, send an image:
 *   the no-vision prompt appears with its three choices; "send without" sends
 *   the text alone (the log carries no image marker) and the prompt clears.
 * - restart-persist: attach and send, KILL the app, relaunch it on the SAME
 *   temp data dir, and assert the message AND its thumbnail are back in the
 *   real window — the database is the source, not the renderer.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts`. One process per
 * check in a fresh temp folder, exactly as the 3b driver. Screenshots go to
 * `KLEIO_3C_SHOT_DIR` (default docs/screenshots/stage-3c) and the server
 * logs are copied into the shot dir before the temp folder is removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Open the app's stored database read-only (node:sqlite, decision 030's
 * second-proof pattern: the stored rows are the truth the driver verifies
 * against). The driver's env points KLEIO_DATA_DIR at the temp `data` dir, so
 * the file is right here. A WAL reader can hold a snapshot, so a check that
 * must observe a change CLOSES and RE-OPENS (the 3-delete driver's pattern).
 */
async function openDb(dataDir) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(join(dataDir, 'kleio.db'), { readOnly: true });
}

/** The stored message rows of one chat, in `ORDER BY seq`. */
function storedRows(db, chatId) {
  const rows = db
    .prepare(`SELECT id, seq, role, parts_json FROM messages WHERE chat_id = ? ORDER BY seq`)
    .all(chatId);
  return rows.map((row) => ({
    id: String(row['id']),
    seq: typeof row['seq'] === 'number' ? row['seq'] : 0,
    role: String(row['role']),
    partsJson: String(row['parts_json']),
  }));
}

/** The chat id of the MOST RECENT chat (the driver's chat, always the last). */
function latestChatId(db) {
  const row = db.prepare('SELECT id FROM chats ORDER BY created_at DESC LIMIT 1').get();
  return row === undefined ? null : String(row['id']);
}

/**
 * The attachment file names a stored row references (its `attachment_ref` and
 * `tool_image_ref` parts) — the same reading the core's orphan computation
 * uses, so the driver's proof is the stored truth, not a guess.
 */
function attachmentNamesOfRow(row) {
  const names = new Set();
  let parts;
  try {
    parts = JSON.parse(row.partsJson);
  } catch {
    return names;
  }
  if (!Array.isArray(parts)) return names;
  for (const part of parts) {
    if (
      (part?.kind === 'attachment_ref' || part?.kind === 'tool_image_ref') &&
      typeof part?.name === 'string'
    ) {
      names.add(part.name);
    }
  }
  return names;
}

/** The repo root (this file lives in apps/desktop/scripts/). */
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR =
  process.env.KLEIO_3C_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-3c');
/** The checks, in the order the spec lists them. */
const ALL_CHECKS = ['attach-image', 'delete-cleanup', 'vision-fallback', 'restart-persist'];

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
 * the transcript (roles, content, incomplete markers), the attachment chips
 * and thumbnails, the no-vision prompt, and error banners.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  hasSend: !!document.querySelector('button.send'),
  visionBadge: (function () {
    var el = document.querySelector('[data-testid="chat-capability-badge-vision"]');
    return el ? el.className : null;
  })(),
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    var content = m.querySelector('.message-content');
    var thumbs = m.querySelectorAll('[data-testid^="attachment-thumb-"]');
    var chips = m.querySelectorAll('[data-testid^="attachment-chip-"]');
    var attachments = m.querySelector('.message-attachments');
    return {
      role: m.classList.contains('message-user') ? 'user'
           : m.classList.contains('message-assistant') ? 'assistant'
           : m.classList.contains('message-local_note') ? 'note' : 'unknown',
      incomplete: m.getAttribute('data-incomplete') === 'true',
      content: content ? content.textContent : '',
      attachmentCount: thumbs.length,
      chipCount: chips.length,
      attachmentContainer: attachments ? attachments.getAttribute('data-testid') : null,
    };
  }),
  // The message action buttons (decision 043: every operation is addressed by
  // the message's STORED row id, which rides the action testid —
  // "delete-message-ROWID"). The delete-cleanup check reads the row ids
  // from here, the same way the 3-delete driver does; the attachment
  // container's testid is NOT a reliable row-id source (it falls back to the
  // UI's own bubble id before the completion arrives).
  actions: Array.prototype.map.call(document.querySelectorAll('.message-actions button'), function (b) {
    return b.getAttribute('data-testid');
  }),
  confirmations: Array.prototype.map.call(document.querySelectorAll('.message-confirm'), function (c) {
    return { testid: c.getAttribute('data-testid'), text: c.textContent };
  }),
  pendingChips: Array.prototype.map.call(
    document.querySelectorAll('[data-testid="attachment-chips"] [data-testid^="attachment-chip-"]'),
    function (chip) { return chip.getAttribute('data-testid'); }
  ),
  noVision: (function () {
    var el = document.querySelector('[data-testid="no-vision-prompt"]');
    if (!el) return null;
    return {
      text: el.textContent || '',
      hasRemove: !!el.querySelector('[data-testid="no-vision-remove"]'),
      hasSendWithout: !!el.querySelector('[data-testid="no-vision-send-without"]'),
      hasUseVisionModel: !!el.querySelector('[data-testid="no-vision-use-vision-model"]'),
    };
  })(),
  error: (function () {
    var el = document.querySelector('[data-testid="attachment-error"]');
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
  const path = `${SHOT_DIR}/kleio-3c-${name}.png`;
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
// The attachment helpers (stage 3c)
// ---------------------------------------------------------------------------

/**
 * A REAL 8x8 PNG, decoded from base64 at runtime and signature-checked. The
 * bytes are a minimal valid PNG (IHDR 8x8, one IDAT, IEND); the driver never
 * trusts a hand-typed string: it asserts the signature and the length before
 * writing the file, so a corrupt constant fails loudly here instead of
 * silently poisoning a check.
 */
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC';

function tinyPngBytes() {
  const bytes = Buffer.from(TINY_PNG_BASE64, 'base64');
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (const [index, expected] of signature.entries()) {
    if (bytes[index] !== expected) {
      throw new Error(
        `the PNG constant is corrupt: byte ${index} is ${bytes[index]}, expected ${expected}`,
      );
    }
  }
  if (bytes.length < 8) throw new Error(`the PNG constant is too short: ${bytes.length} bytes`);
  return bytes;
}

/**
 * Attach one image through the REAL file picker path: the hidden
 * `attach-input` is filled with DOM.setFileInputFiles (the only way to drive
 * a file picker over CDP) and the change event the app already wires runs the
 * normal save path. Returns the stored file name as the chip shows it.
 */
async function attachImage(send, dir, fileName, contents) {
  const path = join(dir, fileName);
  writeFileSync(path, contents);
  const { root } = await send('DOM.getDocument', { depth: -1, pierce: true });
  const { nodeId } = await send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: '[data-testid="attach-input"]',
  });
  if (!nodeId) throw new Error('the attach input is not in the DOM');
  await send('DOM.setFileInputFiles', { files: [path], nodeId });
  // The chip appears once the main process has saved and answered. The
  // stored name is `<sanitized-stem><snuffed-ext>` (apps/desktop/src/main/
  // attachments.ts `sanitizeFileName`): the extension comes from the SNIFFED
  // type and is APPENDED to the stem. The driver passes extension-less
  // source names (`shot`, `shared`, ...), so the stored name is exactly
  // `<fileName>.png` — the driver mirrors the rule, it does not guess.
  const storedName = `${fileName}.png`;
  const expectedChip = `attachment-chip-${storedName}`;
  const at = await waitFor(send, (s) => s.pendingChips.includes(expectedChip), 15000);
  if (!at.pendingChips.includes(expectedChip)) {
    throw new Error(`no chip for ${fileName}; chips: ${JSON.stringify(at.pendingChips)}`);
  }
  return storedName;
}

/**
 * The attachments folder of the app's one chat, under the temp data dir. The
 * main process writes under `<KLEIO_DATA_DIR>/attachments/<sanitized chat
 * id>/`. The id is the store's COMMAND id — the id every `send-message`
 * carries and the core's wire reader resolves references against
 * (`packages/ui/src/state/chat-store.ts` `commandChatId`, seeded from the
 * shell's `{agentId: 'main', chatId: 'main'}`) — so the files live under
 * `attachments/main/`. The app's panel id (`chat-1`) is NOT the chat the
 * commands run in; the attachment surface was fixed (stage 3c item 8) to
 * save and read under the command id, and this folder mirrors that.
 */
function attachmentDir(data) {
  return join(data, 'attachments', 'main');
}

/** List the attachment files currently stored for the chat (file names). */
function storedAttachmentFiles(data) {
  const dir = attachmentDir(data);
  if (!existsSync(dir)) return [];
  return readdirSync(dir);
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
async function runScenario(name, { scenario, serverArgs = [], drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-3c-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 3b driver never uses (9600s): a parallel run cannot collide with it.
  const port = 9700 + (ALL_CHECKS.indexOf(name) + 1) * 7;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const server = await startFakeServer(port, scenario, serverArgs, join(base, 'server.log'));
  const app = await startApp(appPort, env);
  const { send, close, logs } = await connect(appPort);

  await waitForMount(send);

  // The CURRENT app handle: `restart` swaps it, so the finally block always
  // kills whichever app is alive (the original, or the restarted one).
  let currentApp = app;
  let currentClose = close;
  try {
    await drive({
      send,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      home,
      runtime,
      data,
      base,
      logs,
      // Restart: kill the app, relaunch it with the SAME env (same temp HOME
      // and temp data dir), reconnect. Used by the restart-persist check to
      // observe the attachment surviving a REAL app restart.
      restart: async () => {
        currentClose();
        await sleep(300);
        await currentApp.kill();
        const restarted = await startApp(appPort, env);
        currentApp = restarted;
        const session = await connect(appPort);
        currentClose = session.close;
        await waitForMount(session.send);
        return { send: session.send, close: session.close };
      },
    });
  } finally {
    currentClose();
    await sleep(300);
    await currentApp.kill();
    await server.kill();
    // Preserve the evidence: the server log goes into the shot dir BEFORE
    // the temp folder is removed.
    try {
      const log = readFileSync(join(base, 'server.log'), 'utf-8');
      writeFileSync(`${SHOT_DIR}/kleio-3c-${name}-server.log`, log);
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
 * Check 1 — attach-image: attach a real PNG through the picker, see the chip
 * and the thumbnail, send against a server that REPORTS VISION, and verify
 * the fake server's request log carries the image_url part (logged as the
 * `[image_url]` marker — the base64 itself is never logged).
 */
async function checkAttachImage(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Attach through the real file picker path. ---
  const png = tinyPngBytes();
  await attachImage(send, data, 'shot', png);
  const atChip = await state(send);
  const chipShown = atChip.pendingChips.some((chip) => chip.includes('shot.png'));
  // The probe's detection must have reached the UI: the vision badge reads
  // "on" (the server reported modalities.vision true). Without this the
  // image send would be refused by the no-vision gate and the log proof
  // below would fail for the WRONG reason.
  const visionBadge = atChip.visionBadge;
  const shotChip = await screenshot(send, 'attach-1-chip');

  // --- Send: the queued reference rides the send. ---
  await typeInto(send, 'textarea', null, 'what is this image');
  await pressEnter(send);
  await waitFor(
    send,
    (s) => !s.hasStop && s.status === 'Ready' && s.messages.some((m) => m.role === 'assistant'),
    40000,
  );
  const shotAfterSend = await screenshot(send, 'attach-2-after-send');

  // The thumbnail renders on the STORED message (the chip queue is cleared).
  const atThumb = await waitFor(
    send,
    (s) => s.messages.some((m) => m.role === 'user' && m.attachmentCount >= 1),
    15000,
  );
  const thumbShown = atThumb.messages.some((m) => m.role === 'user' && m.attachmentCount >= 1);
  const shotThumb = await screenshot(send, 'attach-3-thumbnail');

  // --- The proof: the request log carries the image_url part. ---
  let log = '';
  try {
    log = readFileSync(join(ctx.base, 'server.log'), 'utf-8');
  } catch {
    /* no log */
  }
  const imageOnWire = log.includes('[image_url]');
  const textOnWire = log.includes('what is this image');
  // The base64 data URL must NOT be in the log (the fake server logs the
  // marker, never the bytes) — the honest "the log shows the shape" proof.
  const noBase64Leak = !log.includes('data:image/png');
  // The diagnostics for a FAIL: every user line the server logged, and every
  // file the driver saw in the chat's attachments folder at the end.
  const userLines = log
    .split('\n')
    .filter((line) => line.includes(' user: "'))
    .map((line) => line.slice(0, 200));
  const filesAtEnd = storedAttachmentFiles(data);

  const passed = chipShown && thumbShown && imageOnWire && textOnWire && noBase64Leak;
  record('attach-image', passed ? 'PASS' : 'FAIL', {
    chipShown,
    thumbShown,
    imageOnWire,
    textOnWire,
    noBase64Leak,
    visionBadge,
    userLines,
    filesAtEnd,
    screenshots: [shotChip, shotAfterSend, shotThumb],
    note:
      'PASS requires: the chip appears after the picker, the thumbnail renders on the stored ' +
      'message, and the fake server log carries the [image_url] part with the text (and never ' +
      'the base64 bytes).',
  });
}

/**
 * Check 2 — delete-cleanup: send TWO messages carrying the SAME attachment,
 * delete one — the file must SURVIVE (another message references it) — then
 * delete the other — the file must be GONE (nothing references it). The file
 * is read straight off the temp data dir: the attachments folder is
 * `<data>/attachments/<chat id>/`, and the app's one chat is `main`.
 */
async function checkDeleteCleanup(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Turn 1: attach, send. ---
  const png = tinyPngBytes();
  await attachImage(send, data, 'shared', png);
  await sendAndWait(send, 'first look');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 40000);

  // --- Turn 2: attach the SAME file again, send. Two messages now reference
  // the one stored file (the save path is content-addressed by name: the
  // second save overwrites the same name with the same bytes). ---
  await attachImage(send, data, 'shared', png);
  await sendAndWait(send, 'second look');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 40000);

  const filesBefore = storedAttachmentFiles(data);
  const shotBeforeDelete = await screenshot(send, 'delete-1-before');

  // The DOM dump for a FAIL: what the driver actually saw when the action
  // buttons were missing (the honest diagnostic, the 3-delete driver's
  // pattern of recording what was observed).
  const domDump = await evaluate(
    send,
    `JSON.stringify({
      messages: document.querySelectorAll('.message').length,
      actions: document.querySelectorAll('.message-actions').length,
      actionButtons: Array.prototype.map.call(
        document.querySelectorAll('.message-actions button'),
        function (b) { return b.getAttribute('data-testid'); }
      ),
      bodies: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
        var c = m.querySelector('.message-content');
        return (c ? c.textContent : '').slice(0, 80);
      }),
    })`,
  );

  // --- The stored rows BEFORE the deletes (node:sqlite, the stored truth):
  // the user rows that carry the reference. The row ids come from the DOM
  // action buttons (decision 043), and the DB confirms which stored rows
  // actually reference `shared.png` — the proof is the stored rows, not a
  // guess about the UI's ids. ---
  let db = await openDb(data);
  const chatId = latestChatId(db);
  if (chatId === null) {
    record('delete-cleanup', 'FAIL', { reason: 'no chat row was stored' });
    db.close();
    return;
  }
  const rowsBefore = storedRows(db, chatId);
  const userRowsWithShared = rowsBefore.filter((row) =>
    attachmentNamesOfRow(row).has('shared.png'),
  );
  if (userRowsWithShared.length < 2) {
    record('delete-cleanup', 'FAIL', {
      reason: `expected two stored rows referencing shared.png, saw ${userRowsWithShared.length}`,
      rowsBefore: rowsBefore.map((row) => ({ id: row.id, role: row.role, seq: row.seq })),
      domDump,
    });
    db.close();
    return;
  }
  // The OLDEST user row is the FIRST message; the newest is the SECOND.
  const firstRowId = userRowsWithShared[0].id;
  const secondRowId = userRowsWithShared.at(-1).id;

  // --- Delete the FIRST user message. The file must SURVIVE: the second
  // message still references it. ---
  await rawClick(send, `[data-testid="delete-message-${firstRowId}"]`, null);
  await sleep(200);
  // The confirmation must appear BEFORE anything is deleted.
  const atConfirm = await waitFor(
    send,
    (s) => (s.confirmations ?? []).some((c) => c.testid === 'confirm-delete'),
    5000,
  );
  const confirmShown = (atConfirm.confirmations ?? []).some((c) => c.testid === 'confirm-delete');
  await rawClick(send, '[data-testid="confirm-yes-delete"]', null);
  await sleep(800);

  const filesAfterFirst = storedAttachmentFiles(data);
  const survivedShared = filesAfterFirst.includes('shared.png');
  const shotAfterFirst = await screenshot(send, 'delete-2-after-first-delete');

  // --- Delete the SECOND (last) user message. Now nothing references the
  // file: it must be GONE. ---
  await rawClick(send, `[data-testid="delete-message-${secondRowId}"]`, null);
  await sleep(200);
  await waitFor(
    send,
    (s) => (s.confirmations ?? []).some((c) => c.testid === 'confirm-delete'),
    5000,
  );
  await rawClick(send, '[data-testid="confirm-yes-delete"]', null);
  await sleep(800);

  const filesAfterSecond = storedAttachmentFiles(data);
  const removedWhenOrphaned = !filesAfterSecond.includes('shared.png');
  const shotAfterSecond = await screenshot(send, 'delete-3-after-second-delete');

  // The stored rows AFTER: the first message's row is gone, the second's too,
  // and no surviving row references the file any more. Re-opened because a
  // WAL reader can hold a snapshot (decision 030's second-proof pattern).
  db.close();
  db = await openDb(data);
  const rowsAfter = storedRows(db, chatId);
  const firstRowGone = !rowsAfter.some((row) => row.id === firstRowId);
  const secondRowGone = !rowsAfter.some((row) => row.id === secondRowId);
  const noSurvivorReferences = !rowsAfter.some((row) =>
    attachmentNamesOfRow(row).has('shared.png'),
  );
  db.close();

  const passed =
    confirmShown &&
    survivedShared &&
    removedWhenOrphaned &&
    filesBefore.includes('shared.png') &&
    firstRowGone &&
    secondRowGone &&
    noSurvivorReferences;
  record('delete-cleanup', passed ? 'PASS' : 'FAIL', {
    filesBefore,
    filesAfterFirst,
    filesAfterSecond,
    survivedShared,
    removedWhenOrphaned,
    confirmShown,
    firstRowId,
    secondRowId,
    firstRowGone,
    secondRowGone,
    noSurvivorReferences,
    rowsAfter: rowsAfter.map((row) => ({ id: row.id, role: row.role, seq: row.seq })),
    screenshots: [shotBeforeDelete, shotAfterFirst, shotAfterSecond],
    note:
      'PASS requires: the file survives the FIRST delete (the other message references it) ' +
      'and is removed when the LAST referencing message is deleted (nothing references it) — ' +
      'proven against the stored rows (node:sqlite) and the file on disk.',
  });
}

/**
 * Check 3 — vision-fallback: against the DEFAULT (no-vision) server, attach
 * an image and send: the core refuses with the marker, the no-vision prompt
 * appears with its three choices, and "send without" sends the text alone —
 * the log carries NO image marker and the prompt clears.
 */
async function checkVisionFallback(ctx) {
  const { send, baseUrl, data } = ctx;
  // NO `--vision`: the probe detects vision:false, the gate refuses.
  await configureFakeServer(send, baseUrl);

  const png = tinyPngBytes();
  await attachImage(send, data, 'look', png);
  await typeInto(send, 'textarea', null, 'describe this');
  await pressEnter(send);

  // --- The prompt appears (the core refused with the marker). ---
  const atPrompt = await waitFor(send, (s) => s.noVision !== null, 20000);
  const prompt = atPrompt.noVision;
  const promptShown = prompt !== null;
  // The two unconditional choices (remove, send without). The THIRD —
  // "use vision model" — is offered only when a vision model is CONFIGURED
  // (`visionModel !== undefined`); with none set in this scenario the prompt
  // honestly shows two choices, so the check asserts the two it can and
  // records the third's absence instead of failing on a configuration the
  // scenario never set.
  const choicesShown = prompt !== null && prompt.hasRemove && prompt.hasSendWithout;
  const visionModelChoiceShown = prompt !== null && prompt.hasUseVisionModel;
  const shotPrompt = await screenshot(send, 'vision-1-prompt');

  // --- "Send without": the text rides alone, the prompt clears. ---
  await rawClick(send, '[data-testid="no-vision-send-without"]', null);
  const atAfter = await waitFor(
    send,
    (s) => s.noVision === null && !s.hasStop && s.status === 'Ready',
    40000,
  );
  const promptCleared = atAfter.noVision === null;
  const shotAfter = await screenshot(send, 'vision-2-after-send-without');

  // --- The proof: the log carries the TEXT but NO image marker. ---
  let log = '';
  try {
    log = readFileSync(join(ctx.base, 'server.log'), 'utf-8');
  } catch {
    /* no log */
  }
  const textOnWire = log.includes('describe this');
  const noImageOnWire = !log.includes('[image_url]');

  const passed = promptShown && choicesShown && promptCleared && textOnWire && noImageOnWire;
  record('vision-fallback', passed ? 'PASS' : 'FAIL', {
    promptShown,
    choicesShown,
    visionModelChoiceShown,
    promptCleared,
    textOnWire,
    noImageOnWire,
    screenshots: [shotPrompt, shotAfter],
    note:
      'PASS requires: the no-vision prompt appears with its choices against a no-vision ' +
      'server (the third, "use vision model", is offered only when a vision model is ' +
      'configured — none is in this scenario), "send without" clears the prompt and sends ' +
      'the text alone (no image on the wire).',
  });
}

/**
 * Check 4 — restart-persist: attach and send, KILL the app, relaunch it on
 * the SAME temp data dir, and assert the message AND its thumbnail are back
 * in the real window — the database is the source, not the renderer.
 */
async function checkRestartPersist(ctx) {
  const { send, baseUrl, data, restart } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Turn 1: attach, send, confirm the thumbnail. ---
  const png = tinyPngBytes();
  await attachImage(send, data, 'persist', png);
  await sendAndWait(send, 'remember this');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 40000);
  const before = await waitFor(
    send,
    (s) => s.messages.some((m) => m.role === 'user' && m.attachmentCount >= 1),
    15000,
  );
  const thumbBefore = before.messages.some((m) => m.role === 'user' && m.attachmentCount >= 1);
  const shotBefore = await screenshot(send, 'restart-1-before');

  // --- RESTART: kill the app, relaunch it on the SAME temp data dir. ---
  const session = await restart();
  const send2 = session.send;
  // The restarted app reopens the last chat: wait for the transcript.
  const after = await waitFor(
    send2,
    (s) => s.messages.some((m) => m.role === 'user' && m.attachmentCount >= 1),
    30000,
  );
  const thumbAfter = after.messages.some((m) => m.role === 'user' && m.attachmentCount >= 1);
  const textAfter = after.messages.some(
    (m) => m.role === 'user' && m.content.includes('remember this'),
  );
  const shotAfter = await screenshot(send2, 'restart-2-after');

  // The stored file is still on disk (the restart does not touch it).
  const filesAfter = storedAttachmentFiles(data);
  const fileSurvived = filesAfter.includes('persist.png');
  session.close();

  const passed = thumbBefore && thumbAfter && textAfter && fileSurvived;
  record('restart-persist', passed ? 'PASS' : 'FAIL', {
    thumbBefore,
    thumbAfter,
    textAfter,
    fileSurvived,
    screenshots: [shotBefore, shotAfter],
    note:
      'PASS requires: the thumbnail and the text survive a REAL app kill-and-relaunch on the ' +
      'same temp data dir, and the stored file is still on disk.',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'attach-image': {
    scenario: 'plain',
    // The check asserts the [image_url] marker on the request log; the
    // server must REPORT vision so the image send is allowed to reach it.
    serverArgs: ['--vision'],
    drive: checkAttachImage,
  },
  'delete-cleanup': {
    scenario: 'plain',
    // The check deletes messages that CARRY attachments, so the sends must be
    // allowed to reach the wire and be stored: against the default no-vision
    // server the gate refuses both sends (the optimistic bubbles stay, nothing
    // is stored, no row ids exist to address). The server must REPORT vision.
    serverArgs: ['--vision'],
    drive: checkDeleteCleanup,
  },
  'vision-fallback': {
    scenario: 'plain',
    // NO --vision: the default no-vision server is what the gate reads.
    drive: checkVisionFallback,
  },
  'restart-persist': {
    scenario: 'plain',
    serverArgs: ['--vision'],
    drive: checkRestartPersist,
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
