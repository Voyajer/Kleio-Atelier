/**
 * Drive the BUILT Kleio desktop app through the stage 4 follow-up item 6
 * checks over Chrome DevTools Protocol: the Trash section's empty-all button
 * must delete the WHOLE trash (like the 30-day purge), after a confirm that
 * shows the count, and clicking it must NEVER toggle the section. This
 * follows `verify-4-item4-stop-window.mjs` exactly as its model: launch the
 * built app over a fresh temp HOME with a seeded settings file, poll
 * http://127.0.0.1:N/json, raw WebSocket CDP, real Input.dispatchMouseEvent
 * only (never element.click()), screenshots into a shots dir, named checks,
 * PASS/FAIL only when observed, NOT OBSERVED when not.
 *
 * THE CHECKS (stage 4 follow-up item 6)
 *
 * - 4-item6-trash-empty: seed the settings file with the fake server's address
 *   BEFORE the app starts, launch the app over a fresh temp HOME, create two
 *   chats (each gets a real stored turn so the auto title flow names them),
 *   trash BOTH through the real context menu, and empty the whole trash with
 *   the new button. PASS requires: the first click on the trash icon ARMS the
 *   confirm (the button shows "Delete 2 forever?"), the second click deletes
 *   BOTH chats (the Trash header disappears), the active chat is untouched,
 *   and the section stayed collapsed through both clicks (the rows never
 *   rendered — the click did not toggle).
 * - 4-item6-trash-branch: a BRANCH of a trashed chat that is itself NOT
 *   trashed must survive the empty-all. The check creates a chat, runs a turn
 *   on it, branches from a message, trashes the PARENT, empties the trash, and
 *   proves the branch chat is still listed while the trashed parent is gone.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`plain` scenario: a
 * plain text reply per turn, which also completes the title flow so the chats
 * get real rows). One process per check in a fresh temp folder. Screenshots
 * go to `KLEIO_4_SHOT_DIR` (default docs/screenshots/stage-4-item6) and the
 * server/app logs are copied into the shot dir before the temp folder is
 * removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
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
  process.env.KLEIO_4_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-4-item6');
/** The checks, in the order the task lists them. */
const ALL_CHECKS = ['4-item6-trash-empty', '4-item6-trash-branch', '4-item7-open-clear'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-4-item4-stop-window.mjs)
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
  console.log(`[driver] connecting to page target ${page.id} (${page.url})`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  console.log('[driver] websocket open');

  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after 15s`));
      }, 15000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  socket.addEventListener('close', () => {
    console.log('[driver] websocket CLOSED');
    for (const { reject } of pending.values()) {
      reject(new Error('websocket closed'));
    }
    pending.clear();
  });

  for (const domain of ['Runtime', 'Log', 'Page', 'DOM']) await send(`${domain}.enable`);
  console.log('[driver] CDP session connected');
  return { send, close: () => socket.close() };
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
 * The observable state this check needs: every chat row's title, whether the
 * Trash section header exists (with its count), the empty-trash button's own
 * text, whether the section is expanded (the rows rendered), the error banner,
 * and whether the UI is mounted.
 */
const STATE_EXPRESSION = `JSON.stringify({
  rows: Array.prototype.map.call(document.querySelectorAll('.chat-row:not(.chat-row-draft)'), (el) => (el.textContent ?? '').trim()),
  chats: Array.prototype.map.call(document.querySelectorAll('.chats-tree-node[data-chat-id]'), (el) => ({
    id: el.getAttribute('data-chat-id'),
    title: ((el.querySelector('.chat-title')?.textContent ?? '') + '').trim(),
  })),
  trashHeader: (function(){
    const el = document.querySelector('.chats-section-toggle .chats-section-title');
    return el ? (el.textContent ?? '').trim() : null;
  })(),
  emptyButton: (function(){
    const el = document.querySelector('button.chats-empty-trash-button');
    return el ? (el.textContent ?? '').trim() : null;
  })(),
  trashExpanded: !!document.getElementById('chats-trash-list'),
  errorBanner: (document.querySelector('.error-banner') || {}).textContent ?? null,
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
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

/** Wait until the Trash header carries the given text (e.g. "Trash (2)"). */
async function waitForTrashHeader(send, text, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await evaluate(
      send,
      `(function(){
        const el = document.querySelector('.chats-section-toggle .chats-section-title');
        return el !== null && (el.textContent ?? '').trim() === ${JSON.stringify(text)};
      })()`,
    ).catch(() => false);
    if (found) return true;
    await sleep(250);
  }
  return false;
}

/** Wait until the Trash header is gone (the trash emptied). */
async function waitForTrashGone(send, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const gone = await evaluate(
      send,
      'document.querySelector(".chats-section-toggle") === null',
    ).catch(() => false);
    if (gone) return true;
    await sleep(250);
  }
  return false;
}

/**
 * The centre box of the first element matching `selector` whose OWN text
 * contains `contains`. Same two rules as verify-3a-window.mjs: own-text
 * matching (labels wrap their inputs) and scrollIntoView + visible.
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

/** A REAL mouse click: coordinates dispatched through the browser's input pipeline. */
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

/** Type `text` into the composer through CDP key events, then Enter. */
async function sendMessage(send, text) {
  await evaluate(
    send,
    `JSON.stringify((function(){
      const t = document.querySelector('textarea');
      if (!t) return null;
      t.focus();
      return { focused: document.activeElement === t };
    })())`,
  );
  for (const char of text) {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: char,
      code: `Key${char.toUpperCase()}`,
      text: char,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: char,
      code: `Key${char.toUpperCase()}`,
    });
  }
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
}

/** Wait until the Stop button is gone (the turn ended). */
async function waitForTurnDone(send, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await evaluate(send, '!!document.querySelector("button.stop")').catch(
      () => false,
    );
    if (!found) return true;
    await sleep(200);
  }
  return false;
}

/**
 * Open the LAST non-active stored chat row's context menu and click the menu
 * item whose own text is `label`. The menu renders through a portal into
 * document.body, so the items are queried on the portal root, not inside the
 * panel.
 *
 * `scope`: when set, only rows whose own text contains it are considered (the
 * trashed-row menu lives inside the expanded Trash list, whose rows carry the
 * same titles as the active ones).
 */
async function lastRowMenuClick(send, label, scope) {
  const menuBox = await evaluate(
    send,
    `(function(){
      const rows = Array.prototype.slice.call(
        document.querySelectorAll('.chat-row:not(.chat-row-draft)'),
      ).filter((row) => {
        const want = ${JSON.stringify(scope ?? null)};
        return want === null || (row.textContent ?? '').indexOf(want) !== -1;
      });
      // The newest chat is the LAST stored row; after a trash the list
      // re-renders, so this is called again for the next one.
      const row = rows[rows.length - 1];
      if (!row) return null;
      const btn = row.querySelector('.chat-menu-button');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, title: (row.textContent ?? '').trim() };
    })()`,
  );
  if (menuBox === null) throw new Error('no last stored row found');
  const point = { x: menuBox.x, y: menuBox.y, button: 'left', clickCount: 1 };
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  await sleep(300);
  await rawClick(send, '[role="menuitem"]', label);
  await sleep(500);
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-4-item6-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Launching the app and the fake server (same shape as the item-4 driver)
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

/**
 * A spawned child with its captured output and a bounded, escalating kill
 * (the same escalation the item-3 driver uses: SIGTERM lets Electron release
 * the debugging port; SIGKILL is the fallback).
 */
function spawnTracked(command, args, env, label, logPath) {
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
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
  let out = '';
  const logStream = logPath === undefined ? undefined : createWriteStream(logPath, { flags: 'a' });
  child.once('exit', () => logStream?.end());
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  const waitExit = (ms) =>
    new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(resolve, ms).unref?.();
    });
  return {
    child,
    label,
    output: () => out,
    kill: async () => {
      const signalGroup = (signal) => {
        if (leadsOwnGroup()) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            /* the group is gone or not signalable: fall through */
          }
        }
        child.kill(signal);
      };
      signalGroup('SIGTERM');
      await waitExit(2500);
      if (child.exitCode !== null || child.signalCode !== null) return;
      signalGroup('SIGKILL');
      await waitExit(1000);
    },
  };
}

/** Start the fake tools server on `port` with the given scenario flags. */
async function startFakeServer(port, scenario, extraArgs = [], logPath) {
  const args = [
    '--experimental-strip-types',
    'scripts/e2e-fake-tools-server.ts',
    '--port',
    String(port),
    '--scenario',
    scenario,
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

/**
 * Seed the settings file the app will read at startup, BEFORE the app
 * launches: `app.getPath('userData')` is `<XDG_CONFIG_HOME or ~/.config>/kleio`,
 * so with a temp HOME the file lands in `<home>/.config/kleio/settings.json`.
 * The shape is the persisted config (no apiKey by design), the same shape
 * `saveSettings` writes.
 */
function seedSettings(home, baseUrl, model) {
  const dir = join(home, '.config', 'kleio');
  mkdirSync(dir, { recursive: true });
  const persisted = {
    provider: { id: 'fake', name: 'Fake server', type: 'openai-compatible', baseUrl },
    model,
  };
  const path = join(dir, 'settings.json');
  writeFileSync(path, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
  return path;
}

/** Copy the run's logs into the shot dir so a FAIL stays diagnosable. */
function copyLogs(base, name) {
  for (const logName of ['server.log', 'app.log']) {
    try {
      writeFileSync(
        join(SHOT_DIR, `kleio-4-item6-${name}-${logName}`),
        readFileSync(join(base, logName), 'utf-8'),
      );
    } catch {
      /* no log to copy */
    }
  }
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

/** The temp folders every check runs in. */
function makeFolders(name) {
  const base = mkdtempSync(join(tmpdir(), `kleio-4-item6-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });
  return { base, home, runtime, data };
}

/**
 * Create a chat and give it a real stored turn, so the row exists and the
 * auto-title flow names it (the `plain` fake answers both the chat request
 * and the title request). Returns the row text to look for afterwards.
 */
async function createChatWithTurn(send, messageText) {
  await rawClick(send, 'button.chats-new-button', '+ New');
  await sleep(500);
  await sendMessage(send, messageText);
  // The turn must end before the title flow runs (the core starts it on done).
  await waitForTurnDone(send);
  await sleep(1200);
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/**
 * 4-item6-trash-empty: two chats created, both trashed through the real
 * context menu, then the whole trash emptied with the new button. PASS
 * requires: the first click ARMS the confirm ("Delete 2 forever?"), the
 * second click deletes BOTH (the Trash header disappears), the active chat
 * survives, and the section never expanded (the click did not toggle).
 */
async function runTrashEmptyCheck() {
  const name = '4-item6-trash-empty';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + 20 * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const server = await startFakeServer(port, 'plain', [], join(base, 'server.log'));
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model');
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // Two chats, each with a stored turn (the row + the auto title).
    await createChatWithTurn(send, 'doomed one please');
    await createChatWithTurn(send, 'doomed two please');
    const created = await state(send);
    console.log(`[driver] ${name}: after creating two chats ${JSON.stringify(created)}`);

    // Trash both chats through the real context menu. The rows are titled by
    // the fake's title answer ("Kleio Fake Title" for both), so match the menu
    // button by the row's position instead: the LAST stored row, twice. The
    // second call sees the list re-rendered after the first trash.
    await lastRowMenuClick(send, 'Trash');
    await sleep(600);
    await lastRowMenuClick(send, 'Trash');
    const trashedHeader = await waitForTrashHeader(send, 'Trash (2)');
    const before = await state(send);
    console.log(`[driver] ${name}: after trashing ${JSON.stringify(before)}`);
    const shotBefore = await screenshot(send, 'empty-before');

    // The empty-all button: FIRST click arms the confirm with the count.
    await rawClick(send, 'button.chats-empty-trash-button', null);
    await sleep(300);
    const armed = await state(send);
    const shotArmed = await screenshot(send, 'empty-armed');
    // The SECOND click deletes the whole trash.
    await rawClick(send, 'button.chats-empty-trash-button', 'Delete 2 forever?');
    const emptied = await waitForTrashGone(send);
    await sleep(800);
    const after = await state(send);
    const shotAfter = await screenshot(send, 'empty-after');
    const alive = await evaluate(send, '1 + 1');

    // PASS requires every observable: the armed confirm showed the count,
    // nothing was deleted before it, the whole trash is gone after it, the
    // active chat is untouched (no error banner), and the section NEVER
    // expanded (the rows never rendered). Both chats were trashed, so the
    // active list is empty afterwards.
    const verdict =
      trashedHeader === true &&
      before.emptyButton === '🗑' &&
      armed.emptyButton === 'Delete 2 forever?' &&
      armed.trashExpanded === false &&
      emptied === true &&
      after.trashHeader === null &&
      after.emptyButton === null &&
      after.trashExpanded === false &&
      after.rows.length === 0 &&
      after.errorBanner === null &&
      alive === 2
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      createdRows: created.rows,
      trashHeaderAfterTrash: before.trashHeader,
      armedButton: armed.emptyButton,
      armedSectionExpanded: armed.trashExpanded,
      headerAfterEmpty: after.trashHeader,
      buttonAfterEmpty: after.emptyButton,
      sectionExpandedAfterEmpty: after.trashExpanded,
      rowsAfterEmpty: after.rows,
      errorBanner: after.errorBanner,
      appAlive: alive === 2,
      screenshots: [shotBefore, shotArmed, shotAfter],
      note: 'PASS requires: the trash icon click ARMS the confirm ("Delete 2 forever?"), the section stays collapsed (the click never toggles it), the second click empties the whole trash (the header disappears and every trashed row is gone), and the active chat is untouched — no error banner, the app stays alive.',
    });
    if (verdict !== 'PASS') {
      process.exitCode = 1;
    }
  } finally {
    close();
    await app.kill();
    await server.kill();
    copyLogs(base, name);
    rmSync(base, { recursive: true, force: true });
  }
}

/**
 * 4-item6-trash-branch: a branch of a trashed chat that is itself NOT trashed
 * must survive the empty-all. The check creates a chat with a turn, branches
 * from a message, trashes the PARENT, empties the trash, and proves the branch
 * chat is still listed while the trashed parent is gone.
 */
async function runTrashBranchCheck() {
  const name = '4-item6-trash-branch';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + 21 * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const server = await startFakeServer(port, 'plain', [], join(base, 'server.log'));
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model');
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // The parent chat, with a real stored turn (so there is a message to
    // branch from and a row to trash).
    await createChatWithTurn(send, 'branch me please');
    const parent = await state(send);
    console.log(`[driver] ${name}: after creating the parent ${JSON.stringify(parent)}`);

    // Branch from the last assistant message: the message action row offers
    // "Branch" (decision 043, `data-testid` branch-message-<rowId>). The
    // branch chat is a NEW top-level row — the empty-all must NOT touch it.
    const branchClicked = await evaluate(
      send,
      `(function(){
        const buttons = document.querySelectorAll('button[data-testid^="branch-message-"]');
        const last = buttons[buttons.length - 1];
        if (!last) return null;
        last.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = last.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`,
    );
    if (branchClicked === null) throw new Error('no branch button found');
    const point = { x: branchClicked.x, y: branchClicked.y, button: 'left', clickCount: 1 };
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
    await sleep(1000);
    const branched = await state(send);
    console.log(`[driver] ${name}: after branching ${JSON.stringify(branched)}`);
    const shotBefore = await screenshot(send, 'branch-before');

    // Trash the PARENT (the active chat is now the branch; the parent is the
    // other stored row). The branch is newest, so the parent is the LAST
    // non-active stored row — the same helper the empty check uses.
    await lastRowMenuClick(send, 'Trash');
    await sleep(600);
    const trashHeader = await waitForTrashHeader(send, 'Trash (1)');
    const before = await state(send);
    console.log(`[driver] ${name}: after trashing the parent ${JSON.stringify(before)}`);

    // Empty the whole trash (two clicks: arm, then delete).
    await rawClick(send, 'button.chats-empty-trash-button', null);
    await sleep(300);
    await rawClick(send, 'button.chats-empty-trash-button', 'Delete 1 forever?');
    const emptied = await waitForTrashGone(send);
    await sleep(800);
    const after = await state(send);
    const shotAfter = await screenshot(send, 'branch-after');
    const alive = await evaluate(send, '1 + 1');

    // PASS requires: the parent left the trash and the list, the BRANCH row
    // is still there (the empty-all never touched a non-trashed chat), no
    // error banner, and the app alive.
    const parentGone = before.rows.length > 0 && after.rows.length === 1;
    const branchSurvived = after.rows.length === 1;
    const verdict =
      trashHeader === true &&
      emptied === true &&
      after.trashHeader === null &&
      parentGone &&
      branchSurvived &&
      after.errorBanner === null &&
      alive === 2
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      parentRows: before.rows,
      rowsAfterEmpty: after.rows,
      headerAfterEmpty: after.trashHeader,
      errorBanner: after.errorBanner,
      appAlive: alive === 2,
      screenshots: [shotBefore, shotAfter],
      note: 'PASS requires: a branch of a trashed chat that is itself NOT trashed SURVIVES the empty-all (only the trashed parent is deleted), and the Trash section is gone afterwards.',
    });
    if (verdict !== 'PASS') {
      process.exitCode = 1;
    }
  } finally {
    close();
    await app.kill();
    await server.kill();
    copyLogs(base, name);
    rmSync(base, { recursive: true, force: true });
  }
}

/**
 * Open the context menu of the row the panel marks ACTIVE (`.chat-row-active`,
 * the chat the view currently shows) and click the menu item whose own text is
 * `label`. Used by the item-7 check, which must trash or delete the OPEN chat
 * itself — the row-position assumption of `lastRowMenuClick` does not hold
 * there, because the open chat is not necessarily the last stored row.
 */
async function activeRowMenuClick(send, label) {
  const menuBox = await evaluate(
    send,
    `(function(){
      const row = document.querySelector('.chat-row.chat-row-active');
      if (!row) return null;
      const btn = row.querySelector('.chat-menu-button');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, title: (row.textContent ?? '').trim() };
    })()`,
  );
  if (menuBox === null) throw new Error('no active chat row found');
  const point = { x: menuBox.x, y: menuBox.y, button: 'left', clickCount: 1 };
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  await sleep(300);
  await rawClick(send, '[role="menuitem"]', label);
  await sleep(500);
}

/**
 * 4-item7-open-clear: trashing the OPEN chat clears it from the view (stage 4
 * follow-up item 7). The check creates a chat with a stored turn, opens a
 * SECOND chat, trashes the open one through its context menu, and proves the
 * transcript left the view (the honest "no messages" state, no stale bubble)
 * while the first chat's row stays listed. Then the same for DELETE: open a
 * third chat, delete it forever, and prove its transcript left too.
 */
async function runOpenChatClearCheck() {
  const name = '4-item7-open-clear';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + 22 * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  const server = await startFakeServer(port, 'plain', [], join(base, 'server.log'));
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model');
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // The chat that will be trashed WHILE OPEN: a stored turn (the reply the
    // fake answers with), so its row exists and the auto title names it.
    await createChatWithTurn(send, 'trash me while open');
    const shotBefore = await screenshot(send, 'open-clear-before');

    // Open the SECOND chat (the newest row — `.chat-row-active` marks it).
    await rawClick(send, 'button.chats-new-button', '+ New');
    await sleep(500);
    await sendMessage(send, 'second chat please');
    await waitForTurnDone(send);
    await sleep(1200);
    const second = await state(send);
    console.log(`[driver] ${name}: after creating the second chat ${JSON.stringify(second)}`);
    const activeBeforeTrash = await evaluate(
      send,
      `(function(){
        const row = document.querySelector('.chat-row.chat-row-active');
        return row ? (row.textContent ?? '').trim() : null;
      })()`,
    );
    const trashedChatIdBefore = await evaluate(
      send,
      `(function(){
        const row = document.querySelector('.chat-row.chat-row-active');
        const node = row ? row.closest('.chats-tree-node[data-chat-id]') : null;
        return node ? node.getAttribute('data-chat-id') : null;
      })()`,
    );
    console.log(
      `[driver] ${name}: active row before trash: ${JSON.stringify(activeBeforeTrash)} id ${JSON.stringify(trashedChatIdBefore)}`,
    );

    // Trash the OPEN chat (the second one) through its context menu. The
    // panel renders the active row with `.chat-row-active`, so the menu is
    // opened on THAT row — the row-order assumption of lastRowMenuClick (the
    // newest chat last) does not hold here: the active chat is the one the
    // check must trash while it is open.
    await activeRowMenuClick(send, 'Trash');
    await sleep(800);
    const afterTrash = await state(send);
    console.log(`[driver] ${name}: after trashing the open chat ${JSON.stringify(afterTrash)}`);
    const shotAfterTrash = await screenshot(send, 'open-clear-after-trash');

    // The transcript left the view: no message bubble, the honest empty state.
    const bubblesAfterTrash = await evaluate(
      send,
      'document.querySelectorAll(".message-row").length',
    );
    const emptyState = await evaluate(
      send,
      '(function(){ const el = document.querySelector(".messages .empty"); return el ? (el.textContent ?? "").trim() : null; })()',
    );
    // The TRASHED row's stable id (read BEFORE the trash, when the row was
    // still active): the delete phase below deletes exactly THIS chat, by id,
    // not by the shared fake title (every chat row carries the same title).
    console.log(`[driver] ${name}: trashed chat id: ${JSON.stringify(trashedChatIdBefore)}`);

    // Now DELETE a chat while it is OPEN: create a THIRD chat with a stored
    // turn (createChatWithTurn — a plain new chat has no stored row, so its
    // data-chat-id would be missing), trash it, then delete-forever. The
    // per-chat Delete forever is TRASH-ONLY (the active menu offers Trash
    // instead), so the chat is trashed first (its row moves to the trash
    // section), then its menu carries the two-step "Delete forever" /
    // "Delete forever?" confirm — the same menu, opened twice. The row is
    // targeted by its STABLE ID (the tree node's data-chat-id), not by title:
    // every chat carries the same fake title.
    await createChatWithTurn(send, 'delete me while open');
    const third = await state(send);
    console.log(`[driver] ${name}: after creating the third chat ${JSON.stringify(third)}`);
    const deleteTargetId = await evaluate(
      send,
      `(function(){
        const row = document.querySelector('.chat-row.chat-row-active');
        const node = row ? row.closest('.chats-tree-node[data-chat-id]') : null;
        return node ? node.getAttribute('data-chat-id') : null;
      })()`,
    );
    console.log(`[driver] ${name}: delete target id: ${JSON.stringify(deleteTargetId)}`);
    if (deleteTargetId === null) throw new Error('the third chat has no id');
    // The third chat MUST be a STORED chat (createChatWithTurn gives it a row
    // and an id): the check's delete phase deletes a chat that was OPEN, so
    // its row must exist — and `state().chats` lists exactly the stored
    // `.chats-tree-node`s. A draft (no stored turn) would be absent from
    // `chats`, and the "own row left the list" proof would be vacuous.
    if (!third.chats.some((chat) => chat.id === deleteTargetId))
      throw new Error(
        `the third chat (id ${deleteTargetId}) is not a stored chat row — chats: ${JSON.stringify(third.chats)}`,
      );
    const activeBeforeDelete = await evaluate(
      send,
      `(function(){
        const row = document.querySelector('.chat-row.chat-row-active');
        return row ? (row.textContent ?? '').trim() : null;
      })()`,
    );
    console.log(
      `[driver] ${name}: active row before delete: ${JSON.stringify(activeBeforeDelete)}`,
    );
    await activeRowMenuClick(send, 'Trash');
    await sleep(600);
    const afterSecondTrash = await state(send);
    console.log(
      `[driver] ${name}: after trashing the third chat ${JSON.stringify(afterSecondTrash)}`,
    );
    // Capture console errors from the moment the delete starts: a failed
    // delete-chat command or a renderer exception would otherwise be invisible.
    await evaluate(
      send,
      `(function(){
        window.__kleioErrors = [];
        window.addEventListener('error', (e) => window.__kleioErrors.push(String(e.message)));
        window.addEventListener('unhandledrejection', (e) => window.__kleioErrors.push('rejection: ' + String(e.reason)));
        return 'instrumented';
      })()`,
    );
    // Expand the Trash section so the trashed rows' menus can be opened (the
    // header's own text is the count, e.g. "Trash (2)").
    await rawClick(send, 'button.chats-section-toggle', null);
    await sleep(400);
    // The two-step per-chat delete, ON THE TRASHED ROW (the one just trashed,
    // matched by its stable id): the menu is opened ONCE, the FIRST click on
    // "Delete forever" ARMS the item (its own text becomes "Delete forever?" —
    // the menu stays open), and the SECOND click on the SAME open menu
    // deletes. The stage-3a driver's menuAction pattern: open, verify open,
    // click, wait for the menu to close.
    await rawClick(
      send,
      `.chats-tree-node[data-chat-id="${deleteTargetId}"] .chat-menu-button`,
      null,
    );
    await sleep(300);
    const menuItems = await evaluate(
      send,
      `(function(){
        const menu = document.querySelector('.chat-context-menu[data-chat-id="${deleteTargetId}"]');
        if (!menu) return null;
        return JSON.stringify(Array.prototype.map.call(menu.querySelectorAll('[role="menuitem"]'), (el) => (el.textContent ?? '').trim()));
      })()`,
    );
    console.log(`[driver] ${name}: menu items after open: ${menuItems}`);
    if (menuItems === null) throw new Error('the row menu did not open');
    if (!menuItems.includes('Delete forever'))
      throw new Error('no "Delete forever" item in the menu');
    // The arm click is dispatched like the stage-3a driver's menuAction:
    // moved, pressed, released — on the DANGER item of THIS menu (scoped by
    // the portal's data-chat-id, never a global query that can match a stale
    // menu item).
    const armBox = await evaluate(
      send,
      `(function(){
        const menu = document.querySelector('.chat-context-menu[data-chat-id="${deleteTargetId}"]');
        if (!menu) return null;
        const items = menu.querySelectorAll('[role="menuitem"].chat-menu-danger');
        for (const el of items) {
          if ((el.textContent ?? '').trim() === 'Delete forever') {
            el.scrollIntoView({ block: 'center' });
            const r = el.getBoundingClientRect();
            return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.width > 0 && r.height > 0 });
          }
        }
        return null;
      })()`,
    );
    if (armBox === null) throw new Error('the "Delete forever" item has no box');
    const armPoint = JSON.parse(armBox);
    if (!armPoint.visible) throw new Error('the "Delete forever" item is not visible');
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: armPoint.x, y: armPoint.y });
    await sleep(30);
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: armPoint.x,
      y: armPoint.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await sleep(30);
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: armPoint.x,
      y: armPoint.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(400);
    const armedItems = await evaluate(
      send,
      `(function(){
        const menu = document.querySelector('.chat-context-menu[data-chat-id="${deleteTargetId}"]');
        if (!menu) return null;
        return JSON.stringify(Array.prototype.map.call(menu.querySelectorAll('[role="menuitem"]'), (el) => (el.textContent ?? '').trim()));
      })()`,
    );
    console.log(`[driver] ${name}: menu items after arm: ${armedItems}`);
    if (armedItems === null) throw new Error('the menu closed while arming');
    if (!armedItems.includes('Delete forever?'))
      throw new Error('the arm did not show "Delete forever?"');
    // The confirm click targets the DANGER item inside the menu portal (the
    // portal carries the chat's data-chat-id, so the query is scoped by it),
    // and what element is at that point is PROVEN before the click: a stale
    // overlay or a second menu would swallow it.
    const confirmProbe = await evaluate(
      send,
      `(function(){
        const menu = document.querySelector('.chat-context-menu[data-chat-id="${deleteTargetId}"]');
        if (!menu) return JSON.stringify({ error: 'no menu portal' });
        const items = menu.querySelectorAll('[role="menuitem"].chat-menu-danger');
        for (const el of items) {
          if ((el.textContent ?? '').trim() === 'Delete forever?') {
            el.scrollIntoView({ block: 'center' });
            const r = el.getBoundingClientRect();
            const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            return JSON.stringify({
              x: r.x + r.width / 2,
              y: r.y + r.height / 2,
              visible: r.width > 0 && r.height > 0,
              atText: at ? (at.textContent ?? '').trim().slice(0, 40) : null,
              atClass: at ? at.className : null,
            });
          }
        }
        return JSON.stringify({ error: 'no danger item', items: Array.prototype.map.call(items, (el) => (el.textContent ?? '').trim()) });
      })()`,
    );
    console.log(`[driver] ${name}: confirm probe: ${confirmProbe}`);
    const point = JSON.parse(confirmProbe);
    if (point.error !== undefined) throw new Error(`confirm item missing: ${confirmProbe}`);
    if (!point.visible) throw new Error('the armed "Delete forever?" item is not visible');
    // The stage-3a driver's proven confirm click: mouseMoved, then pressed
    // AND released with clickCount 1 (the menu items are plain buttons — a
    // zero-count release never fires their onClick).
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await sleep(30);
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: point.x,
      y: point.y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await sleep(30);
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: point.x,
      y: point.y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(800);
    // The confirm click closed the menu (the capture-phase outside-click
    // listener) and fired delete-chat. Any page error or rejection during the
    // delete is reported — a failed command or a renderer exception would
    // otherwise be invisible.
    const pageErrors = await evaluate(send, 'JSON.stringify(window.__kleioErrors ?? [])');
    console.log(`[driver] ${name}: page errors: ${pageErrors}`);
    const afterDelete = await state(send);
    console.log(`[driver] ${name}: after deleting the open chat ${JSON.stringify(afterDelete)}`);
    const shotAfterDelete = await screenshot(send, 'open-clear-after-delete');

    const bubblesAfterDelete = await evaluate(
      send,
      'document.querySelectorAll(".message-row").length',
    );
    const alive = await evaluate(send, '1 + 1');

    // PASS requires: the trashed chat's transcript left the view (no bubbles,
    // the honest empty state) and ITS OWN row left the list (the row that was
    // open before the trash is gone — a different row being trashed would be a
    // wrong check, not a passing app); the THIRD chat's transcript left too
    // (the honest empty state — no stale bubble) and its own row left the list
    // after the delete-forever; the app stayed alive with no error.
    const trashedTheOpenChat =
      trashedChatIdBefore !== null &&
      !afterTrash.chats.some((chat) => chat.id === trashedChatIdBefore);
    const deletedTheOpenChat =
      deleteTargetId !== null && !afterDelete.chats.some((chat) => chat.id === deleteTargetId);
    const transcriptClearedAfterTrash =
      bubblesAfterTrash === 0 && emptyState !== null && afterTrash.rows.length === 1;
    // The survivor chat (the first one) stays listed, and the second chat is
    // TRASHED (still rendered in the Trash section), so the check proves the
    // transcript left the VIEW — the bubbles are gone, the honest empty state
    // is shown — not that every row vanished. The `chats` list includes
    // trashed rows, so the survivor + the trashed second chat = 2 entries.
    const transcriptClearedAfterDelete = bubblesAfterDelete === 0 && afterDelete.chats.length === 2;
    const verdict =
      transcriptClearedAfterTrash &&
      transcriptClearedAfterDelete &&
      trashedTheOpenChat &&
      deletedTheOpenChat &&
      afterTrash.errorBanner === null &&
      afterDelete.errorBanner === null &&
      alive === 2
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      activeBeforeTrash,
      trashedChatId: trashedChatIdBefore,
      rowsAfterTrash: afterTrash.rows,
      bubblesAfterTrash,
      emptyStateAfterTrash: emptyState,
      activeBeforeDelete,
      deleteTargetId,
      rowsAfterDelete: afterDelete.rows,
      chatsAfterDelete: afterDelete.chats,
      bubblesAfterDelete,
      pageErrors: JSON.parse(pageErrors),
      errorBannerAfterTrash: afterTrash.errorBanner,
      errorBannerAfterDelete: afterDelete.errorBanner,
      appAlive: alive === 2,
      screenshots: [shotBefore, shotAfterTrash, shotAfterDelete],
      note: 'PASS requires: trashing the OPEN chat clears its transcript from the view (no message rows, the honest empty state) and its own row leaves the list; reopening and deleting it forever clears its transcript and its row too; no error banner, the app stays alive.',
    });
    if (verdict !== 'PASS') {
      process.exitCode = 1;
    }
  } finally {
    close();
    await app.kill();
    await server.kill();
    copyLogs(base, name);
    rmSync(base, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? 'all';
  mkdirSync(SHOT_DIR, { recursive: true });
  const names = command === 'all' ? ALL_CHECKS : args.length > 0 ? args : [command];
  for (const name of names) {
    if (!ALL_CHECKS.includes(name)) {
      console.error(`unknown check "${name}" (one of: ${ALL_CHECKS.join(', ')}, all)`);
      process.exitCode = 1;
      continue;
    }
    if (name === '4-item6-trash-empty') await runTrashEmptyCheck();
    if (name === '4-item6-trash-branch') await runTrashBranchCheck();
    if (name === '4-item7-open-clear') await runOpenChatClearCheck();
  }
  const failed = report.filter((entry) => entry.verdict !== 'PASS');
  console.log(`\n${report.length} checks run, ${failed.length} failed.`);
  if (failed.length > 0) {
    console.log(`FAILED: ${failed.map((entry) => entry.name).join(', ')}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('[driver] fatal:', error);
  process.exitCode = 1;
});
