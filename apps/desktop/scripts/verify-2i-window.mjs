/**
 * Drive the BUILT Kleio desktop app through the fix-pass item 5 real-window
 * verification of items 1-4 over Chrome DevTools Protocol. Modelled on
 * `verify-3a-window.mjs` exactly as its model: build, launch with
 * `env -u ELECTRON_RUN_AS_NODE <electron> apps/desktop/out/main/index.cjs
 * --remote-debugging-port=N`, poll http://127.0.0.1:N/json, raw WebSocket
 * CDP, real Input.dispatchMouseEvent / Input.dispatchKeyEvent only — never
 * element.click() — Runtime.evaluate for state and geometry snapshots,
 * screenshots into a shots dir, named checks, NOT OBSERVED when
 * unobservable. Follows decision 019's discipline.
 *
 * THE SEVEN CHECKS (fix pass item 5, verifying items 1-4)
 *
 * - settings-wide: item 1 — the Settings card is WIDE (>= 900px or >= 80% of
 *   innerWidth), the left nav exists and sits left of `.settings-content`,
 *   the six sections are listed in order, and the content pane is the
 *   scroller (computed overflow-y: auto; the card is not).
 * - settings-scrolls: item 1 — the content pane really scrolls with tall
 *   content (a real wheel event over the pane; scrollTop > 0 after) while
 *   the nav and the card's header/footer do not move.
 * - prompt-box-large: item 2 — the System Prompt textarea is >= 200px tall,
 *   resize: vertical, and visibly larger than a normal connection input.
 * - fresh-profile-default-prompt: item 2 — NEVER-SAVED profile (connection
 *   saved, systemPrompt absent): the wire request carries message[0] = the
 *   DEFAULT global prompt VERBATIM AND IN FULL (all of it, tail included — the
 *   fake server is started with --full-log-content so the log line is not
 *   truncated at 197 characters), message[1] = the agent constant.
 *   Also reads the SAVED settings file to prove the connection save did NOT
 *   write a systemPrompt.
 * - saved-custom-prompt-verbatim: item 2 — a saved custom prompt is sent
 *   verbatim as message[0]; message[1] stays the agent constant.
 * - saved-empty-no-global: item 2 — a saved EMPTY prompt sends NO global
 *   layer: message[0] IS the agent constant, no system message before it.
 * - rules-row-readable: item 4 — a rule row shows three separate elements
 *   (`.rule-tool` chip, monospace `.rule-words`, `.rule-decision` label)
 *   separated horizontally with >= 4px gaps and no overlap. The rule is
 *   created through the REAL approval flow: the `rules-manage` scenario's
 *   run ask carries an "Always" button that opens the rule dialog (the 2g
 *   driver's flow), so the Rules section shows a genuine stored rule.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts`. Checks 1-6 chain in
 * ONE scenario (the `plain` text-reply shape, fresh temp folders); check 7
 * runs in its OWN scenario (`rules-manage`, dev gate open, fresh temp
 * folders) because it needs a real tool approval — decision 019(a): one
 * process per scenario where the state must not leak. Screenshots go to
 * `KLEIO_2I_SHOT_DIR` (default /tmp/kleio-2i-shots) and the server logs are
 * copied into the shot dir before the temp folders are removed.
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
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
// The default prompt the wire check asserts, read from the SAME module the app
// reads it from (packages/protocol/src/connection.ts, re-exported by the
// package index). A copy in this tool could drift a character and still pass,
// which is exactly the failure mode this check exists to catch. Node resolves
// the bare specifier through apps/desktop/node_modules (@kleio/protocol is a
// workspace dependency there); `pnpm --filter @kleio/desktop exec` is not
// needed because node walks up from the file that does the import.
import { DEFAULT_SYSTEM_PROMPT } from '@kleio/protocol';

/** The repo root (this file lives in apps/desktop/scripts/). */
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR = process.env.KLEIO_2I_SHOT_DIR ?? '/tmp/kleio-2i-shots';
/** The checks, in the order the fix pass lists them. */
const ALL_CHECKS = [
  'settings-wide',
  'settings-scrolls',
  'prompt-box-large',
  'fresh-profile-default-prompt',
  'saved-custom-prompt-verbatim',
  'saved-empty-no-global',
  'rules-row-readable',
];

// ---------------------------------------------------------------------------
// The constants the wire checks assert against
// ---------------------------------------------------------------------------

// DEFAULT_SYSTEM_PROMPT is imported above, not copied here: the check must
// compare the wire against the constant the app itself sends, character for
// character, and a hand-copied string in this tool would let a changed constant
// pass unnoticed.
//
// DEFAULT_AGENT_SYSTEM_PROMPT (packages/core/src/agent/agent-service.ts) stays
// a copy: importing it would pull the whole core package (and its native
// dependencies) into a tool that only needs one short string, and the string is
// asserted verbatim against the log line below either way.
const AGENT_SYSTEM_PROMPT = "You are Kleio, the user's main assistant.";

/** The custom prompt the wire checks save and assert verbatim. */
const CUSTOM_PROMPT = 'You are a pirate. Arr.';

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
 * The whole observable state of the window as one JSON string. Every
 * assertion in this driver reads this shape (or a focused variant of it) —
 * the driver never reaches into the app's internals.
 */
const STATE_EXPRESSION = `JSON.stringify({
  url: location.href,
  status: (document.querySelector('.status') || {}).textContent || null,
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    return { role: m.classList.contains('message-user') ? 'user'
               : m.classList.contains('message-assistant') ? 'assistant' : 'unknown',
             incomplete: m.getAttribute('data-incomplete') === 'true',
             content: (m.querySelector('.message-content') || {}).textContent };
  }),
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
      hasAlwaysButton: !!b.querySelector('.approval-always'),
    };
  }),
  ruleDialog: (function () {
    var dialog = document.querySelector('.rule-dialog');
    if (dialog) {
      return {
        kind: 'segment',
        segmentCount: dialog.querySelectorAll('.rule-dialog-segment').length,
        saveDisabled: (dialog.querySelector('.rule-dialog-save') || {}).disabled ?? null,
      };
    }
    return null;
  })(),
  settingsMessage: (document.querySelector('.settings-message') || {}).textContent || null,
  settings: (function () {
    var overlay = document.querySelector('.settings-overlay');
    if (!overlay) return null;
    var form = overlay.querySelector('.settings-form');
    var nav = overlay.querySelector('.settings-nav');
    var content = overlay.querySelector('.settings-content');
    var card = form ? form.getBoundingClientRect() : null;
    var navRect = nav ? nav.getBoundingClientRect() : null;
    var contentRect = content ? content.getBoundingClientRect() : null;
    return {
      innerWidth: innerWidth,
      card: card ? { left: card.left, top: card.top, width: card.width, height: card.height,
                     overflowY: getComputedStyle(form).overflowY } : null,
      nav: navRect ? { left: navRect.left, top: navRect.top, width: navRect.width,
                       height: navRect.height } : null,
      content: contentRect ? { left: contentRect.left, top: contentRect.top,
                               width: contentRect.width, height: contentRect.height,
                               overflowY: getComputedStyle(content).overflowY,
                               scrollTop: content.scrollTop,
                               scrollHeight: content.scrollHeight,
                               clientHeight: content.clientHeight } : null,
      navButtons: nav ? Array.prototype.map.call(nav.querySelectorAll('button'), function (b) {
        return { id: b.getAttribute('data-section-id'), text: b.textContent,
                 active: b.classList.contains('settings-nav-active') };
      }) : [],
      sections: Array.prototype.map.call(overlay.querySelectorAll('[data-testid^="settings-section-"]'),
        function (s) { return s.getAttribute('data-testid').replace('settings-section-', ''); }),
    };
  })(),
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`. Same two rules as the 3a driver: own-text matching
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

/** A REAL wheel scroll at the element's centre (the content-pane scroll). */
async function rawWheel(send, selector, deltaY) {
  const box = await boxOf(send, selector, null);
  if (!box) throw new Error(`element not found for wheel: ${selector}`);
  await send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: box.x,
    y: box.y,
    deltaX: 0,
    deltaY,
    button: 'none',
    buttons: 0,
  });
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

/**
 * The bounding boxes of the card's header and footer — the parts that must
 * NOT move when the content pane scrolls (fix pass item 1).
 */
const CHROME_BOXES_EXPRESSION = `(function () {
  var header = document.querySelector('.settings-overlay .settings-form header');
  var footer = document.querySelector('.settings-overlay .settings-form footer');
  function rect(el) {
    if (el === null) return null;
    var r = el.getBoundingClientRect();
    return { left: r.left, top: r.top };
  }
  return JSON.stringify({ header: rect(header), footer: rect(footer) });
})()`;

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-2i-${name}.png`;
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

/**
 * Start the fake tools server on `port` with the given scenario flags.
 *
 * `--full-log-content` is ALWAYS on here: the wire checks read the request log
 * as their proof, and the server's default log truncates a message's content at
 * 197 characters plus an ellipsis. The default global system prompt is 1051
 * characters, so under the default the log could only ever show its first 197 —
 * the fresh-profile check would be comparing a PREFIX and calling it the whole
 * prompt. With the flag the log line carries the message's complete content and
 * the check compares the full text.
 */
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
    '60',
    '--full-log-content',
    ...extraArgs,
  ];
  // The server's request log is the PROOF surface for the wire checks:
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

/** Open Settings and wait for the overlay to be in the DOM. */
async function openSettings(send) {
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(send);
    if (current.overlay > 0) return;
    await sleep(150);
  }
  throw new Error('the Settings overlay never opened');
}

/**
 * Point the app at the fake server through the Settings form. Identical to
 * the 3a driver's configureFakeServer: the Base URL field is still
 * `.settings-form label:nth-of-type(1) input` (the Connection section keeps
 * its fields byte-identical), the probe waits for "The server listed N
 * model", then Save + Close.
 */
async function configureFakeServer(send, baseUrl) {
  await openSettings(send);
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

/** Click a section's nav button and wait for its content to render. */
async function selectSection(send, id) {
  await rawClick(send, `[data-testid="settings-nav-button-${id}"]`, null);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const present = await evaluate(
      send,
      `document.querySelector('[data-testid="settings-section-${id}"]') !== null`,
    );
    if (present === true) return;
    await sleep(150);
  }
  throw new Error(`section ${id} never rendered`);
}

/** Save the form and close the overlay (the footer's Save then Close). */
async function saveAndClose(send) {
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
 * the turn to reach a terminal state. Same shape as the 3a driver's.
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

// ---------------------------------------------------------------------------
// The server log: the wire proof
// ---------------------------------------------------------------------------

/**
 * The messages of the LAST TURN request in a fake-server log, parsed from the
 * `chat request #N message[i] <role>: "<content>"` lines.
 *
 * The driver starts the server with `--full-log-content`, so a logged content
 * is the message's COMPLETE text and a comparison against a constant is exact,
 * not a prefix comparison. Whitespace is still collapsed on BOTH sides
 * (`collapsible()`), because that is the log's own rendering: the constant's
 * blank lines become single spaces on the way in. Truncation is detected rather
 * than tolerated — a logged line that still ends in the server's `...` ellipsis
 * is reported as truncated instead of being silently compared as if whole.
 *
 * "LAST TURN request": the app fires a background TITLE call after a turn
 * (decision 035), whose first message is the 'You name chats.' system prompt —
 * a request that is not the turn's wire shape. The turn request is the LAST
 * request whose first message is NOT the title prompt; the title call is
 * recorded separately so the evidence stays honest.
 */
function parseRequests(log) {
  const requestNumbers = [...log.matchAll(/chat request #(\d+)/g)].map((m) => Number(m[1]));
  const last = requestNumbers.length > 0 ? Math.max(...requestNumbers) : 0;
  const requests = [];
  for (let number = 1; number <= last; number += 1) {
    const messages = [
      ...log.matchAll(new RegExp(`chat request #${number} message\\[(\\d+)\\] (.*)`, 'g')),
    ]
      .sort((a, b) => Number(a[1]) - Number(b[1]))
      .map((m) => {
        const match = m[2].match(/^(\w+): "(.*)"$/s);
        if (match === null) return null;
        const content = match[2];
        return {
          index: Number(m[1]),
          role: match[1],
          content,
          // The server appends "..." when it truncates; with --full-log-content
          // that never happens, and if it ever did the check must SAY so rather
          // than compare a prefix as if it were the whole message.
          truncated: content.endsWith('...'),
        };
      })
      .filter((entry) => entry !== null);
    requests.push({ number, messages });
  }
  const isTitle = (request) =>
    request.messages[0]?.role === 'system' &&
    (request.messages[0]?.content ?? '').startsWith('You name chats.');
  const turnRequests = requests.filter((request) => !isTitle(request));
  const titleRequests = requests.filter(isTitle);
  const lastTurn = turnRequests.at(-1) ?? { number: 0, messages: [] };
  return {
    last: lastTurn.number,
    lastOverall: last,
    titleRequestCount: titleRequests.length,
    messages: lastTurn.messages,
  };
}

/** The constant rendered the way the fake server logs it (whitespace collapsed). */
function collapsible(text) {
  return text.replace(/\s+/g, ' ').trim();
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
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-2i-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // other drivers never use (9500s): a parallel run cannot collide with them.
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
      copyFileSync(join(base, 'server.log'), `${SHOT_DIR}/kleio-2i-${name}-server.log`);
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
 * Check 1 — the Settings card is wide, the nav sits left of the content,
 * the six sections are listed in order, and the content pane is the scroller.
 * Geometry read with Runtime.evaluate (state/geometry only — clicks above are
 * real input events).
 */
async function checkSettingsWide(ctx) {
  const { send } = ctx;
  await openSettings(send);
  await sleep(300);
  const shot = await screenshot(send, '01-settings-wide');
  const current = await state(send);
  const settings = current.settings;

  if (settings === null) {
    record('settings-wide', 'FAIL', { reason: 'the Settings overlay is not in the DOM' });
    return;
  }

  const card = settings.card;
  const nav = settings.nav;
  const content = settings.content;
  const innerWidth = settings.innerWidth;

  const wide =
    card !== null && card !== undefined && (card.width >= 900 || card.width >= 0.8 * innerWidth);
  const navLeftOfContent =
    nav !== null &&
    nav !== undefined &&
    content !== null &&
    content !== undefined &&
    nav.left + nav.width <= content.left;
  const expectedOrder = [
    'connection',
    'models',
    'terminal',
    'system-prompt',
    'rules',
    'system-checks',
  ];
  const expectedLabels = [
    'Connection',
    'Models',
    'Terminal',
    'System Prompt',
    'Rules',
    'System Checks',
  ];
  const navOrder = settings.navButtons.map((button) => button.id);
  const navLabels = settings.navButtons.map((button) => button.text);
  const navListsSixInOrder =
    JSON.stringify(navOrder) === JSON.stringify(expectedOrder) &&
    JSON.stringify(navLabels) === JSON.stringify(expectedLabels);
  const contentIsScroller =
    content !== null && content !== undefined && content.overflowY === 'auto';
  const cardIsNotScroller =
    card !== null && card !== undefined && card.overflowY !== 'auto' && card.overflowY !== 'scroll';

  const passed =
    wide && navLeftOfContent && navListsSixInOrder && contentIsScroller && cardIsNotScroller;
  record('settings-wide', passed ? 'PASS' : 'FAIL', {
    innerWidth,
    card: card ?? null,
    nav: nav ?? null,
    content:
      content === null
        ? null
        : {
            left: content.left,
            overflowY: content.overflowY,
            scrollHeight: content.scrollHeight,
            clientHeight: content.clientHeight,
          },
    wide,
    navLeftOfContent,
    navListsSixInOrder,
    navOrder,
    navLabels,
    contentIsScroller,
    cardIsNotScroller,
    screenshots: [shot],
    note:
      'PASS requires: card width >= 900px or >= 80% of innerWidth, nav strictly left of the ' +
      'content pane, the six sections in order with the right labels, computed overflow-y auto ' +
      'on the content pane, and the card itself NOT the scroller.',
  });
}

/**
 * Check 2 — the content pane really scrolls with tall content. The System
 * Prompt section with its default text is tall; a REAL wheel event over the
 * pane scrolls it (scrollTop > 0 after) while the nav and the card's header
 * and footer keep their bounding rects.
 */
async function checkSettingsScrolls(ctx) {
  const { send } = ctx;
  await openSettings(send);
  // Make the content tall: the Connection section is the TALLEST section on
  // a fresh profile (Base URL, API key, Model, Temperature, Context size,
  // Idle timeout, Approval deadline — eight fields with hints), and it is
  // the DEFAULT section when Settings opens, so no navigation is needed.
  // Measure it first; if it does not overflow (a very tall window), fall
  // back to the System Prompt section with the default text.
  // Does the currently rendered section overflow the pane?
  const contentOverflow = async () =>
    evaluate(
      send,
      `(function () {
        var content = document.querySelector('.settings-content');
        return content === null ? null : content.scrollHeight - content.clientHeight;
      })()`,
    );
  // The System Prompt fallback: the textarea starts EMPTY on a fresh profile,
  // so make it hold the default text (the "Reset to default" button does it
  // with one real click) and report whether the pane overflows now.
  const trySystemPromptSection = async () => {
    await selectSection(send, 'system-prompt');
    await rawClick(send, '[data-testid="reset-system-prompt"]', null);
    await sleep(300);
    return contentOverflow();
  };
  let overflow = await contentOverflow();
  if (overflow === null || overflow <= 0) {
    overflow = await trySystemPromptSection();
    if (overflow === null || overflow <= 0) {
      // Nothing to scroll even with the tall section: record honestly.
      const shotNone = await screenshot(send, '02-scroll-before');
      record('settings-scrolls', 'NOT OBSERVED', {
        reason: 'the content pane does not overflow on this window in any section',
        screenshots: [shotNone],
      });
      return;
    }
  }
  await sleep(200);

  const before = await state(send);
  const shotBefore = await screenshot(send, '02-scroll-before');
  const beforeContent = before.settings?.content ?? null;
  const beforeNav = before.settings?.nav ?? null;
  const beforeCard = before.settings?.card ?? null;

  // The pane CANNOT scroll unless its content overflows; record honestly if
  // it does not (a very tall window could make this section fit).
  if (beforeContent === null || beforeContent.scrollHeight <= beforeContent.clientHeight) {
    record('settings-scrolls', 'NOT OBSERVED', {
      reason: 'the content pane does not overflow on this window (scrollHeight <= clientHeight)',
      beforeContent,
      screenshots: [shotBefore],
    });
    return;
  }

  // The header and footer must not move either: read their boxes BEFORE.
  const beforeChrome = JSON.parse(await evaluate(send, CHROME_BOXES_EXPRESSION));

  // REAL wheel events over the pane (several notches, so the scroll settles).
  for (let notch = 0; notch < 6; notch += 1) {
    await rawWheel(send, '.settings-content', 300);
    await sleep(120);
  }
  await sleep(400);

  const after = await state(send);
  const shotAfter = await screenshot(send, '03-scroll-after');
  const afterContent = after.settings?.content ?? null;
  const afterNav = after.settings?.nav ?? null;
  const afterCard = after.settings?.card ?? null;
  const afterChrome = JSON.parse(await evaluate(send, CHROME_BOXES_EXPRESSION));

  // Did a bounding box keep its position across the scroll?
  const stayed = (before, after) =>
    before !== null && after !== null && before.left === after.left && before.top === after.top;

  const scrolled = afterContent !== null && afterContent.scrollTop > 0;
  const navDidNotMove = stayed(beforeNav, afterNav);
  const cardDidNotMove = stayed(beforeCard, afterCard);
  const headerDidNotMove = stayed(beforeChrome.header, afterChrome.header);
  const footerDidNotMove = stayed(beforeChrome.footer, afterChrome.footer);

  const passed =
    scrolled && navDidNotMove && cardDidNotMove && headerDidNotMove && footerDidNotMove;
  record('settings-scrolls', passed ? 'PASS' : 'FAIL', {
    scrollTopBefore: beforeContent?.scrollTop ?? null,
    scrollTopAfter: afterContent?.scrollTop ?? null,
    scrollHeight: afterContent?.scrollHeight ?? null,
    clientHeight: afterContent?.clientHeight ?? null,
    scrolled,
    navDidNotMove,
    cardDidNotMove,
    headerDidNotMove,
    footerDidNotMove,
    footerTopAfterScroll: afterChrome.footer?.top ?? null,
    screenshots: [shotBefore, shotAfter],
    note:
      'PASS requires: a real wheel scroll over .settings-content moves its scrollTop past 0 ' +
      'while the nav and the card (header/footer inside it) keep their bounding rects.',
  });
}

/**
 * Check 3 — the System Prompt textarea is large: computed height >= 200px,
 * resize: vertical, and visibly larger than a normal connection input (the
 * Base URL field). Geometry via Runtime.evaluate.
 */
async function checkPromptBoxLarge(ctx) {
  const { send } = ctx;
  await openSettings(send);
  // Measure a NORMAL connection input first (Base URL), then the textarea.
  // The Connection section is the default on open, so its input is in the DOM.
  const connectionInput = await evaluate(
    send,
    `(function () {
      var input = document.querySelector('[data-testid="settings-section-connection"] input');
      if (!input) return null;
      var r = input.getBoundingClientRect();
      return JSON.stringify({ height: r.height, width: r.width });
    })()`,
  );
  await selectSection(send, 'system-prompt');
  // The pane may have scrolled inside the settings-wide run; make sure the
  // textarea's own box is measured after the section renders.
  await sleep(200);
  const textarea = await evaluate(
    send,
    `(function () {
      var area = document.querySelector('[data-testid="system-prompt"]');
      if (!area) return null;
      var r = area.getBoundingClientRect();
      var style = getComputedStyle(area);
      return JSON.stringify({ height: r.height, width: r.width, resize: style.resize });
    })()`,
  );
  const shot = await screenshot(send, '04-prompt-box-large');

  const connection = connectionInput === null ? null : JSON.parse(connectionInput);
  const box = textarea === null ? null : JSON.parse(textarea);
  const largeEnough = box !== null && box.height >= 200;
  const resizable = box !== null && box.resize === 'vertical';
  const largerThanInput =
    box !== null && connection !== null && box.height > connection.height + 40;

  const passed = largeEnough && resizable && largerThanInput;
  record('prompt-box-large', passed ? 'PASS' : 'FAIL', {
    connectionInput: connection,
    textarea: box,
    largeEnough,
    resizable,
    largerThanInput,
    screenshots: [shot],
    note:
      'PASS requires: the system-prompt textarea has computed height >= 200px, resize: vertical, ' +
      'and is visibly taller than a normal connection input (by more than 40px).',
  });
}

/**
 * The wire checks (4-6) need the connection configured FIRST, and check 4
 * needs a profile that has NEVER saved a system prompt. All three chain in
 * one scenario here; this helper does the shared setup and returns the saved
 * settings file's shape after the connection save.
 */
async function wireCheckSetup(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  const settingsPath = join(ctx.home, '.config', 'kleio', 'settings.json');
  const savedRaw = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : null;
  let saved = null;
  try {
    saved = savedRaw === null ? null : JSON.parse(savedRaw);
  } catch {
    saved = null;
  }
  return { settingsPath, savedRaw, saved };
}

/** Read the LAST TURN request from the fake server's log. */
function readLastRequest(base) {
  const logPath = join(base, 'server.log');
  const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  return { log, ...parseRequests(log) };
}

/**
 * Check 4 — NEVER-SAVED profile: after saving only the connection, the wire
 * request carries message[0] = the DEFAULT global prompt VERBATIM AND IN FULL
 * and message[1] = the agent constant, then the user message. Also asserts the
 * saved settings file has NO systemPrompt (a save that wrote one would be a
 * bug — reported, not passed).
 *
 * The whole prompt is compared, not a prefix: the driver starts the fake server
 * with `--full-log-content`, so the log line carries the message's complete
 * text. The comparison is `collapsible(DEFAULT_SYSTEM_PROMPT)` — the imported
 * constant, whitespace-collapsed the way the log renders it — against the whole
 * logged content, so the TAIL is inside the assertion too. A logged line that
 * still carries the server's `...` ellipsis would mean the server was started
 * without the flag; that is reported as `logTruncated` and fails the check
 * rather than passing on a 197-character prefix.
 */
async function checkFreshProfileDefaultPrompt(ctx) {
  const { send, base } = ctx;
  const { settingsPath, saved } = await wireCheckSetup(ctx);

  // The saved settings must NOT carry a systemPrompt: the connection save
  // never touches the prompt field.
  const systemPromptAbsent = saved !== null && saved.systemPrompt === undefined;

  const atDone = await sendAndWait(send, 'hi', {
    stopWhen: (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    timeoutMs: 30000,
  });
  const shot = await screenshot(send, '05-fresh-default-chat');
  const { last, lastOverall, titleRequestCount, messages } = readLastRequest(base);

  const first = messages[0];
  const second = messages[1];
  const third = messages[2];
  // The expected wire text: the imported constant, rendered the way the log
  // renders it (whitespace collapsed, trimmed). Compared against the ENTIRE
  // logged content — head, middle and tail alike.
  const expectedDefault = collapsible(DEFAULT_SYSTEM_PROMPT);
  const defaultFirst =
    first !== undefined && first.role === 'system' && first.content === expectedDefault;
  // Honest evidence about the log surface itself, so a run that ever loses
  // --full-log-content says so instead of quietly comparing a prefix.
  const logTruncated = first !== undefined && first.truncated === true;
  const agentSecond =
    second !== undefined && second.role === 'system' && second.content === AGENT_SYSTEM_PROMPT;
  const userThird = third !== undefined && third.role === 'user' && third.content === 'hi';

  const passed = !atDone.hasStop && systemPromptAbsent && defaultFirst && agentSecond && userThird;
  record('fresh-profile-default-prompt', passed ? 'PASS' : 'FAIL', {
    systemPromptAbsent,
    settingsPath,
    savedKeys: saved === null ? null : Object.keys(saved),
    lastTurnRequestNumber: last,
    lastOverallRequestNumber: lastOverall,
    titleRequestCount,
    message0: first ?? null,
    message1: second ?? null,
    message2: third ?? null,
    expectedDefaultLength: expectedDefault.length,
    loggedDefaultLength: first?.content?.length ?? null,
    defaultFirst,
    logTruncated,
    agentSecond,
    userThird,
    screenshots: [shot],
    note:
      'PASS requires: settings.json has no systemPrompt after the connection save, and the ' +
      'LAST request log shows message[0] system === the FULL DEFAULT_SYSTEM_PROMPT (all ' +
      `expectedDefaultLength characters, compared whole — not a 197-character prefix), ` +
      'message[1] system = the agent constant, message[2] user = "hi". The log is read with ' +
      "the server's --full-log-content on; logTruncated true means the log was truncated and " +
      'the comparison is a prefix at best.',
  });
}

/**
 * Check 5 — a saved CUSTOM prompt goes verbatim into message[0]; message[1]
 * stays the agent constant (the changed global changes ONLY the first layer).
 */
async function checkSavedCustomPromptVerbatim(ctx) {
  const { send, base } = ctx;
  await wireCheckSetup(ctx);

  await openSettings(send);
  await selectSection(send, 'system-prompt');
  await typeInto(send, '[data-testid="system-prompt"]', null, CUSTOM_PROMPT);
  await saveAndClose(send);

  const atDone = await sendAndWait(send, 'ahoy there', {
    stopWhen: (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    timeoutMs: 30000,
  });
  const shot = await screenshot(send, '06-custom-prompt-chat');
  const { last, lastOverall, titleRequestCount, messages } = readLastRequest(base);

  const first = messages[0];
  const second = messages[1];
  const verbatimFirst =
    first !== undefined && first.role === 'system' && first.content === CUSTOM_PROMPT;
  const agentSecond =
    second !== undefined && second.role === 'system' && second.content === AGENT_SYSTEM_PROMPT;

  const passed = !atDone.hasStop && verbatimFirst && agentSecond;
  record('saved-custom-prompt-verbatim', passed ? 'PASS' : 'FAIL', {
    lastTurnRequestNumber: last,
    lastOverallRequestNumber: lastOverall,
    titleRequestCount,
    message0: first ?? null,
    message1: second ?? null,
    verbatimFirst,
    agentSecond,
    screenshots: [shot],
    note:
      'PASS requires: the request after saving "You are a pirate. Arr." carries message[0] ' +
      `system === ${JSON.stringify(CUSTOM_PROMPT)} and message[1] system === the agent constant.`,
  });
}

/**
 * Check 6 — a saved EMPTY prompt sends NO global layer: message[0] IS the
 * agent constant, and there is no system message before it.
 */
async function checkSavedEmptyNoGlobal(ctx) {
  const { send, base, home } = ctx;
  await wireCheckSetup(ctx);

  // Save the custom prompt first (the field must be touched for a save to
  // carry systemPrompt), then clear it to empty and save again. The clear
  // selects all with real key events and deletes with a Backspace that
  // carries `text: "\b"` — Chromium's CDP needs the text parameter for the
  // key to act on a selection in a textarea (a bare Delete keyDown does
  // nothing there). The field is verified empty before the save: an
  // unchecked clear would silently save the old value.
  await openSettings(send);
  await selectSection(send, 'system-prompt');
  await typeInto(send, '[data-testid="system-prompt"]', null, CUSTOM_PROMPT);
  await sleep(150);
  await rawClick(send, '[data-testid="system-prompt"]', null);
  await sleep(80);
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'a',
    code: 'KeyA',
    modifiers: 2, // Ctrl
    windowsVirtualKeyCode: 65,
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 });
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Backspace',
    code: 'Backspace',
    text: '\b',
    windowsVirtualKeyCode: 8,
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace' });
  await sleep(150);
  // Verify the field is actually empty before saving.
  const clearedValue = await evaluate(
    send,
    '(function () { var el = document.querySelector(\'[data-testid="system-prompt"]\');' +
      ' return el === null ? null : el.value; })()',
  );
  if (clearedValue !== '') {
    const shotStuck = await screenshot(send, '07a-clear-stuck');
    record('saved-empty-no-global', 'FAIL', {
      reason: 'the textarea did not clear (value still set) — the clear gesture failed',
      clearedValue,
      screenshots: [shotStuck],
    });
    return;
  }
  await saveAndClose(send);

  // The empty save must have PERSISTED an empty systemPrompt. Read the saved
  // settings file as proof (a save that wrote nothing would make the wire
  // check below meaningless).
  const settingsPath = join(home, '.config', 'kleio', 'settings.json');
  let persistedPrompt = null;
  try {
    const saved = JSON.parse(readFileSync(settingsPath, 'utf8'));
    persistedPrompt = saved.systemPrompt;
  } catch {
    persistedPrompt = null;
  }
  const emptyPersisted = persistedPrompt === '';

  const atDone = await sendAndWait(send, 'still there', {
    stopWhen: (s) => !s.hasStop && s.messages.some((m) => m.role === 'assistant'),
    timeoutMs: 30000,
  });
  const shot = await screenshot(send, '07-empty-prompt-chat');
  const { last, lastOverall, titleRequestCount, messages } = readLastRequest(base);

  const first = messages[0];
  const second = messages[1];
  const noGlobalLayer =
    first !== undefined && first.role === 'system' && first.content === AGENT_SYSTEM_PROMPT;
  const agentOnly = second === undefined || second.content !== AGENT_SYSTEM_PROMPT;

  const passed = !atDone.hasStop && emptyPersisted && noGlobalLayer && agentOnly;
  record('saved-empty-no-global', passed ? 'PASS' : 'FAIL', {
    lastTurnRequestNumber: last,
    lastOverallRequestNumber: lastOverall,
    titleRequestCount,
    persistedSystemPrompt: persistedPrompt,
    emptyPersisted,
    message0: first ?? null,
    message1: second ?? null,
    noGlobalLayer,
    agentOnly,
    screenshots: [shot],
    note:
      'PASS requires: after saving an EMPTY prompt, the request has NO global layer — ' +
      'message[0] system IS the agent constant and no other system message precedes it.',
  });
}

/**
 * Check 7 — a rule row is readable: three separate elements (.rule-tool chip,
 * monospace .rule-words, .rule-decision label), separated horizontally with
 * >= 4px gaps and no overlap.
 *
 * The rule is created through the REAL approval flow (the 2g driver's flow):
 * the `rules-manage` scenario with the dev gate open asks for ONE terminal
 * run on the first turn; the banner's "Always" button opens the rule dialog;
 * saving stores a genuine Always rule for the terminal tool. The Settings
 * Rules section then renders it, and this check reads the row's geometry.
 */
async function checkRulesRowReadable(ctx) {
  const { send } = ctx;
  await configureFakeServer(send, ctx.baseUrl);

  // The rules-manage scenario asks for ONE run on the first turn: send a
  // message and wait for the run ask's banner (it carries the Always button).
  // No Terminal-view click: the rules-manage scenario's run ask is the whole
  // flow, and the chat view already has the composer.
  const atOpen = await sendAndWait(send, 'run the command', {
    stopWhen: (s) => s.approvals.length > 0,
    timeoutMs: 30000,
  });
  if (atOpen.approvals.length === 0) {
    record('rules-row-readable', 'FAIL', { reason: 'the run approval never appeared' });
    return;
  }
  const approval = atOpen.approvals[0];
  if (!approval.hasAlwaysButton) {
    record('rules-row-readable', 'NOT OBSERVED', {
      reason: 'the approval banner carries no Always button (no rule can be created this way)',
      approvals: atOpen.approvals,
    });
    return;
  }
  const shotBanner = await screenshot(send, '08-run-banner-always');
  void shotBanner;
  await rawClick(send, '.approval-always', null);
  const atDialog = await waitFor(send, (s) => s.ruleDialog !== null, 10000);
  if (atDialog.ruleDialog === null) {
    record('rules-row-readable', 'FAIL', {
      reason: 'no rule dialog appeared after clicking Always',
    });
    return;
  }
  // Select the first segment's "Always" radio and save the rule (the 2g flow).
  await rawClick(send, '[data-testid="rule-dialog-selector-0"] label:nth-of-type(2) input', null);
  await sleep(200);
  await rawClick(send, '.rule-dialog-save', null);
  await sleep(400);
  // Deny so the turn ends honestly (the rule is already stored).
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 20000);

  // The Settings Rules section must now list the stored rule. Poll for the
  // row: the rules list arrives with the section's load.
  await openSettings(send);
  await selectSection(send, 'rules');
  let rowsPresent = 0;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    rowsPresent = await evaluate(
      send,
      '(function(){ return document.querySelectorAll(".rule-row").length; })()',
    );
    if (rowsPresent > 0) break;
    await sleep(250);
  }
  const shotList = await screenshot(send, '09-rules-list');
  if (rowsPresent === 0) {
    record('rules-row-readable', 'FAIL', {
      reason: 'the Rules section shows no rows after the rule dialog saved',
      screenshots: [shotList],
    });
    return;
  }

  // The row geometry: three separate elements, horizontal order, gaps >= 4px.
  const geometry = await evaluate(
    send,
    `(function () {
      var row = document.querySelector('.rule-row');
      if (!row) return null;
      var tool = row.querySelector('.rule-tool');
      var words = row.querySelector('.rule-words');
      var decision = row.querySelector('.rule-decision');
      if (!tool || !words || !decision) return null;
      function box(el) { var r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom,
                 width: r.width, height: r.height, text: el.textContent }; }
      var font = getComputedStyle(words).fontFamily || '';
      return JSON.stringify({
        tool: box(tool),
        words: Object.assign(box(words), { fontFamily: font }),
        decision: box(decision),
      });
    })()`,
  );
  const shot = await screenshot(send, '10-rule-row-geometry');

  if (geometry === null) {
    record('rules-row-readable', 'FAIL', {
      reason: 'the row lacks .rule-tool / .rule-words / .rule-decision elements',
      screenshots: [shotList, shot],
    });
    return;
  }
  const parsed = JSON.parse(geometry);
  const monospace = /(mono|courier|consolas|menlo)/i.test(parsed.words.fontFamily);
  const decisionText = parsed.decision.text === 'Always';
  const toolText = parsed.tool.text === 'terminal';
  // Horizontal separation with gaps >= 4px: chip right < words left,
  // words right < decision left, both gaps >= 4, and no vertical overlap of
  // the boxes' bands is NOT required (a flex row shares one band) — the
  // requirement is that the BOXES do not overlap horizontally.
  const gapToolWords = parsed.words.left - parsed.tool.right;
  const gapWordsDecision = parsed.decision.left - parsed.words.right;
  const separated = gapToolWords >= 4 && gapWordsDecision >= 4;

  const passed = monospace && decisionText && toolText && separated;
  record('rules-row-readable', passed ? 'PASS' : 'FAIL', {
    rowsPresent,
    tool: parsed.tool,
    words: parsed.words,
    decision: parsed.decision,
    gapToolWords,
    gapWordsDecision,
    toolText,
    monospace,
    decisionText,
    separated,
    screenshots: [shotList, shot],
    note:
      'PASS requires: the row shows .rule-tool "terminal", a monospace .rule-words, and a ' +
      '.rule-decision reading "Always", with the boxes separated horizontally (both gaps >= 4px).',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  // Checks 1-6 chain in ONE scenario: the `plain` run configures the
  // connection once (fresh profile, no system prompt saved), measures the
  // layout, then walks the three prompt-wire cases in order — never-saved,
  // saved-custom, saved-empty. One process, fresh temp folders.
  'settings-wide': { scenario: 'plain', drive: checkSettingsWide },
  'settings-scrolls': { scenario: 'plain', drive: checkSettingsScrolls },
  'prompt-box-large': { scenario: 'plain', drive: checkPromptBoxLarge },
  'fresh-profile-default-prompt': {
    scenario: 'plain',
    drive: checkFreshProfileDefaultPrompt,
  },
  'saved-custom-prompt-verbatim': {
    scenario: 'plain',
    drive: checkSavedCustomPromptVerbatim,
  },
  'saved-empty-no-global': { scenario: 'plain', drive: checkSavedEmptyNoGlobal },
  // Check 7 needs a REAL tool approval (the rule dialog hangs off the
  // approval banner): its own `rules-manage` scenario with the dev gate
  // open, fresh temp folders — decision 019(a), one process per scenario.
  'rules-row-readable': {
    scenario: 'rules-manage',
    serverArgs: ['--command', 'echo fixpass-rule-ok'],
    appEnv: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9557' },
    drive: checkRulesRowReadable,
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
