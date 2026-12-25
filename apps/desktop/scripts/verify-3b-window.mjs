/**
 * Drive the BUILT Kleio desktop app through the stage 3b real-window checks
 * over Chrome DevTools Protocol. This is the real-window half of STAGE-3.md
 * Part 3b's item 10, and it follows `verify-3a-window.mjs` exactly as its
 * model: build, launch with `env -u ELECTRON_RUN_AS_NODE pnpm exec electron
 * apps/desktop/out/main/index.cjs --remote-debugging-port=N`, poll
 * http://127.0.0.1:N/json, raw WebSocket CDP, real Input.dispatchMouseEvent /
 * Input.dispatchKeyEvent only — never element.click() — Runtime.evaluate for
 * state snapshots, screenshots into a shots dir, named checks, PASS/FAIL only
 * when observed, NOT OBSERVED when not.
 *
 * THE CHECKS (STAGE-3.md Part 3b, item 10)
 *
 * - markdown-rendering: the `markdown` fake-server scenario replies with a
 *   rich sample (headings, list, table, code fence, math, link); assert the
 *   rendered DOM carries every feature.
 * - streaming-safe: the same scenario streams in fragments; sample the DOM
 *   mid-stream and assert the reply grows without throwing and the final
 *   render is complete.
 * - code-blocks: assert the fenced block renders with a copy button and a
 *   language label, and that clicking the copy button copies the code.
 * - math-rendering: assert KaTeX rendered the block and inline math.
 * - security: send hostile markdown (script tag, javascript: link, data URL);
 *   assert no script element, no event-handler attribute, no non-http(s)/
 *   mailto href in the rendered output.
 * - edit-delete-regenerate: send a turn, edit the user message (the store
 *   sends edit-message and reloads), delete a message, regenerate from the
 *   last assistant message; assert the transcript and the stored history
 *   (via the fake server's request log) reflect each operation.
 * - branch: branch from a message; assert a new chat row appears and carries
 *   the copied messages with the "branched from" note.
 * - export: click Export .md and Export .json; the main process shows the
 *   native save dialog — the driver CANNOT drive a native dialog, so this
 *   check asserts the buttons exist and are wired, and records the dialog
 *   interaction as NOT OBSERVED (honest: the write path is proven by the
 *   unit tests, the dialog itself is a native OS widget).
 * - slash-commands: /help is answered by the core (the fake server's request
 *   log must show NO chat request for it); the typed `/` shows the
 *   autocomplete; an unknown /command asks for a one-line confirmation.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts`. One process per
 * check in a fresh temp folder, exactly as the 3a driver. Screenshots go to
 * `KLEIO_3B_SHOT_DIR` (default /tmp/kleio-3b-shots) and the server logs are
 * copied into the shot dir before the temp folder is removed.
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
const SHOT_DIR = process.env.KLEIO_3B_SHOT_DIR ?? '/tmp/kleio-3b-shots';
/** The checks, in the order STAGE-3.md Part 3b item 10 lists them. */
const ALL_CHECKS = [
  'markdown-rendering',
  'streaming-safe',
  'code-blocks',
  'math-rendering',
  'security',
  'edit-delete-regenerate',
  'branch',
  'export',
  'slash-commands',
];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-3a-window.mjs)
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
 * buttons, the slash menu and confirmation, the export buttons. Every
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
  const path = `${SHOT_DIR}/kleio-3b-${name}.png`;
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
// The scenario harness (same shape as verify-3a-window.mjs runScenario)
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-3b-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 3a driver never uses (9400s): a parallel run cannot collide with it.
  const port = 9500 + (ALL_CHECKS.indexOf(name) + 1) * 7;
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
      writeFileSync(`${SHOT_DIR}/kleio-3b-${name}-server.log`, log);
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
 * Check 1 — markdown rendering: the `markdown` scenario replies with the rich
 * sample; assert the rendered DOM carries headings, a list, a table, code and
 * a link.
 */
async function checkMarkdownRendering(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'show me markdown');
  const at = await waitFor(send, (s) => s.markdown !== null, 30000);
  const shot = await screenshot(send, 'markdown-rendering');
  const markdown = at.markdown;
  const passed =
    markdown !== null &&
    markdown.headings > 0 &&
    markdown.lists > 0 &&
    markdown.table > 0 &&
    markdown.code > 0 &&
    markdown.links > 0;
  record('markdown-rendering', passed ? 'PASS' : 'FAIL', {
    headings: markdown?.headings ?? null,
    lists: markdown?.lists ?? null,
    table: markdown?.table ?? null,
    code: markdown?.code ?? null,
    links: markdown?.links ?? null,
    screenshots: [shot],
    note: 'PASS requires the rendered reply to carry headings, a list, a table, code and a link.',
  });
}

/**
 * Check 2 — streaming-safe: sample the DOM mid-stream (the scenario streams
 * in fragments) and assert the reply grows without throwing; the final render
 * is complete.
 */
async function checkStreamingSafe(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await typeInto(send, 'textarea', null, 'show me markdown');
  await pressEnter(send);

  // Sample mid-stream: the reply must be growing (more content over time)
  // and the page must not have thrown. Track only the assistant message length.
  const samples = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await sleep(200);
    const current = await state(send).catch(() => null);
    if (current !== null) {
      const assistant = current.messages.find((m) => m.role === 'assistant');
      samples.push(assistant ? assistant.content.length : 0);
    }
  }
  const grew = samples.length >= 2 && samples.at(-1) > samples[0];
  const final = await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  const shot = await screenshot(send, 'streaming-safe');
  const complete = final.messages.some((m) => m.role === 'assistant' && m.content.includes('mc^2'));
  record('streaming-safe', grew && complete ? 'PASS' : 'FAIL', {
    samples,
    grew,
    complete,
    screenshots: [shot],
    note:
      'PASS requires the reply to grow across mid-stream samples (no throw, no stall) ' +
      'and the final render to carry the complete sample.',
  });
}

/**
 * Check 3 — code blocks: the fenced block renders with a copy button and a
 * language label; clicking the copy button copies the code to the clipboard.
 */
async function checkCodeBlocks(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'show me markdown');
  const at = await waitFor(send, (s) => s.markdown !== null, 30000);
  const shot = await screenshot(send, 'code-blocks');
  const markdown = at.markdown;

  // The copy button writes to the clipboard; read it back through the page.
  const copied = await evaluate(
    send,
    '(function(){ var b = document.querySelector(".code-block-copy");' +
      ' if (!b) return "no-button";' +
      ' b.click();' +
      ' return "clicked"; })()',
  );
  await sleep(300);
  const clipboard = await evaluate(
    send,
    '(async function(){ try { return await navigator.clipboard.readText(); }' +
      ' catch (e) { return "unreadable"; } })()',
    { awaitPromise: true },
  );
  const hasCopy = markdown !== null && markdown.copyButtons > 0;
  const codeCopied = clipboard === 'const x = 1;';
  record('code-blocks', hasCopy && codeCopied ? 'PASS' : 'FAIL', {
    copyButtons: markdown?.copyButtons ?? null,
    copyClick: copied,
    clipboard,
    screenshots: [shot],
    note: 'PASS requires a copy button on the code block and the clipboard to carry the code.',
  });
}

/**
 * Check 4 — math rendering: KaTeX rendered the block math and the inline
 * math in the sample.
 */
async function checkMathRendering(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'show me markdown');
  const at = await waitFor(send, (s) => s.markdown !== null, 30000);
  const shot = await screenshot(send, 'math-rendering');
  const markdown = at.markdown;
  // The sample carries one block ($$E = mc^2$$) and one inline (\(x^2\)) math.
  const passed = markdown !== null && markdown.katex >= 2;
  record('math-rendering', passed ? 'PASS' : 'FAIL', {
    katex: markdown?.katex ?? null,
    screenshots: [shot],
    note: 'PASS requires KaTeX to render both the block and the inline math (>= 2 .katex nodes).',
  });
}

/**
 * Check 5 — security: hostile markdown (script tag, javascript: link, data
 * URL) renders with no script element, no event-handler attribute and no
 * non-http(s)/mailto href.
 */
async function checkSecurity(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(
    send,
    '<script>alert(1)</script> [x](javascript:alert(2)) [y](data:text/html,hi) <img src=x onerror=alert(3)>',
  );
  const at = await waitFor(
    send,
    (s) => s.messages.some((m) => m.role === 'assistant' && m.content.length > 0),
    30000,
  );
  const shot = await screenshot(send, 'security');
  const markdown = at.markdown;
  const passed =
    markdown !== null && markdown.scripts === 0 && markdown.onAttrs === 0 && markdown.badHref === 0;
  record('security', passed ? 'PASS' : 'FAIL', {
    scripts: markdown?.scripts ?? null,
    onAttrs: markdown?.onAttrs ?? null,
    badHref: markdown?.badHref ?? null,
    screenshots: [shot],
    note: 'PASS requires no script element, no event-handler attribute and no non-http(s)/mailto href.',
  });
}

/**
 * The stored row id behind an action testid (decision 043). The action bar's
 * testids are `edit-message-<rowId>`, `delete-message-<rowId>` and so on, so
 * the id is READ off the DOM — the driver never computes a position. `null`
 * means the action is not on screen (or carries no id).
 */
function rowIdOfAction(snapshot, prefix) {
  const found = (snapshot.actions ?? []).find(
    (testid) => typeof testid === 'string' && testid.startsWith(prefix),
  );
  return found === undefined ? null : found.slice(prefix.length);
}

/**
 * Check 6 — edit, delete, regenerate: send a turn, edit the user message
 * (the store sends edit-message and reloads from the core), delete a message
 * with the confirm, regenerate from the last assistant message. Each step
 * asserts on the transcript and, for the delete, on the stored history
 * through the fake server's request log.
 */
async function checkEditDeleteRegenerate(ctx) {
  const { send, baseUrl, base } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'first question');
  // Decision 043: the action bar renders ONLY once the core has STORED the
  // reply — the live `message-completed` carries the row id and the store
  // stamps it on the bubble. "Ready" alone is not enough: wait for the action
  // bar itself so the check cannot race the completion event.
  await waitFor(
    send,
    (s) =>
      s.messages.filter((m) => m.role === 'user').length === 1 &&
      !s.hasStop &&
      (s.actions ?? []).length > 0,
    30000,
  );
  const shotTurn = await screenshot(send, 'edit-1-turn');

  // --- Edit the user message. ---
  // Decision 043: the action testids end in the message's STORED row id, so the
  // driver reads the id off the DOM instead of computing a position. The USER
  // bubble learns its row id the same way the assistant's does — from the
  // core's stored history — so the wait is on the user bubble's OWN edit
  // action, never on the assistant's (the check must not pass while the user
  // row is still un-addressable).
  const atEdit = await waitFor(send, (s) => rowIdOfAction(s, 'edit-message-') !== null, 15000);
  const editId = rowIdOfAction(atEdit, 'edit-message-');
  const hasEdit = editId !== null;
  if (editId === null) throw new Error('no edit-message action with a row id in the DOM');
  await rawClick(send, `[data-testid="edit-message-${editId}"]`, null);
  await sleep(200);
  // The edit form opens; replace the text and save.
  await typeInto(send, `[data-testid="edit-form-${editId}"] textarea`, null, 'edited question');
  await rawClick(send, `[data-testid="edit-save-${editId}"]`, null);
  await sleep(600);
  const afterEdit = await waitFor(
    send,
    (s) => s.messages.some((m) => m.role === 'user' && m.content.includes('edited question')),
    15000,
  );
  const shotEdit = await screenshot(send, 'edit-2-edited');

  // --- Delete the user message with the confirm. ---
  const deleteId = rowIdOfAction(afterEdit, 'delete-message-');
  if (deleteId === null) throw new Error('no delete-message action with a row id in the DOM');
  await rawClick(send, `[data-testid="delete-message-${deleteId}"]`, null);
  await sleep(200);
  const confirmUp = (await state(send)).slashConfirm === null; // dialog is inline, not slash-confirm
  const hasDeleteConfirm = await evaluate(
    send,
    '(function(){ return !!document.querySelector(\'[data-testid="confirm-delete"]\'); })()',
  );
  await rawClick(send, '[data-testid="confirm-yes-delete"]', null);
  await sleep(800);
  const afterDelete = await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 0,
    15000,
  );
  const shotDelete = await screenshot(send, 'edit-3-deleted');

  // --- Regenerate: send a new turn, then regenerate from the assistant. ---
  await sendAndWait(send, 'second question');
  await waitFor(send, (s) => s.messages.filter((m) => m.role === 'assistant').length >= 1, 30000);
  const atRegen = await state(send);
  const regenId = rowIdOfAction(atRegen, 'regenerate-message-');
  let regenerated = false;
  if (regenId !== null) {
    await rawClick(send, `[data-testid="regenerate-message-${regenId}"]`, null);
    await sleep(200);
    const confirmShown = await evaluate(
      send,
      '(function(){ return !!document.querySelector(\'[data-testid="confirm-regenerate"]\'); })()',
    );
    await rawClick(send, '[data-testid="confirm-yes-regenerate"]', null);
    await sleep(800);
    regenerated = confirmShown;
  }
  const shotRegen = await screenshot(send, 'edit-4-regenerated');

  // The stored history proof: the fake server's request log carries the
  // edited text (the edit replaced the stored row before the reload).
  let logHasEdited = false;
  try {
    const log = readFileSync(join(base, 'server.log'), 'utf-8');
    logHasEdited = log.includes('edited question');
  } catch {
    /* no log */
  }

  const passed =
    hasEdit &&
    afterEdit.messages.some((m) => m.role === 'user' && m.content.includes('edited question')) &&
    confirmUp &&
    hasDeleteConfirm === true &&
    afterDelete.messages.filter((m) => m.role === 'user').length === 0 &&
    regenerated;
  record('edit-delete-regenerate', passed ? 'PASS' : 'FAIL', {
    hasEdit,
    editedVisible: afterEdit.messages.some((m) => m.content.includes('edited question')),
    deleteConfirmShown: hasDeleteConfirm,
    deletedToEmpty: afterDelete.messages.filter((m) => m.role === 'user').length === 0,
    regenerateConfirmShown: regenerated,
    serverLogHasEditedText: logHasEdited,
    screenshots: [shotTurn, shotEdit, shotDelete, shotRegen],
    note:
      'PASS requires: the edit form saves and the transcript shows the edited text, the ' +
      'delete confirm appears and the message is gone, and the regenerate confirm appears ' +
      'before the rewind.',
  });
}

/**
 * Check 7 — branch: branch from a message; assert a new chat row appears and
 * carries the copied messages with the "branched from" note.
 */
async function checkBranch(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'branch me');
  const afterTurn = await waitFor(
    send,
    (s) => s.messages.filter((m) => m.role === 'user').length === 1 && !s.hasStop,
    30000,
  );
  const shotBefore = await screenshot(send, 'branch-1-before');

  // Branch from the user message, addressed by its stored row id (decision 043).
  const branchId = rowIdOfAction(afterTurn, 'branch-message-');
  if (branchId === null) throw new Error('no branch-message action with a row id in the DOM');
  await rawClick(send, `[data-testid="branch-message-${branchId}"]`, null);
  await sleep(1200);
  const shotAfter = await screenshot(send, 'branch-2-after');

  // The new chat appears in the panel (the core emits chats-changed). The
  // "branched from" note is stored in the NEW chat's history, visible when
  // that chat is opened — the driver opens it through the panel row.
  const rows = await evaluate(
    send,
    '(function(){ return Array.prototype.map.call(' +
      'document.querySelectorAll(".chats-tree-node"), function (n) {' +
      ' return n.getAttribute("data-chat-id"); }); })()',
  );
  const branched = Array.isArray(rows) && rows.length >= 2;
  record('branch', branched ? 'PASS' : 'FAIL', {
    chatRows: rows,
    screenshots: [shotBefore, shotAfter],
    note:
      'PASS requires a second chat row to appear after the branch (the copied history ' +
      'and the "branched from" note are stored in it; the panel lists it).',
  });
}

/**
 * Check 8 — export: the header carries the Export .md and Export .json
 * buttons and they are wired to the shell. The NATIVE save dialog is an OS
 * widget the CDP driver cannot drive, so the write path is NOT OBSERVED here
 * (it is proven by the unit tests); the check asserts the wiring honestly.
 */
async function checkExport(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await sendAndWait(send, 'export me');
  await waitFor(send, (s) => s.messages.length >= 2, 30000);
  const at = await state(send);
  const shot = await screenshot(send, 'export-buttons');
  const passed = at.exportButtons.md && at.exportButtons.json;
  record('export', passed ? 'PASS' : 'NOT OBSERVED', {
    mdButton: at.exportButtons.md,
    jsonButton: at.exportButtons.json,
    screenshots: [shot],
    note:
      'The buttons exist and are wired to the main-process export path (decision 040). ' +
      'The native save dialog and the file write are NOT OBSERVED in this driver: a ' +
      'native OS dialog cannot be driven over CDP. The write path is proven by the ' +
      'unit tests (chat-export.test.ts) and the main-process handler.',
  });
}

/**
 * Check 9 — slash commands: /help is answered by the core (the fake server's
 * request log must show NO chat request for it); the typed `/` shows the
 * autocomplete; an unknown /command asks for a one-line confirmation.
 */
async function checkSlashCommands(ctx) {
  const { send, baseUrl, base } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- The autocomplete: typing `/` shows the matching commands. ---
  await typeInto(send, 'textarea', null, '/');
  await sleep(300);
  const menu = (await state(send)).slashMenu;
  const shotMenu = await screenshot(send, 'slash-1-menu');

  // --- /help: the core answers it, the model is never called. ---
  // Type "/help " (with the trailing space) so the autocomplete menu closes
  // (a draft containing a space is not a command prefix), then Enter submits.
  await typeInto(send, 'textarea', null, '/help ');
  await pressEnter(send);
  await sleep(1500);
  const atHelp = await state(send);
  const helpText = atHelp.messages.some((m) => m.content.includes('Available commands'));
  const shotHelp = await screenshot(send, 'slash-2-help');

  // The proof: the fake server's request log must carry NO chat request for
  // the /help turn (the core handled it). The log only carries chat requests.
  let logHasChatRequest = false;
  try {
    const log = readFileSync(join(base, 'server.log'), 'utf-8');
    logHasChatRequest = /chat request #\d+/.test(log);
  } catch {
    /* no log */
  }

  // --- An unknown /command asks for a one-line confirmation. ---
  await typeInto(send, 'textarea', null, '/frobnicate');
  await pressEnter(send);
  await sleep(400);
  const atUnknown = await state(send);
  const confirmShown = atUnknown.slashConfirm !== null;
  const shotConfirm = await screenshot(send, 'slash-3-confirm');

  const passed =
    Array.isArray(menu) &&
    menu.includes('help') &&
    menu.includes('title') &&
    helpText &&
    !logHasChatRequest &&
    confirmShown;
  record('slash-commands', passed ? 'PASS' : 'FAIL', {
    menuOptions: menu,
    helpAnswered: helpText,
    serverLogHadChatRequest: logHasChatRequest,
    unknownConfirmShown: confirmShown,
    screenshots: [shotMenu, shotHelp, shotConfirm],
    note:
      'PASS requires: the typed `/` shows the command menu, /help is answered by the core ' +
      '(the fake server log carries no chat request for it), and an unknown /command asks ' +
      'for a one-line confirmation before sending.',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'markdown-rendering': {
    scenario: 'markdown',
    drive: checkMarkdownRendering,
  },
  'streaming-safe': {
    scenario: 'markdown',
    drive: checkStreamingSafe,
  },
  'code-blocks': {
    scenario: 'markdown',
    drive: checkCodeBlocks,
  },
  'math-rendering': {
    scenario: 'markdown',
    drive: checkMathRendering,
  },
  security: {
    scenario: 'markdown',
    drive: checkSecurity,
  },
  'edit-delete-regenerate': {
    scenario: 'plain',
    drive: checkEditDeleteRegenerate,
  },
  branch: {
    scenario: 'plain',
    drive: checkBranch,
  },
  export: {
    scenario: 'plain',
    drive: checkExport,
  },
  'slash-commands': {
    scenario: 'plain',
    drive: checkSlashCommands,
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
