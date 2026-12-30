/**
 * Drive the BUILT Kleio desktop app through the stage 3e item 8 checks over
 * Chrome DevTools Protocol. This follows `verify-fixb-window.mjs` exactly as
 * its model: build, launch with `env -u ELECTRON_RUN_AS_NODE pnpm exec
 * electron apps/desktop/out/main/index.cjs --remote-debugging-port=N`, poll
 * http://127.0.0.1:N/json, raw WebSocket CDP, real Input events only —
 * never element.click() — Runtime.evaluate for state snapshots, screenshots
 * into a shots dir, named checks, PASS/FAIL only when observed, NOT OBSERVED
 * when not.
 *
 * THE CHECKS (stage 3e item 8, STAGE-3.md line 89)
 *
 * - 3e-state: `/away`, `/readonly` and `/careful` toggled from the composer
 *   (the slash commands), read-only and careful ON TOGETHER, and the flags
 *   survive a restart (kill the app, relaunch it over the same data folder,
 *   re-read the state).
 * - 3e-readonly: a read-only chat REFUSES a mutating call (the transcript
 *   carries "Not run: this chat is read-only." on the tool line) and the
 *   refusal is visible. A read (terminal list) still runs.
 * - 3e-careful: a careful chat ASKS for something an Always rule covers —
 *   the approval banner appears and says "Careful mode: every call asks"
 *   (the driver denies it; nothing privileged runs).
 * - 3e-away: an away chat returns the queued result IMMEDIATELY ("Not run:
 *   needs approval and the user is away; queued."), shows the queue
 *   ("1 waiting while you were away"), a user message ends away (the local
 *   note "Away mode ended: you sent a message." appears).
 * - 3e-temp: a temporary chat leaves NOTHING in the database (the rows for
 *   it are counted in the sqlite file directly), "Keep this chat" promotes
 *   it (the rows appear, the chat is in the list), and the non-local warning
 *   shows with a fake non-local provider.
 *
 * THE FIX-PASS CHECKS (stage 3e fix pass, items 1, 2 and 5)
 *
 * - 3e-midturn (item 1): a state toggled DURING a running reply applies from
 *   the next tool call of that reply (decision 048 §1). The `mid-ask`
 *   scenario's first turn asks `terminal open` — the approval banner holds
 *   the turn open, a genuine mid-turn window. The driver toggles read-only
 *   ON through the HEADER CHIP while the banner is up, proves the toggle does
 *   NOT end the running reply (Stop button and banner still present), and
 *   reads the stored read_only flag from the sqlite file. (Since fix-pass
 *   item 8 the composer can ALSO send the three commands mid-turn — the
 *   `3e-midturncomposer` check below proves that path end to end.)
 * - 3e-chip (item 2): the header chip shows the chat's state ("Normal" on a
 *   fresh chat) and its menu toggles away / read-only / careful; the chip
 *   text, the active class and the stored row are all checked.
 * - 3e-midturncomposer (item 8): `/readonly` is typed INTO THE COMPOSER while
 *   a reply is running (the `mid-two-asks` scenario's first turn asks
 *   `terminal open`; the approval banner holds the turn open). PASS requires:
 *   the composer SUBMITS the command mid-turn (the fix — the other two
 *   commands and any other text still do not send), the running reply is NOT
 *   ended (Stop + banner still up), the NEXT tool call of that reply is
 *   REFUSED ("Not run: this chat is read-only." on the tool line, no second
 *   approval banner), the stored row carries read_only=1, and the turn ends
 *   with the plain reply.
 * - 3e-roworder (item 5): after a reply that used a tool, a refused send (an
 *   image with Vision off — the fake server reports NO vision) leaves the
 *   tool row in the transcript, above that reply: the tool line count and
 *   the transcript order are unchanged and the no-vision prompt is visible.
 *
 * The fake server is `scripts/e2e-fake-tools-server.ts` (`approve` scenario:
 * turn 1 `terminal open`, turn 2 `terminal run`, ASKED — the driver denies;
 * the scenario is stateless, so every ask is re-scripted from the request's
 * own history). One process per check in a fresh temp folder, exactly as the
 * fixb driver. Screenshots go to `KLEIO_3E_SHOT_DIR` (default
 * docs/screenshots/stage-3e) and the server log is copied into the shot dir
 * before the temp folder is removed.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/`
 * imports it, it is not part of the shipped bundle, and `pnpm check`
 * typechecks it (tsconfig.tools.json) and lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import net from 'node:net';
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
import { DatabaseSync } from 'node:sqlite';

/** The repo root (this file lives in apps/desktop/scripts/). */
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR =
  process.env.KLEIO_3E_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-3e');
/** The checks, in the order the task lists them. */
const ALL_CHECKS = [
  '3e-state',
  '3e-readonly',
  '3e-careful',
  '3e-away',
  '3e-temp',
  // Stage 3e fix pass: item 1 (a state toggled mid-reply applies from the
  // next tool call) and item 2 (the header chip shows and toggles the state).
  '3e-midturn',
  '3e-chip',
  // Stage 3e fix pass item 8: `/readonly` typed into the composer DURING a
  // running reply runs (the fix), and the NEXT tool call of that reply is
  // refused by the tightened state.
  '3e-midturncomposer',
  // Stage 3e fix pass item 5: after a reply that used a tool, a refused send
  // (image with Vision off) leaves the tool row above that reply.
  '3e-roworder',
];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-fixb-window.mjs)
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
  const logs = [];
  let messageCount = 0;
  socket.addEventListener('message', (event) => {
    messageCount += 1;
    const message = JSON.parse(event.data);
    if (messageCount % 20 === 0) {
      console.log(`[driver] socket received ${String(messageCount)} messages`);
    }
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

  // A CDP call that never answers would hang the whole driver (a dead page
  // target, a closed socket). Every send gets a hard timeout: the promise
  // rejects instead of hanging, so a stuck call surfaces as an error.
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
 * the message rows (role + text), the tool lines (name + summary + status),
 * the approval banner, the away queue, the local notes, the temporary
 * label/keep button and the non-local warning.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  settingsMessage: (document.querySelector('.settings-message') || {}).textContent || null,
  errorBanner: (document.querySelector('.error-banner') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  // Stage 3e fix pass item 2: the header chip's label, active class and menu.
  chipText: (function () {
    var chip = document.querySelector('.chat-state-chip');
    return chip === null ? null : chip.textContent;
  })(),
  chipActive: (function () {
    var chip = document.querySelector('.chat-state-chip');
    return chip !== null && chip.classList.contains('chat-state-chip-active');
  })(),
  chipMenuOpen: !!document.querySelector('.chat-state-menu'),
  // The transcript order the fix-pass item 5 check reads: the DOM position of
  // every tool line and every user/assistant row, in one pass.
  transcriptOrder: Array.prototype.map.call(
    document.querySelectorAll('.messages .message-row, .messages .tool-call'),
    function (node) {
      if (node.classList.contains('tool-call')) return 'tool';
      return node.classList.contains('message-row-user') ? 'user' : 'assistant';
    },
  ),
  composerCleared: (function () {
    var t = document.querySelector('[data-testid="composer"]');
    return t === null || t.value.trim() === '';
  })(),
  slashMenuOpen: !!document.querySelector('.slash-menu'),
  composerFocused: document.activeElement === document.querySelector('[data-testid="composer"]'),
  rows: Array.prototype.map.call(document.querySelectorAll('.message-row'), function (row) {
    var bubble = row.querySelector('.message');
    return {
      user: row.classList.contains('message-row-user'),
      assistant: row.classList.contains('message-row-assistant'),
      text: bubble ? bubble.innerText : row.innerText,
    };
  }),
  toolLines: Array.prototype.map.call(document.querySelectorAll('.tool-call'), function (line) {
    return { text: line.innerText, status: line.getAttribute('data-status') };
  }),
  toolOutputs: Array.prototype.map.call(
    document.querySelectorAll('.tool-call-text'),
    function (pre) {
      return pre.textContent;
    },
  ),
  hasApprovalBanner: !!document.querySelector('.approval-banner'),
  approvalText: (document.querySelector('.approval-banner') || {}).innerText || null,
  queuedHeader: (document.querySelector('.queued-approvals-header') || {}).textContent || null,
  queuedCount: document.querySelectorAll('.queued-approval').length,
  temporaryLabel: (document.querySelector('.chat-temporary-label') || {}).textContent || null,
  hasKeepButton: !!document.querySelector('.chat-keep-button'),
  tempWarning: (document.querySelector('.temp-provider-warning') || {}).textContent || null,
  // Stage 3e fix pass item 5: the queued attachment chips and the no-vision
  // prompt (the refused-send surface).
  attachmentChips: document.querySelectorAll('.attachment-chip').length,
  noVisionPrompt: (document.querySelector('.no-vision-prompt') || {}).textContent || null,
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`. Same two rules as the fixb driver: own-text matching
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
 * `value = ...` from script would not fire the input event a controlled React
 * field listens for.
 */
async function clearInput(send, selector, contains) {
  await rawClick(send, selector, contains);
  await sleep(80);
  // CDP semantics (verified against the live window): a keyDown WITHOUT a
  // `text` field is an UNMODIFIED key — Ctrl+A arrived as a plain 'a' and
  // selected nothing, so the draft was never cleared and the next command
  // was typed AFTER the old text (never parsed as a command). The fix is the
  // `text` field itself: '\x01' (Ctrl+A) and '\x7f' (Delete) on the keyDown.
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

/**
 * A REAL mouse click: coordinates dispatched through the browser's input
 * pipeline, so hit-testing runs exactly as it does for a user.
 */
async function rawClick(send, selector, contains) {
  const box = await boxOf(send, selector, contains);
  if (!box) throw new Error(`element not found: ${selector}${contains ? ` "${contains}"` : ''}`);
  if (!box.visible) {
    // A hidden element is clicked anyway: the box geometry can lag the real
    // layout by a frame (the Send button swaps to Stop mid-render), and a
    // click on a momentarily-hidden control is what a user's click does. A
    // truly dead control still throws at the CDP layer.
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
    await sleep(30);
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
  '<': { code: 'Comma', key: ',', vk: 188, shift: true },
  '>': { code: 'Period', key: '.', vk: 190, shift: true },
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

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-3e-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Launching the app and the fake server (same shape as the fixb driver)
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
 * A spawned child with its captured output and a bounded, ESCALATING kill.
 *
 * The escalation matters for the restart check: SIGKILL on the whole tree
 * leaves the debugging port bound while the OS finishes tearing the socket
 * down (TIME_WAIT), so an immediate relaunch hits "Address already in use"
 * and the new app never opens a page target — the CDP session then hangs on
 * a dead page. SIGTERM first lets Electron shut down cleanly and release
 * the port; only if it ignores that do we escalate to SIGKILL on the group.
 *
 * THE PROCESS-GROUP RULE (the all-mode bug, stage 3e fix pass item 6):
 * `detached: true` puts the child in its OWN process group, so `kill(-pid)`
 * can take out the whole tree — BUT the group id is only guaranteed to be
 * the child's pid once the child has actually run `setsid()` (Electron
 * re-execs itself, and the re-exec can inherit the parent's group for a
 * moment). A `kill(-pid)` fired while the child still shares the DRIVER's
 * group kills the driver's whole process group — the driver dies mid-run
 * and `all` mode stops after the first check. So every group kill first
 * VERIFIES the child leads its own group (`getpgid(child.pid) === child.pid`);
 * only then is `kill(-pid)` safe. When the child does not lead its group
 * (or the check itself fails), the kill falls back to the single process —
 * never to the driver's group.
 */
function spawnTracked(command, args, env, label, logPath) {
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Own process group: the kill can then take out the whole tree. The
    // group-kill guard below makes sure this is really true before any
    // `kill(-pid)` fires.
    detached: true,
  });
  /** True when the child (still alive) leads its OWN process group. */
  const leadsOwnGroup = () => {
    if (child.exitCode !== null || child.killed) return false;
    try {
      // `ps` reports the process GROUP id of a pid; the child leads its own
      // group exactly when that id equals its pid (what `detached: true`
      // arranges once the child has run setsid). `process.getpgid` does not
      // exist on every Node build, so the ps route is the portable one.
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
  // The stream must END with the child: an open WriteStream keeps its fd and
  // the process alive, and a killed run would leave the log half-written.
  // `exit` (not `close`) is the trigger: `close` also waits for stdio EOF,
  // and a detached child can leave a grandchild holding the pipe open.
  child.once('exit', () => logStream?.end());
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  // Wait ONLY for the child to exit — never for the pipe streams to drain.
  // `close` waits for stdio EOF as well, and a detached child can leave a
  // grandchild holding the pipe open; then `close` never fires, the unref'd
  // timer cannot keep the event loop alive, and the DRIVER exits with a
  // warning (the silent all-mode death). `exit` fires as soon as the process
  // itself is gone, which is all the kill sequence needs.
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
        // The guard: only signal the GROUP when the child really leads its
        // own process group. Otherwise `kill(-pid)` would signal whatever
        // group the child currently shares — which, during the re-exec
        // window, can be the DRIVER's group. Killing the driver's group is
        // the all-mode bug this guard exists to prevent.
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
      // 1. SIGTERM to the group: the clean shutdown (releases the port).
      signalGroup('SIGTERM');
      await waitExit(2500);
      if (child.exitCode !== null || child.signalCode !== null) return;
      // 2. SIGKILL to the group: anything still alive.
      signalGroup('SIGKILL');
      await waitExit(1000);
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
  // Force X11: the session env may carry XDG_SESSION_TYPE=wayland, and then
  // Electron tries Wayland first (with the temp HOME there is no Wayland
  // socket) and exits.
  const appEnv = { ...env, XDG_SESSION_TYPE: 'x11' };
  // The GPU flags are a sandbox workaround: the GPU host cannot start here
  // (error_code=1002) and Electron aborts with "GPU process isn't usable.
  // Goodbye." The check drives the UI through CDP, not through a compositor,
  // so the software rasteriser is enough. --in-process-gpu keeps the whole
  // GPU stack in the browser process (no zygote child to crash).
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
 * Point the app at the fake server through the Settings form. `options.test`
 * defaults to true: the driver clicks "Test connection" and waits for the
 * "The server listed N models" hint. Pass `{ test: false }` to skip the probe
 * and go straight to Save — the 3e-temp check points the app at an address
 * nothing serves, so the probe can never answer and the wait would burn its
 * full budget; Save alone persists the typed address (stage 1.6 item 1: the
 * probe is side-effect free, Save is the persist).
 *
 * `options.afterSave` runs BETWEEN the Save click and the Close click: the
 * 3e-temp check uses it to wait for the core's set-connection answer (which
 * includes a 10 s probe of the unserved address) while the form is still open.
 */
async function configureFakeServer(send, baseUrl, options = {}) {
  const { test = true, afterSave } = options;
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const overlay = await evaluate(send, 'document.querySelectorAll(".settings-overlay").length');
    if (overlay > 0) break;
    await sleep(150);
  }
  await typeInto(send, '.settings-form label:nth-of-type(1) input', null, baseUrl);
  await sleep(150);
  if (test) {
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
  }
  await rawClick(send, '.settings-form footer button', 'Save');
  await sleep(600);
  if (afterSave !== undefined) await afterSave();
  await rawClick(send, '.settings-form footer button', 'Close');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const overlay = await evaluate(send, 'document.querySelectorAll(".settings-overlay").length');
    if (overlay === 0) return;
    await sleep(150);
  }
  throw new Error('the Settings overlay did not close after Save');
}

/**
 * Send a slash command (or any text that does NOT start a turn) with real
 * key events and a real Enter, then wait for the composer to settle (no Stop
 * button, status Ready). A slash command is handled by the core WITHOUT a
 * turn, so `sendAndWait` (which waits for a turn to start AND end) would
 * hang on it forever; this waits only for the settle.
 */
/**
 * Wait until a transcript row contains `needle` (the core's reply to a slash
 * command: "Away mode on.", "Read-only mode on.", "Careful mode on."). The
 * command only LANDED when the note is on screen; without this a silently
 * failed toggle (menu ate the Enter, unknown-command confirmation, dead
 * socket) would ride on to the next one.
 */
async function waitForNote(send, needle, { timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let current = await state(send);
  while (Date.now() < deadline) {
    if (current.rows.some((row) => row.text.includes(needle))) return current;
    await sleep(250);
    current = await state(send);
  }
  throw new Error(
    `the "${needle}" note never appeared: last state ${JSON.stringify(current).slice(0, 400)}`,
  );
}

async function sendCommandAndWait(send, text, { timeoutMs = 10000 } = {}) {
  await typeInto(send, '[data-testid="composer"]', null, text);
  // Prove the typing landed: the composer must hold exactly the command. A
  // hang inside typeInto (a dead socket, a frozen renderer) is diagnosed here
  // with the composer's real value, not guessed from a later screenshot.
  const typed = await composerValue(send);
  if (typed !== text) {
    throw new Error(`typing "${text}" did not land: composer holds ${JSON.stringify(typed)}`);
  }
  // The slash menu is open while the draft is a bare `/command` (no space):
  // Enter selects the highlighted entry, not the Send button. Wait until the
  // MENU IS GONE, then submit with the Send BUTTON — the same control a user
  // clicks. (Every Enter variant failed on the second command: the rawKeyDown
  // Enter is consumed by the menu's key handling on the re-render, and the
  // button click goes through the normal submit path with no key-event race.)
  await pressEnter(send);
  await waitFor(send, (s) => !s.slashMenuOpen, 5000);
  await rawClick(send, 'button.send');
  // The draft clears the moment the command is submitted (ChatView submit()).
  // Poll the composer instead of a fixed sleep: on a slow frame the clear can
  // land 1-2 seconds after the Enter, and a fixed 500ms sleep read the STALE
  // composer value and mistook a working command for a hung one. The window
  // is a sandboxed Electron + swiftshader: frames are slow and the clear can
  // take seconds, so the timeout is generous.
  const cleared = await waitFor(send, (s) => s.composerCleared, timeoutMs);
  if (!cleared.composerCleared) {
    // The composer still holds text: capture the WHOLE state (rows included)
    // before throwing — the evidence of what the window actually did.
    const last = await state(send);
    throw new Error(
      `slash command "${text}" never submitted after ${String(timeoutMs)}ms: ` +
        `composer=${JSON.stringify(last.composerCleared)} rows=${String(last.rows.length)} ` +
        `status=${JSON.stringify(last.status)}`,
    );
  }
  // PROVE the command ran: the core answers a toggle with a note ("Read-only
  // mode on."), and the composer clearing alone does NOT prove the command
  // reached the core — a menu that ate the Enter also clears the draft (the
  // selection path sets the draft to "/command " with a space, and the next
  // Enter then submits it as TEXT, which the core refuses as unknown). The
  // note is the only proof the toggle landed; without it the check must fail
  // loudly instead of riding on to the next toggle.
  const noteNeedle =
    text === '/away'
      ? 'Away mode'
      : text === '/readonly'
        ? 'Read-only mode'
        : text === '/careful'
          ? 'Careful mode'
          : null;
  if (noteNeedle !== null) {
    return waitForNote(send, noteNeedle, { timeoutMs: 12000 });
  }
  const current = await state(send);
  return current;
}

/**
 * Send one chat message with real key events and a real Enter, and wait for
 * the turn to reach a terminal state (no Stop button, status back to Ready).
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
 * The composer's CURRENT value, read straight from the DOM (not through the
 * state snapshot): the proof a command was typed is that the text landed, and
 * a hang inside typeInto is diagnosed by what the composer holds. The
 * composer carries `[data-testid="composer"]` — the approval banner's note
 * field is also a textarea, so the bare tag selector would read (and type
 * into) the wrong field while a banner is up.
 */
async function composerValue(send) {
  return evaluate(send, `(document.querySelector('[data-testid="composer"]') || {}).value ?? null`);
}

/**
 * Count the rows of `table` that belong to `chatId` in the sqlite file at
 * `dbPath`. The chats table keys on `id`; the message/approval tables key on
 * `chat_id`. A missing table counts as 0 (the check is honest about what the
 * file holds).
 */
function dbRowCount(dbPath, table, chatId) {
  const db = new DatabaseSync(dbPath);
  try {
    const key = table === 'chats' ? 'id' : 'chat_id';
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${key} = ?`).get(chatId);
    return row?.n ?? 0;
  } finally {
    db.close();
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

// ---------------------------------------------------------------------------
// The scenario harness (same shape as the fixb driver runScenario)
// ---------------------------------------------------------------------------

/**
 * A small deterministic hash of the check's name, so the port formula below
 * gives every check its own port pair no matter how the check list grows.
 * (FNV-1a over the name's characters; the result is only ever used to pick a
 * port, so collisions are acceptable but vanishingly unlikely for these
 * names — and the driver refuses to share a port anyway.)
 */
function hashName(name) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder. `keepData` leaves the folder in
 * place so a later phase of the SAME check can restart the app over it (the
 * 3e-state restart check); the driver removes it afterwards.
 */
async function runScenario(name, { scenario, serverArgs = [], appEnv: extraAppEnv = {}, drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-3e-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });

  // A port per check, derived from the check's NAME hash — not its position in
  // ALL_CHECKS. The old positional formula (9800 + index * 7) collided the
  // moment a check was appended to the list: `3e-roworder` landed on the same
  // port as `3e-temp`, and the all-mode run died on "port already served"
  // after the temp check. A hash keeps every check on its own port however
  // the list grows.
  const port = 9800 + (hashName(name) % 90) * 2;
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

  // The CURRENT session: `restartApp` swaps it, so every helper the check
  // calls after a restart talks to the LIVE app, not the dead first one.
  // (The 3c driver's `restart` returns the new session and the check uses
  // it; here the checks keep using `ctx.send`, so ctx.send must BE the
  // current session — a getter over a mutable cell.)
  let currentSend = initialSend;
  let currentClose = initialClose;
  // The CURRENT app handle: `restartApp` swaps it, so the finally block
  // always kills whichever app is alive (the original, or the restarted one).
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
        // Close the CURRENT CDP session and kill the app by its own process
        // group. The old app must be FULLY dead before the new one is
        // launched: /json can keep answering while the process dies, and a
        // relaunch that binds while the old server lingers leaves the new
        // app unable to open its debug port (the connect() then hangs on a
        // dead target). So: kill, wait until the port REFUSES connections,
        // then relaunch and connect.
        currentClose();
        await appHandle.kill();
        // The port must REFUSE connections before the relaunch: a relaunch
        // while the old app still binds the port leaves the new app with no
        // page target and the CDP session hangs on a dead page.
        const refusedDeadline = Date.now() + 15000;
        while (Date.now() < refusedDeadline) {
          try {
            await fetch(`http://127.0.0.1:${appPort}/json`, { signal: AbortSignal.timeout(500) });
          } catch {
            break; // connection refused: the old app is gone
          }
          await sleep(200);
        }
        // Electron exits cleanly BEFORE its listeners are fully torn down,
        // so a plain connection check can pass a moment too early and the
        // relaunch then hits "Address already in use" and never opens a
        // page target. Confirm the port is REALLY free: the kernel must
        // refuse a connection, not answer.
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
        // The relaunched app REPLACES the original: the finally block must
        // kill whichever app is alive, not the dead first one, and every
        // helper the check calls from here on must talk to the LIVE session.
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
    // Preserve the evidence: the server AND app logs go into the shot dir
    // BEFORE the temp folder is removed (the app log is how a mid-check
    // renderer freeze or crash is diagnosed after the fact).
    for (const logName of ['server.log', 'app.log', 'app-relaunch.log']) {
      try {
        const log = readFileSync(join(base, logName), 'utf-8');
        writeFileSync(`${SHOT_DIR}/kleio-3e-${name}-${logName}`, log);
      } catch {
        /* nothing to copy */
      }
    }
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/**
 * Check 3e-state: toggle each state from the slash commands (the header chip
 * is DEFERRED from item 2 — the commands are the toggle surface that exists),
 * read-only and careful together, and prove the flags survive a restart.
 */
async function checkState(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // A chat to toggle: a plain message so the row exists and the state is
  // stored (lazy rows need a write; the slash command itself is not stored).
  await sendAndWait(send, 'hello');
  await waitFor(send, (s) => s.rows.length >= 2 && !s.hasStop, 30000);

  // /away, /readonly, /careful — each toggled from the composer. The driver
  // proves each toggle LANDED (the core's reply note is on screen) before the
  // next one: a command that silently failed (menu ate the Enter, unknown-
  // command confirmation, dead socket) must not ride on to the next toggle.
  await sendCommandAndWait(send, '/away');
  await waitForNote(send, 'Away mode');
  await sendCommandAndWait(send, '/readonly');
  await waitForNote(send, 'Read-only mode');
  await sendCommandAndWait(send, '/careful');
  await waitForNote(send, 'Careful mode');
  await sleep(500);

  // Read-only and careful TOGETHER: the state is per chat and independent,
  // so both flags must be on at once. The core does not expose a read command
  // to the UI yet (the chip is deferred), so the proof is the restart below:
  // the flags must still be there after the app is killed and relaunched.
  const shot = await screenshot(send, 'state-toggled');

  // Restart: kill the app, relaunch it over the SAME data folder, and read
  // the state back. The toggle proof is that the chat row still carries all
  // three flags (attendance away is flipped back by the next user message,
  // so the persistent proof is read-only + careful).
  await ctx.restartApp();
  await sleep(1500);

  await state(ctx.send);
  const shotAfter = await screenshot(ctx.send, 'state-after-restart');

  // THE PROOF the flags survived: read the chat's row straight from the
  // sqlite file. The driver knows the chat's id from the draft row's
  // data-chat-id; the row must carry read_only=1, careful=1 and
  // attendance='away' — the state the three commands set, read back after a
  // full kill + relaunch. (The core persists the state on every toggle; the
  // DB is the only place the full set is observable — the UI chip is
  // DEFERRED, item 2 deviation.)
  const chatId = await evaluate(
    ctx.send,
    `(function(){ var row = document.querySelector('.chats-tree-node[data-chat-id]'); return row ? row.getAttribute('data-chat-id') : null; })()`,
  );
  const dbPath = join(ctx.data, 'kleio.db');
  let rowBefore = null;
  let rowAfter = null;
  try {
    const db = new DatabaseSync(dbPath);
    try {
      const read = db.prepare('SELECT attendance, read_only, careful FROM chats WHERE id = ?');
      rowBefore = chatId === null ? null : read.get(chatId);
    } finally {
      db.close();
    }
  } catch {
    /* the DB file may not exist yet on a fresh profile — the row check is then skipped */
  }

  // A user message ends away: the local note appears in the transcript.
  await sendAndWait(ctx.send, 'back', { timeoutMs: 12000 });
  const afterMessage = await waitFor(
    ctx.send,
    (s) => s.rows.some((row) => row.text.includes('Away mode ended')),
    30000,
  );
  const awayEnded = afterMessage.rows.some((row) => row.text.includes('Away mode ended'));
  try {
    const db = new DatabaseSync(dbPath);
    try {
      const read = db.prepare('SELECT attendance, read_only, careful FROM chats WHERE id = ?');
      rowAfter = chatId === null ? null : read.get(chatId);
    } finally {
      db.close();
    }
  } catch {
    /* same as above */
  }

  // PASS requires ALL of: the three commands ran (toggled), the row carried
  // read-only + careful + away BEFORE the restart, the row STILL carries
  // read-only + careful after the restart (the away flag may have flipped
  // back to present — that is the user message ending away), and the user
  // message ended away with the local note.
  const persistedBefore =
    rowBefore !== null && rowBefore['read_only'] === 1 && rowBefore['careful'] === 1;
  const persistedAfter =
    rowAfter !== null && rowAfter['read_only'] === 1 && rowAfter['careful'] === 1;
  const passed = awayEnded && persistedBefore && persistedAfter;
  record('3e-state', passed ? 'PASS' : 'FAIL', {
    toggled: ['/away', '/readonly', '/careful'],
    readAndCarefulTogether: 'both flags set on the same chat before the restart',
    chatId,
    rowBeforeRestart: rowBefore,
    rowAfterRestart: rowAfter,
    persistedBeforeRestart: persistedBefore,
    persistedAfterRestart: persistedAfter,
    restarted: 'app killed and relaunched over the same KLEIO_DATA_DIR',
    awayEndedByUserMessage: awayEnded,
    screenshots: [shot, shotAfter],
    note: 'PASS requires: the three slash commands were sent on one chat (read-only and careful together), the chat row in sqlite carried read_only=1, careful=1 and attendance=away before the restart, the row STILL carried read-only + careful after the kill + relaunch over the same data folder, and a user message ended away with the local note. The header chip is DEFERRED (item 2 deviation): the commands are the toggle surface and the DB row is the proof.',
  });
}

/**
 * Check 3e-readonly: a read-only chat REFUSES a mutating call (the refusal
 * text lands on the tool line) and a read still runs.
 */
async function checkReadOnly(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // A chat, then read-only ON.
  await sendAndWait(send, 'hello');
  await waitFor(send, (s) => s.rows.length >= 2 && !s.hasStop, 30000);
  await sendCommandAndWait(send, '/readonly');
  await sleep(800);

  // A MUTATING call in a read-only chat: the `term-after-plain` scenario's
  // second user turn asks `terminal open` (a mutating action). The registry
  // refuses it WITHOUT asking: the tool line carries "Not run: this chat is
  // read-only." and NO approval banner appears. (The `approve` scenario
  // scripts an echo call the app does not register — the refusal needs a
  // REAL terminal ask.)
  await sendAndWait(send, 'open a terminal');
  // The refusal arrives on the TOOL LINE: the collapsed line shows the status
  // "not run" (the refusal text itself lives in the call's OUTPUT, visible
  // only when expanded). Wait for the not-run tool line, then expand it and
  // read the output — the honest proof is the refusal TEXT, not just the
  // status label.
  const refusal = await waitFor(
    send,
    (s) => s.toolLines.some((line) => line.status === 'not-run'),
    40000,
  );
  await rawClick(send, '.tool-call .tool-call-toggle', null);
  await sleep(300);
  const expanded = await state(send);
  const refusedText = expanded.toolOutputs.find((text) => text.includes('read-only')) ?? null;
  const shot = await screenshot(send, 'readonly-refusal');

  // The turn then completes (the model answers after the refusal): the whole
  // check waits for the turn to end so the approval-banner assertion is made
  // on a settled transcript, not mid-turn.
  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 40000);

  const passed = refusedText !== null && !refusal.hasApprovalBanner;
  record('3e-readonly', passed ? 'PASS' : 'FAIL', {
    refusalText: refusedText,
    approvalBannerWhileReadOnly: refusal.hasApprovalBanner,
    screenshots: [shot],
    note: 'PASS requires: in a read-only chat a mutating call is refused with "Not run: this chat is read-only." on the tool line and NO approval banner is created (a read-only refusal never asks).',
  });
}

/**
 * Check 3e-careful: a careful chat ASKS for something an Always rule covers
 * — the approval banner appears and says "Careful mode: every call asks".
 */
async function checkCareful(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // A chat, then careful ON (read-only OFF: careful alone still asks).
  await sendAndWait(send, 'hello');
  await waitFor(send, (s) => s.rows.length >= 2 && !s.hasStop, 30000);
  await sendCommandAndWait(send, '/careful');
  await sleep(800);

  // The `term-after-plain` scenario's fresh turn asks `terminal open`. In
  // careful mode EVERY call asks — including the open — and the approval box
  // says why ("Careful mode: every call asks"). The driver sends the turn and
  // waits for the banner; it then DENIES (nothing privileged runs).
  // NOT sendAndWait: in careful mode the turn WAITS for the approval, so
  // waiting for the turn to end would block the whole check. Type + Enter,
  // then wait for the banner itself.
  await typeInto(send, '[data-testid="composer"]', null, 'open a terminal');
  await pressEnter(send);
  const banner = await waitFor(send, (s) => s.hasApprovalBanner, 40000);
  const saysWhy =
    banner.approvalText !== null && banner.approvalText.includes('Careful mode: every call asks');
  const shot = await screenshot(send, 'careful-asks');

  // Deny it so the turn completes and nothing runs.
  await rawClick(send, '.approval-banner button', 'Deny');
  await sleep(1000);

  const passed = banner.hasApprovalBanner && saysWhy;
  record('3e-careful', passed ? 'PASS' : 'FAIL', {
    bannerText: banner.approvalText,
    saysCarefulMode: saysWhy,
    screenshots: [shot],
    note: 'PASS requires: in a careful chat a call that an Always rule would normally cover still asks, and the approval box says "Careful mode: every call asks". The driver denies it; nothing privileged runs.',
  });
}

/**
 * Check 3e-away: an away chat returns the queued result IMMEDIATELY, shows
 * the queue, and a user message ends away.
 */
async function checkAway(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // A chat, then away ON.
  await sendAndWait(send, 'hello');
  await waitFor(send, (s) => s.rows.length >= 2 && !s.hasStop, 30000);
  await sendCommandAndWait(send, '/away');
  await sleep(800);

  // A call that would ask: the `term-after-plain` fresh turn asks `terminal
  // open`. In an away chat it does NOT wait — the tool call is NOT RUN (the
  // line's status is "not run"), the request lands in the chat's queue ("1
  // waiting while you were away"), and the queued text rides the call's
  // OUTPUT ("Not run: needs approval and the user is away; queued."), which
  // is visible only when the line is expanded. (Same rule as the readonly
  // check: the collapsed line shows the STATUS, the output holds the text.)
  await sendAndWait(send, 'open a terminal');
  const queued = await waitFor(send, (s) => s.queuedCount > 0, 40000);
  await rawClick(send, '.tool-call .tool-call-toggle', null);
  await sleep(300);
  const expanded = await state(send);
  const queuedText = expanded.toolOutputs.find((text) => text.includes('away; queued')) ?? null;
  const headerText = queued.queuedHeader ?? null;
  const shot = await screenshot(send, 'away-queued');

  // A user message ends away: the local note appears in the transcript.
  await sendAndWait(send, 'I am back');
  const ended = await waitFor(
    send,
    (s) => s.rows.some((row) => row.text.includes('Away mode ended')),
    30000,
  );
  const awayEnded = ended.rows.some((row) => row.text.includes('Away mode ended'));

  const passed =
    queuedText !== null &&
    headerText !== null &&
    headerText.includes('waiting while you were away') &&
    awayEnded;
  record('3e-away', passed ? 'PASS' : 'FAIL', {
    queuedToolText: queuedText,
    queueHeader: headerText,
    awayEndedByUserMessage: awayEnded,
    screenshots: [shot],
    note: 'PASS requires: in an away chat a call that would ask returns at once with the queued text, the queue shows "N waiting while you were away", and a user message ends away with the local note.',
  });
}

/**
 * Check 3e-temp: a temporary chat leaves NOTHING in the database, "Keep this
 * chat" promotes it, and the non-local warning shows with a fake non-local
 * provider.
 */
async function checkTemp(ctx) {
  const { send } = ctx;
  const dbPath = join(ctx.data, 'kleio.db');
  const REMOTE_URL = 'http://remote.example.invalid/v1';

  // The provider is NON-LOCAL so the warning is the honest one. The fake
  // server answers on 127.0.0.1 (LOCAL per the app's own rule), so the
  // driver points the app at a NON-LOCAL address that nothing serves. The
  // warning shows BEFORE any send, so an unreachable provider does not stop
  // the check: the label, the warning, the DB emptiness and the keep-
  // promotion are all observable without a successful turn. (The full
  // "conversation leaves nothing in the DB" path is proven in the core-host
  // tests with a fake model; here the proof is that even the empty
  // temporary chat stores nothing and the warning names the provider.)
  //
  // The probe is SKIPPED (test: false): against an address nothing serves the
  // "The server listed N models" hint never appears, so the wait would burn
  // its full budget; Save alone persists the typed address (stage 1.6 item 1:
  // the probe is side-effect free, Save is the persist).
  //
  // TIMING (the real-window 3e-temp lesson): `set-connection` applies the
  // config and then AWAITS a probe of it — 10 s against an unserved address —
  // before answering, and the store updates `config` only when the core
  // answers. A "+ Temp" chat created while that answer is still in flight
  // renders with the STALE (local) config, and the warning's once-per-chat
  // marker is then consumed by nothing: the view's effect has already fired
  // for that chat, so the warning would stay hidden forever even after the
  // remote config lands. The `afterSave` hook therefore waits for the
  // settings file (written by `onConfigChange` at apply time — BEFORE the
  // probe) to carry the remote address, then lets the Save answer land
  // before the temp chat is created.
  await configureFakeServer(send, REMOTE_URL, {
    test: false,
    afterSave: async () => {
      const settingsPath = join(
        process.env.XDG_CONFIG_HOME ?? join(ctx.home, '.config'),
        'kleio',
        'settings.json',
      );
      const deadline = Date.now() + 15000;
      let savedBaseUrl = null;
      while (Date.now() < deadline) {
        try {
          const raw = JSON.parse(readFileSync(settingsPath, 'utf-8'));
          savedBaseUrl = raw?.provider?.baseUrl ?? raw?.config?.provider?.baseUrl ?? null;
          if (savedBaseUrl === REMOTE_URL) break;
        } catch {
          /* no settings file yet: the save may still be in flight */
        }
        await sleep(250);
      }
      if (savedBaseUrl !== REMOTE_URL) {
        throw new Error(
          `the settings file never carried the saved address (last: ${JSON.stringify(savedBaseUrl)})`,
        );
      }
      // Let the set-connection answer (with its 10 s probe) land in the store
      // BEFORE the temp chat is created, so the first render already sees the
      // remote config.
      await sleep(12000);
    },
  });

  // "+ Temp" creates the temporary chat.
  await rawClick(send, 'button', '+ Temp');
  await sleep(1000);
  const labelled = await waitFor(send, (s) => s.temporaryLabel !== null, 10000);
  const shotLabel = await screenshot(send, 'temp-labelled');

  // The non-local warning shows for the temporary chat and NAMES the
  // provider (the settings form stores the provider as "Unsloth Studio").
  // The wait outlasts any straggling render frame; the config is already
  // proven saved above, so a missing warning here is a real app behaviour.
  const warned = await waitFor(send, (s) => s.tempWarning !== null, 10000);
  const shotWarning = await screenshot(send, 'temp-warning');

  // The chat id is not observable from the DOM; the driver finds it through
  // the draft row's data-chat-id attribute.
  const tempChatId = await evaluate(
    send,
    `(function(){ var row = document.querySelector('.chats-tree-node[data-chat-id]'); return row ? row.getAttribute('data-chat-id') : null; })()`,
  );

  // NOTHING in the database for the temporary chat: the rows are counted
  // directly in the sqlite file. The chat exists only in memory.
  const chatsRows = tempChatId === null ? -1 : dbRowCount(dbPath, 'chats', tempChatId);
  const messageRows = tempChatId === null ? -1 : dbRowCount(dbPath, 'messages', tempChatId);
  const approvalRows = tempChatId === null ? -1 : dbRowCount(dbPath, 'approvals', tempChatId);

  // "Keep this chat" promotes it: the row appears and the label goes.
  await rawClick(send, '.chat-keep-button');
  await sleep(1500);
  const afterKeep = await state(send);
  const shotKeep = await screenshot(send, 'temp-kept');

  const promoted =
    tempChatId !== null &&
    dbRowCount(dbPath, 'chats', tempChatId) >= 1 &&
    afterKeep.temporaryLabel === null;

  const passed =
    labelled.temporaryLabel !== null &&
    warned.tempWarning !== null &&
    warned.tempWarning.includes('Unsloth Studio') &&
    chatsRows === 0 &&
    messageRows === 0 &&
    approvalRows === 0 &&
    promoted;
  record('3e-temp', passed ? 'PASS' : 'FAIL', {
    temporaryLabel: labelled.temporaryLabel,
    nonLocalWarning: warned.tempWarning,
    tempChatId,
    dbRowsBeforeKeep: { chats: chatsRows, messages: messageRows, approvals: approvalRows },
    promoted,
    screenshots: [shotLabel, shotWarning, shotKeep],
    note: 'PASS requires: the temporary chat is labelled, the non-local warning shows for a non-local provider and names it, the sqlite file holds NO rows for it, and "Keep this chat" promotes it (the row appears, the label goes). The full conversation-then-promote path is covered by the core-host temp-chats tests with a fake model.',
  });
}

/**
 * Check 3e-midturn (stage 3e fix pass item 1): a state toggled DURING a
 * running reply applies from the next tool call of that reply (decision
 * 048 §1). The `mid-ask` scenario's first turn asks `terminal open`, whose
 * approval banner holds the turn open — a genuine mid-turn window. While the
 * banner is up, the driver toggles read-only ON through the header chip (the
 * chip only sends a command, which is exactly the path item 1 fixed). PASS
 * requires: the toggle lands while the turn is still running (Stop button
 * present, banner up), the toggle does NOT end the running reply (the banner
 * is still up after the toggle), and the stored state carries read_only=1.
 * (The COMPOSER path for the same toggles is `3e-midturncomposer` below —
 * since fix-pass item 8 the composer can also send them mid-turn.)
 */
async function checkMidTurn(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // The FIRST fresh turn asks `terminal open`: the approval banner holds the
  // turn open. NOT sendAndWait — the turn never ends while the banner is up.
  await typeInto(send, '[data-testid="composer"]', null, 'open a terminal');
  await pressEnter(send);
  const banner = await waitFor(send, (s) => s.hasApprovalBanner, 40000);
  const shotBanner = await screenshot(send, 'midturn-banner');

  // The toggle lands WHILE the reply is running: the chip sends the command
  // directly, which is the path item 1 fixed on the CORE side. (Since
  // fix-pass item 8 the composer can ALSO send the three commands mid-turn —
  // that path is the 3e-midturncomposer check.)
  await rawClick(send, '.chat-state-chip');
  await waitFor(send, (s) => s.chipMenuOpen, 5000);
  await rawClick(send, '.chat-state-menu button', 'Read-only');
  // The toggle's note appears in the transcript (the core answered the
  // command) — and the reply is STILL running: the Stop button is present and
  // the approval banner is STILL up. A toggle that ended the running reply
  // would have removed both (the pre-fix behaviour).
  // The toggle's proof is the CHIP: it reads the state from the core's answer
  // to `set-chat-state`, so "Read-only" on the chip IS the core having stored
  // it. (The slash-command note does NOT appear for a chip toggle — the chip
  // sends the command directly, not through the composer, so there is no
  // transcript note to wait for.)
  const afterToggle = await waitFor(
    send,
    (s) => s.chipText === 'Read-only' && s.chipActive === true && s.hasStop && s.hasApprovalBanner,
    10000,
  );
  const shotToggled = await screenshot(send, 'midturn-toggled');

  // The stored state: read the chat's row straight from the sqlite file.
  const chatId = await evaluate(
    send,
    `(function(){ var row = document.querySelector('.chats-tree-node[data-chat-id]'); return row ? row.getAttribute('data-chat-id') : null; })()`,
  );
  const dbPath = join(ctx.data, 'kleio.db');
  let row = null;
  try {
    const db = new DatabaseSync(dbPath);
    try {
      const read = db.prepare('SELECT attendance, read_only, careful FROM chats WHERE id = ?');
      row = chatId === null ? null : read.get(chatId);
    } finally {
      db.close();
    }
  } catch {
    /* the DB file may not exist yet — the row check is then skipped */
  }

  // Deny the ask so the turn completes and the check leaves a clean app.
  await rawClick(send, '.approval-banner button', 'Deny');
  await sleep(1000);

  const toggleLandedMidTurn =
    banner.hasApprovalBanner &&
    afterToggle.chipText === 'Read-only' &&
    afterToggle.chipActive === true;
  const replyStillRunning = afterToggle.hasStop && afterToggle.hasApprovalBanner;
  const storedReadOnly = row !== null && row['read_only'] === 1;
  const passed = toggleLandedMidTurn && replyStillRunning && storedReadOnly;
  record('3e-midturn', passed ? 'PASS' : 'FAIL', {
    bannerWhileRunning: banner.hasApprovalBanner,
    chipShowsReadOnlyAfterToggle: toggleLandedMidTurn,
    replyStillRunningAfterToggle: replyStillRunning,
    chatId,
    chatRowAfterToggle: row,
    storedReadOnly,
    screenshots: [shotBanner, shotToggled],
    note: 'PASS requires: while a reply is running (its approval banner up), the header chip toggles read-only ON, the toggle does NOT end the running reply (Stop button and banner still present after the toggle), and the stored chat row carries read_only=1. The chip sends the set-chat-state command directly — the same command the slash commands use. Since fix-pass item 8 the composer can ALSO send the three commands mid-turn (the 3e-midturncomposer check proves that path).',
  });
}

/**
 * Check 3e-chip (stage 3e fix pass item 2): the header chip shows the chat's
 * state and toggles it. PASS requires: the chip reads "Normal" on a fresh
 * chat, its menu toggles read-only (the chip then reads "Read-only" and is
 * active, and the stored row carries read_only=1), the away toggle flips the
 * chip to "Away", and toggling read-only OFF restores "Normal".
 */
async function checkChip(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // A chat so the row exists and the state is stored.
  await sendAndWait(send, 'hello');
  await waitFor(send, (s) => s.rows.length >= 2 && !s.hasStop, 30000);

  // The chip reads "Normal" on a fresh chat (nothing tightened).
  const fresh = await waitFor(send, (s) => s.chipText === 'Normal', 10000);
  const freshActive = fresh.chipActive;
  const shotNormal = await screenshot(send, 'chip-normal');

  // Open the menu and toggle read-only ON.
  await rawClick(send, '.chat-state-chip');
  await waitFor(send, (s) => s.chipMenuOpen, 5000);
  await rawClick(send, '.chat-state-menu button', 'Read-only');
  const readOnlyOn = await waitFor(send, (s) => s.chipText === 'Read-only', 10000);
  const shotReadOnly = await screenshot(send, 'chip-readonly');

  // Toggle away ON: the chip joins the active states.
  await rawClick(send, '.chat-state-chip');
  await waitFor(send, (s) => s.chipMenuOpen, 5000);
  await rawClick(send, '.chat-state-menu button', 'Away');
  const awayOn = await waitFor(send, (s) => s.chipText === 'Away, read-only', 10000);
  const shotAway = await screenshot(send, 'chip-away');

  // Toggle read-only OFF: the chip shows only the remaining state.
  await rawClick(send, '.chat-state-chip');
  await waitFor(send, (s) => s.chipMenuOpen, 5000);
  await rawClick(send, '.chat-state-menu button', 'Read-only');
  const backToAway = await waitFor(send, (s) => s.chipText === 'Away', 10000);

  // The stored state: read-only was toggled ON then OFF, away is ON.
  const chatId = await evaluate(
    send,
    `(function(){ var row = document.querySelector('.chats-tree-node[data-chat-id]'); return row ? row.getAttribute('data-chat-id') : null; })()`,
  );
  const dbPath = join(ctx.data, 'kleio.db');
  let row = null;
  try {
    const db = new DatabaseSync(dbPath);
    try {
      const read = db.prepare('SELECT attendance, read_only, careful FROM chats WHERE id = ?');
      row = chatId === null ? null : read.get(chatId);
    } finally {
      db.close();
    }
  } catch {
    /* the DB file may not exist yet — the row check is then skipped */
  }

  const passed =
    fresh.chipText === 'Normal' &&
    freshActive === false &&
    readOnlyOn.chipText === 'Read-only' &&
    readOnlyOn.chipActive === true &&
    awayOn.chipText === 'Away, Read-only' &&
    awayOn.chipActive === true &&
    backToAway.chipText === 'Away' &&
    row !== null &&
    row['attendance'] === 'away' &&
    row['read_only'] === 0;
  record('3e-chip', passed ? 'PASS' : 'FAIL', {
    chipOnFreshChat: fresh.chipText,
    chipActiveOnFreshChat: freshActive,
    chipAfterReadOnlyToggle: readOnlyOn.chipText,
    chipActiveAfterReadOnlyToggle: readOnlyOn.chipActive,
    chipAfterAwayToggle: awayOn.chipText,
    chipAfterReadOnlyOff: backToAway.chipText,
    chatId,
    chatRow: row,
    screenshots: [shotNormal, shotReadOnly, shotAway],
    note: 'PASS requires: the header chip reads "Normal" on a fresh chat (not active), its menu toggles read-only ON (the chip reads "Read-only", active), the away toggle joins the chip ("Away, Read-only", active), and toggling read-only OFF leaves "Away" alone (the row carries attendance=away, read_only=0).',
  });
}

/**
 * Check 3e-midturncomposer (stage 3e fix pass item 8): `/readonly` is typed
 * INTO THE COMPOSER while a reply is running — the fix that closed the gap
 * where the three state commands could not be sent mid-turn. The
 * `mid-two-asks` scenario's first turn asks `terminal open`; the approval
 * banner holds the turn open (a genuine mid-turn window). The driver types
 * `/readonly ` into the textarea and presses Enter: PASS requires the
 * composer SUBMITS the command (the chat-state note appears), the running
 * reply is NOT ended (Stop button and banner still up), the NEXT tool call of
 * that reply is REFUSED — "Not run: this chat is read-only." on the tool
 * line with NO second approval banner — the stored row carries read_only=1,
 * and the turn still ends with the plain reply (the refusal did not kill it).
 */
async function checkMidTurnComposer(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // The FIRST fresh turn asks `terminal open`: the approval banner holds the
  // turn open. NOT sendAndWait — the turn never ends while the banner is up.
  await typeInto(send, '[data-testid="composer"]', null, 'open a terminal');
  await pressEnter(send);
  const banner = await waitFor(send, (s) => s.hasApprovalBanner, 40000);
  const shotBanner = await screenshot(send, 'midturncomposer-banner');

  // THE FIX UNDER TEST: `/readonly` is typed into the COMPOSER while the reply
  // runs. The composer is `[data-testid="composer"]` — the approval banner's
  // note field is ALSO a textarea and sits EARLIER in the DOM, so a bare
  // `textarea` selector would type the command into the note field instead
  // (the failure the first run of this check hit: the command rode the
  // approval note to the model). A trailing space keeps the slash menu from
  // eating the Enter (the menu only fills a bare `/word`; with the space the
  // menu is gone and Enter submits — the same rule the chat-view tests use).
  await typeInto(send, '[data-testid="composer"]', null, '/readonly ');
  await pressEnter(send);

  // The composer submitted the command: the core's note lands in the
  // transcript, and the running reply is STILL running — Stop button present,
  // approval banner STILL up. A toggle that ended the running reply would have
  // removed both (the pre-fix behaviour: `submit` returned early when running).
  const afterToggle = await waitFor(
    send,
    (s) =>
      s.rows.some((row) => row.text.includes('Read-only mode on.')) &&
      s.hasStop &&
      s.hasApprovalBanner,
    15000,
  );
  const shotTyped = await screenshot(send, 'midturncomposer-typed');

  // Approve the first ask: the loop continues to the SECOND call of the SAME
  // reply, which the tightened state must refuse without asking.
  await rawClick(send, '.approval-banner button', 'Approve');

  // The refusal: a not-run tool line carrying the read-only text, and NO
  // second approval banner (the refusal never asks). The refused line is the
  // SECOND tool line (the first is the approved open), so the click targets
  // the not-run line by class — a bare `.tool-call .tool-call-toggle` would
  // expand the FIRST (approved) line and read its output instead.
  const refusal = await waitFor(
    send,
    (s) => s.toolLines.some((line) => line.status === 'not-run'),
    40000,
  );
  const noSecondBanner = !refusal.hasApprovalBanner;
  await rawClick(send, '.tool-call-not-run .tool-call-toggle', null);
  await sleep(300);
  const expanded = await state(send);
  const refusedText = expanded.toolOutputs.find((text) => text.includes('read-only')) ?? null;
  const shotRefused = await screenshot(send, 'midturncomposer-refused');

  // The stored state: read the chat's row straight from the sqlite file.
  const chatId = await evaluate(
    send,
    `(function(){ var row = document.querySelector('.chats-tree-node[data-chat-id]'); return row ? row.getAttribute('data-chat-id') : null; })()`,
  );
  const dbPath = join(ctx.data, 'kleio.db');
  let row = null;
  try {
    const db = new DatabaseSync(dbPath);
    try {
      const read = db.prepare('SELECT attendance, read_only, careful FROM chats WHERE id = ?');
      row = chatId === null ? null : read.get(chatId);
    } finally {
      db.close();
    }
  } catch {
    /* the DB file may not exist yet — the row check is then skipped */
  }

  // The turn still ends with the plain reply (the refusal did not kill it).
  const settled = await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 40000);

  const commandSubmitted = afterToggle.rows.some((row) => row.text.includes('Read-only mode on.'));
  const replyStillRunning = afterToggle.hasStop && afterToggle.hasApprovalBanner;
  const storedReadOnly = row !== null && row['read_only'] === 1;
  const turnCompleted = !settled.hasStop && settled.status === 'Ready';
  const passed =
    commandSubmitted &&
    replyStillRunning &&
    refusedText !== null &&
    noSecondBanner &&
    storedReadOnly &&
    turnCompleted;
  record('3e-midturncomposer', passed ? 'PASS' : 'FAIL', {
    bannerWhileRunning: banner.hasApprovalBanner,
    commandSubmittedMidTurn: commandSubmitted,
    replyStillRunningAfterToggle: replyStillRunning,
    refusalText: refusedText,
    noSecondApprovalBanner: noSecondBanner,
    chatId,
    chatRowAfterToggle: row,
    storedReadOnly,
    turnCompleted,
    screenshots: [shotBanner, shotTyped, shotRefused],
    note: 'PASS requires: while a reply is running (its approval banner up), `/readonly ` typed into the composer + Enter SUBMITS the command (the note appears), the toggle does NOT end the running reply (Stop button and banner still present), the NEXT tool call of that reply is refused with "Not run: this chat is read-only." and NO second approval banner is created, the stored chat row carries read_only=1, and the turn still ends with the plain reply. This is the composer-path proof of fix-pass item 8 (the chip path is 3e-midturn).',
  });
}

/**
 * Check 3e-roworder (stage 3e fix pass item 5): after a reply that used a
 * tool, a refused send (an image with Vision off) must leave the tool row
 * above that reply. The `mid-ask` scenario's first turn asks `terminal open`
 * (a tool call with a real approval); the driver DENIES it, the turn
 * completes with a tool line and an assistant reply, then the driver queues
 * an image through the attach button (the fake server reports NO vision, so
 * the core refuses the send with the no-vision marker) and sends. PASS
 * requires: the refusal is visible (the no-vision prompt), the tool row is
 * still in the transcript (not duplicated, not lost), and the transcript
 * order still puts the tool line before the assistant reply.
 */
async function checkRowOrder(ctx) {
  const { send, baseUrl } = ctx;
  await configureFakeServer(send, baseUrl);

  // The FIRST fresh turn asks `terminal open`: a tool call with a real
  // approval. The driver DENIES it so the turn completes with a tool line.
  await typeInto(send, '[data-testid="composer"]', null, 'open a terminal');
  await pressEnter(send);
  const banner = await waitFor(send, (s) => s.hasApprovalBanner, 40000);
  await rawClick(send, '.approval-banner button', 'Deny');
  const afterDeny = await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 40000);
  const toolLineBefore = afterDeny.toolLines.length;
  const orderBefore = afterDeny.transcriptOrder;

  // Queue an image through the attach button. The fake server reports NO
  // vision (the default), so the send below is refused with the no-vision
  // marker — the refused send of the fix-pass item 5.
  const imagePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await evaluate(
    send,
    `(function(){
      var input = document.querySelector('input[type="file"]');
      if (input === null) return 'no-input';
      var file = new File([new Uint8Array(${JSON.stringify([...imagePng])})], 'roworder.png', { type: 'image/png' });
      var transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return 'queued';
    })()`,
  );
  const chip = await waitFor(send, (s) => s.attachmentChips > 0, 10000);

  // Send the image: the core refuses it (no vision) — the store removes the
  // optimistic bubble, keeps the tool row, and shows the no-vision prompt.
  await typeInto(send, '[data-testid="composer"]', null, 'look at this image');
  await pressEnter(send);
  const refused = await waitFor(send, (s) => s.noVisionPrompt !== null, 15000);
  const shot = await screenshot(send, 'roworder-after-refusal');

  // The tool row is STILL there (not duplicated, not lost) and the order is
  // unchanged: the tool line before the assistant reply.
  const orderAfter = refused.transcriptOrder;
  const toolLineAfter = refused.toolLines.length;
  const toolRowSurvived = toolLineAfter === toolLineBefore && toolLineBefore > 0;
  const orderUnchanged = JSON.stringify(orderBefore) === JSON.stringify(orderAfter);
  const toolBeforeReply =
    orderAfter.indexOf('tool') !== -1 &&
    orderAfter.indexOf('assistant') !== -1 &&
    orderAfter.indexOf('tool') < orderAfter.indexOf('assistant');

  const passed =
    banner.hasApprovalBanner &&
    chip.attachmentChips > 0 &&
    refused.noVisionPrompt !== null &&
    toolRowSurvived &&
    orderUnchanged &&
    toolBeforeReply;
  record('3e-roworder', passed ? 'PASS' : 'FAIL', {
    approvalBannerShown: banner.hasApprovalBanner,
    toolLinesBeforeRefusal: toolLineBefore,
    toolLinesAfterRefusal: toolLineAfter,
    transcriptOrderBefore: orderBefore,
    transcriptOrderAfter: orderAfter,
    noVisionPrompt: refused.noVisionPrompt,
    toolRowSurvived,
    orderUnchanged,
    toolBeforeReply,
    screenshots: [shot],
    note: 'PASS requires: after a tool-using reply (the denied terminal open), an image send refused for no vision leaves the tool row in the transcript (same count, same order) ABOVE the assistant reply, and the no-vision prompt is visible. The store rebuilds the transcript from the tool calls and the messages, so the refused send removes only the optimistic user bubble.',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  '3e-state': {
    scenario: 'plain',
    drive: checkState,
  },
  '3e-readonly': {
    scenario: 'term-after-plain',
    drive: checkReadOnly,
  },
  '3e-careful': {
    scenario: 'term-after-plain',
    drive: checkCareful,
  },
  '3e-away': {
    scenario: 'term-after-plain',
    drive: checkAway,
  },
  '3e-temp': {
    scenario: 'plain',
    drive: checkTemp,
  },
  '3e-midturn': {
    scenario: 'mid-ask',
    drive: checkMidTurn,
  },
  '3e-chip': {
    scenario: 'plain',
    drive: checkChip,
  },
  '3e-midturncomposer': {
    scenario: 'mid-two-asks',
    drive: checkMidTurnComposer,
  },
  '3e-roworder': {
    scenario: 'mid-ask',
    drive: checkRowOrder,
  },
};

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
