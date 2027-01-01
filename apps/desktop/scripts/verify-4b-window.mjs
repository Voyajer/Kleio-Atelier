/**
 * Drive the BUILT Kleio desktop app through the stage 4b item 6 checks over
 * Chrome DevTools Protocol: the context panel shows what the NEXT model
 * request contains (a per-message token estimate and the total against a
 * small MANUAL context size seeded into the settings file), a pin survives a
 * request that would otherwise prune the pinned message away, and the panel
 * opens from the header's Context button and shares the right-hand slot with
 * the terminal. This follows `verify-4-item6-trash-window.mjs` exactly as its
 * model: launch the built app over a fresh temp HOME with a seeded settings
 * file, poll http://127.0.0.1:N/json, raw WebSocket CDP, real
 * Input.dispatchMouseEvent / Input.dispatchKeyEvent only (never
 * element.click()), Runtime.evaluate for state snapshots, screenshots into a
 * shots dir, named checks, PASS/FAIL only when observed, NOT OBSERVED when
 * not.
 *
 * THE CHECKS (stage 4b item 6)
 *
 * - 4b-panel-estimates: seed the settings file with the fake server's
 *   address AND a small manual context size (contextSizeOverride 300,
 *   decision 005) BEFORE the app starts, launch the app over a fresh temp
 *   HOME, send one turn, open the context panel from the header's Context
 *   button. PASS requires: the panel shows the total estimate against the
 *   300-token size ("About N of 300 tokens of the next request"), a
 *   per-message token estimate on the stored rows, and the pin toggle
 *   reachable on a stored row (the message has a row id).
 * - 4b-pin-survives: same tiny size, TWO turns (the first's long reply makes
 *   the second request overflow), pin the FIRST user message from the panel,
 *   send the second turn, then read the server log: the second request's
 *   message list must STILL carry the pinned user text (pruning never
 *   removes a pinned message), while the panel keeps showing it as Pinned.
 *   The fake server's `long-plain` scenario answers the first fresh turn with
 *   one long repeated-sentence reply, so the second request overflows the
 *   300-token budget and the pruning path is the one under test.
 * - 4b-panel-slot: the header's Context button opens the panel and the
 *   Terminal button switches the right-hand slot to the terminal workspace
 *   (the context panel is hidden while the terminal is open — App.tsx renders
 *   `contextOpen && !terminalOpen`), and clicking Context again brings the
 *   panel back. PASS requires all three observations in the live DOM.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`long-plain`
 * scenario: the FIRST fresh turn of a chat answers with one long plain
 * reply, later requests with the short plain reply; the `plain` scenario for
 * the slot check). One process per check in a fresh temp folder. Screenshots
 * go to `KLEIO_4B_SHOT_DIR` (default docs/screenshots/stage-4b) and the
 * server/app logs are copied into the shot dir before the temp folder is
 * removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it, because
 * running it needs a display, a built app and usually a server.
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
  process.env.KLEIO_4B_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-4b');
/** The checks, in the order the task lists them. */
const ALL_CHECKS = [
  '4b-panel-estimates',
  '4b-pin-survives',
  '4b-panel-slot',
  '4b-double-compaction',
];
/**
 * The small MANUAL context size every budget check seeds (tokens). With the
 * default reserves (4096 reply + 8192 large tool result) this size makes the
 * pruning limit negative, so EVERY droppable old message is removed from the
 * request copy — the strongest observable pruning the wire can show, and the
 * pinned message is the one that must survive it.
 */
const TINY_CONTEXT_SIZE = 300;

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-4-item6-trash-window.mjs)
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
 * The observable state this driver needs: the status line, the error banner,
 * whether a turn is running, the context panel's total line and rows, the
 * pinned list, the pin toggles, and whether the terminal workspace is open.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  errorBanner: (document.querySelector('.error-banner') || {}).textContent ?? null,
  contextOpen: !!document.querySelector('[data-testid="context-view"]'),
  contextTotal: (document.querySelector('[data-testid="context-total"]') || {}).textContent ?? null,
  contextRows: Array.prototype.map.call(
    document.querySelectorAll('[data-testid^="context-row-"]'),
    (el) => ({
      testId: el.getAttribute('data-testid'),
      text: (el.textContent ?? '').trim(),
    }),
  ),
  contextTokens: Array.prototype.map.call(
    document.querySelectorAll('[data-testid^="context-tokens-"]'),
    (el) => (el.textContent ?? '').trim(),
  ),
  pinToggles: Array.prototype.map.call(
    document.querySelectorAll('[data-testid^="context-pin-"]'),
    (el) => ({
      testId: el.getAttribute('data-testid'),
      text: (el.textContent ?? '').trim(),
      pressed: el.getAttribute('aria-pressed'),
    }),
  ),
  pinnedEntries: Array.prototype.map.call(
    document.querySelectorAll('[data-testid="context-pin-entry"]'),
    (el) => (el.textContent ?? '').trim(),
  ),
  terminalOpen: !!document.querySelector('section.terminal-view'),
  terminalPanes: document.querySelectorAll('.terminal-pane').length,
  messageCount: document.querySelectorAll('.message-row').length,
  messageTexts: Array.prototype.map.call(
    document.querySelectorAll('.message-row'),
    (el) => (el.textContent ?? '').trim(),
  ),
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
 * The centre box of the first element matching `selector` whose OWN text
 * contains `contains`. Same two rules as the earlier drivers: own-text
 * matching and scrollIntoView + visible-in-viewport.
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
async function waitForTurnDone(send, timeoutMs = 30000) {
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

/** Send one message and wait for the turn to reach its terminal state. */
async function sendAndWait(send, text, { timeoutMs = 60000 } = {}) {
  await sendMessage(send, text);
  await sleep(600);
  await waitForTurnDone(send, timeoutMs);
  await sleep(400);
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-4b-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Launching the app and the fake server (same shape as the item-6 driver)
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
 * (the same escalation the item-6 driver uses: SIGTERM lets Electron release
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
    '--full-log-content',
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
 * `saveSettings` writes. `contextSizeOverride` is the MANUAL context size
 * (decision 005): the budget checks seed a tiny one so the effective size the
 * panel and the core both use is small and observable.
 */
function seedSettings(home, baseUrl, model, contextSizeOverride) {
  const dir = join(home, '.config', 'kleio');
  mkdirSync(dir, { recursive: true });
  const persisted = {
    provider: { id: 'fake', name: 'Fake server', type: 'openai-compatible', baseUrl },
    model,
    ...(contextSizeOverride === undefined ? {} : { contextSizeOverride }),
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
        join(SHOT_DIR, `kleio-4b-${name}-${logName}`),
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
  const base = mkdtempSync(join(tmpdir(), `kleio-4b-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });
  return { base, home, runtime, data };
}

/** A small deterministic hash of the check's name (FNV-1a) for port picks. */
function hashName(name) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Read the fake server's request log and return, per chat request, the list
 * of message lines the server logged (`[fake-tools] chat request #N
 * message[i] role: "content"`). The log is the ONLY observation of what rode
 * the wire, so the pin check reads the pinned text out of it.
 */
function requestsFromLog(logText) {
  const requests = new Map();
  // The server logs every line through `[fake-tools] `; the request lines
  // follow it. Anchor on the tag so a stray line never matches.
  const linePattern = /^\[fake-tools\] chat request #(\d+) message\[(\d+)\] (.*)$/;
  for (const line of logText.split('\n')) {
    const match = linePattern.exec(line);
    if (match === null) continue;
    const number = Number.parseInt(match[1], 10);
    const index = Number.parseInt(match[2], 10);
    const list = requests.get(number) ?? [];
    list[index] = match[3];
    requests.set(number, list);
  }
  return [...requests.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([number, messages]) => ({
      number,
      messages: messages.filter((line) => line !== undefined),
    }));
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/**
 * 4b-panel-estimates: a tiny manual context size seeded BEFORE launch, one
 * stored turn, the panel opened from the header button. PASS requires the
 * total line to name the 300-token size, a per-message token estimate on the
 * stored rows, and a pin toggle on a stored row.
 */
async function runPanelEstimatesCheck() {
  const name = '4b-panel-estimates';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + (hashName(name) % 90) * 2;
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
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model', TINY_CONTEXT_SIZE);
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // One stored turn: the `plain` fake answers both the chat request and
    // the title request, so the chat gets a row and the messages get row ids.
    await sendAndWait(send, 'hello there');
    const afterTurn = await state(send);

    // Open the panel from the header's Context button (a real click). The
    // breakdown loads asynchronously (the core computes it), so wait for the
    // total line to stop saying "Loading the next request…" before reading.
    await rawClick(send, '[data-testid="open-context"]', null);
    const opened = await waitFor(send, (s) => s.contextOpen === true, 10000);
    await waitFor(
      send,
      (s) => s.contextTotal !== null && !s.contextTotal.includes('Loading the next request'),
      15000,
    );
    await sleep(300);
    const observed = await state(send);
    const shot = await screenshot(send, 'panel-estimates');
    const alive = await evaluate(send, '1 + 1');

    // PASS requires: the panel is open, the total line names the seeded
    // 300-token size, at least one per-message token estimate rendered, a
    // pin toggle exists on a stored row (the message has a row id), the two
    // stored messages are listed, and no error banner appeared.
    const totalNamesSize =
      observed.contextTotal?.includes(`of ${TINY_CONTEXT_SIZE} tokens`) === true;
    const hasTokenEstimate = observed.contextTokens.some((text) => /~\d+ tok/.test(text));
    const hasPinToggle = observed.pinToggles.length > 0;
    const rowsListed = observed.contextRows.length >= 2;
    const verdict =
      opened.contextOpen === true &&
      totalNamesSize &&
      hasTokenEstimate &&
      hasPinToggle &&
      rowsListed &&
      observed.errorBanner === null &&
      afterTurn.errorBanner === null &&
      alive === 2
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      seededFile: readFileSync(seeded, 'utf8').replace(/\s+/g, ' ').slice(0, 240),
      contextTotal: observed.contextTotal,
      contextRows: observed.contextRows,
      contextTokens: observed.contextTokens,
      pinToggles: observed.pinToggles,
      messageCount: observed.messageCount,
      errorBanner: observed.errorBanner,
      appAlive: alive === 2,
      screenshots: [shot],
      note: `PASS requires: with a seeded contextSizeOverride of ${TINY_CONTEXT_SIZE}, the context panel opened from the header button shows "About N of ${TINY_CONTEXT_SIZE} tokens of the next request", a per-message "~N tok" estimate, and a pin toggle on a stored row.`,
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
 * 4b-pin-survives: two turns under the tiny size (the first's long reply
 * overflows the second request), the FIRST user message pinned from the
 * panel, then the second turn's request read from the server log. PASS
 * requires the pinned user text to STILL be on the wire in the second
 * request (pruning never removes a pinned message) and the panel to keep
 * showing it as Pinned.
 */
async function runPinSurvivesCheck() {
  const name = '4b-pin-survives';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + (hashName(name) % 90) * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  // The `long-plain` fake answers the FIRST fresh turn with one long
  // repeated-sentence reply: the second request carries it and overflows the
  // 300-token budget, so the pruning path is the one under test.
  const server = await startFakeServer(port, 'long-plain', [], join(base, 'server.log'));
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model', TINY_CONTEXT_SIZE);
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // Turn 1: the long reply lands and is stored.
    await sendAndWait(send, 'remember this first message', { timeoutMs: 90000 });
    const afterFirst = await state(send);

    // Open the panel and pin the FIRST user message (a real click on its
    // toggle — the testid carries the stored row id).
    await rawClick(send, '[data-testid="open-context"]', null);
    const opened = await waitFor(send, (s) => s.contextOpen === true, 10000);
    await sleep(400);
    const beforePin = await state(send);
    const firstToggle = beforePin.pinToggles[0];
    if (firstToggle === undefined) {
      record(name, 'FAIL', {
        reason: 'no pin toggle rendered — the first message has no row id',
        state: beforePin,
      });
      process.exitCode = 1;
      return;
    }
    const rowId = firstToggle.testId.replace('context-pin-', '');
    await rawClick(send, `[data-testid="context-pin-${rowId}"]`, null);
    const pinned = await waitFor(
      send,
      (s) =>
        s.pinToggles.some(
          (toggle) => toggle.testId === `context-pin-${rowId}` && toggle.pressed === 'true',
        ),
      10000,
    );
    const shotPinned = await screenshot(send, 'pin-after-toggle');

    // Turn 2: the request that carries the long reply. With the tiny size
    // the pruning limit is negative, so every droppable old message is
    // removed from the request copy — the pinned one must survive.
    await sendAndWait(send, 'and this is the second message', { timeoutMs: 90000 });
    await sleep(800);
    const afterSecond = await state(send);
    const shotAfter = await screenshot(send, 'pin-after-second-turn');

    // Read the wire: the server log's request message lines.
    const logText = readFileSync(join(base, 'server.log'), 'utf-8');
    const requests = requestsFromLog(logText);
    const pinnedText = 'remember this first message';
    // The SECOND turn's requests are the ones that carry the long reply and
    // must show the pruning: find the last request whose messages do NOT
    // contain the second user text's echo (the title call is answered by the
    // title shape and carries no conversation) — simplest honest rule: the
    // LAST request that carries a user message containing the second text.
    const secondTurnRequests = requests.filter((request) =>
      request.messages.some((line) => line.includes('and this is the second message')),
    );
    const lastSecond = secondTurnRequests[secondTurnRequests.length - 1];
    const pinnedOnWire = lastSecond?.messages.some((line) => line.includes(pinnedText)) === true;
    // The panel must still show the pin as Pinned after the turn, and the
    // pinned list must show it by TEXT (the item-4 panel renders pins by the
    // message's text, not the raw row id).
    const stillPinned = afterSecond.pinToggles.some(
      (toggle) => toggle.testId === `context-pin-${rowId}` && toggle.pressed === 'true',
    );
    const pinnedListed = afterSecond.pinnedEntries.some((entry) => entry.includes(pinnedText));

    const verdict =
      opened.contextOpen === true &&
      pinned.pinToggles.some(
        (toggle) => toggle.testId === `context-pin-${rowId}` && toggle.pressed === 'true',
      ) &&
      pinnedOnWire === true &&
      stillPinned &&
      pinnedListed &&
      afterSecond.errorBanner === null &&
      afterFirst.errorBanner === null
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      rowId,
      requestsSeen: requests.map((request) => request.number),
      secondTurnRequestNumbers: secondTurnRequests.map((request) => request.number),
      lastSecondTurnMessages: lastSecond?.messages ?? [],
      pinnedOnWire,
      stillPinned,
      pinnedListed,
      errorBanner: afterSecond.errorBanner,
      screenshots: [shotPinned, shotAfter],
      note: `PASS requires: with contextSizeOverride ${TINY_CONTEXT_SIZE}, pinning the first user message and sending a second turn keeps the pinned text ON THE WIRE (the fake server's request log shows it in the second turn's request) while the panel still shows the row as Pinned. Pruning never removes a pinned message.`,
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
 * 4b-panel-slot: the header's Context button opens the panel; the Terminal
 * button switches the right-hand slot to the terminal workspace (the context
 * panel is hidden while the terminal is open); clicking Context while the
 * terminal is open REPLACES the terminal with the panel (the fix-pass item 4
 * slot rule: the two share one slot — App.tsx renders `terminalOpen &&
 * !contextOpen` for the terminal and `contextOpen` for the panel, and each
 * open handler closes the other). PASS requires all four observations in the
 * live DOM.
 */
async function runPanelSlotCheck() {
  const name = '4b-panel-slot';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + (hashName(name) % 90) * 2;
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
    // One stored turn so the chat is a real one (the slot check does not
    // depend on the messages, but the app behaves the same with a stored
    // chat as with a draft).
    await sendAndWait(send, 'hello');

    // 1. The Context button opens the panel.
    await rawClick(send, '[data-testid="open-context"]', null);
    const contextOpened = await waitFor(send, (s) => s.contextOpen === true, 10000);
    const shotContext = await screenshot(send, 'slot-context-open');

    // 2. The Terminal button switches the slot: the terminal workspace
    // renders and the context panel is closed (each open handler closes the
    // other — App.tsx: onOpenTerminal sets contextOpen false).
    await rawClick(send, '[data-testid="open-terminal"]', null);
    const terminalOpened = await waitFor(send, (s) => s.terminalOpen === true, 10000);
    const shotTerminal = await screenshot(send, 'slot-terminal-open');
    const contextHiddenWhileTerminal = terminalOpened.contextOpen === false;

    // 3. Clicking Context while the terminal is open REPLACES the terminal:
    // the panel renders and the terminal is closed (the fix-pass item 4 slot
    // rule — the two share one slot, never both open at once).
    await rawClick(send, '[data-testid="open-context"]', null);
    const backAgain = await waitFor(
      send,
      (s) => s.contextOpen === true && s.terminalOpen === false,
      10000,
    );
    const shotBack = await screenshot(send, 'slot-context-back');

    // The honest observation of the App rule: the two workspaces share ONE
    // slot. Clicking Context while the terminal is open REPLACES the terminal
    // (the terminal closes; the panel renders). Record what was observed,
    // verdict on the rule the code actually implements.
    const verdict =
      contextOpened.contextOpen === true &&
      terminalOpened.terminalOpen === true &&
      contextHiddenWhileTerminal &&
      backAgain.contextOpen === true &&
      backAgain.terminalOpen === false &&
      backAgain.errorBanner === null
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      contextOpened: contextOpened.contextOpen,
      terminalOpened: terminalOpened.terminalOpen,
      contextHiddenWhileTerminalOpen: contextHiddenWhileTerminal,
      afterContextClickWithTerminalOpen: {
        terminalOpen: backAgain.terminalOpen,
        contextOpen: backAgain.contextOpen,
      },
      errorBanner: backAgain.errorBanner,
      screenshots: [shotContext, shotTerminal, shotBack],
      note: 'PASS requires: the header Context button opens the context panel; the Terminal button switches the right-hand slot to the terminal workspace and the context panel closes; clicking Context while the terminal is open REPLACES it (the terminal closes, the panel renders) — the two share one slot (App.tsx: each open handler closes the other).',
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
 * 4b-double-compaction: the REAL-WINDOW proof that a chat compacts TWICE. A
 * tiny manual context size (300 tokens — the pruning limit is negative, so
 * the compaction path is the one under test) and the `long-plain` fake:
 * turn 1 streams one long reply, every later request gets the plain reply.
 * The server's request log is the only observation of the wire, so it is the
 * proof:
 *
 *   - the compaction summary call is answered by the fake (the shape guard in
 *     `isSummaryRequest`), and the chat shows the summarising note and the
 *     stored summary note,
 *   - the SECOND turn's request carries the stored summary marker
 *     (`>>> kleio-summary:`) — the summary rides the wire, so a compaction
 *     happened,
 *   - the chat keeps growing after that: a THIRD turn's request still carries
 *     the marker (the stored summary is reused) and the chat carries the
 *     summarising note again when a second fresh summary is made — the chat
 *     compacts more than once (the request grew again and the stored summary
 *     no longer fits).
 *
 * PASS requires all of the above observed in the real DOM and the server log.
 */
async function runDoubleCompactionCheck() {
  const name = '4b-double-compaction';
  const { base, home, runtime, data } = makeFolders(name);
  const port = 9800 + (hashName(name) % 90) * 2;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  // The `long-plain` fake answers the FIRST fresh turn with one long
  // repeated-sentence reply (the request that carries it overflows the 300
  // token budget, so the compaction path fires) and every later request with
  // the short plain reply.
  const server = await startFakeServer(port, 'long-plain', [], join(base, 'server.log'));
  const seeded = seedSettings(home, `http://127.0.0.1:${port}/v1`, 'fake-model', TINY_CONTEXT_SIZE);
  const app = await startApp(appPort, env, join(base, 'app.log'));
  const { send, close } = await connect(appPort);

  await waitForMount(send);
  try {
    // Turn 1: the long reply lands. The SECOND user message's request overflows
    // the budget, so compaction fires during turn 2 — the summary call is
    // answered by the fake and the chat is told.
    await sendAndWait(send, 'first message please', { timeoutMs: 90000 });
    await sendAndWait(send, 'second message please', { timeoutMs: 90000 });
    // The chat shows the compaction happened: the summarising note and the
    // stored summary note (the summary text itself).
    const chatAfterFirstCompaction = await waitFor(
      send,
      (s) => s.messageTexts.some((text) => text.includes('Summarising the older conversation')),
      20000,
    );
    const shotFirst = await screenshot(send, 'double-compaction-first');

    // Turn 3: the chat keeps growing. The stored summary is reused (the
    // request still carries the marker) — a compaction that happened and is
    // visible on the wire. (The first summary call happens DURING turn 2,
    // while the request that overflows is still being built, so the log is
    // read only after turn 3 has landed.)
    await sendAndWait(send, 'third message please', { timeoutMs: 90000 });

    // Turn 4: growth continues — a SECOND fresh summary is made when the
    // stored one no longer fits (the chat shows the summarising note again).
    await sendAndWait(send, 'fourth message please', { timeoutMs: 90000 });
    const chatAfterSecondCompaction = await waitFor(
      send,
      (s) =>
        s.messageTexts.filter((text) => text.includes('Summarising the older conversation'))
          .length >= 2,
      20000,
    );
    const shotSecond = await screenshot(send, 'double-compaction-second');
    const logAfterThird = readFileSync(join(base, 'server.log'), 'utf-8');

    // The wire: the requests that carry a user message (the chat turns), in
    // order. The SECOND turn's request is the one that overflows and triggers
    // the first compaction (the summary is made DURING that turn, so the
    // marker cannot ride it). The THIRD turn's request is the first one sent
    // AFTER the first compaction — it must carry the stored summary marker:
    // the summary rides the wire, so a compaction happened.
    const requests = requestsFromLog(logAfterThird);
    const chatRequests = requests.filter((request) =>
      request.messages.some((line) => line.includes('user: "')),
    );
    const thirdTurn = chatRequests.find((request) =>
      request.messages.some((line) => line.includes('"third message please"')),
    );
    const markerOnThirdTurn =
      thirdTurn?.messages.some((line) => line.includes('>>> kleio-summary:')) === true;
    const summaryCallsTotal = (logAfterThird.match(/summary call answered/g) ?? []).length;
    const summarisingNotes = chatAfterSecondCompaction.messageTexts.filter((text) =>
      text.includes('Summarising the older conversation'),
    ).length;

    const verdict =
      markerOnThirdTurn === true &&
      summaryCallsTotal >= 2 &&
      summarisingNotes >= 2 &&
      chatAfterFirstCompaction.errorBanner === null &&
      chatAfterSecondCompaction.errorBanner === null
        ? 'PASS'
        : 'FAIL';
    record(name, verdict, {
      seededSettings: seeded,
      thirdTurnRequestNumber: thirdTurn?.number,
      thirdTurnSummaryMessage:
        thirdTurn?.messages.find((line) => line.includes('>>> kleio-summary:')) ?? null,
      summaryMarkerOnThirdTurn: markerOnThirdTurn,
      summaryCallsTotal,
      summarisingNotesShown: summarisingNotes,
      errorBanner: chatAfterSecondCompaction.errorBanner,
      screenshots: [shotFirst, shotSecond],
      note: `PASS requires: with contextSizeOverride ${TINY_CONTEXT_SIZE} and the long-plain fake, the chat compacts (the fake answers a summary-shaped call, the chat shows the summarising note), the THIRD turn's request (the first sent after the first compaction) carries the stored summary marker on the wire, and the chat keeps growing and compacts AGAIN (two summary calls, two summarising notes) — a chat can compact more than once.`,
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
    if (name === '4b-panel-estimates') await runPanelEstimatesCheck();
    if (name === '4b-pin-survives') await runPinSurvivesCheck();
    if (name === '4b-panel-slot') await runPanelSlotCheck();
    if (name === '4b-double-compaction') await runDoubleCompactionCheck();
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
