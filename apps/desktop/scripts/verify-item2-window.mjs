/**
 * Drive the BUILT Kleio desktop app through the item-2 check over Chrome
 * DevTools Protocol. This follows `verify-3e-window.mjs` exactly as its
 * model: build, launch with `env -u ELECTRON_RUN_AS_NODE pnpm exec electron
 * apps/desktop/out/main/index.cjs --remote-debugging-port=N`, poll
 * http://127.0.0.1:N/json, raw WebSocket CDP, real Input events only —
 * never element.click() — Runtime.evaluate for state snapshots, screenshots
 * into a shots dir, named checks, PASS/FAIL only when observed, NOT OBSERVED
 * when not.
 *
 * THE CHECK (item 2, this fix pass)
 *
 * A tool called MID-REPLY must not split the reply's bubble: the text the
 * model wrote BEFORE the call stays ABOVE the tool row, and the text it
 * wrote AFTER the call appears BELOW it — inside the ONE bubble, while the
 * reply is live AND after the turn ends, for every tool including several
 * calls in one turn. The POST-REOPEN view is deliberately unchanged: the
 * stored history hydrates with the tool row as its own top-level transcript
 * entry, before the row's text bubble.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`mid-text-tool`
 * scenario): the FIRST fresh turn streams TEXT ("Before the call."), then a
 * `file_read` tool call, then MORE TEXT ("After the call.") in ONE stream —
 * the wire shape that broke the transcript (the whole turn streamed under
 * the one message id). `file_read` is a tool the PRODUCTION app registers
 * (approval: 'always'), so the app shows its approval banner and the driver
 * APPROVES it — the dev-only `echo` tool is not in the production registry,
 * and the first live run showed the app refusing an unregistered call. The
 * loop's second request gets a plain reply, so the turn completes with the
 * tool row, the text before it and the text after it in one assistant
 * bubble.
 *
 * - item2-live: the turn completes; the transcript shows exactly the user
 *   row and the assistant bubble; the tool row sits INSIDE the bubble
 *   (`.message-tool-split`), between the pre-call text above and the
 *   post-call text below.
 * - item2-reopen: the app is killed and relaunched over the SAME data
 *   folder; the reopened chat shows the UNCHANGED view — the tool row as
 *   its own top-level entry between the user row and the bubble, the
 *   bubble still carrying both texts in order.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { execFileSync, spawn } from 'node:child_process';
import net from 'node:net';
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
const SHOT_DIR =
  process.env.KLEIO_ITEM2_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'item2');
/** The check, in the order the task lists it. */
const ALL_CHECKS = [
  'item2-live',
  'item2-reopen',
  'item1-one-call',
  'item1-two-calls',
  'item2-markdown',
  'item3-first-send',
  'item4-no-heading',
];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-3e-window.mjs)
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
  throw new Error(`no page target on ${port} within ${timeoutMs}ms`);
}

/** Connect to the page target over raw CDP; return { send, close, logs }. */
async function connect(port) {
  const page = await pageTarget(port);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  const logs = [];
  let nextId = 1;
  const pending = new Map();
  const events = [];
  const eventWaiters = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (entry !== undefined) entry(message);
      return;
    }
    logs.push(`event ${message.method}`);
    events.push(message);
    for (const waiter of eventWaiters.splice(0)) waiter(message);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, (message) => {
        if (message.error !== undefined) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
    });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Input.enable').catch(() => undefined);
  return {
    send,
    close: () => socket.close(),
    logs,
    events,
    waitForEvent: (method, timeoutMs = 30000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`no ${method} within ${timeoutMs}ms`)),
          timeoutMs,
        );
        eventWaiters.push((message) => {
          if (message.method === method) {
            clearTimeout(timer);
            resolve(message);
          }
        });
      }),
  };
}

/** Runtime.evaluate one expression, returning the JSON value. */
async function evaluate(send, expression, { awaitPromise = false } = {}) {
  const result = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (result.exceptionDetails !== undefined) {
    throw new Error(JSON.stringify(result.exceptionDetails));
  }
  return result.result.value;
}

/**
 * The whole observable state of the window as one JSON string: the status,
 * the message rows (role + text, with the text split around any tool row
 * INSIDE the bubble by `.message-tool-split` sections), the tool lines
 * (name + summary + status, plus whether the line sits INSIDE an assistant
 * bubble), the approval banner, and the transcript order the item-2 check
 * reads — top-level rows and standalone tool lines, in one pass.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  hasApprovalBanner: !!document.querySelector('.approval-banner'),
  approvalText: (document.querySelector('.approval-banner') || {}).innerText || null,
  transcriptOrder: Array.prototype.map.call(
    document.querySelectorAll('.messages .message-row, .messages .tool-call'),
    function (node) {
      if (node.classList.contains('tool-call')) return 'tool';
      return node.classList.contains('message-row-user') ? 'user' : 'assistant';
    },
  ),
  rows: Array.prototype.map.call(document.querySelectorAll('.message-row'), function (row) {
    var bubble = row.querySelector('.message');
    return {
      user: row.classList.contains('message-row-user'),
      assistant: row.classList.contains('message-row-assistant'),
      text: bubble ? bubble.innerText : row.innerText,
      textParts: Array.prototype.map.call(
        bubble ? bubble.querySelectorAll('.message-content-text') : [],
        function (part) { return part.innerText; },
      ),
    };
  }),
  toolLines: Array.prototype.map.call(document.querySelectorAll('.tool-call'), function (line) {
    var inBubble = !!(line.closest && line.closest('.message-row-assistant'));
    return { text: line.innerText, status: line.getAttribute('data-status'), inBubble: inBubble };
  }),
})`;

/** Read the state expression. */
async function state(send) {
  const raw = await evaluate(send, STATE_EXPRESSION);
  return JSON.parse(raw);
}

/** The bounding box of the first element matching `selector` (and `contains`). */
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
 * A REAL mouse click: coordinates dispatched through the browser's input
 * pipeline, so hit-testing runs exactly as it does for a user.
 */
async function rawClick(send, selector, contains) {
  const box = await boxOf(send, selector, contains);
  if (!box) throw new Error(`element not found: ${selector}${contains ? ` "${contains}"` : ''}`);
  if (!box.visible) {
    console.log(`[driver] rawClick: "${selector}" reports hidden, clicking anyway`);
  }
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', {
      type,
      x: box.x,
      y: box.y,
      button: 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    // The pause between the press and the release matters on this build: a
    // 30ms gap was too tight for the input pipeline to deliver the press
    // before the release landed (the click never fired). 50ms is observed
    // working; a slower click is harmless.
    await sleep(50);
  }
  return { x: Math.round(box.x), y: Math.round(box.y) };
}

/**
 * The virtual key code and text for one character, for a real key event.
 * Same table and rules as the fixb driver.
 */
const KEY_CODES = {
  ' ': { code: 'Space', key: ' ', vk: 32 },
  ',': { code: 'Comma', key: ',', vk: 188 },
  '.': { code: 'Period', key: '.', vk: 190 },
  ':': { code: 'Semicolon', key: ';', vk: 186 },
  ';': { code: 'Semicolon', key: ';', vk: 186 },
  '/': { code: 'Slash', key: '/', vk: 191 },
  '-': { code: 'Minus', key: '-', vk: 189 },
  _: { code: 'Minus', key: '_', vk: 189, shift: true },
  '?': { code: 'Slash', key: '?', vk: 191, shift: true },
  '=': { code: 'Equal', key: '=', vk: 187 },
  '+': { code: 'Equal', key: '+', vk: 187, shift: true },
  '(': { code: 'Digit9', key: '(', vk: 57, shift: true },
  ')': { code: 'Digit0', key: ')', vk: 48, shift: true },
  '[': { code: 'BracketLeft', key: '[', vk: 219, shift: true },
  ']': { code: 'BracketRight', key: ']', vk: 221, shift: true },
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
  '`': { code: 'Backquote', key: '`', vk: 192, shift: true },
  '~': { code: 'Backquote', key: '~', vk: 192, shift: true },
  '\\': { code: 'Backslash', key: '\\', vk: 220 },
  '|': { code: 'Backslash', key: '|', vk: 220, shift: true },
};

/** Focus an input by clicking it, then clear it with a real select-all + delete. */
async function clearInput(send, selector, contains) {
  await rawClick(send, selector, contains);
  await sleep(80);
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'a',
    code: 'KeyA',
    windowsVirtualKeyCode: 65,
    modifiers: 2, // Ctrl
    text: '\x01',
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2 });
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Delete',
    code: 'Delete',
    windowsVirtualKeyCode: 46,
    text: '\x7f',
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Delete',
    code: 'Delete',
    windowsVirtualKeyCode: 46,
  });
}

/** Type into an element with real key events, replacing whatever it holds. */
async function typeInto(send, selector, contains, text) {
  await rawClick(send, selector, contains);
  await clearInput(send, selector, contains);
  for (const ch of text) {
    const mapped = KEY_CODES[ch] ?? {
      code: `Key${ch.toUpperCase()}`,
      key: ch,
      vk: ch.toUpperCase().charCodeAt(0),
    };
    const modifiers = mapped.shift ? 8 : 0; // Shift
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: mapped.key,
      code: mapped.code,
      windowsVirtualKeyCode: mapped.vk,
      nativeVirtualKeyCode: mapped.vk,
      modifiers,
      text: mapped.shift ? undefined : ch,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: mapped.key,
      code: mapped.code,
      windowsVirtualKeyCode: mapped.vk,
      nativeVirtualKeyCode: mapped.vk,
      modifiers,
    });
    await sleep(15);
  }
}

/** Press Enter with a real key event. */
async function pressEnter(send) {
  await send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter' });
}

/** Screenshot the page into the shot dir; return the path. */
async function screenshot(send, name) {
  const path = join(SHOT_DIR, `kleio-item2-${name}.png`);
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Process plumbing (identical shape to verify-3e-window.mjs)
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

/** A spawned child with its captured output and a bounded, escalating kill. */
function spawnTracked(command, args, env, label, logPath) {
  const stream = createWriteStream(logPath, { flags: 'a' });
  const child = spawn(command, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  const chunks = [];
  child.stdout.on('data', (chunk) => {
    chunks.push(chunk);
    stream.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    chunks.push(chunk);
    stream.write(chunk);
  });
  const waitExit = async (ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      await sleep(100);
    }
  };
  return {
    child,
    output: () => Buffer.concat(chunks).toString('utf-8'),
    kill: async () => {
      // THE PROCESS-GROUP RULE: `kill(-pid)` is only safe once the child
      // leads its OWN group (its pgid equals its pid — what `detached: true`
      // arranges once the child has run setsid). Before that it may still
      // share the DRIVER's group, and a group kill would take out the
      // driver mid-run. Verify with `ps` (portable); fall back to the
      // single process.
      const leadsOwnGroup = () => {
        if (child.exitCode !== null || child.killed) return false;
        try {
          const output = execFileSync('ps', ['-o', 'pgid=', '-p', String(child.pid)], {
            encoding: 'utf-8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 1000,
          });
          const pgid = Number.parseInt(output.trim(), 10);
          return Number.isInteger(pgid) && pgid === child.pid;
        } catch {
          return false;
        }
      };
      const signalGroup = (signal) => {
        if (leadsOwnGroup()) {
          try {
            process.kill(-child.pid, signal);
          } catch {
            /* the group is gone or not signalable: fall through */
          }
        }
        child.kill(signal);
      };
      signalGroup('SIGTERM');
      await waitExit(2500);
      if (child.exitCode !== null || child.signalCode !== null) {
        stream.end();
        return;
      }
      signalGroup('SIGKILL');
      await waitExit(1000);
      stream.end();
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
async function startApp(port, env, logPath) {
  const appEnv = { ...env, XDG_SESSION_TYPE: 'x11' };
  const args = [
    'apps/desktop/out/main/index.cjs',
    `--remote-debugging-port=${port}`,
    '--no-sandbox',
    '--disable-gpu',
    '--in-process-gpu',
    '--disable-gpu-compositing',
    '--use-gl=swiftshader',
  ];
  const app = spawnTracked(
    ELECTRON_BIN,
    ['--ozone-platform=x11', ...args],
    { ...appEnv, ELECTRON_RUN_AS_NODE: undefined },
    'electron',
    logPath,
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
      const page = targets.find((entry) => entry.type === 'page');
      if (page !== undefined) {
        console.log(`[driver] startApp saw page ${page.id} on ${port}`);
        return app;
      }
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }
  throw new Error(
    `electron never exposed a page target on ${port}. Last output:\n${app.output().slice(-2000)}`,
  );
}

/** Wait until the app's real UI is in the DOM (React finished mounting). */
async function waitForMount(send) {
  const readyDeadline = Date.now() + 45000;
  while (Date.now() < readyDeadline) {
    const rendered = await evaluate(
      send,
      '(function(){ return document.querySelectorAll("button").length > 0 && document.body.innerText.includes("Settings") ? "yes" : "no"; })()',
    ).catch((error) => `err:${String(error).slice(0, 120)}`);
    if (rendered === 'yes') return;
    if (typeof rendered === 'string' && rendered.startsWith('err:')) {
      console.log('[driver] waitForMount evaluate error:', rendered);
    }
    await sleep(300);
  }
  console.log('[driver] waitForMount timed out');
}

// ---------------------------------------------------------------------------
// The app-facing helpers
// ---------------------------------------------------------------------------

/**
 * Point the app at the fake server through the Settings form (same shape as
 * verify-3e-window.mjs: type the address, Test connection, Save, Close).
 */
async function configureFakeServer(send, baseUrl) {
  // Bring the window to the front first: the input pipeline delivers events
  // to the focused page, and a backgrounded window can drop them.
  await send('Page.bringToFront').catch(() => undefined);
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const overlay = await evaluate(send, 'document.querySelectorAll(".settings-overlay").length');
    if (overlay > 0) break;
    await sleep(250);
  }
  // The form can still be painting its fields when the overlay appears: wait
  // for the address input itself (the old 20×150ms overlay wait could time
  // out just before the fields rendered).
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const present = await evaluate(
      send,
      'document.querySelectorAll(".settings-form label:nth-of-type(1) input").length',
    );
    if (present > 0) break;
    await sleep(250);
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
    const overlay = await evaluate(send, 'document.querySelectorAll(".settings-overlay").length');
    if (overlay === 0) return;
    await sleep(150);
  }
  throw new Error('the Settings overlay did not close after Save');
}

/**
 * Send one chat message with real key events and a real Enter, and wait for
 * the turn to reach a terminal state (no Stop button, status back to Ready).
 *
 * The `file_read` ask holds the turn open on its approval banner, so a
 * plain wait would hang: when the banner shows, the driver APPROVES it (a
 * read of a scratch path is the harmless action under test) and keeps
 * waiting. This is the same shape the 3e driver uses (wait for the banner,
 * answer it, then wait for the turn).
 */
async function sendAndWait(send, text, { timeoutMs = 40000 } = {}) {
  await typeInto(send, '[data-testid="composer"]', null, text);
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
    // The approval banner is up: answer it so the turn can continue.
    if (current.hasApprovalBanner) {
      await rawClick(send, '.approval-banner button', 'Approve');
      await sleep(500);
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
 * Follow-up item 1: the DOM order INSIDE the assistant bubble's last tool
 * split. Returns, in document order, every child of the split section whose
 * text or row is observable: `text:<content>` for a `.message-content-text`
 * segment and `row` for the tool-call line. PASS for item 1 requires the
 * shape ['text:Before the call. ', 'row', 'text:After the call.'] — the
 * post-call text BELOW the row, in its own segment.
 */
async function readSplitOrder(send) {
  const raw = await evaluate(
    send,
    `(function () {
      var split = document.querySelector('.message-row-assistant .message-tool-split');
      if (!split) return null;
      var out = [];
      for (var child = split.firstElementChild; child; child = child.nextElementSibling) {
        if (child.classList.contains('message-content-text')) {
          out.push('text:' + child.innerText.replace(/\\u258D$/, '').trimEnd());
        } else if (child.classList.contains('tool-call')) {
          out.push('row');
        }
      }
      return JSON.stringify(out);
    })()`,
  );
  return raw === null || raw === undefined ? null : JSON.parse(raw);
}

/**
 * Follow-up item 1, second shape: TWO calls in one turn, with text after
 * each. The fake server's `two-call-mid-text` scenario streams
 * "First. ", call 1, "Middle. ", call 2, "Second text." in ONE stream, so
 * the bubble carries two splits. The reading returns, per split, the
 * document-order children (text segments and the row) — PASS requires
 * split 1 to be ['text:First.', 'row'] and split 2 to be
 * ['text:Middle.', 'row', 'text:Second text.'] — the text after the LAST
 * split sits below that row, and the text after the FIRST split sits above
 * the second row (it is split 2's pre-call segment).
 */
async function readTwoCallSplitOrder(send) {
  const raw = await evaluate(
    send,
    `(function () {
      var splits = document.querySelectorAll('.message-row-assistant .message-tool-split');
      var out = [];
      for (var i = 0; i < splits.length; i += 1) {
        var split = splits[i];
        var children = [];
        for (var child = split.firstElementChild; child; child = child.nextElementSibling) {
          if (child.classList.contains('message-content-text')) {
            children.push('text:' + child.innerText.replace(/\\u258D$/, '').trimEnd());
          } else if (child.classList.contains('tool-call')) {
            children.push('row');
          }
        }
        out.push(children);
      }
      return JSON.stringify(out);
    })()`,
  );
  return raw === null || raw === undefined ? null : JSON.parse(raw);
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const report = [];

function record(name, verdict, detail) {
  report.push({ name, verdict, detail });
  console.log(`\n[${verdict}] ${name}`);
  console.log(JSON.stringify(detail, null, 2));
}

function hashName(name) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/**
 * The item-2 LIVE reading (the new in-bubble layout). The tool row sits
 * INSIDE the assistant bubble, so the transcript's TOP-LEVEL rows are just
 * [user, assistant] — but the query selector also picks up every tool row
 * that is a DESCENDANT of a row, so the in-bubble row appears in the order
 * too (that is the proof it is inside, not a separate entry). The single
 * tool line reports inBubble, and the bubble carries the text around it.
 */
function readItem2Live(state) {
  const order = state.transcriptOrder;
  const bubble = state.rows.find((row) => row.assistant);
  const text = bubble === undefined ? '' : bubble.text;
  const beforeIndex = text.indexOf('Before the call.');
  const afterIndex = text.indexOf('After the call.');
  // The top-level rows are the message rows; a tool row that is a DESCENDANT
  // of a message row is in-bubble, one that is a direct child of `.messages`
  // is a separate entry.
  const topLevelRows = order.filter((entry) => entry !== 'tool');
  return {
    order,
    topLevelRows,
    toolCount: state.toolLines.length,
    toolInBubble: state.toolLines.length > 0 && state.toolLines.every((line) => line.inBubble),
    toolStatuses: state.toolLines.map((line) => line.status),
    hasBothTexts: beforeIndex !== -1 && afterIndex !== -1,
    textsInOrder: beforeIndex !== -1 && afterIndex !== -1 && beforeIndex < afterIndex,
  };
}

/**
 * The item-2 REOPEN reading (the unchanged post-reopen view): the stored
 * history hydrates as it always did — the tool row as its OWN top-level
 * transcript entry BETWEEN the user row and the assistant bubble (no
 * bubble-splitting), with the bubble still carrying both texts in order.
 */
function readItem2Reopen(state) {
  const order = state.transcriptOrder;
  const toolIndex = order.indexOf('tool');
  const assistantIndex = order.indexOf('assistant');
  const userIndex = order.indexOf('user');
  const bubble = state.rows.find((row) => row.assistant);
  const text = bubble === undefined ? '' : bubble.text;
  const beforeIndex = text.indexOf('Before the call.');
  const afterIndex = text.indexOf('After the call.');
  return {
    order,
    toolIndex,
    assistantIndex,
    userIndex,
    toolCount: state.toolLines.length,
    toolAsTopLevelEntry: toolIndex !== -1,
    toolStatuses: state.toolLines.map((line) => line.status),
    hasBothTexts: beforeIndex !== -1 && afterIndex !== -1,
    textsInOrder: beforeIndex !== -1 && afterIndex !== -1 && beforeIndex < afterIndex,
    toolBetweenRows:
      toolIndex !== -1 &&
      userIndex !== -1 &&
      assistantIndex !== -1 &&
      userIndex < toolIndex &&
      toolIndex < assistantIndex,
  };
}

/** Check item2-live: the mid-reply tool call's row stays INSIDE the bubble. */
async function checkItem2Live(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // The FIRST fresh turn streams text, then the call, then more text.
  const finished = await sendAndWait(send, 'do the thing', { timeoutMs: 60000 });
  const settled = await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  const reading = readItem2Live(settled);
  const shot = await screenshot(send, 'live-after-turn');

  const passed =
    reading.toolCount === 1 &&
    reading.toolInBubble &&
    reading.hasBothTexts &&
    reading.textsInOrder &&
    JSON.stringify(reading.topLevelRows) === JSON.stringify(['user', 'assistant']);
  record('item2-live', passed ? 'PASS' : 'FAIL', {
    ...reading,
    finished: finished.status,
    screenshots: [shot],
    note: 'PASS requires: after the mid-text-tool turn (the file_read ask APPROVED), the transcript\'s top-level rows are exactly the user row and the assistant bubble (NO separate tool entry), the single tool row sits INSIDE the bubble, and the bubble carries "Before the call." and "After the call." in order — the text is never split into a second bubble.',
  });
}

/**
 * Check item1-order: ONE call — the text AFTER the call must render BELOW
 * the tool row (follow-up item 1). The mid-text-tool turn streams
 * "Before the call.", the call, then "After the call." (the loop's second
 * step appends its plain reply to the same bubble's post-call segment); the
 * reading walks the split's children in document order and requires
 * [text:Before the call., row, text:After the call. …] — the post-call text
 * is its own segment UNDER the row, never packed above it.
 */
async function checkItem1OneCall(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  await sendAndWait(send, 'do the thing', { timeoutMs: 60000 });
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  const order = await readSplitOrder(send);
  const shot = await screenshot(send, 'item1-one-call-after-turn');

  const expected = ['text:Before the call.', 'row', 'text:After the call.'];
  const passed =
    order !== null &&
    order.length === 3 &&
    order[0] === expected[0] &&
    order[1] === expected[1] &&
    (order[2] ?? '').startsWith(expected[2]);
  record('item1-one-call', passed ? 'PASS' : 'FAIL', {
    order,
    expected,
    screenshots: [shot],
    note: "PASS requires the split's DOM order to be text-before, tool row, text-after: the text after the call renders BELOW the row.",
  });
}

/**
 * Check item1-two-calls: TWO calls in one stream with text after each — the
 * text after the LAST split must sit below that row, and the text after the
 * FIRST split must sit above the SECOND row (it is split 2's pre-call
 * segment). Requires split 1 = [text:First., row] and split 2 =
 * [text:Middle., row, text:Second text. …] (the loop's second step appends
 * its plain reply to the post-call segment).
 */
async function checkItem1TwoCalls(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  await sendAndWait(send, 'do the thing', { timeoutMs: 60000 });
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  const order = await readTwoCallSplitOrder(send);
  const shot = await screenshot(send, 'item1-two-calls-after-turn');

  const expected = [
    ['text:First.', 'row'],
    ['text:Middle.', 'row', 'text:Second text.'],
  ];
  const passed =
    order !== null &&
    order.length === 2 &&
    JSON.stringify(order[0]) === JSON.stringify(expected[0]) &&
    (order[1] ?? []).length === 3 &&
    order[1][0] === expected[1][0] &&
    order[1][1] === expected[1][1] &&
    (order[1][2] ?? '').startsWith(expected[1][2]);
  record('item1-two-calls', passed ? 'PASS' : 'FAIL', {
    order,
    expected,
    screenshots: [shot],
    note: 'PASS requires two splits: the first carries [text-before, row], the second carries [text-between, row, text-after] — the text after the last split is below its row.',
  });
}

/**
 * Follow-up item 2: the markdown segments around the tool row. The fake
 * server's `--markdown` shape streams "Before the **call**. ", the call,
 * then "After the `code`. " — the segments carry MARKDOWN, so the bubble
 * must render them as markdown (a `<strong>` in the pre-call segment, a
 * `<code>` in the post-call segment), not as plain text. The reading walks
 * the split's children and reports, per segment, whether it rendered
 * through the markdown box or a plain text box.
 */
async function readSplitMarkdown(send) {
  const raw = await evaluate(
    send,
    `(function () {
      var split = document.querySelector('.message-row-assistant .message-tool-split');
      if (!split) return null;
      var out = [];
      for (var child = split.firstElementChild; child; child = child.nextElementSibling) {
        if (child.classList.contains('message-content-markdown')) {
          var text = child.textContent || '';
          var tags = [];
          if (child.querySelector('strong')) tags.push('strong');
          if (child.querySelector('code')) tags.push('code');
          out.push('md[' + tags.join(',') + ']:' + text.replace(/\\u258D$/, '').trimEnd());
        } else if (child.classList.contains('message-content-text')) {
          out.push('text:' + child.innerText.replace(/\\u258D$/, '').trimEnd());
        } else if (child.classList.contains('tool-call')) {
          out.push('row');
        }
      }
      return JSON.stringify(out);
    })()`,
  );
  return raw === null || raw === undefined ? null : JSON.parse(raw);
}

/**
 * Check item2-markdown: the bubble with a tool row renders its segments as
 * MARKDOWN like any other reply (follow-up item 2). The mid-reply texts
 * carry markdown (bold before the call, inline code after), so the split's
 * children must be md[strong]:… / row / md[code]:… — NOT plain
 * `.message-content-text` boxes.
 */
async function checkItem2Markdown(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  await sendAndWait(send, 'do the thing', { timeoutMs: 60000 });
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  const order = await readSplitMarkdown(send);
  const shot = await screenshot(send, 'item2-markdown-after-turn');

  const passed =
    order !== null &&
    order.length === 3 &&
    order[0]?.startsWith('md[strong]') === true &&
    order[0]?.includes('Before the ') === true &&
    order[1] === 'row' &&
    order[2]?.startsWith('md[code]') === true &&
    order[2]?.includes('After the ') === true;
  record('item2-markdown', passed ? 'PASS' : 'FAIL', {
    order,
    expected: ['md[strong]:Before the  the call. ', 'row', 'md[code]:After the  code. '],
    screenshots: [shot],
    note: 'PASS requires the bubble with a tool row to render its segments as markdown: a <strong> before the row, a <code> after it — no plain-text segments.',
  });
}

/**
 * Follow-up item 3: the first-send chat. A chat started by SENDING the first
 * message (no "+ New", no open-chat) must be the visible chat: the panel's
 * row for it carries `.chat-row-active` and NO unread badge. The `plain`
 * scenario answers every request with a text reply, so the FIRST message of
 * the fresh data folder lands in a chat that was never opened — the exact
 * bug shape (the old screenshot showed an unread badge of 2 and no
 * highlight).
 */
async function readFirstSendPanel(send) {
  const raw = await evaluate(
    send,
    `(function () {
      var nodes = document.querySelectorAll('.chats-tree-node[data-chat-id]');
      var out = [];
      for (var i = 0; i < nodes.length; i += 1) {
        var node = nodes[i];
        var row = node.querySelector('.chat-row');
        var badge = node.querySelector('.chat-badge-unread');
        out.push({
          id: node.getAttribute('data-chat-id'),
          active: row ? row.classList.contains('chat-row-active') : false,
          unread: badge ? Number(badge.textContent) : 0,
        });
      }
      return JSON.stringify(out);
    })()`,
  );
  return raw === null || raw === undefined ? null : JSON.parse(raw);
}

async function checkItem3FirstSend(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // The FIRST message of the fresh data folder, straight into the chat the
  // view opened on — no New, no open. The turn completes (plain scenario).
  await sendAndWait(send, 'hello there', { timeoutMs: 60000 });
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);
  // The row appears lazily through the turn's first stored write; give the
  // panel a moment to repaint from the chats-changed event.
  await sleep(800);
  const panel = await readFirstSendPanel(send);
  const shot = await screenshot(send, 'item3-first-send-highlighted');

  const row = panel?.[0] ?? null;
  const passed =
    panel !== null && panel.length === 1 && row !== null && row.active === true && row.unread === 0;
  record('item3-first-send', passed ? 'PASS' : 'FAIL', {
    panel,
    expected: 'exactly one chat row, active, unread 0',
    screenshots: [shot],
    note: 'PASS requires: the chat started by SENDING (no New press) is the visible chat — its panel row carries .chat-row-active and shows NO unread badge.',
  });
}

/**
 * Follow-up item 4: the sidebar's tab strip names the tab ("Chats"), so the
 * panel must NOT render a second "Chats" heading under it. The header keeps
 * the two action buttons ("+ New", "+ Temp").
 */
async function checkItem4NoHeading(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  const reading = await evaluate(
    send,
    `(function () {
      var headings = document.querySelectorAll('.chats-header-title');
      var header = document.querySelector('.chats-header');
      var newButton = document.querySelector('.chats-new-button');
      var tempButton = document.querySelector('.chats-temporary-button');
      var tab = document.querySelector('[data-testid="sidebar-tab-chats"]');
      return JSON.stringify({
        headingCount: headings.length,
        headerExists: header !== null,
        newButton: newButton !== null,
        tempButton: tempButton !== null,
        tabLabel: tab ? tab.textContent : null,
      });
    })()`,
  );
  const parsed = reading === null || reading === undefined ? null : JSON.parse(reading);
  const shot = await screenshot(send, 'item4-no-duplicate-heading');

  const passed =
    parsed !== null &&
    parsed.headingCount === 0 &&
    parsed.headerExists === true &&
    parsed.newButton === true &&
    parsed.tempButton === true &&
    parsed.tabLabel === 'Chats';
  record('item4-no-heading', passed ? 'PASS' : 'FAIL', {
    ...parsed,
    screenshots: [shot],
    note: 'PASS requires: no .chats-header-title element, the header still holds the + New and + Temp buttons, and the tab strip names the tab "Chats".',
  });
}

/**
 * Check item2-reopen: kill the app, relaunch it over the SAME data folder,
 * and read the reopened chat back. The POST-REOPEN view is UNCHANGED by
 * design: the stored history hydrates with the tool row as its own
 * top-level transcript entry BEFORE the row's text bubble, and the bubble
 * still carries both texts in order.
 */
async function checkItem2Reopen(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // The SAME turn as item2-live, so the reopened chat is the same one.
  await sendAndWait(send, 'do the thing', { timeoutMs: 60000 });
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 30000);

  // Restart over the same data folder, then reopen the chat from the list.
  await ctx.restartApp();
  await sleep(1500);
  const chatId = await evaluate(
    ctx.send,
    `(function(){ var row = document.querySelector('.chats-tree-node[data-chat-id]'); return row ? row.getAttribute('data-chat-id') : null; })()`,
  );
  if (chatId !== null) {
    await rawClick(ctx.send, `.chats-tree-node[data-chat-id="${chatId}"]`, null);
  }
  await sleep(1000);

  const reopened = await state(ctx.send);
  const reading = readItem2Reopen(reopened);
  const shot = await screenshot(ctx.send, 'reopen-after-restart');

  const passed =
    reading.toolCount === 1 &&
    reading.toolAsTopLevelEntry &&
    reading.toolBetweenRows &&
    reading.hasBothTexts &&
    reading.textsInOrder;
  record('item2-reopen', passed ? 'PASS' : 'FAIL', {
    ...reading,
    chatId,
    reopened:
      'app killed and relaunched over the same KLEIO_DATA_DIR; the chat reopened from the list',
    screenshots: [shot],
    note: 'PASS requires (the UNCHANGED post-reopen view): after the kill + relaunch over the same data folder and reopening the chat, the stored history hydrates the tool row as its own top-level entry BETWEEN the user row and the assistant bubble (the reopen view keeps the old order by design), and the bubble carries "Before the call." BEFORE "After the call.".',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'item2-live': {
    scenario: 'mid-text-tool',
    drive: checkItem2Live,
  },
  'item2-reopen': {
    scenario: 'mid-text-tool',
    drive: checkItem2Reopen,
  },
  // Follow-up item 1: the text after the LAST split renders BELOW its row.
  'item1-one-call': {
    scenario: 'mid-text-tool',
    drive: checkItem1OneCall,
  },
  'item1-two-calls': {
    scenario: 'mid-text-tool',
    serverArgs: ['--two-calls'],
    drive: checkItem1TwoCalls,
  },
  // Follow-up item 2: the bubble with a tool row renders its segments as
  // markdown, not plain text.
  'item2-markdown': {
    scenario: 'mid-text-tool',
    serverArgs: ['--markdown'],
    drive: checkItem2Markdown,
  },
  // Follow-up item 3: the first-send chat is the visible chat (highlighted,
  // no unread badge). The `plain` scenario replies without a tool call, so
  // the first message of a fresh data folder lands in a never-opened chat.
  'item3-first-send': {
    scenario: 'plain',
    drive: checkItem3FirstSend,
  },
  // Follow-up item 4: no duplicate "Chats" heading under the tab strip.
  'item4-no-heading': {
    scenario: 'plain',
    drive: checkItem4NoHeading,
  },
};

/**
 * Run ONE check in a fully isolated environment (same shape as
 * verify-3e-window.mjs runScenario): temp HOME / XDG_RUNTIME_DIR /
 * KLEIO_DATA_DIR folders, the fake server and a fresh Electron app, CDP,
 * `drive`, then kill both and remove the temp folder.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-item2-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  const port = 9900 + (hashName(name) % 80) * 2;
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
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send: initialSend, close: initialClose, logs } = await connect(appPort);

  await waitForMount(initialSend);

  let currentSend = initialSend;
  let currentClose = initialClose;
  let appHandle = app;
  try {
    await drive({
      get send() {
        return currentSend;
      },
      baseUrl: `http://127.0.0.1:${port}/v1`,
      home,
      runtime,
      data,
      base,
      logs,
      env,
      port,
      appPort,
      server,
      restartApp: async () => {
        currentClose();
        await appHandle.kill();
        const refusedDeadline = Date.now() + 15000;
        while (Date.now() < refusedDeadline) {
          try {
            await fetch(`http://127.0.0.1:${appPort}/json`, { signal: AbortSignal.timeout(500) });
          } catch {
            break; // connection refused: the old app is gone
          }
          await sleep(200);
        }
        const freeDeadline = Date.now() + 15000;
        while (Date.now() < freeDeadline) {
          const free = await new Promise((resolve) => {
            const socket = net.createConnection({ host: '127.0.0.1', port: appPort });
            socket.setTimeout(500);
            socket.once('connect', () => {
              socket.destroy();
              resolve(false);
            });
            socket.once('timeout', () => {
              socket.destroy();
              resolve(true);
            });
            socket.once('error', () => resolve(true));
          });
          if (free) break;
          await sleep(200);
        }
        await sleep(300);
        const relaunched = await startApp(appPort, env, join(base, 'app-relaunch.log'));
        const session = await connect(appPort);
        await waitForMount(session.send);
        appHandle = relaunched;
        currentSend = session.send;
        currentClose = session.close;
        return { send: session.send, close: session.close, app: relaunched };
      },
    });
  } finally {
    currentClose();
    await sleep(300);
    await appHandle.kill();
    await server.kill();
    for (const logName of ['server.log', 'app.log', 'app-relaunch.log']) {
      try {
        const log = readFileSync(join(base, logName), 'utf-8');
        writeFileSync(`${SHOT_DIR}/kleio-item2-${name}-${logName}`, log);
      } catch {
        /* nothing to copy */
      }
    }
    rmSync(base, { recursive: true, force: true });
  }
}

async function main() {
  const names = command === 'all' ? ALL_CHECKS : rest.length > 0 ? rest : [command];
  for (const name of names) {
    const check = CHECKS[name];
    if (check === undefined) {
      console.error(`unknown check "${name}" (one of: ${ALL_CHECKS.join(', ')}, all)`);
      process.exitCode = 1;
      continue;
    }
    console.log(`\n>>> running ${name} (scenario: ${check.scenario})`);
    await runScenario(name, check);
  }

  const failed = report.filter((entry) => entry.verdict !== 'PASS');
  console.log(`\n=== summary: ${report.length - failed.length}/${report.length} PASS ===`);
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((entry) => entry.name).join(', ')}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('[driver] fatal:', error);
  process.exitCode = 1;
});
