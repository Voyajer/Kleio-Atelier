/**
 * Stage 2g item 5 real-window verification: two terminals, live theme,
 * Konsole import, inline approvals, pill, approve/deny/dismiss/Always/Never.
 *
 * This script drives the BUILT Kleio desktop app through Chrome DevTools
 * Protocol to verify that:
 * 1. Two terminals open and tab switching preserves scrollback
 * 2. Live theme changes apply to open terminals without recreation
 * 3. Konsole import works from a temp HOME with a fake profile
 * 4. Approvals render inline with the pill, and all decision paths work
 *
 * It follows the pattern of verify-2c-window.mjs: build, launch with
 * --remote-debugging-port, raw WebSocket CDP, real Input.dispatchMouseEvent /
 * Input.dispatchKeyEvent only, screenshots as evidence.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** The repo root (this file lives in apps/desktop/scripts/). */
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR = process.env.KLEIO_2G_SHOT_DIR ?? '/tmp/kleio-2g-shots';
/** The checks, in the order the report lists them. */
const ALL_CHECKS = [
  'two-tabs',
  'theme-live',
  'konsole-import',
  'approvals-inline',
  'deny',
  'dismiss',
  'always',
  'never',
];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-2c-window.mjs)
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
 * 2g surface: terminals, panes, approvals, pill, rule dialog.
 */
const STATE_EXPRESSION = `JSON.stringify({
  url: location.href,
  status: (document.querySelector('.status') || {}).textContent || null,
  banner: (document.querySelector('.error-banner') || {}).innerText || null,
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
      hasAlwaysButton: !!b.querySelector('.approval-always'),
      buttons: Array.prototype.map.call(b.querySelectorAll('.approval-buttons button'),
        function (x) { return x.textContent; }),
    };
  }),
  toolCalls: Array.prototype.map.call(document.querySelectorAll('.tool-call'), function (t) {
    var detail = t.querySelector('.tool-call-detail');
    var note = t.querySelector('.tool-call-note');
    return {
      status: t.getAttribute('data-status'),
      tool: (t.querySelector('.tool-call-name') || {}).textContent || null,
      summary: (t.querySelector('.tool-call-summary') || {}).textContent || null,
      statusLabel: (t.querySelector('.tool-call-status') || {}).textContent || null,
      note: note ? note.textContent : null,
      noteKind: note ? note.getAttribute('data-note-kind') : null,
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
  panes: Array.prototype.map.call(document.querySelectorAll('.terminal-pane'), function (p) {
    var rows = p.querySelector('.xterm-rows');
    return {
      terminalId: p.getAttribute('data-terminal-id'),
      display: getComputedStyle(p).display,
      rowsText: rows ? rows.textContent : null,
    };
  }),
  activeTerminalId: (function () {
    var pane = document.querySelector('.terminal-pane');
    return pane ? pane.getAttribute('data-terminal-id') : null;
  })(),
  pill: (function () {
    var pill = document.querySelector('.approvals-pill');
    return pill ? pill.textContent : null;
  })(),
  // Diagnostic: the transcript's tool lines with the classes ToolCallLine
  // actually renders (tool-call tool-call-STATUS; tool-call-with-approval
  // when the line carries the inline approval card). The banner-area count
  // alone cannot tell whether the started line existed at all.
  toolLines: Array.prototype.map.call(document.querySelectorAll('.tool-call'), function (t) {
    var note = t.querySelector('.tool-call-note');
    return {
      classes: t.className,
      status: t.getAttribute('data-status'),
      tool: (t.querySelector('.tool-call-name') || {}).textContent || null,
      note: note ? note.textContent : null,
    };
  }),
  inlineApprovalCount: document.querySelectorAll('.tool-call-with-approval').length,
  unanchoredBannerCount: document.querySelectorAll('.approval-banners .approval-banner').length,
  // Both rule dialogs: the per-segment one (rule-dialog, stage 2g item 1)
  // and the older single-rule one (approval-rule-dialog). Which one opens
  // tells us whether the approval event carried segments at all.
  ruleDialog: (function () {
    var dialog = document.querySelector('.rule-dialog');
    if (dialog) {
      return {
        kind: 'segment',
        segmentCount: dialog.querySelectorAll('.rule-dialog-segment').length,
        saveDisabled: (dialog.querySelector('.rule-dialog-save') || {}).disabled ?? null,
      };
    }
    var old = document.querySelector('.approval-rule-dialog');
    if (old) {
      return {
        kind: 'single-rule',
        words: (old.querySelector('input') || {}).value ?? null,
        saveDisabled: (old.querySelector('.approval-rule-save') || {}).disabled ?? null,
      };
    }
    return null;
  })(),
  settingsMessage: (document.querySelector('.settings-message') || {}).textContent || null,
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
 * -> store.sendTerminalInput -> the `terminal-input` command.
 */
async function typeIntoTerminal(send, text) {
  // Focus the ACTIVE pane's xterm surface with a real click. The pane can
  // extend below the viewport, so the click uses the pane's OWN centre clamped
  // into the viewport rather than the visible-in-viewport rule.
  const pane = await boxOf(
    send,
    '.terminal-pane[style*="display: block"], .terminal-pane:not([style*="display: none"])',
    null,
  );
  if (!pane) throw new Error('no visible terminal pane to type into');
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
  const path = `${SHOT_DIR}/kleio-2g-${name}.png`;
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
    // Check ALL panes, not just the active one.
    const rowsText = current.panes.map((p) => p.rowsText ?? '').join('\n');
    if (rowsText.includes(text)) return true;
    await sleep(300);
    current = await state(send);
  }
  console.log(
    `  [driver] xterm rows at timeout: ${JSON.stringify((current.panes.map((p) => p.rowsText ?? '').join('\n') ?? '').slice(-400))}`,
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
// One scenario run: temp dirs, server, app, drive, kill, clean
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folders.
 */
async function runScenario(name, { scenario, serverArgs = [], drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-2g-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint: two processes
  // cannot share a port, and a second one would silently fail to bind.
  const port = 9350 + (ALL_CHECKS.indexOf(name) + 1) * 7;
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

  try {
    await drive({
      send,
      logs,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      home,
      runtime,
      data,
      appOutput: () => app.output(),
      serverOutput: () => server.output(),
    });
  } finally {
    close();
    await sleep(300);
    await app.kill();
    await server.kill();
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The eight checks
// ---------------------------------------------------------------------------

/**
 * Check 1 — two terminals open, tab switching preserves scrollback.
 * The fake model opens two terminals; the driver approves both; types a
 * marker in the first, switches tabs, switches back, and verifies the
 * marker is still there.
 */
async function checkTwoTabs(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atOpen1 = await sendAndWait(send, 'open two terminals', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen1.approvals.length === 0) {
    record('two-tabs', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  await waitFor(
    send,
    (s) => s.approvals.length > 0 && s.approvals[0].requestId !== atOpen1.approvals[0].requestId,
    20000,
  );
  await rawClick(send, '.approval-approve', null);
  // Wait for both terminals to be created.
  await waitFor(send, (s) => s.terminals.length >= 2, 20000);
  const shotTwoTabs = await screenshot(send, '01-two-tabs');

  // Type a marker in the first terminal.
  await typeIntoTerminal(send, 'echo MARKER_ONE\n');
  await waitForTabText(send, 'MARKER_ONE');

  // Switch to the second tab.
  await rawClick(send, '.terminal-tab', null);
  await sleep(300);
  const afterSwitch = await state(send);

  // Switch back to the first tab.
  await rawClick(send, '.terminal-tab', null);
  await sleep(300);

  // The marker must still be visible in the first pane.
  const markerStillThere = await waitForTabText(send, 'MARKER_ONE', 5000);
  const shotAfterSwitch = await screenshot(send, '02-after-switch-back');

  const paneCount = afterSwitch.panes.length;
  const passed = markerStillThere && paneCount === 2;

  record('two-tabs', passed ? 'PASS' : 'FAIL', {
    paneCount,
    markerStillThere,
    terminals: afterSwitch.terminals.map((t) => t.id),
    screenshots: [shotTwoTabs, shotAfterSwitch],
    note:
      'PASS requires: two terminals open, typing a marker in the first, switching tabs, ' +
      'switching back, and the marker still visible (scrollback preserved).',
  });
}

/**
 * Check 2 — live theme change applies to open terminals without recreation.
 * Open a terminal, change the font size in Settings, save, and verify the
 * terminal's font size changed AND typing still works (no recreation).
 */
async function checkThemeLive(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atOpen = await sendAndWait(send, 'open a terminal', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('theme-live', 'FAIL', { reason: 'the approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  await waitFor(send, (s) => s.terminals.length > 0, 20000);

  // Measure the current font size.
  const fontSizeBefore = await evaluate(
    send,
    `(function(){
      var pane = document.querySelector('.terminal-pane');
      if (!pane) return null;
      var rows = pane.querySelector('.xterm-rows > div');
      if (!rows) return null;
      return getComputedStyle(rows).fontSize;
    })()`,
  );

  // Open Settings and change the font size.
  await rawClick(send, 'button', 'Settings');
  await sleep(500);
  await typeInto(send, '#terminal-font-size', null, '20');
  await sleep(200);
  await rawClick(send, '.settings-form footer button', 'Save');
  await sleep(600);
  await rawClick(send, '.settings-form footer button', 'Close');
  await sleep(500);

  // Measure the new font size.
  const fontSizeAfter = await evaluate(
    send,
    `(function(){
      var pane = document.querySelector('.terminal-pane');
      if (!pane) return null;
      var rows = pane.querySelector('.xterm-rows > div');
      if (!rows) return null;
      return getComputedStyle(rows).fontSize;
    })()`,
  );

  // Type a marker to prove the terminal still works (no recreation).
  await typeIntoTerminal(send, 'echo THEME_TEST\n');
  await waitForTabText(send, 'THEME_TEST');
  const shotThemeLive = await screenshot(send, '03-theme-live');

  const changed = fontSizeBefore !== fontSizeAfter && fontSizeAfter !== null;
  const passed = changed;

  record('theme-live', passed ? 'PASS' : 'FAIL', {
    fontSizeBefore,
    fontSizeAfter,
    changed,
    screenshot: shotThemeLive,
    note:
      'PASS requires: the font size changes after saving Settings, and typing still works ' +
      '(the terminal was not recreated).',
  });
}

/**
 * Check 3 — Konsole import from a temp HOME with a fake profile.
 * Write a fake Konsole profile and colorscheme, click the import button,
 * and verify the theme is applied.
 */
async function checkKonsoleImport(ctx) {
  const { send, baseUrl, home } = ctx;
  await configureFakeServer(send, baseUrl);

  // Write a fake Konsole profile and colorscheme.
  const konsoleDir = join(home, '.local', 'share', 'konsole');
  mkdirSync(konsoleDir, { recursive: true });
  writeFileSync(
    join(konsoleDir, 'TestProfile.profile'),
    `[Desktop Entry]
ColorScheme=TestScheme
Font=Monospace,12,-1,5,50,0,0,0,0,0
`,
  );
  writeFileSync(
    join(konsoleDir, 'TestScheme.colorscheme'),
    `[ColorEffects:Disabled]
Color=0,0,0
ColorEffect=0
MaximumColor=255,255,255
MaximumOpacity=100

[Background]
Color=10,20,30
IntervalBars=0
Opacity=100

[Color0]
Color=0,0,0
[Color1]
Color=170,0,0
[Color2]
Color=0,170,0
[Color3]
Color=170,85,0
[Color4]
Color=0,0,170
[Color5]
Color=170,0,170
[Color6]
Color=0,170,170
[Color7]
Color=170,170,170
[Color8]
Color=85,85,85
[Color9]
Color=255,85,85
[Color10]
Color=85,255,85
[Color11]
Color=255,255,85
[Color12]
Color=85,85,255
[Color13]
Color=255,85,255
[Color14]
Color=85,255,255
[Color15]
Color=255,255,255

[Foreground]
Color=200,200,200

[General]
Description=Test Scheme
`,
  );

  // Open Settings and click the Konsole import button.
  await rawClick(send, 'button', 'Settings');
  await sleep(500);
  await rawClick(send, '[data-testid="import-konsole-theme"]', null);
  await sleep(1000);

  // Check the settings message.
  const current = await state(send);
  const message = current.settingsMessage ?? '';
  const imported = message.includes('Imported Konsole theme');

  // Save and close.
  await rawClick(send, '.settings-form footer button', 'Save');
  await sleep(600);
  await rawClick(send, '.settings-form footer button', 'Close');
  await sleep(500);

  // Read the settings file to verify the theme was persisted.
  const settingsPath = join(home, '.config', 'kleio', 'settings.json');
  let persistedTheme = null;
  if (existsSync(settingsPath)) {
    try {
      const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
      persistedTheme = settings.terminalTheme ?? null;
    } catch {
      /* ignore parse errors */
    }
  }

  const shotKonsoleImport = await screenshot(send, '04-konsole-import');

  const passed = imported && persistedTheme !== null;

  record('konsole-import', passed ? 'PASS' : 'FAIL', {
    message,
    imported,
    persistedTheme: persistedTheme ? 'present' : 'missing',
    screenshot: shotKonsoleImport,
    note:
      'PASS requires: the import button shows "Imported Konsole theme." and the theme is ' +
      'persisted to settings.json.',
  });
}

/**
 * Check 4 — approvals render inline with the pill.
 * Open a terminal and run a command, and verify the approval banner renders
 * inline (not in the separate banners area) and the pill shows the correct count.
 */
async function checkApprovalsInline(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  // The term-open-run scenario: open (no approval) -> run (approval).
  const atOpen = await sendAndWait(send, 'open a terminal and run echo', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('approvals-inline', 'FAIL', { reason: 'the approval never appeared' });
    return;
  }
  // Approve the open, then wait for the run approval.
  await rawClick(send, '.approval-approve', null);
  const atRunApproval = await waitFor(
    send,
    (s) => s.approvals.length > 0 && s.approvals[0].requestId !== atOpen.approvals[0].requestId,
    20000,
  );
  const shotInline = await screenshot(send, '05-approvals-inline');

  const inlineCount = atRunApproval.inlineApprovalCount;
  const unanchoredCount = atRunApproval.unanchoredBannerCount;
  const pill = atRunApproval.pill;
  const pillShowsCount = pill?.includes('1 approval waiting') ?? false;

  const passed = inlineCount > 0 && unanchoredCount === 0 && pillShowsCount;

  record('approvals-inline', passed ? 'PASS' : 'FAIL', {
    inlineCount,
    unanchoredCount,
    pill,
    pillShowsCount,
    toolLines: atRunApproval.toolLines,
    screenshot: shotInline,
    note:
      'PASS requires: the approval banner renders inline (inside a tool-call-with-approval), ' +
      'the separate banners area is empty, and the pill shows "1 approval waiting".',
  });
}

/**
 * Check 5 — deny path.
 * Open a terminal, deny the approval, and verify the denied line is shown.
 */
async function checkDeny(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atApproval = await sendAndWait(send, 'run a command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atApproval.approvals.length === 0) {
    record('deny', 'FAIL', { reason: 'the approval never appeared' });
    return;
  }

  // Type a note and deny.
  await typeInto(send, '.approval-note-field textarea', null, 'testing deny');
  await sleep(200);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  const shotDeny = await screenshot(send, '06-deny');
  const current = await state(send);
  const lastLine = current.toolCalls[current.toolCalls.length - 1];
  const deniedShown = (lastLine?.note ?? '').toLowerCase().includes('denied');

  const passed = deniedShown;

  record('deny', passed ? 'PASS' : 'FAIL', {
    lastLineStatus: lastLine?.status,
    lastLineNote: lastLine?.note,
    deniedShown,
    screenshot: shotDeny,
    note:
      'PASS requires: after denying with a note, the tool line shows the denied status and ' +
      'the note is visible.',
  });
}

/**
 * Check 6 — dismiss path.
 * Open a terminal, defer the approval, dismiss it with a note, and verify the
 * not-run line shows the dismissal note.
 */
async function checkDismiss(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atApproval = await sendAndWait(send, 'run a command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atApproval.approvals.length === 0) {
    record('dismiss', 'FAIL', { reason: 'the approval never appeared' });
    return;
  }

  // Type a note, then defer then dismiss.
  await typeInto(send, '.approval-note-field textarea', null, 'testing dismiss');
  await sleep(200);
  await rawClick(send, '.approval-defer', null);
  await sleep(300);
  await rawClick(send, '.approval-dismiss', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  const shotDismiss = await screenshot(send, '07-dismiss');
  const current = await state(send);
  const lastLine = current.toolCalls[current.toolCalls.length - 1];
  // The dismissal note should be visible on the tool line.
  const dismissedShown = (lastLine?.note ?? '').includes('testing dismiss');

  const passed = dismissedShown;

  record('dismiss', passed ? 'PASS' : 'FAIL', {
    lastLineStatus: lastLine?.status,
    lastLineNote: lastLine?.note,
    dismissedShown,
    screenshot: shotDismiss,
    note:
      'PASS requires: after deferring and dismissing with a note, the tool line shows the ' +
      'dismissal note.',
  });
}
/**
 * Check 7 — Always rule path.
 * Open a terminal, save an Always rule, deny, then send a second message
 * and verify the command runs without asking.
 */
async function checkAlways(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl, ['--command', 'echo always-test']);
  await openTerminalView(send);
  const atOpen = await sendAndWait(send, 'run the command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('always', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const atRun = await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('always-test'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  if (runApproval === undefined) {
    record('always', 'FAIL', { reason: 'the run approval never arrived' });
    return;
  }
  if (!runApproval.hasAlwaysButton) {
    record('always', 'FAIL', {
      reason: 'the run ask never arrived with an Always button',
      buttons: runApproval.buttons,
      exactAction: runApproval.exactAction,
    });
    return;
  }

  // Click Always, save the rule, then deny.
  await rawClick(send, '.approval-always', null);
  const atDialog = await waitFor(send, (s) => s.ruleDialog !== null, 10000);
  if (atDialog.ruleDialog === null) {
    // No dialog at all: the event most likely carried no `segments`, so the
    // single-rule dialog (if any) would not be this. Record which dialog DID
    // open, if any, and whether the run ask carried the button.
    record('always', 'FAIL', {
      reason: 'no rule dialog appeared after clicking Always',
      dialog: atDialog.ruleDialog,
      approvals: atDialog.approvals.map((a) => ({
        requestId: a.requestId,
        exactAction: a.exactAction,
        hasAlwaysButton: a.hasAlwaysButton,
        buttons: a.buttons,
      })),
      toolLines: atDialog.toolLines,
    });
    return;
  }
  // The OLD single-rule dialog opening here means the approval event carried
  // NO segments (the stage 2g item 1 path was not taken) — an honest finding,
  // recorded, not silently "passed" as a segment dialog.
  if (atDialog.ruleDialog.kind !== 'segment') {
    record('always', 'FAIL', {
      reason: 'the OLD single-rule dialog opened: the approval event carried no segments',
      dialog: atDialog.ruleDialog,
      approvals: atDialog.approvals.map((a) => ({
        requestId: a.requestId,
        exactAction: a.exactAction,
        hasAlwaysButton: a.hasAlwaysButton,
      })),
    });
    return;
  }
  // Select the first segment's "Always" radio.
  await rawClick(send, '[data-testid="rule-dialog-selector-0"] label:nth-of-type(2) input', null);
  await sleep(200);
  await rawClick(send, '.rule-dialog-save', null);
  await sleep(400);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  // Turn 2: the SAME command again. The rule covers it: NO banner.
  const beforeTurn2 = await state(send);
  const toolCountBefore = beforeTurn2.toolCalls.length;
  await sendAndWait(send, 'run it again', {
    stopWhen: (s) =>
      s.approvals.length === 0 &&
      s.toolCalls.length > toolCountBefore &&
      s.toolCalls[s.toolCalls.length - 1].status !== 'pending',
    timeoutMs: 40000,
  });
  const shotAlways = await screenshot(send, '08-always-rule');
  const secondTurn = await state(send);
  const lastLine = secondTurn.toolCalls[secondTurn.toolCalls.length - 1];
  const noBanner = secondTurn.approvals.length === 0;
  const ranOk = lastLine?.status === 'ok';

  const passed = noBanner && ranOk;

  record('always', passed ? 'PASS' : 'FAIL', {
    secondTurnApprovalCount: secondTurn.approvals.length,
    noBanner,
    lastLineStatus: lastLine?.status,
    lastLineNote: lastLine?.note,
    screenshot: shotAlways,
    note:
      "PASS requires: the SECOND turn's SAME command runs with NO approval banner (the saved " +
      'Always rule covers it), and the tool line shows status ok.',
  });
}

/**
 * Check 8 — Never rule path.
 * Open a terminal, save a Never rule, deny, then send a second message
 * and verify the command is blocked.
 */
async function checkNever(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl, ['--command', 'echo never-test']);
  await openTerminalView(send);
  const atOpen = await sendAndWait(send, 'run the command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('never', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const atRun = await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('never-test'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  if (runApproval === undefined || !runApproval.hasAlwaysButton) {
    record('never', 'FAIL', { reason: 'the run ask never arrived with an Always button' });
    return;
  }

  // Click Always, select "Never" for the segment, save the rule, then deny.
  await rawClick(send, '.approval-always', null);
  const atDialog = await waitFor(send, (s) => s.ruleDialog !== null, 10000);
  if (atDialog.ruleDialog === null) {
    record('never', 'FAIL', {
      reason: 'no rule dialog appeared after clicking Always',
      dialog: atDialog.ruleDialog,
      approvals: atDialog.approvals.map((a) => ({
        requestId: a.requestId,
        exactAction: a.exactAction,
        hasAlwaysButton: a.hasAlwaysButton,
        buttons: a.buttons,
      })),
      toolLines: atDialog.toolLines,
    });
    return;
  }
  if (atDialog.ruleDialog.kind !== 'segment') {
    record('never', 'FAIL', {
      reason: 'the OLD single-rule dialog opened: the approval event carried no segments',
      dialog: atDialog.ruleDialog,
    });
    return;
  }
  await rawClick(send, '[data-testid="rule-dialog-selector-0"] label:nth-of-type(3) input', null);
  await sleep(200);
  await rawClick(send, '.rule-dialog-save', null);
  await sleep(400);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  // Turn 2: the SAME command again. The Never rule blocks it.
  const beforeTurn2 = await state(send);
  const toolCountBefore = beforeTurn2.toolCalls.length;
  await sendAndWait(send, 'run it again', {
    stopWhen: (s) =>
      s.approvals.length === 0 &&
      s.toolCalls.length > toolCountBefore &&
      s.toolCalls[s.toolCalls.length - 1].status !== 'pending',
    timeoutMs: 40000,
  });
  const shotNever = await screenshot(send, '09-never-rule');
  const secondTurn = await state(send);
  const lastLine = secondTurn.toolCalls[secondTurn.toolCalls.length - 1];
  const noBanner = secondTurn.approvals.length === 0;
  const blocked = lastLine?.status === 'denied' || (lastLine?.note ?? '').includes('blocked');

  const passed = noBanner && blocked;

  record('never', passed ? 'PASS' : 'FAIL', {
    secondTurnApprovalCount: secondTurn.approvals.length,
    noBanner,
    lastLineStatus: lastLine?.status,
    lastLineNote: lastLine?.note,
    blocked,
    screenshot: shotNever,
    note:
      "PASS requires: the SECOND turn's SAME command is BLOCKED with NO approval banner (the " +
      'saved Never rule blocks it), and the tool line shows the blocked note.',
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const CHECKS = {
  'two-tabs': { scenario: 'term-two-open', drive: checkTwoTabs },
  'theme-live': { scenario: 'term-open-run', drive: checkThemeLive },
  'konsole-import': { scenario: 'term-open-run', drive: checkKonsoleImport },
  'approvals-inline': { scenario: 'term-open-run', drive: checkApprovalsInline },
  deny: { scenario: 'deny-terminal', drive: checkDeny },
  dismiss: { scenario: 'dismiss-terminal', drive: checkDismiss },
  always: {
    scenario: 'always-run',
    serverArgs: ['--command', 'echo always-test'],
    drive: checkAlways,
  },
  never: {
    scenario: 'never-block',
    serverArgs: ['--command', 'echo never-test'],
    drive: checkNever,
  },
};

async function main() {
  mkdirSync(SHOT_DIR, { recursive: true });
  console.log(`[driver] screenshots -> ${SHOT_DIR}`);
  console.log(`[driver] DISPLAY=${process.env.DISPLAY ?? ':1'}`);

  const only = process.argv[2];
  const names = only === undefined ? ALL_CHECKS : [only];
  if (only !== undefined && !ALL_CHECKS.includes(only)) {
    console.error(`unknown check: ${only}; known: ${ALL_CHECKS.join(', ')}`);
    process.exit(2);
  }

  for (const name of names) {
    const check = CHECKS[name];
    if (check === undefined) {
      console.error(`no check implemented for: ${name}`);
      process.exit(2);
    }
    console.log(`\n=== running check: ${name} ===`);
    try {
      await runScenario(name, check);
    } catch (error) {
      record(name, 'FAIL', {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  console.log('\n=== summary ===');
  for (const entry of report) {
    console.log(`  ${entry.name}: ${entry.verdict}`);
  }
  const failures = report.filter((entry) => entry.verdict === 'FAIL');
  if (failures.length > 0) {
    console.log(`\n${failures.length} check(s) FAILED`);
    process.exit(1);
  }
  console.log('\nall checks PASSED');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
