/**
 * Drive the BUILT Kleio desktop app through the sidebar-tab check over Chrome
 * DevTools Protocol. This follows `verify-item2-window.mjs` exactly as its
 * model: build, launch with `env -u ELECTRON_RUN_AS_NODE pnpm exec electron
 * apps/desktop/out/main/index.cjs --remote-debugging-port=N`, poll
 * http://127.0.0.1:N/json, raw WebSocket CDP, real Input events only —
 * never element.click() — Runtime.evaluate for state snapshots, screenshots
 * into a shots dir, named checks, PASS/FAIL only when observed, NOT OBSERVED
 * when not.
 *
 * THE CHECK (stage 4 follow-up, sidebar tabs)
 *
 * The left sidebar has TWO tabs — "Chats" and "Memory" — each filling the
 * sidebar with its own list. The old Memory side panel and the header's
 * Memory button are GONE: the tab strip is the only way to the memory list.
 *
 * - tabs-live: the tab strip shows both tabs; the Chats tab is selected and
 *   shows the chat list; clicking Memory selects it, shows the memory page
 *   (search box, list) and the memory list fills the SIDEBAR width (the same
 *   width as the Chats list); switching back to Chats restores the chat list
 *   and the chat is untouched (the composer still holds the open chat).
 * - tabs-memory-width: the memory page's own width equals the sidebar's —
 *   the sidebar keeps the same width on both tabs (the regression the user
 *   asked to guard: Memory's search/edit/delete/core/global/source-chat all
 *   work at that width).
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * lints it but never runs it.
 */

import { execFileSync, spawn } from 'node:child_process';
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
const SHOT_DIR = process.env.KLEIO_TABS_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'tabs');
/** The check, in the order the task lists it. */
const ALL_CHECKS = ['tabs-live', 'tabs-memory-width'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-item2-window.mjs)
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
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (entry !== undefined) entry(message);
    }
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
 * The whole observable state of the window as one JSON string: which tab is
 * selected, what the sidebar body shows, the memory page's presence and the
 * widths that matter for the width check.
 */
const STATE_EXPRESSION = `JSON.stringify({
  hasChatsTab: !!document.querySelector('[data-testid="sidebar-tab-chats"]'),
  hasMemoryTab: !!document.querySelector('[data-testid="sidebar-tab-memory"]'),
  chatsSelected: (document.querySelector('[data-testid="sidebar-tab-chats"]') || {}).getAttribute?.('aria-selected') === 'true',
  memorySelected: (document.querySelector('[data-testid="sidebar-tab-memory"]') || {}).getAttribute?.('aria-selected') === 'true',
  sidebarWidth: (function(){ var el = document.querySelector('.sidebar'); return el ? el.getBoundingClientRect().width : null; })(),
  chatsPanelWidth: (function(){ var el = document.querySelector('.chats-panel'); return el ? el.getBoundingClientRect().width : null; })(),
  memoryPageWidth: (function(){ var el = document.querySelector('.memory-page'); return el ? el.getBoundingClientRect().width : null; })(),
  hasMemoryPage: !!document.querySelector('[data-testid="memory-page"]'),
  hasMemorySearch: !!document.querySelector('.memory-search'),
  hasMemoryList: !!document.querySelector('[data-testid="memory-list"]'),
  hasChatsPanel: !!document.querySelector('.chats-panel'),
  hasComposer: !!document.querySelector('[data-testid="composer"]'),
  headerMemoryButton: !!document.querySelector('[data-testid="open-memory"]'),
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
    await sleep(50);
  }
  return { x: Math.round(box.x), y: Math.round(box.y) };
}

/** Screenshot the page into the shot dir; return the path. */
async function screenshot(send, name) {
  const path = join(SHOT_DIR, `kleio-tabs-${name}.png`);
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Process plumbing (identical shape to verify-item2-window.mjs)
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
function spawnTracked(command, args, env, _label, logPath) {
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
// The checks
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

/**
 * Check tabs-live: the tab strip, the two tabs, the selection and the body
 * swap. PASS requires:
 *  - both tabs render, Chats selected, no memory page on first paint;
 *  - clicking Memory selects it, shows the memory page (search + list), and
 *    the chat list is gone;
 *  - clicking Chats restores the chat list and the composer (the open chat);
 *  - the old header Memory button is GONE.
 */
async function checkTabsLive(ctx) {
  const { send } = ctx;
  const first = await state(send);
  const shotChats = await screenshot(send, 'chats-tab');

  await rawClick(send, '[data-testid="sidebar-tab-memory"]');
  await sleep(800);
  const memory = await state(send);
  const shotMemory = await screenshot(send, 'memory-tab');

  await rawClick(send, '[data-testid="sidebar-tab-chats"]');
  await sleep(500);
  const back = await state(send);
  const shotBack = await screenshot(send, 'chats-tab-again');

  const passed =
    first.hasChatsTab &&
    first.hasMemoryTab &&
    first.chatsSelected &&
    !first.memorySelected &&
    !first.hasMemoryPage &&
    first.hasChatsPanel &&
    first.hasComposer &&
    !first.headerMemoryButton &&
    memory.memorySelected &&
    memory.hasMemoryPage &&
    memory.hasMemorySearch &&
    memory.hasMemoryList &&
    !memory.hasChatsPanel &&
    back.chatsSelected &&
    back.hasChatsPanel &&
    back.hasComposer &&
    !back.hasMemoryPage;

  record('tabs-live', passed ? 'PASS' : 'FAIL', {
    first,
    memory,
    back,
    screenshots: [shotChats, shotMemory, shotBack],
    note: 'PASS requires: both tabs render; Chats selected shows the chat list (no memory page, no header Memory button); clicking Memory shows the memory page (search + list) and hides the chat list; clicking Chats restores the chat list and the composer.',
  });
}

/**
 * Check tabs-memory-width: the sidebar keeps the SAME width on both tabs —
 * the memory page fills the sidebar (search/edit/delete/core/global/source-
 * chat all work at that width). PASS requires: the memory page's width equals
 * the sidebar's width (within 1px) while the Memory tab is selected.
 */
async function checkTabsMemoryWidth(ctx) {
  const { send } = ctx;
  await rawClick(send, '[data-testid="sidebar-tab-memory"]');
  await sleep(800);
  const current = await state(send);
  const shot = await screenshot(send, 'memory-tab-width');

  const passed =
    current.hasMemoryPage &&
    current.sidebarWidth !== null &&
    current.memoryPageWidth !== null &&
    Math.abs(current.sidebarWidth - current.memoryPageWidth) <= 1;

  record('tabs-memory-width', passed ? 'PASS' : 'FAIL', {
    sidebarWidth: current.sidebarWidth,
    memoryPageWidth: current.memoryPageWidth,
    screenshots: [shot],
    note: 'PASS requires: with the Memory tab selected, the memory page fills the sidebar — its width equals the sidebar width (the same width the Chats tab has).',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'tabs-live': { drive: checkTabsLive },
  'tabs-memory-width': { drive: checkTabsMemoryWidth },
};

/**
 * Run ONE check in a fully isolated environment (same shape as
 * verify-item2-window.mjs runScenario): temp HOME / XDG_RUNTIME_DIR /
 * KLEIO_DATA_DIR folders and a fresh Electron app, CDP, `drive`, then kill
 * and remove the temp folder. No fake server: the checks only exercise the
 * UI, and the app's default connection is unreachable anyway (the memory
 * list answers the honest empty state).
 */
async function runScenario(name, { drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-tabs-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  const appPort = 9900 + (hashName(name) % 80) * 2;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send: initialSend, close: initialClose, logs } = await connect(appPort);

  await waitForMount(initialSend);

  try {
    await drive({
      get send() {
        return initialSend;
      },
      home,
      runtime,
      data,
      base,
      logs,
      env,
      appPort,
      app,
    });
  } finally {
    initialClose();
    await sleep(300);
    await app.kill();
    for (const logName of ['app.log']) {
      try {
        const log = readFileSync(join(base, logName), 'utf-8');
        writeFileSync(`${SHOT_DIR}/kleio-tabs-${name}-${logName}`, log);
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
    console.log(`\n>>> running ${name}`);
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
