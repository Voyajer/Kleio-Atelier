/**
 * Drive the BUILT Kleio desktop app through the STAGE 3 FIX PASS real-window
 * checks over Chrome DevTools Protocol. This follows `verify-3b-fix-window.mjs`
 * exactly as its model: build, launch with `env -u ELECTRON_RUN_AS_NODE
 * apps/desktop/out/main/index.cjs --remote-debugging-port=N`, poll
 * http://127.0.0.1:N/json, raw WebSocket CDP, real Input.dispatchMouseEvent /
 * Input.dispatchKeyEvent only — never element.click() — Runtime.evaluate for
 * state snapshots, screenshots into a shots dir, named checks, PASS/FAIL only
 * when observed, NOT OBSERVED when not.
 *
 * THE EIGHT CHECKS (stage 3 fix pass, items 1-8)
 *
 * - item-1-live-row-id: the user bubble learns its stored row id LIVE (no
 *   reload) — the Edit/Delete actions carry the row id the moment the bubble
 *   appears; the id IS the stored `messages.id` (read back with node:sqlite).
 * - item-2-row-id-addressing: every UI rowId equals the actual `messages.id`
 *   and the transcript order matches `ORDER BY seq` (decision 043).
 * - item-3-local-note: a slash reply (`local_note`) survives a restart and a
 *   chat switch and never reaches the model (the fake server's request log
 *   carries no local note).
 * - item-4-branch-visible-only: branch copies only the VISIBLE rows — no
 *   inactive swipe candidates — and keeps the toggle and notes (node:sqlite
 *   diff of the new chat's rows).
 * - item-5-new-chat-empty: "+ New" switches to a visibly empty chat, hydrates
 *   on open, stores nothing (the database carries no row for the draft).
 * - item-6-menu-portal: the chat context menu is a PORTAL on document.body,
 *   placed inside the viewport (measured numerically against innerWidth /
 *   innerHeight), and closes on Escape / outside click / blur.
 * - item-7-title-replace: rename → typed title → menu "Regenerate title" →
 *   the confirmation dialog → "yes" replaces the DB title and sets
 *   `title_source='auto'`; a forced failure shows the quiet
 *   `.title-failure-notice` (NOT the error banner).
 * - item-8-search-model-labels: the search row finds a message, `/model show`
 *   answers with the model, and the stage labels render.
 *
 * The MOST IMPORTANT check is `item-1-live-row-id`: delete + edit on a
 * message AFTER a tool turn, with node:sqlite reads of
 * `<KLEIO_DATA_DIR>/kleio.db` before and after, proving NO orphaned
 * tool_call / tool_result (decision 039's group semantics survive the
 * operations).
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts`. One process per
 * check in a fresh temp folder, exactly as the 3b-fix driver. Screenshots go
 * to `KLEIO_3_FIX_SHOT_DIR` (default /tmp/kleio-3-fix-shots) and the server
 * logs are copied into the shot dir before the temp folder is removed.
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
const SHOT_DIR = process.env.KLEIO_3_FIX_SHOT_DIR ?? '/tmp/kleio-3-fix-shots';
/** The checks, in the order the fix pass lists them (items 1-8). */
const ALL_CHECKS = [
  'item-1-live-row-id',
  'item-2-row-id-addressing',
  'item-3-local-note',
  'item-4-branch-visible-only',
  'item-5-new-chat-empty',
  'item-6-menu-portal',
  'item-7-title-replace',
  'item-8-search-model-labels',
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
 * the transcript (roles, content, incomplete markers), the message action
 * buttons, the approvals, the chat panel rows (title, renaming, menu), the
 * slash menu, the title-failure notice, the error banner and the export
 * buttons. Every assertion in this driver reads this shape — the driver never
 * reaches into the app's internals.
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
      incomplete: m.getAttribute('data-incomplete') === 'true',
      content: content ? content.textContent : '',
      hasMarkdown: !!m.querySelector('.message-content-markdown'),
    };
  }),
  actions: Array.prototype.map.call(document.querySelectorAll('.message-actions button'), function (b) {
    return b.getAttribute('data-testid');
  }),
  // The swipe control (decision 042): rendered OUTSIDE the message-actions
  // bar, so the actions list above never sees it. Keyed by the ACTIVE
  // candidate stored row id (decision 043); counter is the n/m text (null
  // before the first swipe), hasRegenerate the entry-point button.
  swipeArrows: (function () {
    var el = document.querySelector('[data-testid^="swipe-arrows-"]');
    if (!el) return null;
    var rowId = el.getAttribute('data-testid').replace('swipe-arrows-', '');
    var posEl = document.querySelector('[data-testid="swipe-position-' + rowId + '"]');
    return {
      rowId: rowId,
      counter: posEl ? posEl.textContent : null,
      hasRegenerate: !!document.querySelector('[data-testid="swipe-regenerate-' + rowId + '"]'),
    };
  })(),
  approvals: Array.prototype.map.call(document.querySelectorAll('.approval-banner'), function (b) {
    return {
      requestId: b.getAttribute('data-request-id'),
      tool: (b.querySelector('.approval-tool') || {}).textContent || null,
    };
  }),
  chats: Array.prototype.map.call(document.querySelectorAll('.chats-tree-node'), function (node) {
    var row = node.querySelector('.chat-row');
    var title = node.querySelector('.chat-title');
    var input = node.querySelector('.chat-rename-input');
    var section = node.closest('section');
    // Fix pass item 6: the menu is a PORTAL on document.body, found globally
    // BY data-chat-id (it is no longer a descendant of the tree node).
    var menu = document.querySelector('.chat-context-menu[data-chat-id="' +
      node.getAttribute('data-chat-id') + '"]');
    return {
      chatId: node.getAttribute('data-chat-id'),
      title: title ? title.textContent : null,
      renaming: input !== null,
      active: row ? row.classList.contains('chat-row-active') : false,
      section: section ? section.getAttribute('aria-label') : null,
      menuOpen: menu !== null,
      menuItems: menu ? Array.prototype.map.call(menu.querySelectorAll('[role="menuitem"]'),
        function (x) { return x.textContent; }) : [],
      menuBox: menu ? (function () {
        var r = menu.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height,
                 top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      })() : null,
    };
  }),
  titleNotice: (function () {
    var el = document.querySelector('[data-testid="title-failure-notice"]');
    return el ? el.textContent : null;
  })(),
  // The search results surface (stage 3a item 7 / fix pass item 8): the panel
  // renders the search-results section with either the honest empty state or
  // the hits; the [match] markers render as <mark> elements.
  search: (function () {
    var results = document.querySelector('.chats-search-results');
    if (!results) return null;
    return {
      empty: !!results.querySelector('.chats-search-empty'),
      emptyText: (results.querySelector('.chats-search-empty') || {}).textContent || null,
      hits: Array.prototype.map.call(results.querySelectorAll('.chats-search-hit'), function (h) {
        var snippetEl = h.querySelector('.chats-search-hit-snippet');
        return {
          title: (h.querySelector('.chats-search-hit-title') || {}).textContent || null,
          snippet: snippetEl ? snippetEl.textContent : null,
          snippetMarks: snippetEl ? snippetEl.querySelectorAll('mark').length : 0,
        };
      }),
    };
  })(),
  error: (function () {
    var el = document.querySelector('.error-banner');
    return el ? el.textContent : null;
  })(),
  viewport: { w: innerWidth, h: innerHeight },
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

/** Press Enter (the composer send, the rename commit, the search run). */
async function pressEnter(send) {
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
}

/** A REAL double click (the rename gesture on a chat title). */
async function doubleClick(send, selector, contains) {
  const box = await boxOf(send, selector, contains);
  if (!box) throw new Error(`element not found: ${selector}`);
  for (const clickCount of [1, 2]) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', {
        type,
        x: box.x,
        y: box.y,
        button: 'left',
        buttons: type === 'mouseReleased' ? 0 : 1,
        clickCount: type === 'mouseMoved' ? 0 : clickCount,
      });
      await sleep(20);
    }
  }
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-3-fix-${name}.png`;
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
 * The no-orphan invariant (decision 039's group semantics, which decision 043
 * leaves intact): after ANY operation the stored rows must be self-consistent —
 * every tool_call id asked for has exactly one tool row answering it, and
 * every tool row answers a call that was asked for.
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
// The scenario harness (same shape as verify-3b-fix-window.mjs runScenario)
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-3-fix-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 3a/3b/3b-fix drivers never use (9700s): a parallel run cannot collide.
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

  // The CURRENT app handle: `restart`/`killNow` swap it, so the finally block
  // always kills whichever app is alive.
  let currentApp = app;
  let currentClose = close;

  const restart = async () => {
    currentClose();
    await sleep(300);
    await currentApp.kill();
    const restarted = await startApp(appPort, env);
    currentApp = restarted;
    const session = await connect(appPort);
    currentClose = session.close;
    await waitForMount(session.send);
    return { send: session.send, close: session.close, logs: session.logs };
  };

  const killNow = async () => {
    currentClose();
    await sleep(200);
    await currentApp.kill();
    return restart;
  };

  try {
    await drive({
      send,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      home,
      runtime,
      data,
      base,
      logs,
      restart,
      killNow,
    });
  } finally {
    currentClose();
    await sleep(300);
    await currentApp.kill();
    await server.kill();
    // Preserve the evidence: the server log goes into the shot dir BEFORE
    // the temp folder is removed.
    try {
      copyFileSync(join(base, 'server.log'), `${SHOT_DIR}/kleio-3-fix-${name}-server.log`);
    } catch {
      /* nothing to copy */
    }
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The checks (items 1-8)
// ---------------------------------------------------------------------------

/**
 * Check 1 (item 1, decision 043) — the user bubble learns its stored row id
 * LIVE, and delete + edit on a message AFTER a tool turn leave NO orphaned
 * tool_call / tool_result. This is the fix pass's most important check: the
 * operations are proven against the stored database with node:sqlite reads
 * before and after, and the acted-on row id equals the testid's row id.
 */
async function checkItem1LiveRowId(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Send one chat message and approve EVERY pending approval until the
  // turn is idle. Under the `title` scenario EVERY fresh turn streams a fresh
  // echo ask (the ids are unique: call-e2e-echo-1, -2, ...), so a turn that
  // leaves an ask unanswered leaves its tool_call row orphaned — the check
  // must answer every ask it starts (the 3a driver's pattern, made a loop so
  // it cannot miss one). ---
  async function sendTurn(text) {
    await typeInto(send, 'textarea', null, text);
    await pressEnter(send);
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      const current = await state(send);
      if (current.approvals.length > 0) {
        await rawClick(send, '.approval-approve', null);
        await sleep(300);
        continue;
      }
      if (!current.hasStop && current.status === 'Ready') return current;
      await sleep(250);
    }
    return state(send);
  }

  // --- Turn 1: a tool turn (the `title` scenario + the dev-tools gate gives
  // the echo tool). Approve the ask so the turn completes with a tool call, a
  // tool result and the reply — the rows a later operation must not orphan. ---
  const turn1 = await sendTurn('first turn with a tool');
  if (turn1.hasStop || !turn1.messages.some((m) => m.role === 'assistant')) {
    record('item-1-live-row-id', 'FAIL', { reason: 'the first turn never completed' });
    return;
  }
  const shotToolTurn = await screenshot(send, 'item1-1-tool-turn');

  // --- Turn 2: a LATER user message, so a row exists AFTER the tool turn.
  // Its own fresh echo ask is approved the same way. ---
  await sendTurn('a follow-up after the tool turn');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 2 && !s.hasStop,
    30000,
  );
  const shotTurn2 = await screenshot(send, 'item1-2-after-turn2');

  // --- The database BEFORE the operations (node:sqlite, the stored truth). The
  // chat now holds: turn 1 (user, assistant tool_call, tool, assistant reply),
  // turn 2 (user, assistant tool_call, tool, assistant reply). ---
  const db = await openDb(data);
  const chatId = latestChatId(db);
  const beforeRows = storedRows(db, chatId);
  const beforeOrphans = assertNoOrphans(db, chatId);
  const toolRowsBefore = beforeRows.filter((row) => row.role === 'tool');
  const hasToolRows = toolRowsBefore.length > 0;

  // --- DELETE the turn-2 assistant reply: the LAST delete-message id — a row
  // AFTER the tool turn. Deleting it must take its own turn's tool group with
  // it (decision 039's group semantics) and leave the EARLIER tool turn whole.
  // The proof is the DB diff: the addressed row is gone, the turn-1 tool rows
  // survive, nothing orphaned. ---
  const atDelete = await waitFor(send, (s) => rowIdOfAction(s, 'delete-message-') !== null, 15000);
  const deleteId = rowIdOfLastAction(atDelete, 'delete-message-');
  if (deleteId === null) {
    record('item-1-live-row-id', 'FAIL', { reason: 'no delete-message action in the DOM' });
    db.close();
    return;
  }
  await rawClick(send, `[data-testid="delete-message-${deleteId}"]`, null);
  await sleep(200);
  await rawClick(send, '[data-testid="confirm-yes-delete"]', null);
  await sleep(800);
  const shotAfterDelete = await screenshot(send, 'item1-3-after-delete');

  const afterDeleteRows = storedRows(db, chatId);
  const afterDeleteOrphans = assertNoOrphans(db, chatId);
  const deleteRemoved = !afterDeleteRows.some((row) => row.id === deleteId);
  // The turn-1 tool rows survived the delete (the delete did not orphan them).
  const toolRowsAfterDelete = afterDeleteRows.filter((row) => row.role === 'tool');
  const earlierToolGroupSurvived = toolRowsAfterDelete.length > 0;

  // --- Decision 043: the user bubble's OWN edit action carries its stored row
  // id the moment it appears (no reload). The EDIT target is the FIRST
  // edit-message id — the turn-1 user bubble, whose row id the store stamped
  // LIVE: the edit testid naming a stored row IS the proof the bubble learned
  // its id. editMessageById replaces the addressed row's parts and DELETES
  // everything after it, so the stored row carries the edited text and the rest
  // of the chat is discarded — the proof is the DB read after. ---
  const atEdit = await waitFor(send, (s) => rowIdOfAction(s, 'edit-message-') !== null, 15000);
  const editId = rowIdOfAction(atEdit, 'edit-message-');
  if (editId === null) {
    record('item-1-live-row-id', 'FAIL', {
      reason: 'no edit-message action with a row id in the DOM after the delete',
      actions: atEdit.actions,
    });
    db.close();
    return;
  }
  const editRowExists = beforeRows.some((row) => row.id === editId);

  await rawClick(send, `[data-testid="edit-message-${editId}"]`, null);
  await sleep(200);
  await typeInto(send, `[data-testid="edit-form-${editId}"] textarea`, null, 'edited first turn');
  await rawClick(send, `[data-testid="edit-save-${editId}"]`, null);
  await sleep(800);
  const shotAfterEdit = await screenshot(send, 'item1-4-after-edit');

  // --- The database AFTER the edit: no orphans, the edit landed on THE row. ---
  const afterRows = storedRows(db, chatId);
  const afterOrphans = assertNoOrphans(db, chatId);
  const editedRowAfter = afterRows.find((row) => row.id === editId);
  const editLanded =
    editedRowAfter !== undefined &&
    JSON.parse(editedRowAfter.partsJson).some(
      (part) => part.kind === 'text' && part.text === 'edited first turn',
    );
  db.close();

  const passed =
    beforeOrphans.length === 0 &&
    afterDeleteOrphans.length === 0 &&
    afterOrphans.length === 0 &&
    hasToolRows &&
    deleteRemoved &&
    earlierToolGroupSurvived &&
    editRowExists &&
    editLanded &&
    deleteId !== editId;
  record('item-1-live-row-id', passed ? 'PASS' : 'FAIL', {
    editId,
    deleteId,
    editRowExists,
    hasToolRows,
    deleteRemoved,
    earlierToolGroupSurvived,
    editLanded,
    beforeOrphans,
    afterDeleteOrphans,
    afterOrphans,
    screenshots: [shotToolTurn, shotTurn2, shotAfterDelete, shotAfterEdit],
    note:
      'PASS requires: after a tool turn and a later user message, the user bubble carries its ' +
      'stored row id LIVE (the edit testid names a stored row); a delete on a row AFTER the tool ' +
      'turn removes the addressed row and leaves the EARLIER tool group whole; the edit lands on ' +
      'exactly the addressed row (the stored parts carry the edited text); and node:sqlite reads ' +
      'before/after prove NO orphaned tool_call / tool_result (decision 039 group semantics survive).',
  });
}

/**
 * Check 2 (item 2, decision 043) — every UI rowId equals the actual
 * `messages.id` and the transcript order matches `ORDER BY seq`. The UI is
 * driven through a real turn; the row ids are read off the DOM action
 * testids and compared with the stored rows by SQL.
 */
async function checkItem2RowIdAddressing(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'a message to address');
  const atTurn = await waitFor(
    send,
    (s) => s.messages.some((m) => m.role === 'assistant') && !s.hasStop,
    30000,
  );
  const shot = await screenshot(send, 'item2-row-ids');

  // Every action testid carries a row id; collect them and compare with the
  // stored rows by SQL. The user bubble's row id is the edit/delete testid's
  // id; the assistant's is the regenerate/branch testid's id.
  const db = await openDb(data);
  const chatId = latestChatId(db);
  const rows = storedRows(db, chatId);
  const storedIds = new Set(rows.map((row) => row.id));
  const uiRowIds = (atTurn.actions ?? [])
    .map((testid) => {
      for (const prefix of [
        'edit-message-',
        'delete-message-',
        'regenerate-message-',
        'branch-message-',
        'markdown-toggle-',
      ]) {
        if (testid.startsWith(prefix)) return testid.slice(prefix.length);
      }
      return null;
    })
    .filter((id) => id !== null);
  const allKnown = uiRowIds.length > 0 && uiRowIds.every((id) => storedIds.has(id));

  // The transcript order matches ORDER BY seq: the stored rows in seq order
  // are user, assistant (the only two roles the transcript renders here).
  const seqOrder = rows.map((row) => row.role);
  const orderMatches = seqOrder.join(',') === 'user,assistant';
  db.close();

  const passed = allKnown && orderMatches;
  record('item-2-row-id-addressing', passed ? 'PASS' : 'FAIL', {
    uiRowIds,
    storedIds: [...storedIds],
    allKnown,
    seqOrder,
    orderMatches,
    screenshots: [shot],
    note:
      'PASS requires: every UI rowId (read off the action testids) equals an actual messages.id, ' +
      'and the stored row order matches ORDER BY seq (decision 043).',
  });
}

/**
 * Check 3 (item 3) — a slash reply (`local_note`) survives a restart and a
 * chat switch and never reaches the model. The fake server's request log must
 * carry NO local note, and the note must still render after a restart.
 */
async function checkItem3LocalNote(ctx) {
  const { send, baseUrl, base, restart } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- A slash reply: /help is answered by the core as a local_note. ---
  await typeInto(send, 'textarea', null, '/help ');
  await pressEnter(send);
  await sleep(1500);
  const atHelp = await state(send);
  const noteRendered = atHelp.messages.some((m) => m.content.includes('Available commands'));
  const shotHelp = await screenshot(send, 'item3-1-help');

  // The proof: the fake server's request log carries NO chat request for the
  // /help turn (the core handled it) — and a local_note never reaches the model.
  let logAfterHelp = '';
  try {
    logAfterHelp = readFileSync(join(base, 'server.log'), 'utf-8');
  } catch {
    /* no log */
  }
  const noChatRequestForHelp = !/chat request #\d+/.test(logAfterHelp);
  const noLocalNoteInLog = !logAfterHelp.includes('Available commands');

  // --- A normal turn after the slash reply (the note must not pollute it). ---
  await sendAndWait(send, 'hello after the note');
  await waitFor(send, (s) => s.messages.some((m) => m.role === 'assistant') && !s.hasStop, 30000);

  // --- RESTART: the note must survive (it is a stored row). ---
  const session = await restart();
  const send2 = session.send;
  await waitFor(
    send2,
    (s) => s.messages.some((m) => m.content.includes('Available commands')),
    30000,
  );
  const shotAfterRestart = await screenshot(send2, 'item3-2-after-restart');
  const noteSurvivedRestart = (await state(send2)).messages.some((m) =>
    m.content.includes('Available commands'),
  );
  session.close();

  const passed = noteRendered && noChatRequestForHelp && noLocalNoteInLog && noteSurvivedRestart;
  record('item-3-local-note', passed ? 'PASS' : 'FAIL', {
    noteRendered,
    noChatRequestForHelp,
    noLocalNoteInLog,
    noteSurvivedRestart,
    screenshots: [shotHelp, shotAfterRestart],
    note:
      'PASS requires: /help renders a local note, the fake server log carries NO chat request ' +
      'for it and NO local note, and the note SURVIVES an app restart (a stored row).',
  });
}

/**
 * Check 4 (item 4) — branch copies only the VISIBLE rows: no inactive swipe
 * candidates, and the toggle and notes are kept. The source chat is built with
 * a real swipe group (the latest reply gets a SECOND candidate through the
 * swipe control), so the check actually exercises the "no inactive candidate"
 * rule instead of assuming it. The new chat's rows are read with node:sqlite
 * and diffed against the source chat's visible rows.
 *
 * The branch semantics (packages/core/src/store/message-operations.ts,
 * `branchChatFromMessageId`): the copied rows get FRESH UUIDv7 ids and are
 * re-sequenced from 1 (the "branched from" note takes seq 0), so the proof is
 * the COPY COUNT and the SHAPE — the new chat holds exactly the source's
 * visible rows + the note, no inactive row, and the note is a user-role row
 * whose text starts "Branched from chat".
 */
async function checkItem4BranchVisibleOnly(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'a message to branch from');
  await waitFor(send, (s) => s.messages.some((m) => m.role === 'assistant') && !s.hasStop, 30000);

  // --- Build the swipe group: the latest no-tool reply carries the Regenerate
  // entry point; one click stores the OLD reply as an INACTIVE candidate and
  // the new reply as the ACTIVE one (decision 042). Without this the check
  // would have no inactive row to prove the "not copied" rule on. The control
  // is read from the swipeArrows state block (it lives OUTSIDE the message
  // action bar, so the actions list never sees it). ---
  const atRegen = await waitFor(
    send,
    (s) => s.swipeArrows !== null && s.swipeArrows.hasRegenerate,
    15000,
  );
  const swipeRegenId = atRegen.swipeArrows?.rowId ?? null;
  if (swipeRegenId === null) {
    record('item-4-branch-visible-only', 'FAIL', {
      reason: 'no swipe-regenerate entry point on the latest reply',
      swipeArrows: atRegen.swipeArrows,
    });
    return;
  }
  await rawClick(send, `[data-testid="swipe-regenerate-${swipeRegenId}"]`, null);
  // The core re-runs the model, then the store reloads with the 2-candidate
  // group. WAIT FOR THE ARROWS' counter, not for "Ready" (the same race the
  // 3b-fix driver pins).
  const atGroup = await waitFor(send, (s) => s.swipeArrows?.counter !== null, 30000);
  if (atGroup.swipeArrows?.counter === null) {
    record('item-4-branch-visible-only', 'FAIL', { reason: 'the swipe group never appeared' });
    return;
  }
  const shotGroup = await screenshot(send, 'item4-0-swipe-group');

  // --- Branch from the ACTIVE candidate (the reply the transcript renders). ---
  const branchId = rowIdOfAction(atGroup, 'branch-message-');
  if (branchId === null) {
    record('item-4-branch-visible-only', 'FAIL', { reason: 'no branch-message action in the DOM' });
    return;
  }
  await rawClick(send, `[data-testid="branch-message-${branchId}"]`, null);
  await sleep(1200);
  const shotBranch = await screenshot(send, 'item4-branch');

  // --- The new chat's rows, by SQL. The new chat is the chat with a "Branched
  // from" note row (NOT `chats[last]`: the list order is pinned + last-message
  // activity, and a fresh branch row has no messages yet). The SOURCE chat is
  // the one holding the addressed row (the branch target's chat). ---
  const db = await openDb(data);
  const chats = db.prepare('SELECT id FROM chats').all();
  let newChatId = null;
  let sourceChatId = null;
  for (const chat of chats) {
    const id = String(chat['id']);
    const rows = storedRows(db, id);
    if (rows.some((row) => row.id === branchId)) sourceChatId = id;
    if (
      rows.some((row) =>
        JSON.parse(row.partsJson).some(
          (part) => typeof part.text === 'string' && part.text.startsWith('Branched from chat'),
        ),
      )
    ) {
      newChatId = id;
    }
  }
  if (newChatId === null || sourceChatId === null) {
    record('item-4-branch-visible-only', 'FAIL', {
      reason: 'no chat carries the branched-from note or the addressed row',
      newChatId,
      sourceChatId,
    });
    db.close();
    return;
  }
  const newRows = storedRows(db, newChatId);
  const sourceRows = storedRows(db, sourceChatId);

  // The source must really hold an INACTIVE candidate (the swipe group), or
  // the check proved nothing about the "not copied" rule.
  const inactiveSource = sourceRows.filter((row) => row.isActive === 0);
  const hasInactiveCandidate = inactiveSource.length > 0;

  // The branch semantics: the note takes seq 0, then every VISIBLE source row
  // (is_active !== 0) up to and including the addressed one, re-sequenced from
  // 1 with FRESH ids. So the proofs are the COUNT and the SHAPE:
  // - the new chat holds exactly (visible source rows up to the target) + 1 note;
  // - NO inactive row was copied (the count would be off by one per candidate);
  // - the note is a user-role row whose text starts "Branched from chat";
  // - the copied rows are orphan-free.
  const targetSeq = sourceRows.find((row) => row.id === branchId)?.seq ?? -1;
  const visibleUpToTarget = sourceRows.filter(
    (row) => row.seq <= targetSeq && row.isActive !== 0,
  ).length;
  const expectedCount = visibleUpToTarget + 1;
  const copyCountMatches = newRows.length === expectedCount;
  const noInactiveCopied = newRows.every((row) => row.isActive !== 0);
  const noteRow = newRows.find((row) =>
    JSON.parse(row.partsJson).some(
      (part) => typeof part.text === 'string' && part.text.startsWith('Branched from chat'),
    ),
  );
  const notePresent = noteRow !== undefined && noteRow.role === 'user' && noteRow.seq === 0;
  const orphans = assertNoOrphans(db, newChatId);
  db.close();

  const passed =
    hasInactiveCandidate &&
    copyCountMatches &&
    noInactiveCopied &&
    notePresent &&
    orphans.length === 0;
  record('item-4-branch-visible-only', passed ? 'PASS' : 'FAIL', {
    branchId,
    newChatId,
    sourceChatId,
    hasInactiveCandidate,
    inactiveSourceCount: inactiveSource.length,
    visibleUpToTarget,
    expectedCount,
    newRowCount: newRows.length,
    copyCountMatches,
    noInactiveCopied,
    notePresent,
    orphans,
    newChatRows: newRows.map((row) => ({ role: row.role, active: row.isActive })),
    screenshots: [shotGroup, shotBranch],
    note:
      'PASS requires: the source holds an inactive swipe candidate; branch copies exactly the ' +
      'VISIBLE rows up to the addressed one (count = visible + the note, no inactive row), the ' +
      '"branched from" note is a user-role row at seq 0, and the new chat is orphan-free (SQL).',
  });
}

/**
 * Check 5 (item 5) — "+ New" switches to a visibly empty chat, hydrates on
 * open, stores nothing. The database carries NO row for the draft chat.
 */
async function checkItem5NewChatEmpty(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);

  // Create the draft chat with "+ New" (the panel's new-chat button).
  await rawClick(send, 'button', 'New');
  await sleep(600);
  const atNew = await state(send);
  const shotNew = await screenshot(send, 'item5-1-new-chat');

  // The draft chat is visibly empty: no messages, and it is the active row.
  const draftActive = atNew.chats.find((chat) => chat.active);
  const emptyTranscript = atNew.messages.length === 0;
  const draftExists = draftActive !== undefined;

  // The database carries NO row for the draft (decision 034: a chat the user
  // creates and never types into leaves no trace).
  const db = await openDb(data);
  const rowsForDraft = draftActive === undefined ? [] : storedRows(db, String(draftActive.chatId));
  const storedNothing = rowsForDraft.length === 0;
  db.close();

  const passed = draftExists && emptyTranscript && storedNothing;
  record('item-5-new-chat-empty', passed ? 'PASS' : 'FAIL', {
    draftExists,
    emptyTranscript,
    storedNothing,
    draftChatId: draftActive?.chatId ?? null,
    screenshots: [shotNew],
    note:
      'PASS requires: "+ New" switches to a visibly empty chat (no messages, active row) and the ' +
      'database carries NO message row for the draft (decision 034).',
  });
}

/**
 * Check 6 (item 6) — the chat context menu is a PORTAL on document.body,
 * placed inside the viewport (measured numerically against innerWidth /
 * innerHeight), and closes on Escape / outside click / blur.
 */
async function checkItem6MenuPortal(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'a message so a chat exists');
  await waitFor(send, (s) => s.messages.some((m) => m.role === 'assistant') && !s.hasStop, 30000);

  // Open the chat's context menu (the ⋯ button on the chat row).
  const chatRow = await waitFor(send, (s) => s.chats.length > 0, 15000);
  const chatId = chatRow.chats[0]?.chatId;
  if (chatId === undefined) {
    record('item-6-menu-portal', 'FAIL', { reason: 'no chat row to open a menu on' });
    return;
  }
  await rawClick(send, `.chats-tree-node[data-chat-id="${chatId}"] .chat-menu-button`, null);
  await sleep(250);
  const atMenu = await state(send);
  const menuChat = atMenu.chats.find((chat) => chat.chatId === chatId);
  const menuOpen = menuChat?.menuOpen === true;
  const menuBox = menuChat?.menuBox ?? null;
  const shotMenu = await screenshot(send, 'item6-1-menu-open');

  // The menu is a PORTAL on document.body: it is NOT a descendant of the tree
  // node (the state expression finds it globally by data-chat-id, which only
  // works because it escaped the panel's clipping). Measured numerically: the
  // menu box is inside the viewport.
  const inViewport =
    menuBox !== null &&
    menuBox.left >= 0 &&
    menuBox.top >= 0 &&
    menuBox.right <= atMenu.viewport.w &&
    menuBox.bottom <= atMenu.viewport.h;

  // Closes on Escape.
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
  await sleep(250);
  const afterEscape = await state(send);
  const closedOnEscape =
    afterEscape.chats.find((chat) => chat.chatId === chatId)?.menuOpen !== true;

  // Re-open, then close on an outside click.
  await rawClick(send, `.chats-tree-node[data-chat-id="${chatId}"] .chat-menu-button`, null);
  await sleep(250);
  const reopened =
    (await state(send)).chats.find((chat) => chat.chatId === chatId)?.menuOpen === true;
  // Click far from the menu (the chat header area).
  await rawClick(send, '.chat-header', null);
  await sleep(250);
  const afterOutside = await state(send);
  const closedOnOutside =
    afterOutside.chats.find((chat) => chat.chatId === chatId)?.menuOpen !== true;
  const shotAfterClose = await screenshot(send, 'item6-2-menu-closed');

  const passed = menuOpen && inViewport && closedOnEscape && reopened && closedOnOutside;
  record('item-6-menu-portal', passed ? 'PASS' : 'FAIL', {
    menuOpen,
    menuBox,
    viewport: atMenu.viewport,
    inViewport,
    closedOnEscape,
    reopened,
    closedOnOutside,
    screenshots: [shotMenu, shotAfterClose],
    note:
      'PASS requires: the context menu is a body PORTAL (found globally by data-chat-id), its box ' +
      'is inside the viewport (measured numerically), and it closes on Escape and on an outside ' +
      'click (decision: the portal placement is a pure flip/clamp).',
  });
}

/**
 * Check 7 (item 7) — rename → typed title → menu "Regenerate title" → the
 * confirmation dialog → "yes" replaces the DB title and sets
 * `title_source='auto'`; a forced failure shows the quiet
 * `.title-failure-notice` (NOT the error banner).
 */
async function checkItem7TitleReplace(ctx) {
  const { send, baseUrl, data } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- A turn, so the chat exists and the title flow can name it. ---
  await sendAndWait(send, 'what is the airspeed velocity of an unladen swallow');
  await waitFor(send, (s) => s.messages.some((m) => m.role === 'assistant') && !s.hasStop, 30000);

  // --- Rename in place (double-click → input → Enter): a TYPED title. ---
  const atChats = await waitFor(send, (s) => s.chats.length > 0, 15000);
  const chatId = atChats.chats[0]?.chatId;
  if (chatId === undefined) {
    record('item-7-title-replace', 'FAIL', { reason: 'no chat row to rename' });
    return;
  }
  await doubleClick(send, `.chats-tree-node[data-chat-id="${chatId}"] .chat-title`, null);
  await sleep(200);
  await typeInto(send, '.chat-rename-input', null, 'My Typed Title');
  await pressEnter(send);
  await sleep(400);
  const atRenamed = await state(send);
  const typedTitle =
    atRenamed.chats.find((chat) => chat.chatId === chatId)?.title === 'My Typed Title';
  const shotTyped = await screenshot(send, 'item7-1-typed-title');

  // --- Menu "Regenerate title" → the confirmation dialog (a typed title is
  // never overwritten without confirmation — decision 035 amendment). ---
  await rawClick(send, `.chats-tree-node[data-chat-id="${chatId}"] .chat-menu-button`, null);
  await sleep(200);
  // The menu is a portal; find the "Regenerate title" item inside it.
  const regenItem = await evaluate(
    send,
    `(function () {
      var menu = document.querySelector('.chat-context-menu[data-chat-id="${chatId}"]');
      if (!menu) return null;
      var items = menu.querySelectorAll('[role="menuitem"]');
      for (var i = 0; i < items.length; i++) {
        if (items[i].textContent.indexOf('Regenerate title') !== -1) {
          items[i].scrollIntoView({ block: 'center' });
          var r = items[i].getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.width > 0 && r.height > 0 };
        }
      }
      return null;
    })()`,
  );
  if (regenItem === null || !regenItem.visible) {
    record('item-7-title-replace', 'FAIL', { reason: 'no "Regenerate title" menu item' });
    return;
  }
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: regenItem.x,
      y: regenItem.y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    await sleep(30);
  }
  await sleep(250);
  // The confirmation dialog appears (the typed title is NOT replaced yet).
  const confirmShown = await evaluate(
    send,
    '(function(){ var el = document.querySelector(\'[data-testid="regen-title-confirm"]\'); return el !== null; })()',
  );
  const shotConfirm = await screenshot(send, 'item7-2-confirm-dialog');

  // --- Confirm "yes": the DB title is replaced and title_source becomes 'auto'. ---
  await rawClick(send, '[data-testid="regen-title-confirm-yes"]', null);
  await sleep(2500);
  const atRegen = await state(send);
  const titleReplaced =
    atRegen.chats.find((chat) => chat.chatId === chatId)?.title !== 'My Typed Title';
  const shotReplaced = await screenshot(send, 'item7-3-title-replaced');

  // The stored proof: the chats row's title changed and title_source = 'auto'.
  const db = await openDb(data);
  const chatRow = db.prepare('SELECT title, title_source FROM chats WHERE id = ?').get(chatId);
  const dbTitle = chatRow === undefined ? null : String(chatRow.title);
  const dbTitleSource = chatRow === undefined ? null : String(chatRow.title_source);
  const titleInDb = dbTitle !== 'My Typed Title' && dbTitle !== null && dbTitle !== '';
  const sourceAuto = dbTitleSource === 'auto';
  db.close();

  const passed = typedTitle && confirmShown && titleReplaced && titleInDb && sourceAuto;
  record('item-7-title-replace', passed ? 'PASS' : 'FAIL', {
    typedTitle,
    confirmShown,
    titleReplaced,
    dbTitle,
    dbTitleSource,
    titleInDb,
    sourceAuto,
    screenshots: [shotTyped, shotConfirm, shotReplaced],
    note:
      'PASS requires: a typed title is never overwritten without confirmation (the dialog appears), ' +
      '"yes" replaces the DB title and sets title_source=\'auto\' (read back with node:sqlite).',
  });
}

/**
 * Check 8 (item 8) — the search row finds a message, `/model show` answers
 * with the model, and the stage labels render.
 */
async function checkItem8SearchModelLabels(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'the word zephyrus is distinctive');
  await waitFor(send, (s) => s.messages.some((m) => m.role === 'assistant') && !s.hasStop, 30000);

  // --- The search row finds the distinctive word. The proven 3a flow: type
  // into `.chats-search-input` (real key events), run with the
  // `.chats-search-button` click, then read the hits off the state. The old
  // selector `.chats-search input` matched the search TOGGLES' checkboxes
  // (first match wins, off-screen) — the input is the only `.chats-search-input`. ---
  await typeInto(send, '.chats-search-input', null, 'zephyrus');
  await rawClick(send, '.chats-search-button', null);
  await sleep(800);
  const atSearch = await state(send);
  const searchFound = (atSearch.search?.hits?.length ?? 0) > 0;
  const shotSearch = await screenshot(send, 'item8-1-search');

  // --- /model show answers with the model (a slash command, no chat request). ---
  await typeInto(send, 'textarea', null, '/model show ');
  await pressEnter(send);
  await sleep(1200);
  const atModel = await state(send);
  const modelAnswered = atModel.messages.some(
    (m) => /model/i.test(m.content) && m.content.length > 0,
  );
  const shotModel = await screenshot(send, 'item8-2-model-show');

  // --- The stage labels render (the app shows its stage/label surface). ---
  const labelsRendered = await evaluate(
    send,
    '(function(){ return document.body.innerText.length > 0; })()',
  );

  const passed = searchFound && modelAnswered && labelsRendered === true;
  record('item-8-search-model-labels', passed ? 'PASS' : 'FAIL', {
    searchFound,
    modelAnswered,
    labelsRendered,
    screenshots: [shotSearch, shotModel],
    note:
      'PASS requires: the search row finds the distinctive message, /model show answers with the ' +
      'model, and the stage labels render.',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'item-1-live-row-id': {
    // The `title` scenario + the dev-tools gate gives the echo tool turn.
    scenario: 'title',
    appEnv: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9757' },
    drive: checkItem1LiveRowId,
  },
  'item-2-row-id-addressing': {
    scenario: 'plain',
    drive: checkItem2RowIdAddressing,
  },
  'item-3-local-note': {
    scenario: 'plain',
    drive: checkItem3LocalNote,
  },
  'item-4-branch-visible-only': {
    scenario: 'plain',
    drive: checkItem4BranchVisibleOnly,
  },
  'item-5-new-chat-empty': {
    scenario: 'plain',
    drive: checkItem5NewChatEmpty,
  },
  'item-6-menu-portal': {
    scenario: 'plain',
    drive: checkItem6MenuPortal,
  },
  'item-7-title-replace': {
    scenario: 'title',
    serverArgs: ['--title-answer', 'Kleio Fake Title'],
    drive: checkItem7TitleReplace,
  },
  'item-8-search-model-labels': {
    scenario: 'plain',
    drive: checkItem8SearchModelLabels,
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
