/**
 * Drive the BUILT Kleio desktop app through the stage 3d item 7 real-window
 * checks over Chrome DevTools Protocol. This follows `verify-3c-window.mjs`
 * exactly as its model, plus the `appEnv` / `preLaunch` hooks from
 * `verify-3a-window.mjs`: build, launch with a temp HOME / XDG_RUNTIME_DIR /
 * KLEIO_DATA_DIR, poll http://127.0.0.1:N/json, raw WebSocket CDP, real
 * Input.dispatchMouseEvent / Input.dispatchKeyEvent only — never
 * element.click() — Runtime.evaluate for state snapshots, screenshots into a
 * shots dir, named checks, PASS/FAIL only when observed, NOT OBSERVED when
 * not.
 *
 * THE CHECKS (stage 3d item 7: real-window verification with the fake model)
 *
 * - text-loop: against the `loop-text` scenario the model streams the same
 *   short sentence over and over. The core's short-repeat detector must
 *   abort the stream mid-reply, keep the partial text the user saw, end the
 *   turn back to Ready, and the fake server's log must show the stream
 *   ended EARLY (disconnected=true) — the stream was cut, not drained.
 *   HONEST NOTE: the live window does NOT render a loop stop notice — the
 *   notice rides the turn-finished event but the chat store ignores it
 *   (recorded as a mismatch in the stage 3d report, not asserted here).
 * - trim-next-request: after a loop stop, send a SECOND message. The core
 *   trims the loop-marked tail before it goes on the wire, so the fake
 *   server's log for the later request must carry the assistant line with
 *   the `[repetition removed]` marker and only ONE 'this is a test'
 *   occurrence — the repeating tail is NOT sent again.
 * - tool-loop: against the `loop-tool` scenario (dev gate OPEN, so the echo
 *   tool is advertised) every model step asks the SAME echo call with the
 *   SAME arguments. The first two asks show an approval banner and run; the
 *   THIRD must NOT run — no third banner, the turn ends Ready, and the
 *   server log shows exactly three chat requests (0, 1 and 2 tool results)
 *   with NO fourth request. The skipped call leaves no live UI line (no
 *   tool-call-started event is emitted for it); the honest observation is
 *   the absence of the third banner plus the log proof.
 * - settings-off: a PRE-WRITTEN settings file (the startup path's own load)
 *   turns loop detection OFF; the SAME loop-text scenario must then run to
 *   completion — the full 40-repeat reply is visible and the log shows the
 *   stream drained (disconnected=false).
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts`. One process per
 * check in a fresh temp folder, exactly as the 3c driver. Screenshots go to
 * `KLEIO_3D_SHOT_DIR` (default docs/screenshots/stage-3d) and the server
 * logs are copied into the shot dir before the temp folder is removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * lints it but never runs it.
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
const SHOT_DIR =
  process.env.KLEIO_3D_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-3d');
/** The checks, in the order the spec lists them. */
const ALL_CHECKS = ['text-loop', 'trim-next-request', 'tool-loop', 'settings-off'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-3c-window.mjs)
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
 * the transcript (roles, content, incomplete markers), the approval banners
 * and their approve buttons, the tool-call lines, and the error banner.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  hasSend: !!document.querySelector('button.send'),
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    var content = m.querySelector('.message-content');
    return {
      role: m.classList.contains('message-user') ? 'user'
           : m.classList.contains('message-assistant') ? 'assistant'
           : m.classList.contains('message-local_note') ? 'note' : 'unknown',
      incomplete: m.getAttribute('data-incomplete') === 'true',
      content: content ? content.textContent : '',
    };
  }),
  approvals: Array.prototype.map.call(document.querySelectorAll('.approval-banner'), function (b) {
    return {
      text: (b.textContent || '').slice(0, 200),
      hasApprove: !!b.querySelector('.approval-approve'),
      hasDeny: !!b.querySelector('.approval-deny'),
    };
  }),
  toolLines: Array.prototype.map.call(document.querySelectorAll('[data-testid="tool-call-line"]'), function (l) {
    return l.getAttribute('data-status');
  }),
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
  const path = `${SHOT_DIR}/kleio-3d-${name}.png`;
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

/**
 * Approve the one visible approval banner with a real click, and wait until
 * the banner is gone (the core answered and the UI dropped it).
 */
async function approveBanner(send, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await state(send);
    if (current.approvals.length > 0) {
      await rawClick(send, '.approval-approve', null);
      // Wait for the banner to disappear (the answer reached the core).
      const gone = await waitFor(send, (s) => s.approvals.length === 0, 20000);
      return gone;
    }
    await sleep(250);
  }
  return state(send);
}

/** The server log of this run, read from the run's temp base dir. */
function serverLog(base) {
  try {
    return readFileSync(join(base, 'server.log'), 'utf-8');
  } catch {
    return '';
  }
}

/** Count the occurrences of `needle` in `haystack` (overlapping-safe, literal). */
function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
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
 * kills both and removes the temp folder. The `preLaunch` hook runs BEFORE
 * the first app start (the settings-off check writes its settings.json
 * there, so the main process's startup path loads it on the FIRST launch).
 */
async function runScenario(
  name,
  { scenario, serverArgs = [], appEnv: extraAppEnv = {}, preLaunch, drive },
) {
  const base = mkdtempSync(join(tmpdir(), `kleio-3d-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });
  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 3a/3b/3c drivers never use (9400s/9600s/9700s): a parallel run cannot
  // collide with them. Computed BEFORE preLaunch so the hook can write a
  // settings file whose baseUrl points at the server this run starts.
  const port = 9800 + (ALL_CHECKS.indexOf(name) + 1) * 7;
  preLaunch?.({ home, runtime, data, port });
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
  // kills whichever app is alive.
  let currentApp = app;
  let currentClose = close;
  try {
    await drive({
      send,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      port,
      home,
      runtime,
      data,
      base,
      logs,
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
      copyFileSync(join(base, 'server.log'), `${SHOT_DIR}/kleio-3d-${name}-server.log`);
    } catch {
      /* nothing to copy */
    }
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/** The loop unit the fake server streams (must match its LOOP_TEXT_UNIT). */
const LOOP_UNIT = 'this is a test. ';
/** The loop-text scenario's full reply is 40 repeats of the unit. */
const LOOP_REPEATS = 40;
/**
 * The FULL scripted loop-text stream is 84 frames: the role frame, 40
 * repeats x 2 fragments, the stop frame, the usage frame and [DONE]. A
 * stream the detector CUT carries only the frames that landed before the
 * abort; the count is what tells a cut from a drained stream (the
 * `disconnected` flag alone cannot — see checkTextLoop's note).
 */
const FULL_LOOP_FRAMES = 84;

/**
 * Check 1 — text-loop: the `loop-text` scenario streams the same short
 * sentence over and over; the core's short-repeat detector must abort the
 * stream mid-reply and keep the partial. The proof is the FRAME COUNT the
 * server logged: a cut stream carries far fewer frames than the full 84
 * (the abort closes the connection mid-stream), a drained one carries all.
 * The `disconnected` flag alone is NOT the proof — the client's own SSE
 * reader cancels its reader on normal completion too, so the flag is true
 * for both a cut and a drained stream; the frame count is what differs.
 */
async function checkTextLoop(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  await sendAndWait(send, 'say the test sentence');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 60000);

  const at = await state(send);
  const assistant = at.messages.filter((m) => m.role === 'assistant');
  const lastContent = assistant.at(-1)?.content ?? '';
  const occurrences = countOccurrences(lastContent, LOOP_UNIT);
  // The detector must have aborted WELL before the scripted 40 repeats: a
  // full stream would carry 40 occurrences, a stopped one far fewer.
  const partialVisible = occurrences > 0 && occurrences < LOOP_REPEATS;
  const turnReady = at.status === 'Ready' && !at.hasStop;
  const shotStop = await screenshot(send, 'text-loop-1-after-stop');

  // The proof on the wire: the stream was cut, not drained. The fake server
  // logs `loop-text stream finished: sent=N ...` — the FULL scripted reply
  // is 84 frames (40 repeats x 2 fragments + the role frame + stop + usage
  // + [DONE]); a cut stream carries only the frames that landed before the
  // abort. The frame count is the discriminator (see the note above).
  const log = serverLog(ctx.base);
  const sentMatch = /loop-text stream finished: sent=(\d+)/.exec(log);
  const sent = sentMatch === null ? -1 : Number(sentMatch[1]);
  const cutEarly = sent > 0 && sent < FULL_LOOP_FRAMES;

  const passed = partialVisible && turnReady && cutEarly;
  record('text-loop', passed ? 'PASS' : 'FAIL', {
    partialVisible,
    occurrences,
    turnReady,
    sent,
    fullLoopFrames: FULL_LOOP_FRAMES,
    cutEarly,
    contentHead: lastContent.slice(0, 120),
    screenshots: [shotStop],
    note:
      'PASS requires: the partial repeating text is visible, the turn ends Ready, and the ' +
      'fake server log shows the loop-text stream cut EARLY (sent < the full 84 frames). ' +
      'HONEST NOTE: the live window renders NO loop stop notice — the notice rides ' +
      'turn-finished but the chat store ignores it (a recorded mismatch, not asserted).',
  });
}

/**
 * Check 2 — trim-next-request: after a loop stop, send a SECOND message.
 * The core trims the loop-marked tail before it goes on the wire, so the
 * fake server's log for the later request must carry the assistant line with
 * the `[repetition removed]` marker and only ONE 'this is a test' occurrence.
 */
async function checkTrimNextRequest(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // --- Turn 1: the loop stop. ---
  await sendAndWait(send, 'say the test sentence');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 60000);
  const afterStop = await state(send);
  const stoppedPartial = afterStop.messages.some(
    (m) => m.role === 'assistant' && countOccurrences(m.content, LOOP_UNIT) > 0,
  );
  const shotAfterStop = await screenshot(send, 'trim-1-after-stop');

  // --- Turn 2: the NEXT message must go out with the TRIMMED history. ---
  await sendAndWait(send, 'and again please');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 60000);
  const shotAfterSecond = await screenshot(send, 'trim-2-after-second');

  // --- The proof on the wire: the later request carries the trimmed line. ---
  const log = serverLog(ctx.base);
  const lines = log
    .split('\n')
    .filter((line) => line.includes('chat request #') && line.includes('assistant: "'));
  // The trimmed line: the assistant message the core stored carries the
  // marker, and the trim cut the repeating tail, so the logged line shows
  // the marker and at most ONE occurrence of the unit (the remnant).
  const trimmedLines = lines.filter((line) => line.includes('[repetition removed]'));
  const anyFullLoop = lines.some((line) => countOccurrences(line, LOOP_UNIT) >= LOOP_REPEATS);
  // The second user message must actually have been sent (the log carries it).
  const secondSent = log.includes('and again please');

  const passed = stoppedPartial && trimmedLines.length > 0 && !anyFullLoop && secondSent;
  record('trim-next-request', passed ? 'PASS' : 'FAIL', {
    stoppedPartial,
    secondSent,
    trimmedAssistantLines: trimmedLines.length,
    anyFullLoop,
    trimmedLines: trimmedLines.map((line) => line.slice(0, 220)),
    screenshots: [shotAfterStop, shotAfterSecond],
    note:
      'PASS requires: the first turn stopped with a visible partial, the SECOND message was ' +
      'sent, and the fake server log shows the later request carrying the assistant line with ' +
      'the [repetition removed] marker and never the full 40-repeat loop.',
  });
}

/**
 * Check 3 — tool-loop: the `loop-tool` scenario (dev gate OPEN) asks the
 * SAME echo call with the SAME arguments on every step. The first two asks
 * show an approval banner and run; the THIRD must NOT run — no third banner,
 * the turn ends Ready, and the server log shows exactly three chat requests
 * (0, 1 and 2 tool results) with NO fourth request.
 */
async function checkToolLoop(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  await sendAndWait(send, 'call echo twice');

  // --- Banner 1: approve, the call runs, the model asks AGAIN. ---
  const atBanner1 = await waitFor(send, (s) => s.approvals.length > 0, 30000);
  const banner1Shown = atBanner1.approvals.length === 1;
  const shotBanner1 = await screenshot(send, 'tool-loop-1-banner-1');
  await approveBanner(send);

  // --- Banner 2: approve, the call runs, the model asks a THIRD time. ---
  const atBanner2 = await waitFor(send, (s) => s.approvals.length > 0, 30000);
  const banner2Shown = atBanner2.approvals.length === 1;
  const shotBanner2 = await screenshot(send, 'tool-loop-2-banner-2');
  await approveBanner(send);

  // --- The third ask must NOT run: the turn ends, NO third banner. Wait
  // generously — a wrongly-running third call would show a banner here. ---
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 60000);
  // Give any wrongly-appearing third banner time to surface before judging.
  await sleep(3000);
  const atLate = await state(send);
  const shotAfter = await screenshot(send, 'tool-loop-3-after-turn');

  const noThirdBanner = atLate.approvals.length === 0;
  const turnReady = atLate.status === 'Ready' && !atLate.hasStop;

  // --- The proof on the wire: exactly three chat requests, toolResults
  // 0, 1 and 2, and NO fourth request. ---
  const log = serverLog(ctx.base);
  const requestLines = log.split('\n').filter((line) => /chat request #\d+: scenario=/.test(line));
  const toolResultsOf = (line) => {
    const match = /toolResults=(\d+)/.exec(line);
    return match === null ? -1 : Number(match[1]);
  };
  const toolResultsSeen = requestLines.map(toolResultsOf);
  const requestCount = requestLines.length;
  const thirdCallAsked = log.includes('loop-tool step (call call-e2e-loop-3) finished');
  // The skipped call leaves no tool-call-started event, so the live UI shows
  // no line for it: the honest observation is the log, not the DOM.
  const noFourthRequest = !requestLines.some((line) => /chat request #4:/.test(line));

  const passed =
    banner1Shown &&
    banner2Shown &&
    noThirdBanner &&
    turnReady &&
    requestCount === 3 &&
    toolResultsSeen[0] === 0 &&
    toolResultsSeen[1] === 1 &&
    toolResultsSeen[2] === 2 &&
    thirdCallAsked &&
    noFourthRequest;
  record('tool-loop', passed ? 'PASS' : 'FAIL', {
    banner1Shown,
    banner2Shown,
    noThirdBanner,
    turnReady,
    requestCount,
    toolResultsSeen,
    thirdCallAsked,
    noFourthRequest,
    toolLines: atLate.toolLines,
    screenshots: [shotBanner1, shotBanner2, shotAfter],
    note:
      'PASS requires: two approval banners appear and are answered, NO third banner appears, ' +
      'the turn ends Ready, and the server log shows exactly three chat requests carrying 0, ' +
      '1 and 2 tool results with the third echo ask (call-e2e-loop-3) and NO fourth request — ' +
      'the third call was NOT run. The skipped call leaves no live UI line (no ' +
      'tool-call-started event is emitted for it), so the log is the proof.',
  });
}

/**
 * Check 4 — settings-off: a PRE-WRITTEN settings file turns loop detection
 * OFF; the SAME loop-text scenario must then run to completion — the full
 * 40-repeat reply is visible and the log shows the stream drained.
 */
async function checkSettingsOff(ctx) {
  const { send } = ctx;
  // NO configureFakeServer: the settings file pre-written by `preLaunch`
  // already carries this run's baseUrl (the same port the drive context is
  // given), and the main process loads it through its own startup path.
  // The proof below includes the wire check: the first send must reach THIS
  // server (the log carries the request), which only works if the file was
  // really read and applied.
  await sendAndWait(send, 'say the test sentence');
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 120000);

  const at = await state(send);
  const assistant = at.messages.filter((m) => m.role === 'assistant');
  const lastContent = assistant.at(-1)?.content ?? '';
  const occurrences = countOccurrences(lastContent, LOOP_UNIT);
  // With detection OFF the whole scripted reply streams: every repeat lands.
  const fullStreamVisible = occurrences >= LOOP_REPEATS;
  const turnReady = at.status === 'Ready' && !at.hasStop;
  const shotFull = await screenshot(send, 'settings-off-1-full-reply');

  // The proof on the wire: the stream ran to its LAST frame (sent = the full
  // 84) — nothing aborted it — and the request actually reached THIS server,
  // which only works if the pre-written settings file was read and applied at
  // startup. The frame count is the discriminator: the client's SSE reader
  // cancels its reader on normal completion too, so `disconnected` is true
  // for both a cut and a drained stream (see checkTextLoop's note); only the
  // count tells them apart.
  const log = serverLog(ctx.base);
  const sentMatch = /loop-text stream finished: sent=(\d+)/.exec(log);
  const sent = sentMatch === null ? -1 : Number(sentMatch[1]);
  const ranToLastFrame = sent >= FULL_LOOP_FRAMES;
  const reachedThisServer = log.includes('say the test sentence');

  const passed = fullStreamVisible && turnReady && ranToLastFrame && reachedThisServer;
  record('settings-off', passed ? 'PASS' : 'FAIL', {
    fullStreamVisible,
    occurrences,
    turnReady,
    sent,
    fullLoopFrames: FULL_LOOP_FRAMES,
    ranToLastFrame,
    reachedThisServer,
    contentHead: lastContent.slice(0, 120),
    screenshots: [shotFull],
    note:
      'PASS requires: with loopDetectionEnabled=false pre-written in the settings file (the ' +
      'main process startup path loads it), the SAME loop-text scenario runs to completion — ' +
      'the full 40-repeat reply is visible, the turn is Ready, and the stream ran to its ' +
      'last frame (sent = the full 84).',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

/**
 * The persisted settings shape the settings-off check pre-writes. The
 * provider type is the only one `providerTypeSchema` accepts
 * ('openai-compatible', packages/protocol/src/ids.ts) and the model must be
 * one the fake server lists, so the startup apply-settings validates.
 */
function settingsJsonFor(baseUrl) {
  return JSON.stringify(
    {
      provider: {
        id: 'e2e-provider',
        name: 'E2E provider',
        type: 'openai-compatible',
        baseUrl,
      },
      model: 'kleio-e2e-tools-8b',
      loopDetectionEnabled: false,
    },
    null,
    2,
  );
}

const CHECKS = {
  'text-loop': {
    scenario: 'loop-text',
    drive: checkTextLoop,
  },
  'trim-next-request': {
    scenario: 'loop-text',
    drive: checkTrimNextRequest,
  },
  'tool-loop': {
    scenario: 'loop-tool',
    // The echo tool is only advertised when the dev gate is OPEN (decision
    // 008: KLEIO_DEV_TOOLS=1 AND a positive KLEIO_DEV_TOOLS_PORT), so the
    // tool-loop check supplies the gate. Port 9957 is never used by another
    // driver (the 3a/3b/3c/3-fix drivers use 9457/9557/9657/9757).
    appEnv: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9957' },
    drive: checkToolLoop,
  },
  'settings-off': {
    scenario: 'loop-text',
    // The settings file must exist BEFORE the first app start so the main
    // process's startup path loads it (a missing file sends no apply-settings
    // at all). `preLaunch` receives the run's own port (the same formula
    // runScenario uses), so the pre-written baseUrl is the server this check
    // actually starts — no guessing, no drift between the two formulas.
    preLaunch: ({ home, port }) => {
      const dir = join(home, '.config', 'kleio');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'settings.json'), settingsJsonFor(`http://127.0.0.1:${port}/v1`));
    },
    drive: checkSettingsOff,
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
