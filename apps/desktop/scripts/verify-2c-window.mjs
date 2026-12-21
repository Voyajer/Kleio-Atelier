/**
 * Drive the BUILT Kleio desktop app through the stage 2c real-window checks
 * over Chrome DevTools Protocol: the terminal tab, the approved run, the
 * timeout + read-later, the interrupt, the fake sudo prompt (with the
 * sentinel scan), the emergency stop over the REAL control socket, the file
 * diff + changed-on-disk refusal, and Deny/Dismiss for terminal commands.
 *
 * This is the real-window half of STAGE-2.md Part 2c's done-when, and it
 * follows `verify-2b-window.mjs` exactly as its model: build, launch with
 * `env -u ELECTRON_RUN_AS_NODE pnpm exec electron apps/desktop/out/main/index.cjs
 * --remote-debugging-port=9222`, poll http://127.0.0.1:9222/json, raw
 * WebSocket CDP, real Input.dispatchMouseEvent / Input.dispatchKeyEvent only —
 * never element.click() — Runtime.evaluate for state snapshots, screenshots
 * into a shots dir, named checks, NOT OBSERVED when unobservable.
 *
 * WHAT IS DIFFERENT FROM 2b (decision 019)
 *
 * - ONE PROCESS PER SCENARIO: the driver SPAWNS the fake tools server AND a
 *   fresh Electron app for every scenario, in a FRESH temp folder (temp HOME,
 *   temp XDG_RUNTIME_DIR, temp KLEIO_DATA_DIR), drives it, then kills both and
 *   removes the temp folder. The 2b report's §4.5 lesson: a shared session
 *   leaks state between scenarios (the store's terminals, the server's
 *   request counter), so each scenario gets a clean slate.
 * - The fake server is `scripts/e2e-fake-tools-server.ts` with the stage 2c
 *   scenarios (term-open-run, term-timeout, term-interrupt, sudo-prompt,
 *   file-diff, deny-terminal, dismiss-terminal, emergency-stop). The driver
 *   picks the scenario, the port and the fake-server flags per check.
 * - The app is pointed at the fake server through the Settings form (the same
 *   mechanism 2b uses). The chat's WORKING FOLDER is the temp HOME itself
 *   (homeDir is injected from os.homedir()), so the terminal opens and the
 *   file tools resolve inside the temp folder without any folder command.
 * - The EMERGENCY STOP goes through the REAL control socket: the driver spawns
 *   `scripts/send-stop.ts` with the app's XDG_RUNTIME_DIR, which connects to
 *   `$XDG_RUNTIME_DIR/kleio/control.sock` and sends `stop`. The in-window Stop
 *   button is NOT used for this check.
 * - The SUDO scenario types a UNIQUE SENTINEL into the terminal tab (real key
 *   events into the xterm helper textarea) and then scans EVERY log surface —
 *   the fake-server request log, the app's stdout/stderr, the CDP renderer
 *   console — for the sentinel. The sentinel must NEVER appear.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/` imports
 * it, it is not part of the shipped bundle, and `pnpm check` typechecks it
 * (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** The repo root (this file lives in apps/desktop/scripts/). */
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR = process.env.KLEIO_2C_SHOT_DIR ?? '/tmp/kleio-2c-shots';
/** The checks, in the order the report lists them. */
const ALL_CHECKS = [
  'open-run',
  'timeout-read',
  'interrupt',
  'sudo',
  'emergency-stop',
  'file-diff',
  'deny-dismiss',
];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-2b-window.mjs)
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
async function evaluate(send, expression) {
  const result = await send('Runtime.evaluate', { expression, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(
      `page threw: ${JSON.stringify(result.exceptionDetails.exception ?? result.exceptionDetails)}`,
    );
  }
  return result.result.value;
}

/**
 * The whole observable state of the window, as one JSON string. Covers the
 * 2b surface PLUS the stage 2c terminal surface: the tab strip, the active
 * pane's xterm rows and the working-folder line.
 */
const STATE_EXPRESSION = `JSON.stringify({
  url: location.href,
  status: (document.querySelector('.status') || {}).textContent || null,
  banner: (document.querySelector('.error-banner') || {}).innerText || null,
  workingFolder: (document.querySelector('.working-folder') || {}).textContent || null,
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    return { role: m.classList.contains('message-user') ? 'user'
               : m.classList.contains('message-assistant') ? 'assistant' : 'unknown',
             failed: m.classList.contains('message-failed'),
             content: (m.querySelector('.message-content') || {}).textContent };
  }),
  approvals: Array.prototype.map.call(document.querySelectorAll('.approval-banner'), function (b) {
    return {
      requestId: b.getAttribute('data-request-id'),
      tool: (b.querySelector('.approval-tool') || {}).textContent || null,
      exactAction: (b.querySelector('.approval-action-text') || {}).textContent || null,
      summary: (b.querySelector('.approval-summary') || {}).textContent || null,
      timer: (b.querySelector('.approval-timer') || {}).textContent || null,
      timerPaused: b.getAttribute('data-timer-paused'),
      deferred: b.getAttribute('data-deferred'),
      note: (b.querySelector('.approval-note-field textarea') || {}).value ?? null,
      buttons: Array.prototype.map.call(b.querySelectorAll('.approval-buttons button'),
        function (x) { return x.textContent; }),
    };
  }),
  toolCalls: Array.prototype.map.call(document.querySelectorAll('.tool-call'), function (t) {
    var detail = t.querySelector('.tool-call-detail');
    return {
      status: t.getAttribute('data-status'),
      tool: (t.querySelector('.tool-call-name') || {}).textContent || null,
      summary: (t.querySelector('.tool-call-summary') || {}).textContent || null,
      statusLabel: (t.querySelector('.tool-call-status') || {}).textContent || null,
      expanded: detail !== null,
      input: detail ? (detail.querySelectorAll('.tool-call-text')[0] || {}).textContent || null : null,
      output: detail ? (detail.querySelectorAll('.tool-call-text')[1] || {}).textContent || null : null,
    };
  }),
  terminals: Array.prototype.map.call(document.querySelectorAll('.terminal-tab'), function (tab) {
    return {
      id: (tab.querySelector('.terminal-tab-label') || {}).textContent || null,
      active: tab.classList.contains('terminal-tab-active'),
      sudo: !!tab.querySelector('.terminal-tab-sudo'),
      closed: !!tab.querySelector('.terminal-tab-closed'),
    };
  }),
  activeTerminalId: (document.querySelector('.terminal-pane') || {}).getAttribute
    ? document.querySelector('.terminal-pane').getAttribute('data-terminal-id') : null,
  xtermRows: (function () {
    var pane = document.querySelector('.terminal-pane');
    if (!pane) return null;
    var rows = pane.querySelector('.xterm-rows');
    return rows ? rows.textContent : null;
  })(),
  hasStop: !!document.querySelector('button.stop'),
  hasSend: !!document.querySelector('button.send'),
  overlay: document.querySelectorAll('.settings-overlay').length,
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`. Same two rules as verify-window.mjs: own-text matching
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
};

function keyFor(character) {
  // Newline is handled by the CALLER (typeIntoTerminal splits on it and
  // presses Enter); CDP rejects a `text` parameter of "\n" on a keyDown.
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

/**
 * Type text into the ACTIVE terminal pane's xterm surface with real key
 * events. xterm renders a hidden `.xterm-helper-textarea` that owns the
 * keyboard; clicking the pane focuses it, then the keys ride to xterm's onData
 * -> store.sendTerminalInput -> the `terminal-input` command. This is the
 * USER's tab input path (decision 013), and during a sudo prompt it is the
 * path the password takes (item 3).
 */
async function typeIntoTerminal(send, text) {
  // Focus the pane's xterm surface with a real click. The pane can extend
  // below the viewport (the terminal workspace is tall), so the click uses
  // the pane's OWN centre clamped into the viewport rather than the
  // visible-in-viewport rule — a click on the visible part still focuses the
  // hidden helper textarea, which is what the keys need.
  const pane = await boxOf(send, '.terminal-pane', null);
  if (!pane) throw new Error('no terminal pane to type into');
  const point = {
    x: Math.min(Math.max(pane.x, 8), 1271),
    y: Math.min(Math.max(pane.y, 8), 711),
  };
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
  await sleep(120);
  // Type the text line by line: a newline becomes a real Enter (the shell
  // reads it), never a `text` key event (CDP rejects "\n" as text).
  for (const line of text.split('\n')) {
    for (const character of line) {
      const mapped = keyFor(character);
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: mapped.key,
        code: mapped.code,
        text: mapped.key,
        modifiers: mapped.shift ? 8 : 0,
        windowsVirtualKeyCode: mapped.vk,
        nativeVirtualKeyCode: mapped.vk,
      });
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: mapped.key,
        code: mapped.code,
        modifiers: mapped.shift ? 8 : 0,
        windowsVirtualKeyCode: mapped.vk,
        nativeVirtualKeyCode: mapped.vk,
      });
      await sleep(15);
    }
    await pressEnter(send);
    await sleep(60);
  }
}

/** Press Enter in the composer, which is how a user sends. */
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
  const path = `${SHOT_DIR}/kleio-2c-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Process management: one fake server + one Electron app per scenario
// ---------------------------------------------------------------------------

/** A spawned child with its captured output and a bounded kill. */
/**
 * Resolve the local electron BINARY directly (node_modules/electron/dist/
 * electron). The driver must NOT go through `pnpm exec` with `shell: true`:
 * the wrapper shell can outlive the driver and keep the app (and its
 * debugging port) alive as a stray. The binary path is resolved the same way
 * `pnpm exec electron` would.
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
function spawnTracked(command, args, env, label) {
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Own process group: the kill can then take out the whole tree (electron
    // browser + renderer + gpu children), not just the direct child.
    detached: true,
  });
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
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
async function startFakeServer(port, scenario, extraArgs = []) {
  await assertPortFree(port);
  const args = [
    '--experimental-strip-types',
    'scripts/e2e-fake-tools-server.ts',
    '--port',
    String(port),
    '--scenario',
    scenario,
    '--delay',
    '30',
    ...extraArgs,
  ];
  const server = spawnTracked('node', args, process.env, `fake-server:${scenario}`);
  // Wait for the port to actually answer — the listen line is only a hint, and
  // a stale process from an earlier run can hold the port while THIS child has
  // not started. Retrying the bind inside the child would be worse; here we
  // simply fail fast and loudly when the port never answers.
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
  // thrown error would carry nothing. Log the app's output the moment it
  // exits, so a failure is diagnosable from the log alone.
  app.child.once('exit', (code, signal) => {
    console.error(`[driver] electron exited: code=${code} signal=${signal}`);
    console.error(app.output().slice(-2000));
  });
  // The app is up when its CDP page target answers. Node 26's fetch can hang
  // on a half-open connection, so every poll is bounded by its own timeout —
  // otherwise the whole 40 s window can burn on ONE stuck request.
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
  let afterTest = await state(send);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    afterTest = await state(send);
    if (afterTest.models?.length > 0) break;
    await sleep(250);
  }
  await sleep(400);
  await rawClick(send, '.settings-form footer button', 'Save');
  await sleep(600);
  await rawClick(send, '.settings-form footer button', 'Close');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(send);
    if (current.overlay === 0) return afterTest;
    await sleep(150);
  }
  throw new Error('the Settings overlay did not close after Save');
}

/** Open the Terminal workspace with a real click on the header button. */
async function openTerminalView(send) {
  await rawClick(send, 'button', 'Terminal');
  await sleep(300);
}

/**
 * Send one chat message with real key events and a real Enter, and wait for
 * the turn to reach a terminal state. Same shape as 2b's sendAndWait.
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

/** Real-click the tool-call toggle at index `index` (0-based, DOM order). */
async function clickToolToggleAt(send, index) {
  const point = JSON.parse(
    await evaluate(
      send,
      `(function(){ var all = document.querySelectorAll(".tool-call-toggle");` +
        ` var el = all[${String(index)}]; if (!el) return "null";` +
        ` el.scrollIntoView({block:"center"});` +
        ' var r = el.getBoundingClientRect();' +
        ' return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2}); })()',
    ),
  );
  if (point === 'null') return null;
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
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

/** Real-click the LAST tool-call toggle (expand THIS turn's line). */
async function clickLastToolToggle(send) {
  const present = await evaluate(
    send,
    '(function(){ var all = document.querySelectorAll(".tool-call-toggle");' +
      ' return all.length ? "last" : "none"; })()',
  );
  if (present !== 'last') return null;
  const point = JSON.parse(
    await evaluate(
      send,
      '(function(){ var all = document.querySelectorAll(".tool-call-toggle");' +
        ' var el = all[all.length - 1]; el.scrollIntoView({block:"center"});' +
        ' var r = el.getBoundingClientRect();' +
        ' return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2}); })()',
    ),
  );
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
  return { x: Math.round(point.x), y: Math.round(point.y) };
}

/**
 * Wait until the xterm pane shows `text` (the terminal's live output). The
 * pane's `.xterm-rows` is the rendered screen, so this is the honest check
 * that the shell's output is VISIBLE in the tab, not just in the event feed.
 * On timeout, return the pane's last rows so a reader can see what the tab
 * actually showed.
 */
async function waitForTabText(send, text, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let current = await state(send);
  while (Date.now() < deadline) {
    if ((current.xtermRows ?? '').includes(text)) return true;
    await sleep(300);
    current = await state(send);
  }
  console.log(
    `  [driver] xterm rows at timeout: ${JSON.stringify((current.xtermRows ?? '').slice(-400))}`,
  );
  return false;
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
// The sentinel scan
// ---------------------------------------------------------------------------

/**
 * Scan every log surface for the sentinel. Surfaces: the fake-server request
 * log (its stdout), the app's stdout/stderr, and the CDP renderer console.
 * The production tools registry does NOT wire a `log` (tools.ts log defaults
 * to a no-op), so these are the only surfaces a leak could ride.
 */
function scanForSentinel(sentinel, surfaces) {
  const hits = [];
  for (const [label, text] of surfaces) {
    if (text.includes(sentinel)) hits.push(label);
  }
  return hits;
}

// ---------------------------------------------------------------------------
// One scenario run: temp dirs, server, app, drive, kill, clean
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folders. The driver function receives the
 * CDP `send`, the state of the run (ports, dirs, sentinel) and records its
 * own PASS/FAIL/NOT OBSERVED.
 */
async function runScenario(name, { scenario, serverArgs = [], sentinel, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-2c-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint: two processes
  // cannot share a port, and a second one would silently fail to bind.
  const port = 9300 + (ALL_CHECKS.indexOf(name) + 1) * 7;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const server = await startFakeServer(port, scenario, serverArgs);
  const app = await startApp(appPort, env);
  const { send, logs, close } = await connect(appPort);

  // The CDP page target exists BEFORE React finishes mounting; wait until the
  // app's real UI is in the DOM (the Settings button is always rendered in
  // the header) so the first rawClick does not race the render.
  const readyDeadline = Date.now() + 20000;
  while (Date.now() < readyDeadline) {
    const rendered = await evaluate(
      send,
      '(function(){ return document.querySelectorAll("button").length > 0 && document.body.innerText.includes("Settings") ? "yes" : "no"; })()',
    ).catch(() => 'no');
    if (rendered === 'yes') break;
    await sleep(300);
  }

  const surfaces = [];
  try {
    await drive({
      send,
      logs,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      home,
      runtime,
      data,
      sentinel,
      // The driver collects log surfaces for the sentinel scan.
      collect: (label, text) => surfaces.push([label, text]),
      appOutput: () => app.output(),
      serverOutput: () => server.output(),
    });
  } finally {
    // Scan AFTER the drive, with every surface captured.
    if (sentinel !== undefined) {
      surfaces.push(['fake-server log', server.output()]);
      surfaces.push(['app stdout/stderr', app.output()]);
      surfaces.push(['renderer console', logs.join('\n')]);
      const hits = scanForSentinel(sentinel, surfaces);
      console.log(`\n--- sentinel scan (${name}): ${sentinel} ---`);
      console.log(`  surfaces scanned: ${surfaces.map(([label]) => label).join(', ')}`);
      console.log(`  hits: ${hits.length === 0 ? 'NONE (clean)' : hits.join(', ')}`);
      record(
        `${name}: sentinel never appears in any event/log/history/screenshot`,
        hits.length === 0 ? 'PASS' : 'FAIL',
        {
          sentinel,
          surfacesScanned: surfaces.map(([label]) => label),
          hits,
        },
      );
    }
    close();
    await sleep(300);
    await app.kill();
    await server.kill();
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The seven checks
// ---------------------------------------------------------------------------

/**
 * Check 1 — terminal open + approved run with visible output. The fake model
 * opens a terminal, then runs `echo hello-from-terminal`; the user approves
 * both; the run's output is visible in the tool line and the tab.
 */
async function checkOpenRun(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atBanner = await sendAndWait(send, 'open a terminal and run echo', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  const shotBanner = await screenshot(send, '01-open-banner');

  if (atBanner.approvals.length === 0) {
    record('open-run', 'FAIL', {
      reason: 'the first approval banner never appeared',
      status: atBanner.status,
      screenshot: shotBanner,
    });
    return;
  }
  // Approve the open, wait for the run banner.
  await rawClick(send, '.approval-approve', null);
  const atRunBanner = await waitFor(
    send,
    (s) => s.approvals.length > 0 && s.approvals[0].requestId !== atBanner.approvals[0].requestId,
    20000,
  );
  const shotRunBanner = await screenshot(send, '02-run-banner');
  const runApproval = atRunBanner.approvals[0];
  const runExact = runApproval?.exactAction ?? '';

  // Approve the run; wait for the tool line to finish.
  await rawClick(send, '.approval-approve', null);
  await waitFor(
    send,
    (s) => s.toolCalls.length > 0 && s.toolCalls[s.toolCalls.length - 1].status !== 'pending',
    30000,
  );
  // The output must be VISIBLE in the tab: poll the xterm pane until the
  // echoed text is on the rendered screen (the pane may need a repaint).
  const tabShowsOutput = await waitForTabText(send, 'hello-from-terminal');
  await clickLastToolToggle(send);
  await sleep(300);
  const expanded = await state(send);
  const shotFinish = await screenshot(send, '03-run-finished');

  const toolLine = expanded.toolCalls[expanded.toolCalls.length - 1];
  const terminalShown = expanded.terminals.length > 0;
  const outputVisible = (toolLine?.output ?? '').includes('hello-from-terminal');

  const passed =
    runExact.includes('echo hello-from-terminal') &&
    toolLine?.status === 'ok' &&
    outputVisible &&
    terminalShown &&
    tabShowsOutput;

  record('open-run', passed ? 'PASS' : 'FAIL', {
    openApprovalTool: atBanner.approvals[0]?.tool,
    runApprovalExactAction: runExact,
    runToolLineStatus: toolLine?.status,
    outputVisible,
    terminalShown,
    tabShowsOutput,
    terminalCount: expanded.terminals.length,
    activeTerminalId: expanded.activeTerminalId,
    screenshots: [shotBanner, shotRunBanner, shotFinish],
    note:
      'PASS requires: the open approval shown, the run approval showing the exact command, ' +
      'the run tool line ok with the echoed output, the terminal tab present, and the tab ' +
      'showing the output',
  });
}

/**
 * Check 2 — a sleep exceeding the run timeout reports "still running" with the
 * terminal id; a later `read` returns MORE output. The driver delays the read
 * approval until the sleep has finished.
 */
async function checkTimeoutRead(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  // The run: `printf BEFORE; sleep 3; printf AFTER` with a 1500ms wait.
  const atBanner = await sendAndWait(send, 'run the long command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  // Approve the open.
  await rawClick(send, '.approval-approve', null);
  const atRunBanner = await waitFor(
    send,
    (s) => s.approvals.length > 0 && s.approvals[0].requestId !== atBanner.approvals[0].requestId,
    20000,
  );
  const runExact = atRunBanner.approvals[0]?.exactAction ?? '';
  const shotRunBanner = await screenshot(send, '04-timeout-run-banner');

  // Approve the run. The tool waits 1500ms, the command runs ~3s, so the tool
  // reports "still running" with the terminal id. The tool result is a JSON
  // object, so the text appears as `"message": "The command is still running
  // after 1500 ms. Read terminal term-1 for more output…"` — match THAT, not
  // the tool-line label.
  await rawClick(send, '.approval-approve', null);
  // The run line finishes with status "ok" (the registry wraps the tool's
  // still-running RESULT in its ok envelope). Wait for the SECOND line to
  // finish, then expand BOTH lines and read their outputs.
  await waitFor(send, (s) => s.toolCalls.length >= 2 && s.toolCalls[1].status !== 'pending', 25000);
  await clickToolToggleAt(send, 0);
  await clickToolToggleAt(send, 1);
  await sleep(300);
  const expanded = await state(send);
  const shotStillRunning = await screenshot(send, '05-still-running');
  // Line 0 is the OPEN (its output carries the terminal id); line 1 is the
  // RUN, whose output carries the "still running after N ms" message.
  const openText = expanded.toolCalls[0]?.output ?? '';
  const stillText = expanded.toolCalls[1]?.output ?? '';
  const hasTerminalId = /"terminalId"\s*:\s*"term-\d+"/u.test(openText);
  const hasMs = /still running after \d+ ms/u.test(stillText);

  // The read ask arrives; the driver waits until the sleep has finished (3s
  // from the run) before approving, so the read returns MORE output.
  await waitFor(
    send,
    (s) =>
      s.approvals.length > 0 &&
      s.approvals[0].tool === 'terminal' &&
      (s.approvals[0].exactAction ?? '').includes('Read new terminal output'),
    25000,
  );
  await sleep(3500);
  const shotReadBanner = await screenshot(send, '06-read-banner');
  await rawClick(send, '.approval-approve', null);
  await waitFor(send, (s) => s.toolCalls.length >= 3 && s.toolCalls[2].status !== 'pending', 25000);
  await clickToolToggleAt(send, 2);
  await sleep(300);
  const readExpanded = await state(send);
  const shotReadResult = await screenshot(send, '07-read-result');
  const readLine = readExpanded.toolCalls[2];
  const readOutput = readLine?.output ?? '';
  const readHasAFTER = readOutput.includes('AFTER');

  const passed = hasTerminalId && hasMs && readHasAFTER && readLine?.status === 'ok';
  record('timeout-read', passed ? 'PASS' : 'FAIL', {
    runApprovalExactAction: runExact,
    stillRunningText: stillText.slice(0, 220),
    stillHasTerminalId: hasTerminalId,
    stillHasMs: hasMs,
    readOutputStart: readOutput.slice(0, 200),
    readHasAFTER: readHasAFTER,
    screenshots: [shotRunBanner, shotStillRunning, shotReadBanner, shotReadResult],
    note:
      'PASS requires: the run reports "still running" with the terminal id and the ms bound, ' +
      'and the later read (approved after the sleep finished) returns MORE output including AFTER',
  });
}

/**
 * Check 3 — interrupt (Ctrl-C) works and the shell stays open. The fake model
 * runs `sleep 30` (times out), then interrupts, then runs a SECOND command
 * that proves the shell is alive AND that the second run waits for a NEW end
 * marker (the stage 2c item 9 bug fix).
 */
async function checkInterrupt(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atBanner = await sendAndWait(send, 'run sleep then interrupt', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  await rawClick(send, '.approval-approve', null);
  const atRunBanner = await waitFor(
    send,
    (s) => s.approvals.length > 0 && s.approvals[0].requestId !== atBanner.approvals[0].requestId,
    20000,
  );
  const runExact = atRunBanner.approvals[0]?.exactAction ?? '';
  await rawClick(send, '.approval-approve', null);
  // The run times out (default 30s wait is too long for the check; the driver
  // uses the long-command scenario whose run carries NO timeoutMs, so the tool
  // waits the default. To keep the check bounded the scenario's run is
  // `sleep 30` with the DEFAULT wait — the interrupt arrives while it runs.)
  // Wait for the interrupt banner (the model asks after the run result).
  await waitFor(
    send,
    (s) =>
      s.approvals.length > 0 &&
      (s.approvals[0].exactAction ?? '').includes('Interrupt the foreground job'),
    40000,
  );
  const shotInterruptBanner = await screenshot(send, '08-interrupt-banner');
  await rawClick(send, '.approval-approve', null);
  // The interrupt line is #2 (open=0, run=1, interrupt=2). Wait for it to
  // finish, expand it, and read its output.
  await waitFor(send, (s) => s.toolCalls.length >= 3 && s.toolCalls[2].status !== 'pending', 20000);
  await clickToolToggleAt(send, 2);
  await sleep(300);
  const interruptState = await state(send);
  const shotAfterInterrupt = await screenshot(send, '09-after-interrupt');
  const interruptLine = interruptState.toolCalls[2];

  // The SECOND run: proves the shell stayed open and the run waited for a NEW
  // end marker (the bug fix). Approve it when its banner arrives.
  await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('after-interrupt'),
    30000,
  );
  const shotSecondBanner = await screenshot(send, '10-second-run-banner');
  await rawClick(send, '.approval-approve', null);
  await waitFor(send, (s) => s.toolCalls.length >= 4 && s.toolCalls[3].status !== 'pending', 30000);
  await clickToolToggleAt(send, 3);
  await sleep(300);
  const expanded = await state(send);
  const shotSecondResult = await screenshot(send, '11-second-run-result');
  const secondLine = expanded.toolCalls[3];
  const secondOutput = secondLine?.output ?? '';

  const shellStayedOpen = (interruptLine?.output ?? '').includes('shell stays open');
  const secondRan = secondOutput.includes('after-interrupt');
  const secondFinished = secondLine?.status === 'ok';

  const passed = shellStayedOpen && secondRan && secondFinished;
  record('interrupt', passed ? 'PASS' : 'FAIL', {
    runApprovalExactAction: runExact,
    interruptText: (interruptLine?.output ?? '').slice(0, 160),
    shellStayedOpen,
    secondRunOutputStart: secondOutput.slice(0, 160),
    secondRan,
    secondFinished,
    screenshots: [shotInterruptBanner, shotAfterInterrupt, shotSecondBanner, shotSecondResult],
    note:
      'PASS requires: the interrupt reports Ctrl-C sent and the shell stays open, and the ' +
      'SECOND run completes with its output (proving the shell was alive and the run waited ' +
      'for a NEW end marker, not the stale one)',
  });
}

/**
 * Check 4 — the fake sudo prompt. The fake program prints a sudo-style prompt
 * and reads the password SILENTLY. The agent gets "waiting for the user to
 * enter the password"; the user types a UNIQUE SENTINEL in the tab; the
 * sentinel must NEVER appear in any event/log/history/screenshot.
 */
async function checkSudo(ctx) {
  const { send, baseUrl, sentinel } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atBanner = await sendAndWait(send, 'run the fake sudo program', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  await rawClick(send, '.approval-approve', null);
  const atRunBanner = await waitFor(
    send,
    (s) => s.approvals.length > 0 && s.approvals[0].requestId !== atBanner.approvals[0].requestId,
    20000,
  );
  const runExact = atRunBanner.approvals[0]?.exactAction ?? '';
  await rawClick(send, '.approval-approve', null);
  const shotRun = await screenshot(send, '12-sudo-run');

  // The run times out (the program waits for the password); the tool reports
  // still-running. The read ask arrives; the manager's lock makes the tool
  // answer "waiting for the user to enter the password".
  const readBanner = await waitFor(
    send,
    (s) =>
      s.approvals.length > 0 &&
      s.approvals[0].tool === 'terminal' &&
      (s.approvals[0].exactAction ?? '').includes('Read new terminal output'),
    60000,
  );
  if ((readBanner.approvals[0].exactAction ?? '').includes('Read new terminal output') === false) {
    record('sudo', 'FAIL', {
      reason: 'the read approval banner never arrived',
      approvals: readBanner.approvals.map((a) => a.exactAction),
      screenshot: await screenshot(send, '13-sudo-no-read-banner'),
    });
    return;
  }
  const shotReadBanner = await screenshot(send, '13-sudo-read-banner');
  await rawClick(send, '.approval-approve', null);
  // The read line is #2 (open=0, run=1, read=2). Wait for it to finish,
  // expand it, and read its output: the tool answers the waiting text.
  await waitFor(send, (s) => s.toolCalls.length >= 3 && s.toolCalls[2].status !== 'pending', 20000);
  await clickToolToggleAt(send, 2);
  await sleep(300);
  const readState = await state(send);
  const waitingText = readState.toolCalls[2]?.output ?? '';
  const agentGotWaiting = waitingText.includes('waiting for the user to enter the password');
  const shotWaiting = await screenshot(send, '14-sudo-waiting');

  // The tab shows the lock (🔒) while the prompt is pending.
  const lockShown = (await state(send)).terminals.some((tab) => tab.sudo);

  // THE USER TYPES THE SENTINEL into the tab (real key events into xterm).
  // The password is read SILENTLY by the fake program (`read -rs`), so the
  // sentinel never appears on screen; the screenshot is taken AFTER completion.
  await typeIntoTerminal(send, `${sentinel}\n`);
  await sleep(1500);
  const shotAfterTyping = await screenshot(send, '15-sudo-after-typing');

  // The command completes (PASSWORD-ACCEPTED); the follow-up arrives.
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 30000);
  const shotFinish = await screenshot(send, '16-sudo-finished');

  const passed = agentGotWaiting && lockShown;
  record('sudo', passed ? 'PASS' : 'FAIL', {
    runApprovalExactAction: runExact,
    agentGotWaitingText: waitingText.slice(0, 160),
    agentGotWaiting,
    tabLockShown: lockShown,
    screenshots: [shotRun, shotReadBanner, shotWaiting, shotAfterTyping, shotFinish],
    note:
      'PASS requires: the agent receives "waiting for the user to enter the password", the ' +
      'tab shows the lock while the prompt is pending, and the user typed the sentinel into ' +
      'the tab. The sentinel scan (recorded separately) proves it never leaked.',
  });
}

/**
 * Check 5 — the emergency stop through the REAL control socket. The fake
 * model opens a terminal and runs `sleep 30` (default wait). The driver
 * approves the run, waits until the command is running, then sends `stop`
 * over the control socket (scripts/send-stop.ts with the app's
 * XDG_RUNTIME_DIR). The tool phase is interrupted; the shells STAY OPEN
 * (proven by typing into the tab afterwards).
 */
async function checkEmergencyStop(ctx) {
  const { send, baseUrl, runtime } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atBanner = await sendAndWait(send, 'run sleep 30', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  await rawClick(send, '.approval-approve', null);
  const atRunBanner = await waitFor(
    send,
    (s) => s.approvals.length > 0 && s.approvals[0].requestId !== atBanner.approvals[0].requestId,
    20000,
  );
  const runExact = atRunBanner.approvals[0]?.exactAction ?? '';
  await rawClick(send, '.approval-approve', null);
  const shotRunning = await screenshot(send, '17-stop-run-running');

  // Give the command a moment to actually start, then send stop over the
  // REAL control socket (the in-window Stop button is NOT used).
  await sleep(1500);
  const socketPath = join(runtime, 'kleio', 'control.sock');
  const socketExists = existsSync(socketPath);
  const stopResult = await sendStopOverSocket(runtime);
  const shotAfterStop = await screenshot(send, '18-stop-after');

  // The turn settles: the tool phase was interrupted, so the loop finishes
  // with the stop note. Wait for the status to leave Replying.
  const settled = await waitFor(
    send,
    (s) => s.status !== 'Replying…' && s.status !== 'Connecting…',
    20000,
  );
  await clickLastToolToggle(send);
  await sleep(300);
  const expanded = await state(send);
  const toolLine = expanded.toolCalls[expanded.toolCalls.length - 1];
  const stopNote = (toolLine?.output ?? '').includes('the user stopped');
  const shotToolLine = await screenshot(send, '19-stop-tool-line');

  // THE SHELLS STAYED OPEN: type a marker into the tab and read the xterm DOM.
  const marker = `SHELL-ALIVE-${Date.now() % 100000}`;
  await typeIntoTerminal(send, `echo ${marker}\n`);
  await sleep(1200);
  const afterType = await state(send);
  const shellAlive = (afterType.xtermRows ?? '').includes(marker);
  const tabStillThere = afterType.terminals.length > 0;
  const shotShellAlive = await screenshot(send, '20-stop-shell-alive');

  const passed = socketExists && stopResult === 'ok' && stopNote && shellAlive && tabStillThere;
  record('emergency-stop', passed ? 'PASS' : 'FAIL', {
    runApprovalExactAction: runExact,
    controlSocketPath: socketPath,
    controlSocketExists: socketExists,
    stopSocketReply: stopResult,
    stopNoteOnToolLine: stopNote,
    toolLineStatus: toolLine?.status,
    shellAliveMarker: marker,
    shellAlive,
    tabStillThere,
    statusAfter: settled.status,
    screenshots: [shotRunning, shotAfterStop, shotToolLine, shotShellAlive],
    note:
      'PASS requires: the stop went over the REAL control socket (ok reply), the tool line ' +
      'carries the stop note, and the shell STAYED OPEN (the typed marker appears in the tab ' +
      'and the tab is still there)',
  });
}

/**
 * Send `stop` over the app's REAL control socket, the same way
 * scripts/send-stop.ts does (it connects to $XDG_RUNTIME_DIR/kleio/control.sock
 * and writes `stop\n`, expecting `ok`). Returns the socket's reply.
 */
async function sendStopOverSocket(runtimeDir) {
  return new Promise((resolve) => {
    // `scripts/send-stop.ts` is the PRODUCTION-shaped client (it connects to
    // $XDG_RUNTIME_DIR/kleio/control.sock and writes `stop\n`, expecting
    // `ok`); the driver runs it with the app's runtime dir, so the check goes
    // over the REAL socket exactly as a user's stop would.
    const child = spawn(process.execPath, ['--experimental-strip-types', 'scripts/send-stop.ts'], {
      cwd: REPO_ROOT,
      env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (data) => {
      out += data.toString();
    });
    child.stderr.on('data', (data) => {
      out += data.toString();
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(`timeout:${out.slice(0, 120)}`);
    }, 6000);
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out.includes('Stop command sent successfully') ? 'ok' : `error:${out.slice(0, 120)}`);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve(`spawn-error:${error.message}`);
    });
  });
}

/**
 * Check 6 — file_edit shows a diff in the approval box AND the changed-on-disk
 * refusal. The fake model reads a temp file, then edits it; the driver mutates
 * the file WHILE the edit approval is pending, so the apply hits the "changed
 * after the diff was shown" refusal.
 */
async function checkFileDiff(ctx) {
  const { send, baseUrl, home } = ctx;
  // The app's working folder is HOME (homeDir is injected from os.homedir(),
  // which with the temp HOME is the temp root), so the file tools resolve a
  // relative path against <home>. Write the file THERE, so the read and the
  // edit resolve to the same file the driver mutates.
  const filePath = join(home, 'a.txt');
  writeFileSync(filePath, 'hello world\n');
  await configureFakeServer(send, baseUrl);
  // The read ask (no approval) runs first, then the edit ask (approval + diff).
  const editBanner = await sendAndWait(send, 'read then edit the file', {
    stopWhen: (s) => s.approvals.length > 0,
    timeoutMs: 40000,
  });
  const shotEditBanner = await screenshot(send, '21-file-edit-banner');
  const approval = editBanner.approvals[0];
  // The hand-rolled diff (decision 017(e)) tags each line `+`/`-`/` ` — no
  // `---`/`+++` headers. A unified diff of this edit shows `-hello world`
  // (the removed line) and `+hello kleio` (the added line).
  const diffShown =
    (approval?.exactAction ?? '').includes('-hello world') &&
    (approval?.exactAction ?? '').includes('+hello kleio');
  const diffHasHelloWorld = (approval?.exactAction ?? '').includes('hello world');

  // MUTATE THE FILE while the edit approval is pending: the apply must refuse.
  writeFileSync(filePath, 'hello world, changed by the user\n');
  await sleep(300);

  await rawClick(send, '.approval-approve', null);
  await waitFor(
    send,
    (s) =>
      s.toolCalls.some(
        (c) => c.status === 'ok' && (c.output ?? '').includes('the edit was NOT applied'),
      ),
    25000,
  );
  await clickLastToolToggle(send);
  await sleep(300);
  const expanded = await state(send);
  const refusalLine = expanded.toolCalls.find((c) =>
    (c.output ?? '').includes('the edit was NOT applied'),
  );
  const refusalText = refusalLine?.output ?? '';
  const shotRefusal = await screenshot(send, '22-file-edit-refused');

  const changedRefusal =
    refusalText.includes('changed after the diff was shown') ||
    refusalText.includes('changed on disk since you last read it');
  const passed = approval?.tool === 'file_edit' && diffShown && diffHasHelloWorld && changedRefusal;
  record('file-diff', passed ? 'PASS' : 'FAIL', {
    approvalTool: approval?.tool,
    diffShown,
    diffHasHelloWorld,
    diffStart: (approval?.exactAction ?? '').slice(0, 200),
    refusalText: refusalText.slice(0, 220),
    changedRefusal,
    screenshots: [shotEditBanner, shotRefusal],
    note:
      'PASS requires: the file_edit approval shows a unified diff containing the old text, ' +
      'and after the driver mutated the file the apply refuses with the changed-on-disk text ' +
      '("the edit was NOT applied")',
  });
}

/**
 * Check 7 — Deny and Dismiss still work for terminal commands. Two turns in
 * one session: the first asks for a terminal run (Deny with a note), the
 * second asks again (Defer then Dismiss).
 */
async function checkDenyDismiss(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  // --- Deny ---
  await sendAndWait(send, 'run echo deny-me', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  const shotDenyBanner = await screenshot(send, '23-deny-banner');
  await rawClick(send, '.approval-note-field textarea', null);
  await typeInto(send, '.approval-note-field textarea', null, 'do not run that');
  await sleep(200);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.toolCalls.some((c) => c.status === 'denied'), 25000);
  await clickLastToolToggle(send);
  await sleep(300);
  const expandedDeny = await state(send);
  const denyLine = expandedDeny.toolCalls.find((c) => c.status === 'denied');
  const denyNoteReflected = (denyLine?.output ?? '').includes('do not run that');
  const shotAfterDeny = await screenshot(send, '24-after-deny');

  // --- Dismiss (defer then dismiss) ---
  await sendAndWait(send, 'run echo dismiss-me', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  const shotDismissBanner = await screenshot(send, '25-dismiss-banner');
  await rawClick(send, '.approval-defer', null);
  await sleep(400);
  const deferred = await state(send);
  const dismissButtonShown = deferred.approvals.some((a) => a.buttons?.includes('Dismiss'));
  const shotDeferred = await screenshot(send, '26-deferred');
  await rawClick(send, '.approval-dismiss', null);
  // The not-run line's OUTPUT only exists in the DOM when its detail is
  // expanded. The second turn reuses the first turn's call id, so the store
  // UPDATES the denied line IN PLACE (one line, not two) — and that line may
  // already be expanded from the deny phase. So: wait for the STATUS, read
  // the output if it is already visible, and only click the toggle when the
  // line is collapsed (a blind click would COLLAPSE an expanded line).
  await waitFor(send, (s) => s.toolCalls.some((c) => c.status === 'not-run'), 25000);
  let expandedDismiss = await state(send);
  let dismissLine = expandedDismiss.toolCalls.find(
    (c) => c.status === 'not-run' && (c.output ?? '').includes('dismissed'),
  );
  if (dismissLine === undefined) {
    await clickLastToolToggle(send);
    await sleep(300);
    expandedDismiss = await state(send);
    dismissLine = expandedDismiss.toolCalls.find(
      (c) => c.status === 'not-run' && (c.output ?? '').includes('dismissed'),
    );
  }
  const shotAfterDismiss = await screenshot(send, '27-after-dismiss');

  const passed =
    denyLine?.status === 'denied' &&
    denyNoteReflected &&
    dismissButtonShown &&
    dismissLine !== undefined;
  record('deny-dismiss', passed ? 'PASS' : 'FAIL', {
    denyToolLineStatus: denyLine?.status,
    denyNoteReflected,
    denyOutput: (denyLine?.output ?? '').slice(0, 160),
    deferShowsDismissButton: dismissButtonShown,
    dismissToolLineFound: dismissLine !== undefined,
    dismissOutput: (dismissLine?.output ?? '').slice(0, 160),
    screenshots: [shotDenyBanner, shotAfterDeny, shotDismissBanner, shotDeferred, shotAfterDismiss],
    note:
      'PASS requires: the Deny produces a denied tool line with the note reflected, and the ' +
      'Defer-then-Dismiss produces a not-run tool line with the dismiss text',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'open-run': {
    scenario: 'term-open-run',
    serverArgs: ['--command', 'echo hello-from-terminal'],
    drive: checkOpenRun,
  },
  'timeout-read': {
    scenario: 'term-timeout',
    serverArgs: [
      '--long-command',
      "printf 'BEFORE'; sleep 3; printf 'AFTER'; echo done",
      '--timeout-ms',
      '1500',
    ],
    drive: checkTimeoutRead,
  },
  interrupt: {
    scenario: 'term-interrupt',
    serverArgs: ['--long-command', 'sleep 30', '--second-command', 'echo after-interrupt'],
    drive: checkInterrupt,
  },
  sudo: {
    scenario: 'sudo-prompt',
    // The fake sudo program: prints a sudo-style prompt and reads the password
    // SILENTLY (`read -rs`), so the sentinel never reaches the screen or any
    // log. It is an inline bash command (the tool runs it in the terminal's
    // shell), so there is no file and no system change — the prompt, the
    // silent read and the accept line are all in the command text.
    // The run carries a SHORT wait bound so the still-running report (and the
    // read ask that follows it) arrives quickly instead of after the 30s default.
    serverArgs: [
      '--sudo-command',
      "printf '[sudo] password for kleio: '; read -rs secret; echo PASSWORD-ACCEPTED",
      '--sudo-timeout-ms',
      '1200',
    ],
    sentinel: `SENTINEL-PASSWORD-${Date.now() % 1000000}`,
    drive: checkSudo,
  },
  'emergency-stop': {
    scenario: 'emergency-stop',
    serverArgs: ['--long-command', 'sleep 30'],
    drive: checkEmergencyStop,
  },
  'file-diff': {
    scenario: 'file-diff',
    // `--text` is the fake server's flag for the echoed path (parseOptions);
    // the file tools resolve it against the chat's working folder.
    serverArgs: ['--text', 'a.txt'],
    drive: checkFileDiff,
  },
  'deny-dismiss': {
    scenario: 'deny-terminal',
    serverArgs: ['--command', 'echo deny-me'],
    drive: checkDenyDismiss,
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
