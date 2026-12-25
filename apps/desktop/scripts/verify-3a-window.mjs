/**
 * Drive the BUILT Kleio desktop app through the stage 3a real-window checks
 * over Chrome DevTools Protocol. This is the real-window half of STAGE-3.md
 * Part 3a's done-when, and it follows `verify-2d-window.mjs` exactly as its
 * model: build, launch with `env -u ELECTRON_RUN_AS_NODE pnpm exec electron
 * apps/desktop/out/main/index.cjs --remote-debugging-port=N`, poll
 * http://127.0.0.1:N/json, raw WebSocket CDP, real Input.dispatchMouseEvent /
 * Input.dispatchKeyEvent only — never element.click() — Runtime.evaluate for
 * state snapshots, screenshots into a shots dir, named checks, NOT OBSERVED
 * when unobservable.
 *
 * THE SIX CHECKS (STAGE-3.md Part 3a, item 10)
 *
 * - chat-management: create two chats, rename one in place (double-click →
 *   input → Enter), pin it, archive it, unarchive, trash it, restore it, and
 *   delete-forever the second. Every step asserts on the LIVE DOM (the panel
 *   sections, the context menu, the tree nodes) with a screenshot per step.
 * - search-finds-message: send a turn carrying a distinctive word, search it
 *   through the panel's search box, click the hit — the chat opens.
 * - kill-midstream-restart: start a turn whose reply streams SLOWLY, kill the
 *   app mid-stream (SIGKILL), relaunch with the SAME temp environment, and
 *   assert the partial reply is still there, marked incomplete, with the
 *   restart recovery notice, and the status is honest.
 * - restored-followup-history: after that restart, send a follow-up and read
 *   the fake server's request log: the model's request must carry the earlier
 *   turns, INCLUDING the tool-call ids and their results.
 * - title-flow: with the `title` fake-server scenario, the first turn's
 *   completed reply triggers the background title call; the auto title must
 *   appear in the panel without any user action.
 * - rules-import: write a legacy `rules.json` into the temp userData folder
 *   BEFORE the first launch; the core host must import it into the database,
 *   retire the file (rules.json.migrated), and the Settings rules list must
 *   show the imported rule.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (the stage 3a `title`
 * scenario answers a title-shaped request by shape). One process per scenario
 * in a fresh temp folder, exactly as the 2d driver. Screenshots go to
 * `KLEIO_3A_SHOT_DIR` (default /tmp/kleio-3a-shots) and the server logs and
 * the temp data folder's backup listing are copied into the shot dir before
 * the temp folder is removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import {
  createWriteStream,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
const SHOT_DIR = process.env.KLEIO_3A_SHOT_DIR ?? '/tmp/kleio-3a-shots';
/** The checks, in the order STAGE-3.md Part 3a item 10 lists them. */
const ALL_CHECKS = [
  'chat-management',
  'search-finds-message',
  'kill-midstream-restart',
  'restored-followup-history',
  'title-flow',
  'rules-import',
];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-2d-window.mjs)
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
    } else if (message.method === 'Log.entryAdded' && message.params?.entry) {
      logs.push(`[log.${message.params.entry.level}] ${message.params.entry.text}`);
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
async function evaluate(send, expression, options = {}) {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    ...(options.awaitPromise ? { awaitPromise: true } : {}),
  });
  if (result.exceptionDetails) {
    throw new Error(
      `page threw: ${JSON.stringify(result.exceptionDetails.exception ?? result.exceptionDetails)}`,
    );
  }
  return result.result.value;
}

/**
 * The whole observable state of the window as one JSON string: the chat
 * panel (rows, sections, menu, search results), the transcript, the status
 * and the recovery notice. Every assertion in this driver reads this shape
 * (or a focused variant of it) — the driver never reaches into the app's
 * internals.
 */
const STATE_EXPRESSION = `JSON.stringify({
  url: location.href,
  status: (document.querySelector('.status') || {}).textContent || null,
  recovery: (function () {
    var el = document.querySelector('[data-testid="recovery-notice"]');
    return el ? el.textContent : null;
  })(),
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    return { role: m.classList.contains('message-user') ? 'user'
               : m.classList.contains('message-assistant') ? 'assistant' : 'unknown',
             incomplete: m.getAttribute('data-incomplete') === 'true',
             content: (m.querySelector('.message-content') || {}).textContent };
  }),
  chats: Array.prototype.map.call(document.querySelectorAll('.chats-tree-node'), function (node) {
    var row = node.querySelector('.chat-row');
    var title = node.querySelector('.chat-title');
    var input = node.querySelector('.chat-rename-input');
    var section = node.closest('section');
    // Fix pass item 6: the menu is a PORTAL on document.body (it must escape
    // the panel's clipping), so it is no longer a descendant of the tree node.
    // It carries data-chat-id, so it is found globally BY ID — the assertions
    // are unchanged, only the lookup moved with the rendered DOM.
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
      menuBoxes: menu ? Array.prototype.map.call(menu.querySelectorAll('[role="menuitem"]'),
        function (x) { var r = x.getBoundingClientRect();
          return { text: x.textContent, x: r.x + r.width / 2, y: r.y + r.height / 2,
                   w: r.width, h: r.height, top: r.top, bottom: r.bottom }; }) : [],
      badges: Array.prototype.map.call(node.querySelectorAll('.chat-badge'),
        function (x) { return x.getAttribute('title') || x.textContent; }),
    };
  }),
  sections: Array.prototype.map.call(document.querySelectorAll('.chats-section'), function (s) {
    return s.getAttribute('aria-label');
  }),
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
          // The [match] markers render as <mark> elements (the panel never
          // injects HTML); textContent alone would strip them, so the proof
          // reads the marks directly.
          snippetMarks: snippetEl ? snippetEl.querySelectorAll('mark').length : 0,
        };
      }),
    };
  })(),
  hasStop: !!document.querySelector('button.stop'),
  hasSend: !!document.querySelector('button.send'),
  error: (function () {
    var el = document.querySelector('.error-banner');
    return el ? el.textContent : null;
  })(),
  overlay: document.querySelectorAll('.settings-overlay').length,
  approvals: Array.prototype.map.call(document.querySelectorAll('.approval-banner'), function (b) {
    return {
      requestId: b.getAttribute('data-request-id'),
      tool: (b.querySelector('.approval-tool') || {}).textContent || null,
      exactAction: (b.querySelector('.approval-action-text') || {}).textContent || null,
    };
  }),
  rules: (function () {
    var section = document.querySelector('[data-testid="rules-section"]');
    if (!section) return null;
    var rows = section.querySelectorAll('[data-testid^="rule-row-"]');
    var list = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      list.push({
        id: row.getAttribute('data-testid').replace('rule-row-', ''),
        words: (row.querySelector('.rule-words') || {}).textContent || null,
        decision: (row.querySelector('.rule-decision') || {}).textContent || null,
      });
    }
    return { open: true, rows: list };
  })(),
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`. Same two rules as the 2d driver: own-text matching
 * (labels wrap their inputs) and scrollIntoView + visible-in-viewport.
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
 * Same table and rules as verify-window.mjs.
 */
const KEY_CODES = {
  ' ': { code: 'Space', key: ' ', vk: 32 },
  ',': { code: 'Comma', key: ',', vk: 188 },
  '.': { code: 'Period', key: '.', vk: 190 },
  ':': { code: 'Semicolon', key: ':', vk: 186 },
  '/': { code: 'Slash', key: '/', vk: 191 },
  '-': { code: 'Minus', key: '-', vk: 189 },
  _: { code: 'Minus', key: '_', vk: 189, shift: true },
  '?': { code: 'Slash', key: '?', vk: 191, shift: true },
};

function keyFor(character) {
  // Newline is handled by the CALLER (pressEnter); CDP rejects a `text`
  // parameter of "\n" on a keyDown.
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
      nativeVirtualKeyCode: mapped.vk,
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
  if (!box) throw new Error(`element not found: ${selector}${contains ? ` "${contains}"` : ''}`);
  if (!box.visible) throw new Error(`element not visible: ${selector}`);
  for (const [type, clickCount] of [
    ['mouseMoved', 0],
    ['mousePressed', 1],
    ['mouseReleased', 1],
    ['mousePressed', 2],
    ['mouseReleased', 2],
  ]) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: box.x,
      y: box.y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount,
    });
    await sleep(30);
  }
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-3a-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Process management: one fake server + one Electron app per scenario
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
    // Own process group: the kill can then take out the whole tree (electron
    // browser + renderer + gpu children), not just the direct child.
    detached: true,
  });
  let out = '';
  // When a log path is given (the fake server's proof surface), the output
  // ALSO goes to the file so the driver can read it after the run.
  const logStream = logPath === undefined ? undefined : createWriteStream(logPath, { flags: 'a' });
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  const handle = {
    child,
    label,
    output: () => out,
    kill: async () => {
      // Always signal the process GROUP (the app and its children share it,
      // thanks to `detached: true`) even when the direct child already exited,
      // and re-signal after a short grace so a slow shutdown cannot win.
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
  return handle;
}

/** Refuse to start when something already holds the port (a stray from a
 * previous run): the driver's own processes would fight the stranger and the
 * evidence would be meaningless. */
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
    // A longer chunk delay gives a mid-stream kill check a real window: the
    // slow scenario streams 40+ frames, so 60ms each is ~2.5s of streaming.
    '60',
    ...extraArgs,
  ];
  // The server's request log is the PROOF surface for the history checks:
  // `chat request #N message[i] ...` lines show exactly what the app sent.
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
  // socket) and exits. `--ozone-platform=x11` + DISPLAY pin the platform.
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
  // A crash before the first poll would otherwise leave `out` empty and the
  // thrown error would carry nothing.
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
  // Wait for the probe to finish: the form shows "The server listed N models"
  // once the probe reached the fake server.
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
 * the turn to reach a terminal state. Same shape as the 2d driver's.
 */
async function sendAndWait(send, text, { stopWhen, timeoutMs = 40000 } = {}) {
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
    if (started && stopWhen(current)) return current;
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

/**
 * Open the context menu of the chat row with `chatId` and click the menuitem
 * whose text is `label` (or its prefix — the arm-then-confirm "Delete forever"
 * becomes "Delete forever?" after the first click). Returns the menu item
 * labels seen before the click.
 */
async function menuAction(send, chatId, label) {
  // Open the menu, VERIFY it is open (a stale open menu from a previous step
  // makes the open click toggle it shut), then click the item with real
  // mouse events and wait for the menu to close.
  await rawClick(send, `.chats-tree-node[data-chat-id="${chatId}"] .chat-menu-button`, null);
  await sleep(150);
  let current = await state(send);
  let row = current.chats.find((chat) => chat.chatId === chatId);
  if (row !== undefined && row.menuOpen === false) {
    // The open click toggled a stale menu shut: click once more.
    await rawClick(send, `.chats-tree-node[data-chat-id="${chatId}"] .chat-menu-button`, null);
    await sleep(150);
    current = await state(send);
    row = current.chats.find((chat) => chat.chatId === chatId);
  }
  if (row === undefined) throw new Error(`no chat row for ${chatId}`);
  if (!row.menuOpen) throw new Error(`the menu did not open for ${chatId}`);
  if (!row.menuItems.includes(label)) {
    throw new Error(`menu item "${label}" not in [${row.menuItems.join(', ')}] for ${chatId}`);
  }
  // Fix pass item 6: the menu is a portal on document.body carrying
  // data-chat-id, so it is queried globally by id (it is no longer a
  // descendant of the tree node).
  const box = await evaluate(
    send,
    `(function(){ var menu = document.querySelector('.chat-context-menu[data-chat-id="${chatId}"]');` +
      ` if (!menu) return null;` +
      ` var items = menu.querySelectorAll('[role="menuitem"]');` +
      ` for (var i = 0; i < items.length; i++) {` +
      `   if (items[i].textContent === ${JSON.stringify(label)}) {` +
      `     items[i].scrollIntoView({block:'center'});` +
      `     var r = items[i].getBoundingClientRect();` +
      `     return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2});` +
      `   } }` +
      ` return null; })()`,
  );
  if (box === null) throw new Error(`menu item "${label}" has no box for ${chatId}`);
  const point = JSON.parse(box);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: point.x,
      y: point.y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    await sleep(30);
  }
  // Wait for the menu to close (the capture-phase listener does it with the
  // click) so the NEXT step starts from a closed menu.
  await waitFor(
    send,
    (s) => {
      const r = s.chats.find((chat) => chat.chatId === chatId);
      return r === undefined || r.menuOpen === false;
    },
    3000,
  );
  return row.menuItems;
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
// One scenario run: temp dirs, server, app, drive, kill, clean
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder. The driver function receives the
 * CDP `send`, the run's paths and records its own PASS/FAIL/NOT OBSERVED.
 *
 * The `restart` handle kills the app and relaunches it with the SAME env —
 * the same temp HOME and temp data dir — inside the SAME scenario run, so no
 * temp folder ever needs to outlive the check. The `killNow` handle kills
 * the app WITHOUT relaunching (the mid-stream kill check) and hands back a
 * relaunch helper the check drives itself.
 */
async function runScenario(
  name,
  { scenario, serverArgs = [], appEnv: extraAppEnv = {}, preLaunch, drive },
) {
  const base = mkdtempSync(join(tmpdir(), `kleio-3a-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });
  // The pre-launch hook runs BEFORE the first app start (the rules-import
  // check writes its legacy rules.json there, so the core host imports it at
  // the FIRST startup — the import runs once, at service creation).
  preLaunch?.({ home, runtime, data });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 2d driver never uses (9300s): a parallel run cannot collide with it.
  const port = 9400 + (ALL_CHECKS.indexOf(name) + 1) * 7;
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

  // The CURRENT app handle: `restart`/`killNow` swap it, so the finally
  // block always kills whichever app is alive.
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
      restart,
      killNow,
      logs,
    });
  } finally {
    currentClose();
    await sleep(300);
    await currentApp.kill();
    await server.kill();
    // Preserve the evidence: the server log and the backup listing go into
    // the shot dir BEFORE the temp folder is removed.
    try {
      copyFileSync(join(base, 'server.log'), `${SHOT_DIR}/kleio-3a-${name}-server.log`);
    } catch {
      /* nothing to copy */
    }
    try {
      const backups = readdirSync(join(data, 'backups'));
      writeFileSync(`${SHOT_DIR}/kleio-3a-${name}-backups.txt`, backups.join('\n'));
    } catch {
      /* no backups dir */
    }
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The six checks
// ---------------------------------------------------------------------------

/**
 * Check 1 — the chat panel end to end: create, rename, pin, archive,
 * unarchive, trash, restore, delete-forever. Every step asserts on the live
 * DOM (ChatsPanel.tsx: `.chats-tree-node[data-chat-id]`, the sections with
 * their aria-labels, the `.chat-context-menu` menuitems) with a screenshot.
 *
 * The two chats are created through the panel's "+ New" button. Chats are
 * LAZY (decision 034): the row appears on the first stored write, so each
 * chat gets a real turn first — with the `title` scenario the turn is a
 * plain echo turn that completes, and the title flow then names it (that is
 * checked in check 5; here the title only has to EXIST for the rename step).
 */
async function checkChatManagement(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  const shots = [];

  // --- Create chat A and give it a first turn (lazy: the row appears on the
  // first stored write). ---
  await rawClick(send, '.chats-new-button', null);
  await sleep(400);
  shots.push(await screenshot(send, '01-chats-created-a'));

  await sendAndWait(send, 'first chat hello', {
    stopWhen: (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    timeoutMs: 30000,
  });
  const afterTurnA = await state(send);
  shots.push(await screenshot(send, '02-chat-a-row'));
  const rowA = afterTurnA.chats.find((chat) => chat.section === null);
  if (rowA === undefined) {
    record('chat-management', 'FAIL', {
      reason: 'the first chat has no row after its first turn',
      chats: afterTurnA.chats,
      screenshots: shots,
    });
    return;
  }

  // --- Create chat B, also with a first turn. ---
  await rawClick(send, '.chats-new-button', null);
  await sleep(400);
  await sendAndWait(send, 'second chat hello', {
    stopWhen: (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    timeoutMs: 30000,
  });
  const afterTurnB = await state(send);
  shots.push(await screenshot(send, '03-chat-b-row'));
  const rows = afterTurnB.chats;
  const rowB = rows.find((chat) => chat.chatId !== rowA.chatId);
  if (rowB === undefined) {
    record('chat-management', 'FAIL', {
      reason: 'the second chat has no row after its first turn',
      chats: rows,
      screenshots: shots,
    });
    return;
  }

  // --- Rename chat A in place: double-click the title, type, Enter. ---
  await doubleClick(send, `.chats-tree-node[data-chat-id="${rowA.chatId}"] .chat-title`, null);
  await sleep(250);
  const renaming = await state(send);
  const renamingRow = renaming.chats.find((chat) => chat.chatId === rowA.chatId);
  const renameInputVisible = renamingRow?.renaming === true;
  if (!renameInputVisible) {
    record('chat-management', 'FAIL', {
      reason: 'the double-click did not open the rename input',
      screenshots: [...shots, await screenshot(send, '04-rename-input')],
    });
    return;
  }
  shots.push(await screenshot(send, '04-rename-input'));
  await typeInto(send, '.chat-rename-input', null, 'Renamed Alpha');
  await pressEnter(send);
  await sleep(400);
  const afterRename = await state(send);
  const renamedRow = afterRename.chats.find((chat) => chat.chatId === rowA.chatId);
  const renamed = renamedRow?.title === 'Renamed Alpha';
  shots.push(await screenshot(send, '05-renamed'));

  // --- Pin chat A: the menu, then the Pin item. ---
  await menuAction(send, rowA.chatId, 'Pin');
  await sleep(400);
  const afterPin = await state(send);
  // Pinned chats come FIRST within the section (the core orders the list).
  const pinnedFirst = afterPin.chats[0]?.chatId === rowA.chatId;
  shots.push(await screenshot(send, '06-pinned'));

  // --- Archive chat A: it moves to the "Archived chats" section. ---
  // The section move rides the `chats-changed` event, so WAIT for it instead
  // of sleeping a fixed 400 ms (a slow IPC hop made the fixed sleep racy).
  // menuAction verifies the menu is open right before the item click (a
  // stale open menu from the previous step would make the open click toggle
  // it shut, and the item click would land on nothing).
  await menuAction(send, rowA.chatId, 'Archive');
  const afterArchive = await waitFor(
    send,
    (s) => s.chats.find((chat) => chat.chatId === rowA.chatId)?.section === 'Archived chats',
    10000,
  );
  const archivedSection = afterArchive.sections.includes('Archived chats');
  shots.push(await screenshot(send, '07-archived'));
  if (!archivedSection) {
    // Diagnostic: dump everything about the menu at the moment of failure.
    const dump = await state(send);
    const dumpRow = dump.chats.find((chat) => chat.chatId === rowA.chatId);
    record('chat-management', 'FAIL', {
      reason: 'chat A never moved to the Archived chats section after the Archive click',
      rowA: rowA.chatId,
      dumpRow: dumpRow ?? null,
      dumpSections: dump.sections,
      afterArchiveChats: afterArchive.chats,
      afterArchiveSections: afterArchive.sections,
      screenshots: shots,
    });
    return;
  }

  // --- Unarchive: the menu now offers Unarchive. ---
  await menuAction(send, rowA.chatId, 'Unarchive');
  const afterUnarchive = await waitFor(
    send,
    (s) => s.chats.find((chat) => chat.chatId === rowA.chatId)?.section === null,
    10000,
  );
  const unarchivedRow = afterUnarchive.chats.find((chat) => chat.chatId === rowA.chatId);
  const unarchived = unarchivedRow?.section === null;
  shots.push(await screenshot(send, '08-unarchived'));

  // --- Trash chat A: it moves to the "Trash" section. ---
  await menuAction(send, rowA.chatId, 'Trash');
  const afterTrash = await waitFor(
    send,
    (s) => s.chats.find((chat) => chat.chatId === rowA.chatId)?.section === 'Trash',
    10000,
  );
  const trashSection = afterTrash.sections.includes('Trash');
  shots.push(await screenshot(send, '09-trashed'));

  // --- Restore: the menu now offers Restore. ---
  await menuAction(send, rowA.chatId, 'Restore');
  const afterRestore = await waitFor(
    send,
    (s) => s.chats.find((chat) => chat.chatId === rowA.chatId)?.section === null,
    10000,
  );
  const restoredRow = afterRestore.chats.find((chat) => chat.chatId === rowA.chatId);
  const restored = restoredRow?.section === null;
  shots.push(await screenshot(send, '10-restored'));

  // --- Delete forever chat B: the trash menu is TWO-STEP (arm, confirm). ---
  // First Trash, then the arm click. With the stage 3a item 10 fix the menu
  // STAYS OPEN after the arm click (the close listener ignores in-menu clicks
  // and the arm handler does not close it), so the armed label is visible
  // without re-opening — the second click on the SAME item deletes.
  await menuAction(send, rowB.chatId, 'Trash');
  const afterBTrashed = await waitFor(
    send,
    (s) => s.chats.find((chat) => chat.chatId === rowB.chatId)?.section === 'Trash',
    10000,
  );
  void afterBTrashed;
  await menuAction(send, rowB.chatId, 'Delete forever');
  await sleep(300);
  const afterArm = await state(send);
  const armedAfter = afterArm.chats.find((chat) => chat.chatId === rowB.chatId);
  const armedShown = armedAfter?.menuItems.includes('Delete forever?') === true;
  shots.push(await screenshot(send, '11-delete-armed'));
  await menuAction(send, rowB.chatId, 'Delete forever?');
  const afterDelete = await waitFor(
    send,
    (s) => s.chats.every((chat) => chat.chatId !== rowB.chatId),
    10000,
  );
  const deletedGone = afterDelete.chats.every((chat) => chat.chatId !== rowB.chatId);
  shots.push(await screenshot(send, '12-deleted'));

  const passed =
    renamed &&
    pinnedFirst &&
    archivedSection &&
    unarchived &&
    trashSection &&
    restored &&
    armedShown &&
    deletedGone;

  record('chat-management', passed ? 'PASS' : 'FAIL', {
    renamed,
    pinnedFirst,
    archivedSection,
    unarchived,
    trashSection,
    restored,
    armedShown,
    deletedGone,
    rowA: { chatId: rowA.chatId, title: renamedRow?.title },
    rowB: { chatId: rowB.chatId },
    screenshots: shots,
    note:
      'PASS requires: two chats created through "+ New", chat A renamed in place (double-click → ' +
      'input → Enter), pinned (first in the section), archived (Archived chats section), unarchived, ' +
      'trashed (Trash section), restored, and chat B deleted forever through the two-step confirm. ' +
      'Every step observed in the live DOM.',
  });
}

/**
 * Check 2 — search finds a message. Send a turn carrying a distinctive word
 * (`zebrafish-quokka`), search it through the panel's search box, assert the
 * hit renders (with the marked snippet), click it — the chat opens.
 */
async function checkSearchFindsMessage(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  const word = 'zebrafish-quokka';
  const atDone = await sendAndWait(send, `remember the word ${word} please`, {
    stopWhen: (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    timeoutMs: 30000,
  });
  if (atDone.hasStop) {
    record('search-finds-message', 'FAIL', { reason: 'the first turn never completed' });
    return;
  }
  const shotBefore = await screenshot(send, '20-search-before');

  // Type the query into the search box and run it with the Search button.
  await typeInto(send, '.chats-search-input', null, word);
  await rawClick(send, '.chats-search-button', null);
  await sleep(600);
  const searched = await state(send);
  const shotResults = await screenshot(send, '21-search-results');

  const hit = searched.search?.hits[0];
  const hitFound = hit !== undefined;
  // The [match] markers render as <mark> elements; count them (textContent
  // alone strips the markers).
  const snippetMarks = (hit?.snippetMarks ?? 0) > 0;

  // An honest empty result too: search a word that was never sent.
  await typeInto(send, '.chats-search-input', null, 'qqqq-never-sent');
  await rawClick(send, '.chats-search-button', null);
  await sleep(600);
  const emptyState = await state(send);
  const emptyShown =
    emptyState.search?.empty === true &&
    (emptyState.search?.emptyText ?? '').includes('No matches');
  const shotEmpty = await screenshot(send, '22-search-empty');

  // Back to the real word, then click the hit: the chat opens (the panel's
  // active row switches). The hit carries the chat's title; the chat that
  // carries that title is the one the hit opens.
  await typeInto(send, '.chats-search-input', null, word);
  await rawClick(send, '.chats-search-button', null);
  await sleep(600);
  const before = await state(send);
  const hitTitle = searched.search?.hits[0]?.title ?? null;
  const hitChatId = before.chats.find((chat) => chat.title === hitTitle)?.chatId ?? null;
  // Click the hit button itself.
  const hitBox = await evaluate(
    send,
    '(function(){ var hits = document.querySelectorAll(".chats-search-hit");' +
      ' if (!hits.length) return null;' +
      ' hits[0].scrollIntoView({block:"center"});' +
      ' var r = hits[0].getBoundingClientRect();' +
      ' return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2}); })()',
  );
  if (hitBox === null) {
    record('search-finds-message', 'FAIL', {
      reason: 'the search hit has no clickable box',
      screenshot: shotResults,
    });
    return;
  }
  const point = JSON.parse(hitBox);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: point.x,
      y: point.y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    await sleep(30);
  }
  await sleep(800);
  const afterClick = await state(send);
  const shotOpened = await screenshot(send, '23-search-hit-opened');
  // Opening a hit switches the ACTIVE chat row in the panel (the panel
  // highlights the chat the view shows).
  const activeAfter = afterClick.chats.find((chat) => chat.active === true);
  const opened = activeAfter !== undefined && activeAfter.chatId === hitChatId;

  const passed = hitFound && snippetMarks && emptyShown && opened;
  record('search-finds-message', passed ? 'PASS' : 'FAIL', {
    hitFound,
    hit: hit ?? null,
    snippetMarks,
    emptyShown,
    emptyText: emptyState.search?.emptyText ?? null,
    hitChatId,
    activeAfterClick: activeAfter?.chatId ?? null,
    opened,
    screenshots: [shotBefore, shotResults, shotEmpty, shotOpened],
    note:
      'PASS requires: the distinctive word is found through the panel search (a hit with a ' +
      'marked snippet), an unknown word gives the honest "No matches.", and clicking the hit ' +
      'opens its chat (the active row switches).',
  });
}

/**
 * Check 3 — kill mid-stream, restart, and the conversation survives. The
 * `title` scenario's first turn streams the echo tool call slowly (delay 30ms
 * per frame — the approval wait is the window); the driver APPROVES the ask
 * so the turn reaches the reply phase, waits until reply text is on screen,
 * then SIGKILLs the app mid-stream. Relaunch with the SAME temp environment:
 * the partial reply must still be there, marked incomplete, with the restart
 * recovery notice, and the status honest.
 *
 * The kill lands mid-REPLY: the partial writer has flushed the first chunk
 * (decision 032: the first feed always writes), so the incomplete row exists
 * and recovery has something to report.
 */
async function checkKillMidstreamRestart(ctx) {
  const { send, baseUrl, killNow } = ctx;
  await configureFakeServer(send, baseUrl);

  // Start the turn and approve the tool ask so the reply phase begins.
  await typeInto(send, 'textarea', null, 'tell me a long story please');
  await pressEnter(send);
  const atApproval = await waitFor(send, (s) => s.approvals.length > 0, 20000);
  if (atApproval.approvals.length === 0) {
    record('kill-midstream-restart', 'FAIL', { reason: 'the approval banner never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  // Wait for the reply text to start streaming (the assistant bubble exists
  // and the status says Replying…).
  const streaming = await waitFor(
    send,
    (s) => s.status === 'Replying…' && s.messages.some((m) => m.role === 'assistant'),
    20000,
  );
  if (streaming.status !== 'Replying…') {
    record('kill-midstream-restart', 'FAIL', {
      reason: 'the turn never reached the streaming phase',
      status: streaming.status,
    });
    return;
  }
  // Give the partial writer a moment to flush the first chunk, then KILL.
  await sleep(600);
  const shotBeforeKill = await screenshot(send, '30-midstream-before-kill');
  // killNow() returns the restart HANDLE (a function), not the session — the
  // session comes from calling it.
  const relaunch = await killNow();
  const session = await relaunch();
  const send2 = session.send;
  const shotAfterBoot = await screenshot(send2, '31-after-restart');

  // The partial reply is there, marked incomplete, with the recovery notice.
  const after = await state(send2);
  const partialKept = after.messages.some((m) => m.role === 'assistant' && m.content.length > 0);
  const markedIncomplete = after.messages.some((m) => m.incomplete === true);
  const notice = after.recovery;
  const noticeText = notice ?? '';
  const noticeHonest =
    noticeText.includes('Kleio restarted') && noticeText.includes('No turn was resumed.');
  const statusHonest = after.status !== 'Replying…' && after.status !== 'Connecting…';
  const shotAfter = await screenshot(send2, '32-partial-and-notice');

  const passed = partialKept && markedIncomplete && noticeHonest && statusHonest;
  record('kill-midstream-restart', passed ? 'PASS' : 'FAIL', {
    partialKept,
    markedIncomplete,
    recoveryNotice: noticeText.slice(0, 200),
    noticeHonest,
    statusAfterRestart: after.status,
    statusHonest,
    messages: after.messages.map((m) => ({
      role: m.role,
      incomplete: m.incomplete,
      len: m.content.length,
    })),
    screenshots: [shotBeforeKill, shotAfterBoot, shotAfter],
    note:
      'PASS requires: after SIGKILL mid-stream and a restart with the same temp folders, the ' +
      'partial reply is still on screen marked incomplete, the recovery notice says Kleio ' +
      'restarted and no turn was resumed, and the status is honest (not stuck Replying…).',
  });
}

/**
 * Check 4 — the follow-up in the RESTORED chat carries the earlier turns to
 * the model, tool calls and results included. This runs after the kill/
 * restart scenario's state is already in the database (same scenario run):
 * the driver sends a follow-up and reads the fake server's request log —
 * the `chat request #N message[i] ...` lines — asserting the request carries
 * the earlier user message, the assistant tool_calls (with ids) and the tool
 * result rows.
 *
 * The proof is the server's own log: the driver reads `<base>/server.log`
 * and scans the LAST chat request's message lines.
 */
async function checkRestoredFollowupHistory(ctx) {
  const { send, baseUrl, killNow, base } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Turn 1: a tool turn, approved, completed. ---
  await typeInto(send, 'textarea', null, 'first turn with a tool');
  await pressEnter(send);
  const atApproval1 = await waitFor(send, (s) => s.approvals.length > 0, 20000);
  if (atApproval1.approvals.length === 0) {
    record('restored-followup-history', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const turn1 = await waitFor(
    send,
    (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    30000,
  );
  if (turn1.hasStop) {
    record('restored-followup-history', 'FAIL', { reason: 'the first turn never completed' });
    return;
  }

  // --- Kill mid-TOOL-PHASE of turn 2 (the second tool ask), then restart. ---
  await typeInto(send, 'textarea', null, 'second turn please');
  await pressEnter(send);
  const atApproval2 = await waitFor(send, (s) => s.approvals.length > 0, 20000);
  if (atApproval2.approvals.length === 0) {
    record('restored-followup-history', 'FAIL', { reason: 'the second approval never appeared' });
    return;
  }
  // Do NOT approve: kill while the approval is pending — the recovery path
  // must cancel the pending approval and repair the orphaned tool call
  // (decision 032(e)). The partial row for the assistant tool_calls message
  // is adopted before the tool phase (decision 032(c)), so the calls are in
  // the database for recovery to pair.
  await sleep(400);
  // killNow() returns the restart HANDLE (a function); the session comes from
  // calling it.
  const relaunch = await killNow();
  const session = await relaunch();
  const send2 = session.send;
  const shotAfterRestart = await screenshot(send2, '40-after-restart');

  // --- The follow-up: send a third message in the restored chat. The
  // follow-up turn is a FRESH turn under the `title` scenario, so it asks a
  // NEW echo call and waits at its approval banner; the check approves it so
  // the turn can complete and the proof (the LAST chat request) is the
  // post-approval request carrying the full repaired history. ---
  await typeInto(send2, 'textarea', null, 'and a third turn now');
  await pressEnter(send2);
  const atFollowApproval = await waitFor(send2, (s) => s.approvals.length > 0, 20000);
  const followApproved = atFollowApproval.approvals.length > 0;
  if (followApproved) {
    await rawClick(send2, '.approval-approve', null);
  }
  const follow = await waitFor(
    send2,
    (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    30000,
  );
  const shotFollow = await screenshot(send2, '41-followup-done');
  const followDone = !follow.hasStop;

  // --- The proof: the server's request log for the follow-up request. ---
  const logPath = join(base, 'server.log');
  const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  // The LAST chat request's message lines (the follow-up's request).
  const requestNumbers = [...log.matchAll(/chat request #(\d+)/g)].map((m) => Number(m[1]));
  const last = requestNumbers.length > 0 ? Math.max(...requestNumbers) : 0;
  const lines = [
    ...log.matchAll(new RegExp(`chat request #${last} message\\[(\\d+)\\] (.*)`, 'g')),
  ].map((m) => ({ index: Number(m[1]), text: m[2] }));
  const texts = lines.map((line) => line.text);
  const joined = texts.join('\n');

  // What the follow-up's request must carry:
  // - the first user message (turn 1),
  // - the assistant tool_calls with ids,
  // - the tool RESULT rows (role: tool) — including the recovery-repaired one
  //   for the killed turn's orphaned call ("Not run: Kleio restarted.").
  const hasFirstUser = joined.includes('first turn with a tool');
  const hasSecondUser = joined.includes('second turn please');
  const hasThirdUser = joined.includes('and a third turn now');
  const hasToolCallIds = /tool_calls=\[[^\]]+\]/.test(joined);
  const hasToolResults = texts.some((text) => text.startsWith('tool: "'));
  const hasRecoveryResult = joined.includes('Not run: Kleio restarted.');
  const shotLog = await screenshot(send2, '42-server-log-proof');

  const passed =
    followDone &&
    followApproved &&
    hasFirstUser &&
    hasSecondUser &&
    hasThirdUser &&
    hasToolCallIds &&
    hasToolResults &&
    hasRecoveryResult;
  record('restored-followup-history', passed ? 'PASS' : 'FAIL', {
    followDone,
    followApproved,
    lastRequestNumber: last,
    messageLines: lines.length,
    hasFirstUser,
    hasSecondUser,
    hasThirdUser,
    hasToolCallIds,
    hasToolResults,
    hasRecoveryResult,
    requestTail: texts.slice(-8),
    screenshots: [shotAfterRestart, shotFollow, shotLog],
    note:
      "PASS requires: after the mid-approval kill and restart, the follow-up turn's model " +
      "request (read from the fake server's own log) carries the earlier user turns, the " +
      'assistant tool_calls with ids, the tool results — including the recovery-repaired ' +
      '"Not run: Kleio restarted." row for the killed turn\'s orphaned call.',
  });
}

/**
 * Check 5 — the title flow end to end. The `title` scenario answers a
 * title-shaped request (system 'You name chats.') with the configured
 * answer ('Kleio Fake Title'). After the first turn completes, the core runs
 * the title flow in the background; the auto title must appear in the panel
 * WITHOUT any user action, and the server log must show the title call was
 * answered (the request carried the system prompt).
 *
 * This also proves the utility-model routing: the settings form's utility
 * fields are left blank, so the title call uses the chat's own model — the
 * fake server sees it. (The dedicated utility-model routing is proven by the
 * item-6 unit tests; the window check proves the flow itself.)
 */
async function checkTitleFlow(ctx) {
  const { send, baseUrl, base } = ctx;
  await configureFakeServer(send, baseUrl);

  const atDone = await sendAndWait(send, 'what is the airspeed velocity of an unladen swallow', {
    stopWhen: (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    timeoutMs: 30000,
  });
  // The title flow runs AFTER the turn finished; wait for the panel to show
  // the auto title (chats-changed 'renamed' → the row's title changes).
  const titled = await waitFor(
    send,
    (s) => s.chats.some((chat) => chat.title === 'Kleio Fake Title'),
    15000,
  );
  const shotTitled = await screenshot(send, '50-title-appeared');
  const titleShown = titled.chats.some((chat) => chat.title === 'Kleio Fake Title');

  // The server log proof: the title call was answered with the configured
  // answer (the request's first message carried 'You name chats.').
  const logPath = join(base, 'server.log');
  const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  const titleCall = /title call answered with "Kleio Fake Title"/.test(log);
  const systemPromptLine = /message\[0\] system: "You name chats\./.test(log);

  const passed = titleShown && titleCall && systemPromptLine;
  record('title-flow', passed ? 'PASS' : 'FAIL', {
    turnDone: !atDone.hasStop,
    titleShown,
    titleCall,
    systemPromptLine,
    screenshots: [shotTitled],
    note:
      'PASS requires: after the first turn completes, the auto title ("Kleio Fake Title", the ' +
      "fake server's configured answer) appears in the chat panel with no user action, and the " +
      'server log shows the title call carried the "You name chats." system prompt.',
  });
}

/**
 * Check 6 — a migrated rules.json still works. The driver writes a legacy
 * `rules.json` into the temp userData folder (`<home>/.config/kleio/`)
 * BEFORE the app launches; the core host imports it into the database at
 * startup (decision 033), retires the file to `rules.json.migrated`, and the
 * Settings rules list must show the imported rule. The rule then WORKS: the
 * `always-run` scenario's ask is covered by the imported Always rule — no
 * approval banner, the tool runs, the line shows "ran under rule".
 *
 * The file must be written before the FIRST launch, so this check pre-creates
 * it in the temp HOME the runScenario harness makes — the harness exposes the
 * `home` path, and the check writes the file, then RESTARTS the app so the
 * core host sees it at startup (the import runs once, at service creation).
 */
async function checkRulesImport(ctx) {
  const { send, baseUrl, home } = ctx;

  // The legacy rules file was written by the preLaunch hook (it must exist
  // BEFORE the first launch — the import runs once, at core-host startup).
  const userDataDir = join(home, '.config', 'kleio');
  await configureFakeServer(send, baseUrl);
  const shotAfterBoot = await screenshot(send, '60-after-import-boot');

  // The file was retired: rules.json is gone, rules.json.migrated exists.
  const migrated = existsSync(join(userDataDir, 'rules.json.migrated'));
  const retired = !existsSync(join(userDataDir, 'rules.json'));

  // The rule is in the database: the Settings rules list shows it.
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(send);
    if (current.overlay > 0) break;
    await sleep(150);
  }
  // Fix pass item 1: the Settings form is a two-pane layout with a section
  // nav; the Rules section renders only when its nav entry is active (the
  // form opens on Connection). Click the Rules nav button first — the
  // assertion below is unchanged.
  await rawClick(send, '.settings-nav-button[data-section-id="rules"]', 'Rules');
  await sleep(200);
  const atRules = await waitFor(send, (s) => s.rules !== null && s.rules.rows.length > 0, 10000);
  const shotRules = await screenshot(send, '61-rules-list');
  const row = atRules.rules?.rows[0];
  const listed =
    row !== undefined &&
    (row.words ?? '').includes('echo imported-rule-ok') &&
    (row.decision ?? '') === 'Always';
  await rawClick(send, '.settings-form footer button', 'Close');
  await sleep(400);

  // The rule WORKS: the `always-run` scenario's ask is covered — no banner,
  // the tool runs, the line shows "ran under rule". The scenario streams the
  // terminal OPEN ask on the first request (the tool phase then re-asks the
  // run command — THAT ask is what the imported rule covers), so the driver
  // must approve the open ask first, exactly as the 2d driver's always-run
  // check does. The covered run then completes with NO second banner.
  await rawClick(send, 'button', 'Terminal');
  await sleep(300);
  await typeInto(send, 'textarea', null, 'run the command');
  await pressEnter(send);
  const atOpen = await waitFor(send, (s) => s.approvals.length > 0, 30000);
  if (atOpen.approvals.length === 0) {
    record('rules-import', 'FAIL', {
      reason: 'the terminal open approval never appeared',
      screenshots: [shotAfterBoot, shotRules],
    });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  // The run ask is covered by the imported rule: wait for the tool line to
  // finish with NO banner (the 2d driver's covered-run predicate).
  await waitFor(
    send,
    (s) =>
      s.approvals.length === 0 &&
      !s.hasStop &&
      s.messages.some((m) => m.role === 'assistant' && m.content.length > 0),
    40000,
  );
  const shotRun = await screenshot(send, '62-rule-covered-run');
  const final = await state(send);
  // The terminal view's tool line: read it from the transcript DOM.
  const toolLines = await evaluate(
    send,
    '(function(){ var lines = document.querySelectorAll(".messages .tool-call");' +
      ' return JSON.stringify(Array.prototype.map.call(lines, function (l) {' +
      '   var note = l.querySelector(\'[data-testid="tool-call-note"]\');' +
      '   return { status: l.getAttribute("data-status"), note: note ? note.textContent : null };' +
      ' })); })()',
  );
  const lines = JSON.parse(toolLines);
  const ranUnderRule = lines.some((line) => (line.note ?? '').includes('ran under'));
  // No approval banner during the run: the imported Always rule covered the
  // ask, so the core never registered a request. (The settings overlay was
  // already closed before the run — it proves nothing here.)
  const noBanner = final.approvals.length === 0;

  const passed = migrated && retired && listed && ranUnderRule && noBanner;
  record('rules-import', passed ? 'PASS' : 'FAIL', {
    migrated,
    retired,
    listed,
    rulesRow: row ?? null,
    openApprovalSeen: atOpen.approvals.length > 0,
    ranUnderRule,
    toolLines: lines,
    screenshots: [shotAfterBoot, shotRules, shotRun],
    note:
      'PASS requires: the pre-written legacy rules.json is imported into the database at ' +
      'startup (the Settings rules list shows it), the file is retired to rules.json.migrated, ' +
      "and the imported Always rule covers the scenario's ask — the tool runs with no approval " +
      'banner and the line shows "ran under rule".',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  // The `plain` scenario answers every request with a text reply: the turn
  // completes with NO tool call, so these checks run with the dev gate closed
  // (the production shape — no tools advertised).
  'chat-management': {
    scenario: 'plain',
    drive: checkChatManagement,
  },
  'search-finds-message': {
    scenario: 'plain',
    drive: checkSearchFindsMessage,
  },
  // The kill checks need a REAL tool turn (the approval wait is the kill
  // window): the `title` scenario streams the echo tool call on a fresh turn
  // and answers the title-shaped request by shape. The echo tool is only
  // registered when the dev gate is OPEN (decision 008: KLEIO_DEV_TOOLS=1 AND
  // a positive KLEIO_DEV_TOOLS_PORT), so these checks supply the gate — the
  // approval banner then appears and the kill/recovery paths are what they
  // prove. The --slow flag makes the chat-shaped reply of the title scenario
  // stream in many small frames, so the driver can kill the app mid-stream.
  'kill-midstream-restart': {
    scenario: 'title',
    serverArgs: ['--slow'],
    appEnv: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9457' },
    drive: checkKillMidstreamRestart,
  },
  'restored-followup-history': {
    scenario: 'title',
    appEnv: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9457' },
    drive: checkRestoredFollowupHistory,
  },
  'title-flow': {
    scenario: 'title',
    serverArgs: ['--title-answer', 'Kleio Fake Title'],
    drive: checkTitleFlow,
  },
  'rules-import': {
    scenario: 'always-run',
    serverArgs: ['--command', 'echo imported-rule-ok'],
    // Write the legacy rules.json into the temp userData folder BEFORE the
    // first launch: the core host imports it at startup (decision 033).
    preLaunch: ({ home }) => {
      const userDataDir = join(home, '.config', 'kleio');
      mkdirSync(userDataDir, { recursive: true });
      const rule = {
        id: 'rule-imported-1',
        words: ['echo', 'imported-rule-ok'],
        decision: 'always',
        tool: 'terminal',
        createdAt: 1700000000000,
      };
      writeFileSync(join(userDataDir, 'rules.json'), JSON.stringify({ rules: [rule] }, null, 2));
    },
    drive: checkRulesImport,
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
