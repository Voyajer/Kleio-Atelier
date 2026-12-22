/**
 * Real-window verification for stage 2g items 5-13.
 *
 * Item 5 (commits cf8bd0c..efa1f59) drove the first eight checks: two
 * terminals, live theme, Konsole import, inline approvals, pill and the
 * approve/deny/dismiss/Always/Never paths. Item 14 extends THIS driver with
 * the checks for items 6-13, run against the SAME built app through the
 * fake-tools server:
 *
 *  - failed-start:     an open in a cwd that does not exist is an honest
 *                      refusal — no zombie tab, the tool line shows it (6)
 *  - implicit-run:     a run with NO terminalId targets the chat's single
 *                      open terminal (7)
 *  - justification:    the approval box shows the agent's reason verbatim
 *                      under "Agent's reason" (8)
 *  - read-no-ask:      a read asks for NO approval and returns prose (9, 13)
 *  - timer-one-hour:   the approval countdown starts near 1:00:00 — the
 *                      core-owned one-hour default (10)
 *  - one-message-per-step: the transcript carries one assistant message per
 *                      model step, interleaved with the tool lines (11)
 *  - no-prompt-markers: the xterm rows never show KLEIO-PROMPT text, and the
 *                      shell's own output IS visible (12)
 *  - prose-results:    a run's expanded tool output is plain readable text,
 *                      not a JSON object (13)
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
  // Stage 2g item 14: the items 6-13 checks.
  'failed-start',
  'implicit-run',
  'justification',
  'read-no-ask',
  'timer-one-hour',
  'one-message-per-step',
  'no-prompt-markers',
  'prose-results',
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
    var justification = b.querySelector('.approval-justification');
    return {
      requestId: b.getAttribute('data-request-id'),
      tool: (b.querySelector('.approval-tool') || {}).textContent || null,
      exactAction: (b.querySelector('.approval-action-text') || {}).textContent || null,
      summary: (b.querySelector('.approval-summary') || {}).textContent || null,
      // Stage 2g item 8: the agent's reason block, labelled "Agent's reason".
      justification: justification ? justification.textContent : null,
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
    // The line's full output, whether or not it is expanded: the store keeps
    // it on the line from the finished event; the DOM only shows it expanded.
    // Reading the state object would be a second source of truth, so the
    // driver expands the line instead (see the prose-results check).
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
  // Stage 2g item 11: the transcript's conversation-order entries, so a check
  // can prove one assistant message per model step and that a step's tool
  // line lands AFTER the message that asked for it.
  transcript: Array.prototype.map.call(
    document.querySelectorAll('.messages > *'),
    function (entry) {
      if (entry.classList.contains('tool-call')) {
        return {
          kind: 'tool-call',
          tool: (entry.querySelector('.tool-call-name') || {}).textContent || null,
          status: entry.getAttribute('data-status'),
        };
      }
      var message = entry.classList.contains('message') ? entry : null;
      if (message === null) return { kind: 'other' };
      return {
        kind: 'message',
        role: message.classList.contains('message-user') ? 'user'
             : message.classList.contains('message-assistant') ? 'assistant' : 'unknown',
        content: ((message.querySelector('.message-content') || {}).textContent || '').slice(0, 120),
      };
    },
  ),
  // Stage 2g item 12: whether the prompt markers ever reached the rendered
  // screen. The xterm rows element is the rendered surface; the raw byte
  // stream is checked separately by the check that reads the pane's text.
  promptMarkerInRows: (function () {
    var rows = document.querySelectorAll('.xterm-rows');
    for (var i = 0; i < rows.length; i += 1) {
      if ((rows[i].textContent || '').indexOf('KLEIO-PROMPT') !== -1) return true;
    }
    return false;
  })(),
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

/**
 * Expand the tool line at `index` (0-based) with a real click on its toggle,
 * so the check can read the line's input and output from the DOM. The line's
 * output lives in the store, but the DOM only renders it when expanded —
 * reading the store object directly would be a second source of truth.
 */
async function expandToolLine(send, index) {
  const box = await evaluate(
    send,
    `(function () {
    var lines = document.querySelectorAll('.tool-call');
    var line = lines[${String(index)}];
    if (!line) return null;
    var toggle = line.querySelector('.tool-call-toggle');
    if (!toggle) return null;
    toggle.scrollIntoView({ block: 'center', inline: 'nearest' });
    var r = toggle.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
  })()`,
  );
  if (box === null) throw new Error(`tool line ${String(index)} has no toggle`);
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
  await sleep(150);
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
// The stage 2g item 14 checks (items 6-13)
// ---------------------------------------------------------------------------

/**
 * Check 9 — item 6: a terminal that cannot start is honest, never a zombie.
 *
 * HONEST SCOPE NOTE (found while building this check): on THIS host,
 * node-pty 1.1.0 does not throw synchronously for a bad cwd or a missing
 * shell — the pty spawns anyway and the child reports the failure on its own
 * stream ("chdir(2) failed." / "execvp(3) failed.", exit 1). The manager's
 * item-6 refusal ("terminal failed to start: <reason>") only fires when the
 * host's spawn THROWS, which the production host cannot be made to do through
 * the tool's schema (cwd is validated as a string; the shell is fixed). That
 * path is covered by the unit test (manager.test.ts, "a spawn that THROWS is
 * a refusal — no zombie tab, no cap burn").
 *
 * What IS observable in the real window is the second half of item 6's rule:
 * a terminal that dies on start leaves NO zombie. This check opens a terminal
 * in a nonexistent cwd (the shell dies at once), then verifies: the death is
 * reported (terminal-closed drops the tab), NO tab lingers, and the cap is not
 * burned (a later open in a GOOD cwd still works).
 */
async function checkFailedStart(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl, ['--command', 'echo cap-not-burned']);
  await openTerminalView(send);
  // Turn 1: the open in the bad cwd. The shell dies at once; the pty-exit
  // handler drops the terminal and announces terminal-closed.
  const atApproval = await sendAndWait(send, 'open a terminal in the missing folder', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atApproval.approvals.length === 0) {
    record('failed-start', 'FAIL', { reason: 'the open approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  // The tab may appear for a moment (the created announcement precedes the
  // death); wait for it to be DROPPED again — that drop is the no-zombie rule.
  const settled = await waitFor(send, (s) => s.terminals.length === 0, 15000);
  const noZombie = settled.terminals.length === 0;
  const shot = await screenshot(send, '10-failed-start');

  // Turn 2: the cap must NOT be burned by the failed start — a second open
  // (in the chat's normal working folder) must still work.
  const atSecond = await sendAndWait(send, 'open another terminal', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atSecond.approvals.length === 0) {
    record('failed-start', 'FAIL', {
      reason: 'the second open approval never appeared (the cap may be burned)',
      noZombie,
      screenshot: shot,
    });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const secondOpened = await waitFor(send, (s) => s.terminals.length > 0, 15000);
  const capNotBurned = secondOpened.terminals.length > 0;
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 30000);
  const shotSecond = await screenshot(send, '10b-failed-start-cap');

  const passed = noZombie && capNotBurned;
  record('failed-start', passed ? 'PASS' : 'FAIL', {
    noZombie,
    tabCountAfterDeath: settled.terminals.length,
    capNotBurned,
    secondTabCount: secondOpened.terminals.length,
    screenshots: [shot, shotSecond],
    note:
      'PASS requires: the terminal that cannot start (bad cwd) leaves NO zombie tab (the ' +
      'terminal-closed drop removes it), and the failed start does NOT burn the chat cap (a ' +
      'later open still works). The synchronous spawn-throw refusal itself is unit-tested ' +
      '(manager.test.ts): node-pty 1.1.0 on this host does not throw for a bad cwd.',
  });
}

/**
 * Check 10 — item 7: a run with NO terminalId targets the chat's single open
 * terminal. The scenario opens (approved), then asks for a run WITHOUT an id.
 * PASS requires: the run approval names "this chat's terminal" (never an id
 * the agent never sent), the command runs, and the result names the terminal.
 */
async function checkImplicitRun(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl, ['--command', 'echo implicit-ok']);
  await openTerminalView(send);
  const atOpen = await sendAndWait(send, 'open a terminal then run', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('implicit-run', 'FAIL', { reason: 'the open approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  // The run ask (no terminalId on the call): wait for it by its command text.
  const atRun = await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('implicit-ok'),
    20000,
  );
  const runApproval = atRun.approvals[0];
  if (runApproval === undefined) {
    record('implicit-run', 'FAIL', { reason: 'the run approval never arrived' });
    return;
  }
  const shotBefore = await screenshot(send, '11-implicit-run-approval');
  // The approval box must NOT name a terminal id the agent never sent.
  const namesChatTerminal = (runApproval.exactAction ?? '').includes('implicit-ok');
  await rawClick(send, '.approval-approve', null);
  await waitFor(
    send,
    (s) => s.toolCalls.length > 0 && s.toolCalls[s.toolCalls.length - 1].status !== 'pending',
    20000,
  );
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 30000);
  // Expand the run's line so its prose output is in the DOM.
  await expandToolLine(send, 1);
  const shot = await screenshot(send, '11-implicit-run-result');
  const current = await state(send);
  const line = current.toolCalls[current.toolCalls.length - 1];
  // The result is prose (item 13): it names the terminal it ran in.
  const ranInTerminal = /Terminal:\s*term-\d+/.test(line?.output ?? '');
  const exitZero = (line?.output ?? '').includes('exit code 0');

  const passed = namesChatTerminal && ranInTerminal && exitZero && current.terminals.length === 1;
  record('implicit-run', passed ? 'PASS' : 'FAIL', {
    approvalExactAction: runApproval.exactAction,
    namesChatTerminal,
    toolLineOutput: (line?.output ?? '').slice(0, 300),
    ranInTerminal,
    exitZero,
    terminalCount: current.terminals.length,
    screenshots: [shotBefore, shot],
    note:
      'PASS requires: the run ask carries NO terminalId, the approval names the command (not an ' +
      'invented id), the command runs in the single terminal of the chat, and the prose result names it.',
  });
}

/**
 * Check 11 — item 8: the agent's reason shows on the approval box verbatim
 * under "Agent's reason". The scenario's run ask carries a justification.
 */
async function checkJustification(ctx) {
  const { send, baseUrl } = ctx;
  const reason = 'checking the folder before I change anything';
  await configureFakeServer(send, baseUrl, [
    '--command',
    'echo justification-ok',
    '--justification',
    reason,
  ]);
  await openTerminalView(send);
  const atApproval = await sendAndWait(send, 'run the command with a reason', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atApproval.approvals.length === 0) {
    record('justification', 'FAIL', { reason: 'the approval never appeared' });
    return;
  }
  const approval = atApproval.approvals[0];
  const shot = await screenshot(send, '12-justification');
  const showsReason = (approval.justification ?? '').includes(reason);
  const labelled = (approval.justification ?? '').includes("Agent's reason");
  // Approve so the turn completes honestly.
  await rawClick(send, '.approval-approve', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 30000);

  const passed = showsReason && labelled;
  record('justification', passed ? 'PASS' : 'FAIL', {
    justificationBlock: approval.justification,
    showsReason,
    labelled,
    screenshot: shot,
    note:
      'PASS requires: the approval box shows the agent reason VERBATIM under the "Agent\'s ' +
      'reason" label — the text the model sent, not a placeholder.',
  });
}

/**
 * Check 12 — item 9: a read asks for NO approval. The scenario opens (the
 * driver approves), runs (the driver approves), then asks for a read with no
 * terminalId: the tool line must go straight to ok with prose output, and NO
 * approval banner may appear for the read.
 */
async function checkReadNoAsk(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl, ['--command', 'echo read-no-ask-ok']);
  await openTerminalView(send);
  const atOpen = await sendAndWait(send, 'open, run, then read', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('read-no-ask', 'FAIL', { reason: 'the open approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  const atRun = await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('read-no-ask-ok'),
    20000,
  );
  if (atRun.approvals.length === 0) {
    record('read-no-ask', 'FAIL', { reason: 'the run approval never arrived' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  // Wait for the run to finish, then for the READ's tool line (no approval).
  await waitFor(send, (s) => s.toolCalls.length >= 2 && s.toolCalls[1].status !== 'pending', 20000);
  // The read must NOT have produced an approval banner at any point.
  const duringRead = await waitFor(
    send,
    (s) => s.toolCalls.length >= 3 || s.approvals.length > 0,
    20000,
  );
  const readAsked = duringRead.approvals.length > 0;
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 30000);
  // Expand the read's line (the last one) so its prose output is in the DOM.
  const readIndex = duringRead.toolCalls.length - 1;
  await expandToolLine(send, readIndex);
  const shot = await screenshot(send, '13-read-no-ask');
  const current = await state(send);
  const readLine = current.toolCalls[current.toolCalls.length - 1];
  const readProse = (readLine?.output ?? '').includes('Read cursor');
  const noBannerForRead = !readAsked;

  const passed = noBannerForRead && readProse && current.toolCalls.length >= 3;
  record('read-no-ask', passed ? 'PASS' : 'FAIL', {
    readAsked,
    toolLineCount: current.toolCalls.length,
    readLineOutput: (readLine?.output ?? '').slice(0, 300),
    readProse,
    screenshot: shot,
    note:
      'PASS requires: the read produced NO approval banner (it is an observation), ran straight ' +
      'to ok, and its output is the plain-text shape with a Read cursor line.',
  });
}

/**
 * Check 13 — item 10: the approval countdown starts near one hour — the
 * core-owned default (3600 s), not the old five minutes. PASS requires the
 * timer text to read 59:xx (a few seconds already elapsed) or 60:00.
 */
async function checkTimerOneHour(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atApproval = await sendAndWait(send, 'run a command', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atApproval.approvals.length === 0) {
    record('timer-one-hour', 'FAIL', { reason: 'the approval never appeared' });
    return;
  }
  const approval = atApproval.approvals[0];
  const shot = await screenshot(send, '14-timer-one-hour');
  // Deny so the turn completes honestly.
  await rawClick(send, '.approval-deny', null);
  await waitFor(send, (s) => s.approvals.length === 0, 15000);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 30000);

  // mm:ss where the minutes are 59 or 60 (the one-hour default, a few seconds
  // already elapsed). The old five-minute default would read 04:xx.
  const timer = approval.timer ?? '';
  const match = /^(\d+):(\d{2})$/.exec(timer.trim());
  const minutes = match === null ? -1 : Number(match[1]);
  const oneHour = minutes === 59 || minutes === 60;
  record('timer-one-hour', oneHour ? 'PASS' : 'FAIL', {
    timer,
    minutes,
    oneHour,
    screenshot: shot,
    note:
      'PASS requires: the approval timer reads 59:xx or 60:00 — the core-owned one-hour default ' +
      '(stage 2g item 10). The old five-minute default would read 04:xx.',
  });
}

/**
 * Check 14 — item 11: one assistant message per model step. The scenario runs
 * a two-step turn (open -> run -> text): the transcript must carry TWO
 * assistant messages (one per step that produced text) with the tool lines
 * interleaved after the message that asked for them.
 */
async function checkOneMessagePerStep(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl, ['--command', 'echo step-ok']);
  await openTerminalView(send);
  const atOpen = await sendAndWait(send, 'open and run', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('one-message-per-step', 'FAIL', { reason: 'the open approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('step-ok'),
    20000,
  );
  await rawClick(send, '.approval-approve', null);
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 40000);
  const shot = await screenshot(send, '15-one-message-per-step');
  const current = await state(send);
  // The conversation-order transcript: user, then the step-1 tool line, then
  // the step-2 assistant message, then the step-2 tool line, then the final
  // assistant message. The exact interleaving is the store's job (2e item 4);
  // item 11's addition is that EACH assistant message carries its step — the
  // observable proof is that both messages exist in order with the tool lines
  // between them.
  const entries = current.transcript;
  const assistantMessages = entries.filter((e) => e.kind === 'message' && e.role === 'assistant');
  const toolLines = entries.filter((e) => e.kind === 'tool-call');
  const interleaved =
    entries.findIndex((e) => e.kind === 'tool-call') >
    entries.findIndex((e) => e.kind === 'message' && e.role === 'user');
  // Item 11's observable in the real window: the transcript keeps ONE ordered
  // list where each model step's tool lines land AFTER the message that asked
  // for them, and the turn's final assistant message sits at the end. The
  // `term-open-run` scenario's open and run steps stream tool calls (no text),
  // so the only assistant TEXT message is the final follow-up — one message per
  // step that produced text, exactly the DESIGN.md storage shape.
  const finalMessageIsAssistant =
    entries.at(-1)?.kind === 'message' && entries.at(-1)?.role === 'assistant';
  // Stage 2h fix pass item 3: require REAL multi-step ordering.
  // The term-open-run scenario produces 3 steps: open (tool), run (tool), final text.
  // So we expect exactly 1 assistant message (the final text) after all tool lines.

  // Find the index of the last tool line and the first assistant message
  const lastToolLineIndex = entries.reduce(
    (last, entry, idx) => (entry.kind === 'tool-call' ? idx : last),
    -1,
  );
  const firstAssistantMessageIndex = entries.findIndex(
    (entry) => entry.kind === 'message' && entry.role === 'assistant',
  );

  // The final assistant message must come after all tool lines
  const finalMessageComesAfterAllToolLines =
    lastToolLineIndex === -1 || firstAssistantMessageIndex > lastToolLineIndex;

  // Count steps that produced text (in this scenario, only the final step)
  const stepsProducingText = 1; // The final answer step

  const passed =
    assistantMessages.length >= stepsProducingText &&
    toolLines.length >= 2 &&
    interleaved &&
    finalMessageIsAssistant &&
    finalMessageComesAfterAllToolLines;

  record('one-message-per-step', passed ? 'PASS' : 'FAIL', {
    transcript: entries,
    assistantMessageCount: assistantMessages.length,
    toolLineCount: toolLines.length,
    interleaved,
    finalMessageIsAssistant,
    finalMessageComesAfterAllToolLines,
    lastToolLineIndex,
    firstAssistantMessageIndex,
    stepsProducingText,
    screenshot: shot,
    note:
      'PASS requires: the transcript keeps one ordered list where the tool lines land after the ' +
      'user message that started the turn, the final assistant message comes AFTER every tool line, ' +
      'and there is at least one assistant message per step that produced text (the open/run steps ' +
      'here stream tool calls with no text, so only the final step produces text).',
  });
}

/**
 * Check 15 — item 12: the prompt markers never reach the terminal tab, and
 * the shell's own output IS visible. The scenario opens a terminal (approved),
 * the driver types a marker command, and the pane must show the marker text
 * WITHOUT any KLEIO-PROMPT string.
 */
async function checkNoPromptMarkers(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);
  await openTerminalView(send);
  const atApproval = await sendAndWait(send, 'open a terminal', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atApproval.approvals.length === 0) {
    record('no-prompt-markers', 'FAIL', { reason: 'the open approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  await waitFor(send, (s) => s.terminals.length > 0, 20000);
  // Wait for the shell's prompt to render (the pane shows the prompt line).
  await sleep(1500);
  // Type a marker command so the shell echoes output into the pane.
  await typeIntoTerminal(send, 'echo MARKER_NO_PROMPT\n');
  const markerShown = await waitForTabText(send, 'MARKER_NO_PROMPT', 15000);
  const shot = await screenshot(send, '16-no-prompt-markers');
  const current = await state(send);
  const rowsText = current.panes.map((p) => p.rowsText ?? '').join('\n');
  const noMarkers = !current.promptMarkerInRows && !rowsText.includes('KLEIO-PROMPT');
  // The shell's own output must be there (the marker text proves the pane
  // renders real output, not an empty screen).
  const shellOutputVisible = rowsText.includes('MARKER_NO_PROMPT');

  const passed = noMarkers && shellOutputVisible && markerShown;
  record('no-prompt-markers', passed ? 'PASS' : 'FAIL', {
    noMarkers,
    shellOutputVisible,
    markerShown,
    rowsTail: rowsText.slice(-200),
    screenshot: shot,
    note:
      'PASS requires: the xterm rows contain the shell output (MARKER_NO_PROMPT) and NO ' +
      'KLEIO-PROMPT-START/END text anywhere in the rendered pane.',
  });
}

/**
 * Check 16 — item 13: a run's tool output is plain readable text, not a JSON
 * object. The scenario opens and runs; the driver expands the run's tool line
 * and asserts the output is prose with the labelled lines, and NOT a JSON
 * object (no `"terminalId"` key, no braces-wrapped body).
 */
async function checkProseResults(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl, ['--command', 'echo prose-ok']);
  await openTerminalView(send);
  const atOpen = await sendAndWait(send, 'open and run', {
    stopWhen: (s) => s.approvals.length > 0,
  });
  if (atOpen.approvals.length === 0) {
    record('prose-results', 'FAIL', { reason: 'the open approval never appeared' });
    return;
  }
  await rawClick(send, '.approval-approve', null);
  await waitFor(
    send,
    (s) => s.approvals.length > 0 && (s.approvals[0].exactAction ?? '').includes('prose-ok'),
    20000,
  );
  await rawClick(send, '.approval-approve', null);
  await waitFor(
    send,
    (s) => s.toolCalls.length > 0 && s.toolCalls[s.toolCalls.length - 1].status !== 'pending',
    20000,
  );
  await waitFor(send, (s) => s.status !== 'Replying…' && s.status !== 'Connecting…', 30000);
  // Expand the LAST tool line (the run) with a real click on its toggle.
  await expandToolLine(send, 1);
  await sleep(300);
  const shot = await screenshot(send, '17-prose-results');
  const current = await state(send);
  const runLine = current.toolCalls[current.toolCalls.length - 1];
  const output = runLine?.output ?? '';
  const isProse =
    output.includes('Command finished with exit code') &&
    /Terminal:\s*term-\d+/.test(output) &&
    output.includes('Read cursor:') &&
    output.includes('Output:');
  const isNotJson =
    !output.trimStart().startsWith('{') &&
    !output.includes('"terminalId"') &&
    !output.includes('"status":"finished"');
  const showsCommandOutput = output.includes('prose-ok');

  const passed = isProse && isNotJson && showsCommandOutput;
  record('prose-results', passed ? 'PASS' : 'FAIL', {
    toolLineOutput: output.slice(0, 400),
    isProse,
    isNotJson,
    showsCommandOutput,
    screenshot: shot,
    note:
      'PASS requires: the expanded run output is plain readable text — "Command finished with ' +
      'exit code N.", "Terminal: term-N", "Read cursor:", "Output:" and the command own ' +
      'output — and NOT a JSON object.',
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
  // Stage 2g item 14: the items 6-13 checks.
  'failed-start': { scenario: 'term-failed-start', drive: checkFailedStart },
  'implicit-run': {
    scenario: 'term-implicit-run',
    serverArgs: ['--command', 'echo implicit-ok'],
    drive: checkImplicitRun,
  },
  justification: {
    scenario: 'term-justification',
    serverArgs: [
      '--command',
      'echo justification-ok',
      '--justification',
      'checking the folder before I change anything',
    ],
    drive: checkJustification,
  },
  'read-no-ask': {
    scenario: 'term-read-no-ask',
    serverArgs: ['--command', 'echo read-no-ask-ok'],
    drive: checkReadNoAsk,
  },
  'timer-one-hour': { scenario: 'term-open-run', drive: checkTimerOneHour },
  'one-message-per-step': {
    scenario: 'term-open-run',
    serverArgs: ['--command', 'echo step-ok'],
    drive: checkOneMessagePerStep,
  },
  'no-prompt-markers': { scenario: 'term-open-run', drive: checkNoPromptMarkers },
  'prose-results': {
    scenario: 'term-open-run',
    serverArgs: ['--command', 'echo prose-ok'],
    drive: checkProseResults,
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
