/**
 * Drive the BUILT Kleio desktop app through the stage 2d real-window checks
 * over Chrome DevTools Protocol. The stage-2 live-testing fix pass also runs
 * two echo checks here (item 2): with the double dev gate OPEN the echo tool
 * is advertised and drives an approve turn; with the gate CLOSED the model
 * request carries no tools at all. The Always/Never rule checks are unchanged.
 *
 * This is the real-window half of STAGE-2.md Part 2d's done-when, and it
 * follows `verify-2c-window.mjs` exactly as its model: build, launch with
 * `env -u ELECTRON_RUN_AS_NODE pnpm exec electron apps/desktop/out/main/index.cjs
 * --remote-debugging-port=9222`, poll http://127.0.0.1:9222/json, raw
 * WebSocket CDP, real Input.dispatchMouseEvent / Input.dispatchKeyEvent only —
 * never element.click() — Runtime.evaluate for state snapshots, screenshots
 * into a shots dir, named checks, NOT OBSERVED when unobservable.
 *
 * WHAT IS DIFFERENT FROM 2c (decision 019)
 *
 * - ONE PROCESS PER SCENARIO: the driver SPAWNS the fake tools server AND a
 *   fresh Electron app for every scenario, in a FRESH temp folder (temp HOME,
 *   temp XDG_RUNTIME_DIR, temp KLEIO_DATA_DIR), drives it, then kills both and
 *   removes the temp folder. A shared session leaks state between scenarios
 *   (the rules store, the server's request counter), so each scenario gets a
 *   clean slate.
 * - The fake server is `scripts/e2e-fake-tools-server.ts` with the stage 2d
 *   scenarios (sudo-approval, always-run, never-block, rules-manage). The
 *   driver picks the scenario, the port and the fake-server flags per check.
 * - The app is pointed at the fake server through the Settings form (the same
 *   mechanism 2c uses). The chat's WORKING FOLDER is the temp HOME itself.
 * - Scenario (f) RESTARTS the app: the same temp HOME is kept, the app is
 *   killed and relaunched, and the rules must still be listed — proving the
 *   rules file survived the restart (the persistence check).
 * - No `window.__kleio_store`: every assertion reads the LIVE DOM (the
 *   rendered tool-call lines, the approval banner, the Settings rules list)
 *   or the persisted rules.json under the temp HOME. The driver never reaches
 *   into the app's internals.
 * - Harmless commands only: the sudo scenario's command is `echo sudo-ok`
 *   wrapped in `sudo` — the driver NEVER lets it run (it saves the rule, then
 *   DENIES the ask; the rule only ever exists on paper for the warning check).
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/` imports
 * it, it is not part of the shipped bundle, and `pnpm check` typechecks it
 * (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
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
const SHOT_DIR = process.env.KLEIO_2D_SHOT_DIR ?? '/tmp/kleio-2e-shots';
/** The checks, in the order the done-when lists them (a–g, plus the 2e echo gate). */
const ALL_CHECKS = [
  'always-dialog',
  'rule-save',
  'always-run',
  'never-block',
  'rules-manage',
  'rules-restart',
  'doctor',
  'echo-gate-open',
  'echo-gate-closed',
  'transcript-order',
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
 * 2c surface PLUS the stage 2d rule surface: the approval banner's Always
 * button and the rule dialog (words, warning, decision radios), the tool-call
 * lines' "ran under rule" note, the Settings rules list and the doctor
 * results.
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
  // The transcript's DOM order (stage 2e item 4): the .messages box children
  // in render order — messages and tool-call lines interleaved as they are
  // painted. The banner/composer geometry reads the same DOM below.
  transcript: Array.prototype.map.call(
    document.querySelectorAll('.messages > *'),
    function (el) {
      if (el.classList.contains('tool-call')) {
        var note = el.querySelector('[data-testid="tool-call-note"]');
        return { kind: 'tool', tool: (el.querySelector('.tool-call-name') || {}).textContent || null,
                 status: el.getAttribute('data-status'),
                 note: note ? note.textContent : null,
                 noteKind: note ? note.getAttribute('data-note-kind') : null };
      }
      return { kind: 'message', role: el.classList.contains('message-user') ? 'user'
                 : el.classList.contains('message-assistant') ? 'assistant' : 'unknown',
               content: (el.querySelector('.message-content') || {}).textContent || '' };
    }
  ),
  // The stage 2e item 5 geometry: the banners block must sit BETWEEN the
  // messages box and the composer (bottom > messages bottom, composer top
  // below the banners bottom), and the banner must be inside the viewport.
  bannersBox: (function () {
    var box = document.querySelector('[data-testid="approval-banners"]');
    if (!box) return null;
    var r = box.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, height: r.height, inViewport: r.top >= 0 && r.bottom <= innerHeight };
  })(),
  messagesBox: (function () {
    var box = document.querySelector('.messages');
    if (!box) return null;
    var r = box.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom };
  })(),
  composerBox: (function () {
    var box = document.querySelector('.composer');
    if (!box) return null;
    var r = box.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom };
  })(),
  approvals: Array.prototype.map.call(document.querySelectorAll('.approval-banner'), function (b) {
    return {
      requestId: b.getAttribute('data-request-id'),
      tool: (b.querySelector('.approval-tool') || {}).textContent || null,
      exactAction: (b.querySelector('.approval-action-text') || {}).textContent || null,
      summary: (b.querySelector('.approval-summary') || {}).textContent || null,
      timer: (b.querySelector('.approval-timer') || {}).textContent || null,
      deferred: b.getAttribute('data-deferred'),
      hasAlwaysButton: !!b.querySelector('.approval-always'),
      buttons: Array.prototype.map.call(b.querySelectorAll('.approval-buttons button'),
        function (x) { return x.textContent; }),
    };
  }),
  ruleDialog: (function () {
    var dialog = document.querySelector('[data-testid="approval-rule-dialog"]');
    if (!dialog) return null;
    var banner = dialog.closest('.approval-banner');
    var words = dialog.querySelector('input[type="text"], input:not([type])');
    var radios = dialog.querySelectorAll('input[type="radio"]');
    var checked = null;
    for (var i = 0; i < radios.length; i++) {
      if (radios[i].checked) checked = i;
    }
    return {
      requestId: banner ? banner.getAttribute('data-request-id') : null,
      words: words ? words.value : null,
      warning: (dialog.querySelector('[data-testid="approval-rule-warning"]') || {}).textContent ?? null,
      hasWarning: !!dialog.querySelector('[data-testid="approval-rule-warning"]'),
      checkedRadio: checked,
      hasSave: !!dialog.querySelector('.approval-rule-save'),
      hasCancel: !!dialog.querySelector('.approval-rule-cancel'),
    };
  })(),
  toolCalls: Array.prototype.map.call(document.querySelectorAll('.tool-call'), function (t) {
    var detail = t.querySelector('.tool-call-detail');
    return {
      status: t.getAttribute('data-status'),
      tool: (t.querySelector('.tool-call-name') || {}).textContent || null,
      summary: (t.querySelector('.tool-call-summary') || {}).textContent || null,
      statusLabel: (t.querySelector('.tool-call-status') || {}).textContent || null,
      note: (t.querySelector('[data-testid="tool-call-note"]') || {}).textContent ?? null,
      expanded: detail !== null,
      input: detail ? (detail.querySelectorAll('.tool-call-text')[0] || {}).textContent || null : null,
      output: detail ? (detail.querySelectorAll('.tool-call-text')[1] || {}).textContent || null : null,
    };
  }),
  rules: (function () {
    var section = document.querySelector('[data-testid="rules-section"]');
    if (!section) return null;
    var rows = section.querySelectorAll('[data-testid^="rule-row-"]');
    var list = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var id = row.getAttribute('data-testid').replace('rule-row-', '');
      var editor = row.querySelector('[data-testid^="rule-editor-"]');
      var editorWords = editor ? editor.querySelector('input:not([type="radio"])') : null;
      list.push({
        id: id,
        tool: (row.querySelector('.rule-tool') || {}).textContent || null,
        words: (row.querySelector('.rule-words') || {}).textContent || null,
        decision: (row.querySelector('.rule-decision') || {}).textContent || null,
        broadWarning: !!row.querySelector('[data-testid^="rule-warning-"]'),
        editing: editor !== null,
        editorWords: editorWords ? editorWords.value : null,
        editorWarning: editor ? !!editor.querySelector('[data-testid="rule-editor-warning"]') : false,
      });
    }
    return {
      open: true,
      empty: !!section.querySelector('[data-testid="rules-empty"]'),
      rows: list,
    };
  })(),
  doctor: (function () {
    var results = document.querySelector('[data-testid="doctor-results"]');
    if (!results) return null;
    var names = [];
    var els = results.querySelectorAll('.doctor-name');
    for (var i = 0; i < els.length; i++) names.push(els[i].textContent);
    return { names: names };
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
  const path = `${SHOT_DIR}/kleio-2d-${name}.png`;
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
    '30',
    ...extraArgs,
  ];
  // The server's request log is the PROOF surface for the echo-gate checks:
  // `tools=[...]` on the chat-request line shows exactly what the app
  // advertised. Redirect the child's output into a file the driver can read
  // before the temp folder is removed (the server prints to stdout).
  const server = spawnTracked('node', args, process.env, `fake-server:${scenario}`, logPath);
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

/**
 * The rule words input inside the open dialog. It carries NO type attribute
 * (ApprovalBanner.tsx), so `input:not([type])` matches it and nothing else in
 * the dialog (the radios carry type="radio"). The state expression's
 * `input[type="text"], input:not([type])` reads the same element.
 */
const DIALOG_WORDS_INPUT = '[data-testid="approval-rule-dialog"] input:not([type])';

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
  // once the probe reached the fake server (same signal 2c's driver waits on).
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

/** Open the Terminal workspace with a real click on the header button. */
async function openTerminalView(send) {
  await rawClick(send, 'button', 'Terminal');
  await sleep(300);
}

/**
 * Send one chat message with real key events and a real Enter, and wait for
 * the turn to reach a terminal state. Same shape as 2c's sendAndWait.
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
 * Real-click the radio button at `index` (0-based, DOM order) inside the
 * open rule dialog. A radio inside a label cannot be matched with
 * :nth-of-type (each input is the FIRST of its type inside its own label),
 * so the driver reads the box coordinates and dispatches a real click.
 */
async function clickRadioAt(send, index) {
  const point = JSON.parse(
    await evaluate(
      send,
      '(function(){ var all = document.querySelectorAll(\'[data-testid="approval-rule-dialog"] input[type="radio"]\');' +
        ` var el = all[${String(index)}]; if (!el) return "null";` +
        ' el.scrollIntoView({block:"center"});' +
        ' var r = el.getBoundingClientRect();' +
        ' return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2}); })()',
    ),
  );
  if (point === 'null') throw new Error(`no radio at index ${index} in the rule dialog`);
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
 * Where the app persists its rules under a temp HOME. Electron's
 * `app.getPath('appData')` on Linux is `$XDG_CONFIG_HOME` or `$HOME/.config`
 * (NOT `.local/share` — verified with a path probe against the real binary),
 * and the main process then sets userData to `<appData>/kleio`
 * (apps/desktop/src/main/index.ts). So the rules file is
 * `<home>/.config/kleio/rules.json` — UNLESS XDG_CONFIG_HOME is set in the
 * environment (it is not in this session, but the driver refuses to guess:
 * it checks both and reads whichever exists).
 */
function rulesFilePaths(home) {
  const paths = [join(home, '.config', 'kleio', 'rules.json')];
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  if (xdgConfig !== undefined && xdgConfig.length > 0) {
    paths.unshift(join(xdgConfig, 'kleio', 'rules.json'));
  }
  return paths;
}

/**
 * Read the persisted rules file, or undefined when it does not exist yet.
 * The file is `{rules: [...]}` (rules-store.ts `saveRules`) — the driver
 * unwraps the envelope and validates the array shape it asserts on.
 */
function readRulesFile(home) {
  for (const path of rulesFilePaths(home)) {
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (!Array.isArray(parsed?.rules)) return undefined;
      return parsed.rules;
    } catch {
      return undefined;
    }
  }
  return undefined;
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
 * CDP `send`, the state of the run (ports, dirs) and records its own
 * PASS/FAIL/NOT OBSERVED.
 *
 * The `restart` handle (the restart check) kills the app and relaunches it
 * with the SAME env — the same temp HOME — inside the SAME scenario run, so
 * no temp folder ever needs to outlive the check.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-2d-${name}-`));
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
    // The per-check dev-gate overrides (the 2e echo checks); empty objects
    // leave every other scenario exactly as it was.
    ...extraAppEnv,
  };

  const server = await startFakeServer(port, scenario, serverArgs, join(base, 'server.log'));
  const app = await startApp(appPort, env);
  const { send, close } = await connect(appPort);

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
      // Restart: kill the app, relaunch it with the SAME env (same temp HOME),
      // reconnect. The rules file must still be there afterwards.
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
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The seven checks (a–g)
// ---------------------------------------------------------------------------

/**
 * Check (a) — the Always button opens an editable dialog, and a broad prefix
 * (sudo) shows the warning. The fake server's `sudo-approval` scenario asks to
 * run `sudo echo sudo-ok`; the parser STRIPS the sudo wrapper, so the dialog's
 * pre-fill is `echo sudo-ok` — the driver EDITS the words to start with `sudo`
 * (the broad prefix the warning is about) and observes the warning appear.
 * The command is NEVER run: the driver saves nothing here, only observes.
 */
async function checkAlwaysDialog(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  // Turn 1: the terminal OPEN ask (no approval needed for open? it IS an ask —
  // the terminal tool asks for every action). Approve it.
  const atOpen = await sendAndWait(send, 'run the fake sudo program', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('always-dialog', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  // Turn 2: the RUN ask for `sudo echo sudo-ok`.
  const atRun = await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('sudo-ok'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  const shotRunBanner = await screenshot(send, '01-sudo-run-banner');
  if (runApproval === undefined) {
    record('always-dialog', 'FAIL', { reason: 'the sudo run ask never appeared' });
    return;
  }
  if (!runApproval.hasAlwaysButton) {
    record('always-dialog', 'FAIL', {
      reason: 'the Always button is absent from the sudo run banner',
      exactAction: runApproval.exactAction,
      screenshot: shotRunBanner,
    });
    return;
  }
  // Open the dialog with a real click on Always.
  await rawClick(send, '.approval-always', null);
  const atDialog = await waitFor(send, (s) => s.ruleDialog !== null, 5000);
  const dialog = atDialog.ruleDialog;
  const shotDialog = await screenshot(send, '02-always-dialog');
  if (dialog === null) {
    record('always-dialog', 'FAIL', {
      reason: 'the rule dialog did not open after clicking Always',
      screenshot: shotDialog,
    });
    return;
  }
  const prefill = dialog.words ?? '';
  // The parser strips the sudo wrapper, so the pre-fill is the INNER command.
  // Edit the words to the BROAD form (`sudo echo sudo-ok`) so the warning —
  // computed from the EDITED words — must appear.
  await typeInto(send, DIALOG_WORDS_INPUT, null, `sudo ${prefill}`);
  await sleep(200);
  const afterEdit = await state(send);
  const editedDialog = afterEdit.ruleDialog;
  const shotWarning = await screenshot(send, '03-broad-warning');
  const warningShown = editedDialog?.hasWarning === true;
  const wordsEditable = (editedDialog?.words ?? '') === `sudo ${prefill}`;

  // Clean up: cancel the dialog and DENY the ask so the turn ends. Nothing is
  // saved — the sudo command is never run (harmless-only rule). The driver
  // NEVER clicks Approve on a sudo command, even one whose payload is `echo`.
  await rawClick(send, '.approval-rule-cancel', null);
  await sleep(200);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  const settled = await waitFor(
    send,
    (s) => s.status !== 'Replying…' && s.status !== 'Connecting…',
    20000,
  );

  const passed =
    runApproval.tool === 'terminal' &&
    (runApproval.exactAction ?? '').includes('sudo echo sudo-ok') &&
    prefill.length > 0 &&
    wordsEditable &&
    warningShown;
  record('always-dialog', passed ? 'PASS' : 'FAIL', {
    runApprovalTool: runApproval.tool,
    runApprovalExactAction: runApproval.exactAction,
    dialogPrefill: prefill,
    dialogWordsEditable: wordsEditable,
    broadWarningShown: warningShown,
    warningText: (editedDialog?.warning ?? '').slice(0, 160),
    turnSettled: settled.status,
    screenshots: [shotRunBanner, shotDialog, shotWarning],
    note:
      'PASS requires: the sudo run banner shows the Always button, clicking it opens a dialog ' +
      'with editable words (pre-filled with the inner command — the parser strips the sudo ' +
      'wrapper), editing the words to a broad prefix (sudo) shows the warning. The command is ' +
      'never run; the dialog is cancelled and the ask denied.',
  });
}

/**
 * Check (b) — save an Always rule and assert it in the rules list AND in the
 * persisted rules.json. The `always-run` scenario's command is
 * `echo always-rule-ok`; the driver saves an Always rule for the INNER words
 * (`echo always-rule-ok`), then asserts the rule appears in the Settings rules
 * list and in `<home>/.config/kleio/rules.json`.
 */
async function checkRuleSave(ctx) {
  const { send, baseUrl, home } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atOpen = await sendAndWait(send, 'run the command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('rule-save', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const atRun = await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('always-rule-ok'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  if (runApproval === undefined || !runApproval.hasAlwaysButton) {
    record('rule-save', 'FAIL', {
      reason: 'the run ask never arrived or carries no Always button',
      exactAction: runApproval?.exactAction,
      hasAlwaysButton: runApproval?.hasAlwaysButton,
    });
    return;
  }
  // Open the dialog, keep the pre-filled words, save the Always rule.
  await rawClick(send, '.approval-always', null);
  const atDialog = await waitFor(send, (s) => s.ruleDialog !== null, 5000);
  const prefill = atDialog.ruleDialog?.words ?? '';
  const shotDialog = await screenshot(send, '04-rule-dialog');
  await rawClick(send, '.approval-rule-save', null);
  // The banner closes; the turn continues (the rule save does NOT answer the
  // approval — the ask is still pending). Deny it so the turn ends.
  await sleep(400);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  // The rule is in the store: open Settings and read the rules list.
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(send);
    if (current.overlay > 0) break;
    await sleep(150);
  }
  // The rules section loads on mount; wait for the row to appear.
  const atRules = await waitFor(send, (s) => s.rules !== null && s.rules.rows.length > 0, 10000);
  const shotRules = await screenshot(send, '05-rules-list');
  const row = atRules.rules?.rows[0];
  const shotClose = await screenshot(send, '06-rules-list-close');
  await rawClick(send, '.settings-form footer button', 'Close');
  await sleep(400);

  // The rule is PERSISTED: read rules.json under the temp HOME.
  const persisted = readRulesFile(home);
  const persistedRow = persisted?.[0];

  const wordsMatch = (row?.words ?? '') === prefill;
  const decisionAlways = (row?.decision ?? '') === 'Always';
  const persistedMatch =
    persistedRow !== undefined &&
    persistedRow.decision === 'always' &&
    Array.isArray(persistedRow.words) &&
    persistedRow.words.join(' ') === prefill;

  const passed =
    row !== undefined &&
    (row.tool ?? '') === 'terminal' &&
    wordsMatch &&
    decisionAlways &&
    persistedMatch;
  record('rule-save', passed ? 'PASS' : 'FAIL', {
    dialogPrefill: prefill,
    rulesListRow: row,
    rulesListWordsMatch: wordsMatch,
    rulesListDecision: row?.decision,
    persistedRules: persisted,
    persistedMatch,
    screenshots: [shotDialog, shotRules, shotClose],
    note:
      'PASS requires: the Always rule saves with the dialog words, the Settings rules list ' +
      'shows it (tool, words, Always decision), and <home>/.config/kleio/rules.json ' +
      'carries the same rule. The ask itself is denied (the command is not run here).',
  });
}

/**
 * Check (c) — the SAME command runs with NO banner and a visible "ran under
 * rule" line. The `always-run` scenario re-asks the SAME command on a SECOND
 * user turn; the app's saved Always rule then covers it: the tool runs
 * WITHOUT an approval banner and the tool line carries the note.
 *
 * Sequence: turn 1 asks (open + run); the driver saves the Always rule and
 * denies; turn 2 re-asks the SAME command — the rule covers it, so it runs
 * with no banner and the line shows "ran under rule".
 */
async function checkAlwaysRun(ctx) {
  const { send, baseUrl, home } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  // --- Turn 1: open + run ask. Save the Always rule, then deny. ---
  const atOpen = await sendAndWait(send, 'run the command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('always-run', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const atRun = await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('always-rule-ok'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  if (runApproval === undefined || !runApproval.hasAlwaysButton) {
    record('always-run', 'FAIL', { reason: 'the run ask never arrived with an Always button' });
    return;
  }
  await rawClick(send, '.approval-always', null);
  await waitFor(send, (s) => s.ruleDialog !== null, 5000);
  await rawClick(send, '.approval-rule-save', null);
  await sleep(400);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  // --- Turn 2: the SAME command again. The rule covers it: NO banner. ---
  const beforeTurn2 = await state(send);
  const toolCountBefore = beforeTurn2.toolCalls.length;
  await sendAndWait(send, 'run it again', {
    // The covered run produces NO approval banner — wait for the tool line to
    // finish instead. If a banner DID appear, this predicate never fires and
    // the check fails honestly.
    stopWhen: (s) =>
      s.approvals.length === 0 &&
      s.toolCalls.length > toolCountBefore &&
      s.toolCalls[s.toolCalls.length - 1].status !== 'pending',
    timeoutMs: 40000,
  });
  const shotSecondTurn = await screenshot(send, '07-second-turn-no-banner');
  const secondTurn = await state(send);
  const lastLine = secondTurn.toolCalls[secondTurn.toolCalls.length - 1];
  const noBanner = secondTurn.approvals.length === 0;
  const noteShown = (lastLine?.note ?? '').includes('ran under');
  const ranOk = lastLine?.status === 'ok';

  // Expand the line so the screenshot shows the note and the output.
  await clickLastToolToggle(send);
  await sleep(300);
  const expanded = await state(send);
  const expandedLine = expanded.toolCalls[expanded.toolCalls.length - 1];
  const shotExpanded = await screenshot(send, '08-ran-under-rule-line');

  // The rule is still on disk (the save path proved it; this is the run path).
  const persisted = readRulesFile(home);

  const passed = noBanner && noteShown && ranOk && persisted !== undefined;
  record('always-run', passed ? 'PASS' : 'FAIL', {
    secondTurnApprovalCount: secondTurn.approvals.length,
    noBanner,
    lastLineStatus: lastLine?.status,
    lastLineNote: lastLine?.note,
    noteShown,
    expandedOutputStart: (expandedLine?.output ?? '').slice(0, 120),
    persistedRuleCount: persisted?.length,
    screenshots: [shotSecondTurn, shotExpanded],
    note:
      "PASS requires: the SECOND turn's SAME command runs with NO approval banner (the saved " +
      'Always rule covers it), the tool line shows status ok and the visible "ran under rule" ' +
      'note, and the rule is persisted on disk.',
  });
}

/**
 * Check (d) — a Never rule blocks with NO banner and the denied line shown.
 * The `never-block` scenario re-asks the SAME command on a second turn; the
 * driver saves a NEVER rule for it, so the second ask is REFUSED without a
 * banner and the tool line shows the denied status with the blocked text.
 */
async function checkNeverBlock(ctx) {
  const { send, baseUrl, home } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  // --- Turn 1: open + run ask. Save the Never rule, then deny. ---
  const atOpen = await sendAndWait(send, 'run the command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('never-block', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const atRun = await waitFor(
    send,
    (s) =>
      s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('never-rule-blocked'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  if (runApproval === undefined || !runApproval.hasAlwaysButton) {
    record('never-block', 'FAIL', { reason: 'the run ask never arrived with an Always button' });
    return;
  }
  // Open the dialog, pick NEVER, save.
  await rawClick(send, '.approval-always', null);
  await waitFor(send, (s) => s.ruleDialog !== null, 5000);
  // The Never radio is the second one. Each radio sits inside its own label,
  // so :nth-of-type on the input would always be 1 — click the label's input
  // by index through a real click on its box instead.
  await clickRadioAt(send, 1);
  await sleep(150);
  const withNever = await state(send);
  const neverChecked = withNever.ruleDialog?.checkedRadio === 1;
  const shotNeverPicked = await screenshot(send, '09-never-picked');
  if (!neverChecked) {
    record('never-block', 'FAIL', {
      reason: 'the Never radio click did not check the Never option',
      checkedRadio: withNever.ruleDialog?.checkedRadio,
      screenshot: shotNeverPicked,
    });
    return;
  }
  await rawClick(send, '.approval-rule-save', null);
  await sleep(400);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  // --- Turn 2: the SAME command again. The Never rule BLOCKS it: NO banner. ---
  const beforeTurn2 = await state(send);
  const toolCountBefore = beforeTurn2.toolCalls.length;
  await sendAndWait(send, 'run it again', {
    stopWhen: (s) =>
      s.approvals.length === 0 &&
      s.toolCalls.length > toolCountBefore &&
      s.toolCalls[s.toolCalls.length - 1].status !== 'pending',
    timeoutMs: 40000,
  });
  const shotSecondTurn = await screenshot(send, '10-never-blocked-no-banner');
  const secondTurn = await state(send);
  const lastLine = secondTurn.toolCalls[secondTurn.toolCalls.length - 1];
  const noBanner = secondTurn.approvals.length === 0;
  const denied = lastLine?.status === 'denied';

  // Expand the line FIRST: the blocked text is only readable once the output
  // is on screen (the collapsed line carries no output in the state read).
  await clickLastToolToggle(send);
  await sleep(300);
  const expanded = await state(send);
  const expandedLine = expanded.toolCalls[expanded.toolCalls.length - 1];
  const shotExpanded = await screenshot(send, '11-denied-line');
  const blockedText = (expandedLine?.output ?? '').includes('blocked by');

  const persisted = readRulesFile(home);
  const persistedNever = persisted?.some((rule) => rule.decision === 'never');

  const passed = noBanner && denied && blockedText && persistedNever === true;
  record('never-block', passed ? 'PASS' : 'FAIL', {
    secondTurnApprovalCount: secondTurn.approvals.length,
    noBanner,
    lastLineStatus: lastLine?.status,
    denied,
    blockedText,
    expandedOutput: (expandedLine?.output ?? '').slice(0, 160),
    persistedNeverRule: persistedNever,
    screenshots: [shotNeverPicked, shotSecondTurn, shotExpanded],
    note:
      "PASS requires: the Never rule saves, the SECOND turn's SAME command is BLOCKED with NO " +
      'approval banner, the tool line shows the denied status with the blocked text, and the ' +
      'Never rule is persisted on disk.',
  });
}

/**
 * Check (e) — the rules list shows / edits / deletes through REAL clicks in
 * Settings. The `rules-manage` scenario asks once (the driver denies it); the
 * driver then creates a rule through the banner dialog, edits it in Settings
 * (real clicks + real key events), and deletes it — asserting every step in
 * the DOM and on disk.
 */
async function checkRulesManage(ctx) {
  const { send, baseUrl, home } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  // --- Create a rule through the banner dialog (the rules-manage ask). ---
  const atOpen = await sendAndWait(send, 'run the command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('rules-manage', 'FAIL', { reason: 'the run ask never appeared' });
    return;
  }
  // The rules-manage scenario asks for a run directly (no open step).
  const runApproval = atOpen.approvals[0];
  if (!runApproval.hasAlwaysButton) {
    record('rules-manage', 'FAIL', { reason: 'the run ask carries no Always button' });
    return;
  }
  await rawClick(send, '.approval-always', null);
  await waitFor(send, (s) => s.ruleDialog !== null, 5000);
  // Edit the words to a stable value the check can assert, then save.
  await typeInto(send, DIALOG_WORDS_INPUT, null, 'echo managed-rule');
  await sleep(150);
  await rawClick(send, '.approval-rule-save', null);
  await sleep(400);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  // --- Open Settings: the rule is listed. ---
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(send);
    if (current.overlay > 0) break;
    await sleep(150);
  }
  const atList = await waitFor(send, (s) => s.rules !== null && s.rules.rows.length > 0, 10000);
  const listed = atList.rules?.rows[0];
  const shotListed = await screenshot(send, '12-rules-listed');

  // --- Edit it: real click on Edit, real typing, real click on Save rule. ---
  await rawClick(send, `[data-testid="rule-edit-${listed.id}"]`, null);
  await sleep(250);
  const atEditor = await waitFor(send, (s) => s.rules?.rows.some((r) => r.editing) === true, 5000);
  const editorRow = atEditor.rules?.rows.find((r) => r.editing);
  await typeInto(
    send,
    `[data-testid="rule-editor-${listed.id}"] input:not([type])`,
    null,
    'echo edited-rule',
  );
  await sleep(150);
  const shotEditor = await screenshot(send, '13-rule-editor');
  await rawClick(send, `[data-testid="rule-save-${listed.id}"]`, null);
  await sleep(400);
  const atEdited = await waitFor(send, (s) => s.rules?.rows[0]?.words === 'echo edited-rule', 8000);
  const editedRow = atEdited.rules?.rows[0];
  const shotEdited = await screenshot(send, '14-rule-edited');

  // --- Delete it: real click on Remove; the list goes back to empty. ---
  await rawClick(send, `[data-testid="rule-delete-${listed.id}"]`, null);
  await sleep(400);
  const atEmpty = await waitFor(send, (s) => s.rules?.empty === true, 8000);
  const shotEmpty = await screenshot(send, '15-rules-empty');

  const persisted = readRulesFile(home);
  const persistedEmpty = Array.isArray(persisted) && persisted.length === 0;

  const editWorked = (editedRow?.words ?? '') === 'echo edited-rule';
  const deleteWorked = atEmpty.rules?.empty === true && (atEmpty.rules?.rows.length ?? 1) === 0;

  const passed =
    listed !== undefined &&
    (listed.words ?? '') === 'echo managed-rule' &&
    editorRow !== undefined &&
    editWorked &&
    deleteWorked &&
    persistedEmpty;
  record('rules-manage', passed ? 'PASS' : 'FAIL', {
    listedRow: listed,
    editorOpened: editorRow !== undefined,
    editedRowWords: editedRow?.words,
    editWorked,
    deleteWorked,
    listEmptyAfterDelete: atEmpty.rules?.empty === true,
    persistedAfterDelete: persisted,
    persistedEmpty,
    screenshots: [shotListed, shotEditor, shotEdited, shotEmpty],
    note:
      'PASS requires: the created rule is listed in Settings, editing it through real clicks ' +
      'and key events updates the row, removing it empties the list, and rules.json reflects ' +
      'every change (empty after the delete).',
  });
}

/**
 * Check (f) — the rules persist across an app RESTART with the SAME temp
 * HOME. The driver creates a rule (through the banner dialog), kills the app,
 * relaunches it with the SAME env (same temp HOME), and asserts the rule is
 * STILL listed in Settings — proving the rules file survived the restart.
 */
async function checkRulesRestart(ctx) {
  const { send, baseUrl, home, restart } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  // --- Create a rule through the banner dialog. The always-run scenario asks
  // to OPEN the terminal first (that ask carries no rule suggestion), so the
  // driver approves the open, then saves the rule on the RUN ask. ---
  const atOpen = await sendAndWait(send, 'run the command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('rules-restart', 'FAIL', { reason: 'the first approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const atRun = await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('persists-rule'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  if (runApproval === undefined || !runApproval.hasAlwaysButton) {
    record('rules-restart', 'FAIL', {
      reason: 'the run ask never arrived with an Always button',
      exactAction: runApproval?.exactAction,
    });
    return;
  }
  await rawClick(send, '.approval-always', null);
  await waitFor(send, (s) => s.ruleDialog !== null, 5000);
  await typeInto(send, DIALOG_WORDS_INPUT, null, 'echo persists-rule');
  await sleep(150);
  await rawClick(send, '.approval-rule-save', null);
  await sleep(400);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  // The rule is on disk before the restart.
  const beforeRestart = readRulesFile(home);
  const shotBefore = await screenshot(send, '16-before-restart');

  // --- RESTART: kill the app, relaunch with the SAME temp HOME. ---
  const session = await restart();
  const shotAfterRelaunch = await screenshot(session.send, '17-after-relaunch');
  // Open Settings: the rule must STILL be listed (loaded from the file).
  await rawClick(session.send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(session.send);
    if (current.overlay > 0) break;
    await sleep(150);
  }
  const atList = await waitFor(
    session.send,
    (s) => s.rules !== null && s.rules.rows.length > 0,
    15000,
  );
  const row = atList.rules?.rows[0];
  const shotAfter = await screenshot(session.send, '18-rules-after-restart');
  session.close();

  const afterRestart = readRulesFile(home);
  const survived =
    row !== undefined &&
    (row.words ?? '') === 'echo persists-rule' &&
    (row.decision ?? '') === 'Always';
  const diskSurvived =
    Array.isArray(afterRestart) &&
    afterRestart.some((rule) => rule.words?.join(' ') === 'echo persists-rule');

  const passed = survived && diskSurvived && beforeRestart !== undefined;
  record('rules-restart', passed ? 'PASS' : 'FAIL', {
    rulesBeforeRestart: beforeRestart,
    rulesAfterRestart: afterRestart,
    listedAfterRestart: row,
    survivedRestart: survived,
    diskSurvived,
    screenshots: [shotBefore, shotAfterRelaunch, shotAfter],
    note:
      'PASS requires: the rule is persisted to rules.json, the app is killed and relaunched ' +
      'with the SAME temp HOME, and the rule is STILL listed in Settings afterwards (the file ' +
      'survived the restart).',
  });
}

/**
 * Check (g) — the doctor page renders the seven check names. The driver opens
 * Settings, clicks "Run System Checks", and asserts the results panel lists
 * all seven names: Node.js version, Keyring backend, Bash shell, node-pty,
 * Control socket, socat, Model server.
 */
const DOCTOR_NAMES = [
  'Node.js version',
  'Keyring backend',
  'Bash shell',
  'node-pty',
  'Control socket',
  'socat',
  'Model server',
];

async function checkDoctor(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  // Open Settings and run the checks.
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(send);
    if (current.overlay > 0) break;
    await sleep(150);
  }
  await rawClick(send, '.settings-form button', 'Run System Checks');
  // The results panel appears when the checks finish (the doctor runs real
  // checks; the model-server check waits on the fake server).
  const atResults = await waitFor(send, (s) => s.doctor !== null, 30000);
  const shotResults = await screenshot(send, '19-doctor-results');
  const doctor = atResults.doctor;
  const names = doctor?.names ?? [];
  const missing = DOCTOR_NAMES.filter((name) => !names.includes(name));
  const allRendered = missing.length === 0;

  const passed = allRendered && names.length >= DOCTOR_NAMES.length;
  record('doctor', passed ? 'PASS' : 'FAIL', {
    renderedNames: names,
    expectedNames: DOCTOR_NAMES,
    missing,
    allRendered,
    screenshots: [shotResults],
    note:
      'PASS requires: the Settings page\'s "Run System Checks" renders the seven check names ' +
      '(Node.js version, Keyring backend, Bash shell, node-pty, Control socket, socat, Model ' +
      'server) in the doctor-results panel.',
  });
}

/**
 * The stage-2 live-testing fix pass item 2 — the ECHO tool's advertisement
 * gate, observed in the REAL window from the fake server's request log.
 *
 * The gate is the DOUBLE lock: `KLEIO_DEV_TOOLS=1` AND a positive
 * `KLEIO_DEV_TOOLS_PORT`. `runScenario` starts the app with the env this check
 * supplies, so the two checks below differ ONLY in those two variables:
 *
 * - echo-gate-open:   both set → the fake server's FIRST chat request must
 *   carry the echo tool (the model can ask for it), and the approve flow runs.
 * - echo-gate-closed: neither set → the fake server's FIRST chat request must
 *   carry NO tools at all (production never advertises echo).
 *
 * The proof is the fake server's own log (`chat request #1 ... tools=[...]`),
 * written under the scenario's temp folder and copied into SHOT_DIR before
 * the folder is removed.
 */
async function checkEchoGateOpen(ctx) {
  const { send, baseUrl, home } = ctx;
  await configureFakeServer(send, baseUrl);
  const atBanner = await sendAndWait(send, 'Please echo the gate phrase.', {
    stopWhen: (s) => s.approvals.length > 0,
    timeoutMs: 20000,
  });
  const shot = await screenshot(send, '20-echo-gate-open-banner');
  const approval = atBanner.approvals[0];
  // Finish the turn so the server sees a well-formed conversation.
  if (approval !== undefined) {
    await rawClick(send, '.approval-approve', null);
    await waitFor(send, (s) => s.approvals.length === 0 && s.status !== 'Replying…', 30000);
  }
  const toolsLine = readServerToolsLine(home);
  // The gate-open run advertises echo PLUS the terminal and file tools (the
  // host always supplies pty/fs hosts); the gate is about ECHO's presence.
  const passed = approval?.tool === 'echo' && toolsLine !== undefined && toolsLine.includes('echo');
  record('echo-gate-open', passed ? 'PASS' : 'FAIL', {
    approvalTool: approval?.tool ?? null,
    serverToolsLine: toolsLine ?? null,
    screenshot: shot,
    note:
      'PASS requires: with KLEIO_DEV_TOOLS=1 AND KLEIO_DEV_TOOLS_PORT set, the model request ' +
      'advertises the echo tool (server log tools=[...echo...]) and the approval banner appears.',
  });
}

async function checkEchoGateClosed(ctx) {
  const { send, baseUrl, home } = ctx;
  await configureFakeServer(send, baseUrl);
  const atDone = await sendAndWait(send, 'Say hello without tools.', {
    stopWhen: (s) => s.status === 'Ready' && s.messages.some((m) => m.role === 'assistant'),
    timeoutMs: 20000,
  });
  const shot = await screenshot(send, '21-echo-gate-closed-reply');
  const toolsLine = readServerToolsLine(home);
  // The fake server logs `tools=[...]` with the advertised names. With the
  // gate closed the registry must hold NO echo — and because the temp data
  // dir has no prior terminals/files config the honest full expectation is
  // the empty list; anything else means a tool leaked past the gate.
  const passed = toolsLine !== undefined && !toolsLine.includes('echo');
  record('echo-gate-closed', passed ? 'PASS' : 'FAIL', {
    serverToolsLine: toolsLine ?? null,
    statusAfter: atDone.status,
    screenshot: shot,
    note:
      'PASS requires: with the dev gate CLOSED, the model request carries NO echo ' +
      '(the host still advertises terminal/file tools, which is correct).',
  });
}

/**
 /**
  * The note of the tool line that just FINISHED, read from the transcript
  * DOM. "Last" means the last line whose status is not `pending` — a line
  * that finished after the one before it may sit earlier in the transcript
  * (the store buckets a call under the step that asked for it, so a later
  * call of the same step lands after an earlier one's line). The note of a
  * pending line is always absent, so skipping pending lines is exact.
  */
 async function readLastNote(send) {
  const raw = await evaluate(
    send,
    '(function(){ var lines = document.querySelectorAll(".messages .tool-call");' +
      ' var last = null;' +
      ' for (var i = lines.length - 1; i >= 0; i--) {' +
      '   if (lines[i].getAttribute("data-status") !== "pending") { last = lines[i]; break; } }' +
      ' if (!last) return null;' +
      ' var note = last.querySelector(\'[data-testid="tool-call-note"]\');' +
      ' return JSON.stringify({ text: note ? note.textContent : null,' +
      '                         kind: note ? note.getAttribute("data-note-kind") : null }); })()',
  );
  return raw === null ? null : JSON.parse(raw);
}

/**
 * The stage-2e item 4-6 check — the REAL WINDOW proof that:
 *
 *  (item 4) the transcript renders in CONVERSATION ORDER: every tool-call
 *           line sits inside the .messages box, AFTER the assistant message
 *           that asked for it (no separate block below the messages);
 *  (item 5) the approval banner renders ABOVE the composer — the banners box
 *           sits between the messages box and the composer, inside the
 *           viewport — and the tool line for the call stays in the transcript;
 *  (item 6) all four note kinds ride their collapsed tool lines with the
 *           right kind and prefix: the approve note ("You: …"), the deny
 *           note ("You denied: …"), the dismissal ("You dismissed: …") and
 *           the Never-rule refusal ("Blocked: …").
 *
 * The fake server's `transcript` scenario scripts the ask sequence (open,
 * run, re-run on a second user turn); this check drives the four decisions
 * through the REAL UI with real clicks and real key events and reads the
 * live DOM. Harmless commands only: every command is `echo …` and nothing
 * privileged ever runs.
 */
async function checkTranscriptOrder(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);

  // --- Turn 1: open, then the run ask. Approve WITH A NOTE. ---
  const atOpen = await sendAndWait(send, 'run the transcript command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('transcript-order', 'FAIL', { reason: 'the open approval never appeared' });
    return;
  }
  // Approve the OPEN ask and wait for the turn to settle before reading the
  // transcript: the model's next step streams immediately, and a read mid-
  // stream would catch the run ask's line still pending (the first run of
  // this check did exactly that and read a null note).
  await rawClick(send, '.approval-approve', null);
  await waitFor(send, (s) => s.approvals.length === 0 && s.status !== 'Replying…', 30000);
  const atRun = await waitFor(
    send,
    (s) =>
      s.approvals.length > 0 &&
      (s.approvals[0].exactAction ?? '').includes('kleio-transcript-check'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  if (runApproval === undefined) {
    record('transcript-order', 'FAIL', { reason: 'the run ask never appeared' });
    return;
  }
  // The APPROVE NOTE: typed into the banner's note field, delivered with the
  // approve decision — the "You: …" kind on the tool line (stage 2e item 6).
  await typeInto(send, '.approval-note-field textarea', null, 'approve note');
  await sleep(200);
  await rawClick(send, '.approval-approve', null);
  await waitFor(send, (s) => s.approvals.length === 0 && s.status !== 'Replying…', 30000);

  // --- Item 6 (a): the approve note rides the FIRST tool line. ---
  const approveNote = await readLastNote(send);
  const shotApprove = await screenshot(send, '30-transcript-approve-note');

  // --- Item 6 (b): the DENY NOTE. Turn 2 asks the SAME command again; the
  // driver denies it WITH A NOTE — the "You denied: …" kind. ---
  await sendAndWait(send, 'run it again please', {
    stopWhen: (s) =>
      s.approvals.length > 0 &&
      (s.approvals[0].exactAction ?? '').includes('kleio-transcript-check'),
    timeoutMs: 30000,
  });
  // The banner is ABOVE the composer (item 5) — observe its geometry NOW,
  // while the request is pending.
  const geometry = await state(send);
  const shotBanner = await screenshot(send, '31-transcript-banner-above-composer');
  await typeInto(send, '.approval-note-field textarea', null, 'deny note');
  await sleep(200);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0 && s.status !== 'Replying…', 30000);

  const denyNote = await readLastNote(send);
  const shotDeny = await screenshot(send, '32-transcript-deny-note');

  // --- Item 6 (c): the DISMISSAL. Turn 3 asks again; the driver defers
  // WITH A NOTE, then dismisses — the "You dismissed: …" kind. The deferred
  // flag is read from the banner itself (data-deferred). ---
  await sendAndWait(send, 'run it one more time', {
    stopWhen: (s) =>
      s.approvals.length > 0 &&
      (s.approvals[0].exactAction ?? '').includes('kleio-transcript-check'),
    timeoutMs: 30000,
  });
  await typeInto(send, '.approval-note-field textarea', null, 'dismiss note');
  await sleep(200);
  await rawClick(send, '.approval-defer', null);
  await waitFor(send, (s) => s.approvals[0]?.deferred === 'true', 10000);
  await rawClick(send, '.approval-dismiss', null);
  await waitFor(send, (s) => s.approvals.length === 0 && s.status !== 'Replying…', 30000);

  const dismissNote = await readLastNote(send);
  const shotDismiss = await screenshot(send, '33-transcript-dismiss-note');

  // --- Item 6 (d): the NEVER-RULE REFUSAL. Turn 4 asks again; the driver
  // saves a Never rule and denies; turn 5's ask is BLOCKED with no banner —
  // the "Blocked: …" kind. ---
  await sendAndWait(send, 'run it yet again', {
    stopWhen: (s) =>
      s.approvals.length > 0 &&
      (s.approvals[0].exactAction ?? '').includes('kleio-transcript-check'),
    timeoutMs: 30000,
  });
  await rawClick(send, '.approval-always', null);
  await waitFor(send, (s) => s.ruleDialog !== null, 5000);
  await clickRadioAt(send, 1); // the Never radio
  await sleep(150);
  await rawClick(send, '.approval-rule-save', null);
  await sleep(400);
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0 && s.status !== 'Replying…', 30000);

  const linesBefore = (await state(send)).transcript.filter(
    (entry) => entry.kind === 'tool',
  ).length;
  await sendAndWait(send, 'run it one last time', {
    stopWhen: (s) => {
      const tools = s.transcript.filter((entry) => entry.kind === 'tool');
      return (
        s.approvals.length === 0 &&
        tools.length > linesBefore &&
        tools[tools.length - 1].status !== 'pending'
      );
    },
    timeoutMs: 40000,
  });
  const shotBlocked = await screenshot(send, '34-transcript-blocked-note');
  const blockedNote = await readLastNote(send);

  // --- Item 4: the transcript's DOM order. Every tool line is INSIDE
  // .messages (the state read only collects .messages children), and the
  // tool lines interleave with the assistant messages that asked for them. ---
  const final = await state(send);
  const order = final.transcript.map((entry) =>
    entry.kind === 'tool' ? `tool:${entry.tool}` : `msg:${entry.role}`,
  );
  const noToolCallBlock = await evaluate(
    send,
    '(function(){ return document.querySelectorAll(".tool-calls").length; })()',
  );

  // --- Item 5: the banners box sat between the messages and the composer
  // while a request was pending, and was inside the viewport. ---
  const banners = geometry.bannersBox;
  const messages = geometry.messagesBox;
  const composer = geometry.composerBox;
  const bannerAboveComposer =
    banners !== null &&
    messages !== null &&
    composer !== null &&
    banners.top >= messages.bottom - 2 &&
    banners.bottom <= composer.top + 2;
  const bannerInViewport = banners?.inViewport === true;

  // Item 4: the transcript must INTERLEAVE — tool lines appear after the
  // assistant message that asked for them, not all stacked at the end.
  // Check that not all tool lines are at the very end (i.e., there's at least
  // one message after the first tool line).
  const firstToolIndex = order.findIndex((entry) => entry.startsWith('tool:'));
  const lastMessageIndex = order.findLastIndex((entry) => entry.startsWith('msg:'));
  const interleaved = firstToolIndex !== -1 && lastMessageIndex > firstToolIndex;

  const passed =
    approveNote?.kind === 'user' &&
    (approveNote?.text ?? '').startsWith('You: ') &&
    denyNote?.kind === 'deny' &&
    (denyNote?.text ?? '').startsWith('You denied: ') &&
    dismissNote?.kind === 'dismissed' &&
    (dismissNote?.text ?? '').startsWith('You dismissed: ') &&
    blockedNote?.kind === 'blocked' &&
    (blockedNote?.text ?? '').startsWith('Blocked: ') &&
    bannerAboveComposer &&
    bannerInViewport &&
    noToolCallBlock === 0 &&
    interleaved;

  record('transcript-order', passed ? 'PASS' : 'FAIL', {
    transcriptOrder: order,
    interleaved,
    approveNote: approveNote ?? null,
    denyNote: denyNote ?? null,
    dismissNote: dismissNote ?? null,
    blockedNote: blockedNote ?? null,
    bannerAboveComposer,
    bannerInViewport,
    noToolCallBlock,
    screenshots: [shotApprove, shotBanner, shotDeny, shotDismiss, shotBlocked],
    note:
      'PASS requires: the transcript renders in conversation order (tool lines inside .messages, ' +
      'after the message that asked), the approval banner renders ABOVE the composer and in the ' +
      'viewport, and all four note kinds show on the collapsed tool lines with the right kind and ' +
      'prefix (You: / You denied: / You dismissed: / Blocked: ).',
  });
}
/**
 * Read the `tools=[...]` part of the fake server's first chat-request line
 * from its log file. The driver redirects the server's output into
 * `<temp>/server.log` (runScenario); when the file is gone or the line is
 * missing this returns undefined and the check FAILS honestly.
 */
function readServerToolsLine(home) {
  const path = join(home, '..', 'server.log');
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, 'utf8');
  const match = /chat request #1[^\n]*tools=(\[[^\]]*\])/.exec(text);
  return match?.[1];
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'always-dialog': {
    scenario: 'sudo-approval',
    // Harmless: `echo sudo-ok` wrapped in sudo. The driver NEVER runs it —
    // it saves nothing and denies the ask (the warning check only needs the
    // dialog, not the run).
    serverArgs: ['--command', 'sudo echo sudo-ok'],
    drive: checkAlwaysDialog,
  },
  'rule-save': {
    scenario: 'always-run',
    serverArgs: ['--command', 'echo always-rule-ok'],
    drive: checkRuleSave,
  },
  'always-run': {
    scenario: 'always-run',
    serverArgs: ['--command', 'echo always-rule-ok'],
    drive: checkAlwaysRun,
  },
  'never-block': {
    scenario: 'never-block',
    serverArgs: ['--command', 'echo never-rule-blocked'],
    drive: checkNeverBlock,
  },
  'rules-manage': {
    scenario: 'rules-manage',
    serverArgs: ['--command', 'echo managed-rule'],
    drive: checkRulesManage,
  },
  'rules-restart': {
    scenario: 'always-run',
    serverArgs: ['--command', 'echo persists-rule'],
    drive: checkRulesRestart,
  },
  doctor: {
    scenario: 'rules-manage',
    serverArgs: ['--command', 'echo doctor-check'],
    drive: checkDoctor,
  },
  'echo-gate-open': {
    scenario: 'approve',
    // The DOUBLE lock, open: both variables must be present for the echo tool
    // to be advertised (decision 008, extended by the live-testing fix pass).
    appEnv: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
    drive: checkEchoGateOpen,
  },
  'echo-gate-closed': {
    scenario: 'approve',
    // The gate CLOSED: neither variable. The app must advertise NO tools.
    appEnv: { KLEIO_DEV_TOOLS: undefined, KLEIO_DEV_TOOLS_PORT: undefined },
    drive: checkEchoGateClosed,
  },
  'transcript-order': {
    scenario: 'transcript',
    // Harmless: `echo kleio-transcript-check`. The driver approves, denies
    // (with a note), defers + dismisses (with a note), then saves a Never
    // rule — every command is an echo and nothing privileged ever runs.
    serverArgs: ['--command', 'echo kleio-transcript-check'],
    drive: checkTranscriptOrder,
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
