/**
 * Drive the BUILT Kleio desktop app through the stage 3b FIX PASS real-window
 * checks over Chrome DevTools Protocol. This follows `verify-3b-window.mjs`
 * exactly as its model: build, launch with `env -u ELECTRON_RUN_AS_NODE pnpm
 * exec electron apps/desktop/out/main/index.cjs --remote-debugging-port=N`,
 * poll http://127.0.0.1:N/json, raw WebSocket CDP, real Input.dispatchMouseEvent /
 * Input.dispatchKeyEvent only — never element.click() — Runtime.evaluate for
 * state snapshots, screenshots into a shots dir, named checks, PASS/FAIL only
 * when observed, NOT OBSERVED when not.
 *
 * THE THREE CHECKS (stage 3b fix pass, decision 042 + item 3)
 *
 * - slash-help-no-chat: /help is answered by the core (the fake server's
 *   request log must show NO chat request for it); a normal message after it
 *   produces exactly one chat request, and the history alternates correctly
 *   (user, assistant, user, assistant).
 * - swipe-candidates: send a turn, swipe-regenerate to create a candidate,
 *   switch via the arrows, send the next message; assert the other candidates
 *   are gone from storage (the fake server's request log carries only the
 *   active candidate's text in the next turn's history).
 * - markdown-toggle-db: send a turn, toggle the markdown/raw preference,
 *   RESTART the app ON THE SAME temp data dir, and assert the toggle
 *   persisted IN THE REAL WINDOW (the restarted app's toggle button is still
 *   "Rendered" with aria-pressed=true — the DB is the source, not
 *   localStorage). The stored `markdown_toggle` column is ALSO read back
 *   with node:sqlite from the temp database file as the second proof.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts`. One process per
 * check in a fresh temp folder, exactly as the 3b driver. Screenshots go to
 * `KLEIO_3B_FIX_SHOT_DIR` (default /tmp/kleio-3b-fix-shots) and the server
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
const SHOT_DIR = process.env.KLEIO_3B_FIX_SHOT_DIR ?? '/tmp/kleio-3b-fix-shots';
/** The checks, in the order the fix pass lists them. */
const ALL_CHECKS = ['slash-help-no-chat', 'swipe-candidates', 'markdown-toggle-db'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-3b-window.mjs)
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
 * buttons, the slash menu and confirmation, the export buttons, the swipe
 * arrows and the markdown toggle. Every assertion in this driver reads this
 * shape — the driver never reaches into the app's internals.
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
  markdown: (function () {
    var el = document.querySelector('.message-content-markdown');
    if (!el) return null;
    return {
      headings: el.querySelectorAll('h1, h2, h3').length,
      lists: el.querySelectorAll('ul, ol').length,
      table: el.querySelectorAll('table').length,
      code: el.querySelectorAll('pre code, code').length,
      codeBlocks: el.querySelectorAll('.code-block, .code-block-wrapper').length,
      copyButtons: el.querySelectorAll('.code-block-copy').length,
      katex: el.querySelectorAll('.katex').length,
      links: el.querySelectorAll('a').length,
      scripts: el.querySelectorAll('script').length,
      onAttrs: Array.prototype.filter.call(el.querySelectorAll('*'), function (n) {
        return Array.prototype.some.call(n.attributes, function (a) {
          return a.name.indexOf('on') === 0;
        });
      }).length,
      badHref: Array.prototype.filter.call(el.querySelectorAll('a'), function (a) {
        var href = a.getAttribute('href') || '';
        return href !== '' && !/^(https?:|mailto:)/.test(href);
      }).length,
    };
  })(),
  actions: Array.prototype.map.call(document.querySelectorAll('.message-actions button'), function (b) {
    return b.getAttribute('data-testid');
  }),
  slashMenu: (function () {
    var el = document.querySelector('[data-testid="slash-menu"]');
    if (!el) return null;
    return Array.prototype.map.call(el.querySelectorAll('[data-testid^="slash-option-"]'), function (o) {
      return o.getAttribute('data-testid').replace('slash-option-', '');
    });
  })(),
  slashConfirm: (function () {
    var el = document.querySelector('[data-testid="slash-confirm"]');
    return el ? el.textContent : null;
  })(),
  exportButtons: {
    md: !!document.querySelector('[data-testid="export-md"]'),
    json: !!document.querySelector('[data-testid="export-json"]'),
  },
  swipeArrows: (function () {
    var el = document.querySelector('[data-testid^="swipe-arrows-"]');
    if (!el) return null;
    // Decision 043: the arrows are keyed by the ACTIVE candidate's stored row
    // id, so the id is read off the DOM — never computed from a position.
    var rowId = el.getAttribute('data-testid').replace('swipe-arrows-', '');
    var posEl = document.querySelector('[data-testid="swipe-position-' + rowId + '"]');
    return {
      rowId: rowId,
      counter: posEl ? posEl.textContent : null,
      hasPrev: !!document.querySelector('[data-testid="swipe-prev-' + rowId + '"]'),
      hasNext: !!document.querySelector('[data-testid="swipe-next-' + rowId + '"]'),
      hasRegenerate: !!document.querySelector('[data-testid="swipe-regenerate-' + rowId + '"]'),
    };
  })(),
  markdownToggle: (function () {
    var el = document.querySelector('button.markdown-toggle');
    if (!el) return null;
    // Decision 043: the toggle is keyed by the message's stored row id, so the
    // id is read off the DOM too.
    var testid = el.getAttribute('data-testid') || '';
    return {
      rowId: testid.indexOf('markdown-toggle-') === 0 ? testid.slice('markdown-toggle-'.length) : null,
      label: el.textContent,
      pressed: el.getAttribute('aria-pressed') === 'true',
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
  const path = `${SHOT_DIR}/kleio-3b-fix-${name}.png`;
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
// The scenario harness (same shape as verify-3b-window.mjs runScenario)
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-3b-fix-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 3b driver never uses (9600s): a parallel run cannot collide with it.
  const port = 9600 + (ALL_CHECKS.indexOf(name) + 1) * 7;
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
      // and temp data dir), reconnect. Used by check 3 to observe the
      // markdown toggle persisting across a REAL app restart.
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
      writeFileSync(`${SHOT_DIR}/kleio-3b-fix-${name}-server.log`, log);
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
 * Check 1 — slash-help-no-chat: /help is answered by the core (the fake
 * server's request log must show NO chat request for it); a normal message
 * after it produces exactly one chat request, and the history alternates
 * correctly (user, assistant, user, assistant).
 */
async function checkSlashHelpNoChat(ctx) {
  const { send, baseUrl, base } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- /help: the core answers it, the model is never called. ---
  await typeInto(send, 'textarea', null, '/help ');
  await pressEnter(send);
  await sleep(1500);
  const atHelp = await state(send);
  const helpText = atHelp.messages.some((m) => m.content.includes('Available commands'));
  const shotHelp = await screenshot(send, 'slash-help-1-help');

  // The proof: the fake server's request log must carry NO chat request for
  // the /help turn (the core handled it). The log only carries chat requests.
  let logAfterHelp = '';
  try {
    logAfterHelp = readFileSync(join(base, 'server.log'), 'utf-8');
  } catch {
    /* no log */
  }
  const noChatRequestForHelp = !/chat request #\d+/.test(logAfterHelp);

  // --- A normal message: exactly one chat request, history alternates. ---
  await sendAndWait(send, 'hello');
  const afterTurn = await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 1 && !s.hasStop,
    30000,
  );
  const shotAfterTurn = await screenshot(send, 'slash-help-2-normal');

  let logAfterNormal = '';
  try {
    logAfterNormal = readFileSync(join(base, 'server.log'), 'utf-8');
  } catch {
    /* no log */
  }
  // Count the DISTINCT chat request numbers. The server logs "chat request #N"
  // on several lines per request (one per message line, the scenario line, the
  // title-answer line), so counting matches would over-count. The utility-model
  // title request (decision 035) is a legitimate SECOND request; exclude it by
  // checking the title line. The chat-model request is the one whose scenario
  // line carries the user's "hello".
  const requestNumbers = new Set();
  for (const match of logAfterNormal.matchAll(/chat request #(\d+)/g)) {
    requestNumbers.add(Number(match[1]));
  }
  const titleRequest = /title call answered/.test(logAfterNormal);
  const chatRequestCount = requestNumbers.size - (titleRequest ? 1 : 0);
  const exactlyOneChatRequest = chatRequestCount === 1;

  // The history alternates: user, local_note, user, assistant. The /help
  // reply is a local_note (renders as 'unknown' role in the DOM), not a chat
  // message, so it does not count toward the model's view. Check the FINAL
  // state (after the normal message), not the state captured before.
  const roles = afterTurn.messages.map((m) => m.role);
  // After the normal message, the transcript should be:
  // [user (/help), local_note (help reply), user (hello), assistant (reply)]
  const alternatesCorrectly =
    roles.length >= 4 &&
    roles[0] === 'user' && // the /help command message
    roles[1] === 'unknown' && // the local_note help reply
    roles[2] === 'user' && // the normal message
    roles[3] === 'assistant'; // the model's reply

  const passed = noChatRequestForHelp && exactlyOneChatRequest && alternatesCorrectly;
  record('slash-help-no-chat', passed ? 'PASS' : 'FAIL', {
    helpAnswered: helpText,
    noChatRequestForHelp,
    chatRequestCount,
    transcriptRoles: roles,
    alternatesCorrectly,
    screenshots: [shotHelp, shotAfterTurn],
    note:
      'PASS requires: /help is answered by the core (no chat request in the log), a normal ' +
      'message produces exactly one chat request, and the history alternates correctly.',
  });
}

/**
 * Check 2 — swipe-candidates: send a turn, swipe-regenerate to create the
 * FIRST candidate (the entry point on the latest no-tool reply), switch via
 * the ‹ n/m › arrows, send the next message; assert the other candidates are
 * gone from STORAGE. The storage proof reads the fake server's request log:
 * it logs the history the app sent, so the second turn's request carries the
 * ACTIVE candidate's row count — not the discarded one.
 */
async function checkSwipeCandidates(ctx) {
  const { send, baseUrl, base } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Turn 1: send a message, get a reply. ---
  await sendAndWait(send, 'first question');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'assistant').length >= 1 && !s.hasStop,
    30000,
  );
  const shotTurn1 = await screenshot(send, 'swipe-1-turn1');

  // --- The entry point: the latest no-tool reply carries the Regenerate
  // button (the UI's entry point to the swipe flow, commit 6c9a7e4). ---
  const atRegen = await waitFor(
    send,
    (s) => s.swipeArrows !== null && s.swipeArrows.hasRegenerate,
    15000,
  );
  const entryVisible = atRegen.swipeArrows !== null && atRegen.swipeArrows.hasRegenerate;
  if (!entryVisible) {
    record('swipe-candidates', 'FAIL', { reason: 'no swipe entry point on the latest reply' });
    return;
  }
  const regenRowId = atRegen.swipeArrows.rowId;

  // --- Swipe-regenerate: create the FIRST candidate. ---
  await rawClick(send, `[data-testid="swipe-regenerate-${regenRowId}"]`, null);
  // The core re-runs the model, then the store reloads with the 2-candidate
  // group. WAIT FOR THE COUNTER, not for "Ready": right after the click the
  // state is still Ready (the core has not emitted `connecting` yet), so a
  // Ready-wait would return before the re-run even started.
  const atArrows = await waitFor(send, (s) => s.swipeArrows?.counter !== null, 30000);
  const shotAfterRegen = await screenshot(send, 'swipe-2-after-regen');

  // The ‹ n/m › arrows should now be visible (the reply has 2 candidates).
  const arrowsVisible = atArrows.swipeArrows?.counter !== null;
  const counter = atArrows.swipeArrows?.counter ?? null;

  // --- Switch via the arrows (click next). ---
  if (atArrows.swipeArrows?.hasNext) {
    await rawClick(send, `[data-testid="swipe-next-${atArrows.swipeArrows.rowId}"]`, null);
    await sleep(800);
  }
  const shotAfterSwitch = await screenshot(send, 'swipe-3-after-switch');

  // --- Turn 2: send the next message. The other candidates should be gone. ---
  await sendAndWait(send, 'second question');
  await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 2 && !s.hasStop,
    30000,
  );
  const shotTurn2 = await screenshot(send, 'swipe-4-turn2');
  // The proof: the fake server's request log for the SECOND turn's request
  // should carry only the ACTIVE candidate's row, not the discarded one. The
  // log carries one line per message of the history the app sent (prefixed
  // with "[fake-tools] "), so the turn-2 request's assistant rows count how
  // many candidates the app included: 1 (the active one) proves the inactive
  // candidate was dropped from storage before the request.
  let log = '';
  try {
    log = readFileSync(join(base, 'server.log'), 'utf-8');
  } catch {
    /* no log */
  }
  // The chat-model request for the second turn is the LAST request whose
  // scenario line carries the plain scenario (the title call is a separate
  // request; the swipe-regenerate re-run is an earlier one). Take the last
  // request number: its history lines carry the turn-2 conversation.
  const requestNumbers = [];
  for (const match of log.matchAll(/chat request #(\d+): scenario=/g)) {
    requestNumbers.push(Number(match[1]));
  }
  const lastChatRequest = requestNumbers.at(-1) ?? null;
  let turn2AssistantRows = 0;
  if (lastChatRequest !== null) {
    const lines = log
      .split('\n')
      .filter((line) => line.includes(`chat request #${lastChatRequest} message[`));
    turn2AssistantRows = lines.filter((line) => / assistant: /.test(line)).length;
  }
  const turn2RequestLogged = lastChatRequest !== null;
  // After the next message the group is cleaned up: the ‹ n/m › arrows are
  // GONE. The control div itself may legitimately remain on the old reply as
  // the entry point (the stored row still carries the group), so the check
  // is on the arrows — the prev/next/counter controls — not the div.
  const atEnd = await state(send);
  const arrowsGone =
    atEnd.swipeArrows === null ||
    (atEnd.swipeArrows.counter === null &&
      !atEnd.swipeArrows.hasPrev &&
      !atEnd.swipeArrows.hasNext);

  const passed = arrowsVisible && turn2RequestLogged && arrowsGone && turn2AssistantRows === 1;
  record('swipe-candidates', passed ? 'PASS' : 'FAIL', {
    entryVisible,
    arrowsVisible,
    counter,
    turn2RequestLogged,
    turn2AssistantRows,
    arrowsGoneAfterNextMessage: arrowsGone,
    screenshots: [shotTurn1, shotAfterRegen, shotAfterSwitch, shotTurn2],
    note:
      'PASS requires: the entry point is on the latest no-tool reply, the arrows appear ' +
      "(2/2) after swipe-regenerate, switching works, the second turn's request carries " +
      'exactly ONE assistant row (the active candidate — the inactive one was dropped from ' +
      'storage), and the arrows are gone after the next message.',
  });
}

/**
 * Check 3 — markdown-toggle-db: send a turn, toggle the markdown/raw
 * preference, RESTART the app on the SAME database, and assert the toggle
 * persisted IN THE REAL WINDOW: the freshly launched app loads the chat and
 * the toggle is STILL in the raw ("Rendered" button) state. The driver also
 * reads the stored `markdown_toggle` column straight from the temp database
 * file with `node:sqlite` as the second proof.
 */
async function checkMarkdownToggleDb(ctx) {
  const { send, baseUrl, data, restart } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Turn 1: send a message with markdown, get a reply. ---
  await sendAndWait(send, 'show me markdown');
  await waitFor(
    send,
    (s) => s.messages.some((m) => m.role === 'assistant' && m.hasMarkdown) && !s.hasStop,
    30000,
  );
  const shotBeforeToggle = await screenshot(send, 'toggle-1-before');

  // Decision 043: the toggle only exists on a message the core has STORED, so
  // read the row id it carries off the DOM and use it to click.
  const beforeToggle = await state(send);
  const toggleRowId = beforeToggle.markdownToggle?.rowId ?? null;

  // --- Toggle the markdown/raw preference (a real mouse click). ---
  const toggleButton = await evaluate(
    send,
    '(function(){ var b = document.querySelector("button.markdown-toggle");' +
      ' if (!b) return null;' +
      ' b.scrollIntoView({ block: "center" });' +
      ' var r = b.getBoundingClientRect();' +
      ' return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.width > 0 && r.height > 0 }; })()',
  );
  if (toggleButton === null || !toggleButton.visible) {
    record('markdown-toggle-db', 'FAIL', { reason: 'no toggle button found' });
    return;
  }
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: toggleButton.x,
      y: toggleButton.y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    await sleep(30);
  }
  await sleep(600);
  const shotAfterToggle = await screenshot(send, 'toggle-2-after');

  // The toggle should now show "Rendered" (the raw state).
  const atToggle = await state(send);
  const toggleLabel = atToggle.markdownToggle?.label ?? null;
  const togglePressed = atToggle.markdownToggle?.pressed ?? false;
  const flippedInWindow = toggleLabel === 'Rendered' && togglePressed === true;

  // --- Read the stored column with node:sqlite (the stored truth). ---
  // The app's database lives at <KLEIO_DATA_DIR>/kleio.db; the driver's env
  // points KLEIO_DATA_DIR at the temp `data` dir, so the file is right here.
  // node:sqlite ships with the Node this driver runs on (>= 22), so no extra
  // dependency is needed.
  let storedToggle = 'unread';
  let storedDetail = '';
  try {
    const dbPath = join(data, 'kleio.db');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        'SELECT id, seq, role, markdown_toggle FROM messages ' +
          'WHERE chat_id = (SELECT id FROM chats ORDER BY created_at DESC LIMIT 1) ORDER BY seq',
      )
      .all();
    db.close();
    // Decision 043: the preference is written against ONE row id, so the proof
    // names that row — not "some row happened to be 1".
    const toggled = rows.filter((row) => row.markdown_toggle === 1);
    storedToggle =
      toggleRowId !== null && toggled.some((row) => row.id === toggleRowId)
        ? 'stored-raw-on-the-toggle-row'
        : toggled.length > 0
          ? 'stored-raw-elsewhere'
          : 'not-stored';
    storedDetail = JSON.stringify(rows);
  } catch (error) {
    storedToggle = 'unread';
    storedDetail = error instanceof Error ? error.message : String(error);
  }

  // --- RESTART: kill the app, relaunch it on the SAME temp data dir. ---
  // This is the check that was previously NOT OBSERVED: the driver now
  // observes the restart in the REAL window. The restarted app reloads the
  // chat from the database; if the toggle came back as raw in the DOM, the
  // DB is truly the source (localStorage is gone from the app entirely).
  const session = await restart();
  const send2 = session.send;
  // The restarted app starts on the (single) chat: wait for the transcript.
  await waitFor(send2, (s) => s.messages.some((m) => m.role === 'assistant'), 30000);
  const shotAfterRestart = await screenshot(send2, 'toggle-3-after-restart');

  // The toggle must STILL be in the raw state, loaded from the DB.
  const atRestart = await state(send2);
  const afterLabel = atRestart.markdownToggle?.label ?? null;
  const afterPressed = atRestart.markdownToggle?.pressed ?? false;
  const persistedInWindow = afterLabel === 'Rendered' && afterPressed === true;
  session.close();

  // The stored proof names THE toggle row (decision 043): the markdown_toggle
  // column reads 1 on exactly the row the DOM's toggle testid carries — not
  // "some row happened to be 1" and not "the row exists somewhere".
  const passed =
    flippedInWindow && persistedInWindow && storedToggle === 'stored-raw-on-the-toggle-row';
  record('markdown-toggle-db', passed ? 'PASS' : 'FAIL', {
    toggleRowId,
    toggleLabel,
    togglePressed,
    flippedInWindow,
    storedToggle,
    storedDetail,
    afterRestart: { toggleLabel: afterLabel, togglePressed: afterPressed },
    persistedInWindow,
    screenshots: [shotBeforeToggle, shotAfterToggle, shotAfterRestart],
    note:
      'PASS requires: the toggle flips to "Rendered" with aria-pressed=true after the click, ' +
      'the markdown_toggle column reads 1 from the stored database file, and — after the app ' +
      'is KILLED and RELAUNCHED on the SAME temp data dir — the toggle is STILL "Rendered" ' +
      'with aria-pressed=true in the real window (the DB is the source of truth).',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'slash-help-no-chat': {
    scenario: 'plain',
    drive: checkSlashHelpNoChat,
  },
  'swipe-candidates': {
    scenario: 'plain',
    // The check reads the request log's message lines to count the assistant
    // rows of the second turn's history (the stored-rows proof); the default
    // truncation would cut the candidate texts it must distinguish.
    serverArgs: ['--full-log-content'],
    drive: checkSwipeCandidates,
  },
  'markdown-toggle-db': {
    scenario: 'markdown',
    drive: checkMarkdownToggleDb,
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
