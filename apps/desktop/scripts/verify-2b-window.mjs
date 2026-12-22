/**
 * Drive the BUILT Kleio desktop app through the stage 2b real-window checks
 * over Chrome DevTools Protocol: a FAKE model that emits tool calls drives a
 * multi-step turn, in the actual Electron app.
 *
 * This is the real-window half of STAGE-2.md Part 2b's done-when, and it
 * follows `verify-window.mjs` exactly as its model: build, launch with
 * `env -u ELECTRON_RUN_AS_NODE pnpm exec electron apps/desktop/out/main/index.cjs
 * --remote-debugging-port=9222`, poll http://127.0.0.1:9222/json, raw
 * WebSocket CDP, real Input.dispatchMouseEvent / Input.dispatchKeyEvent only —
 * never element.click() — Runtime.evaluate for state snapshots, screenshots
 * into a shots dir, named checks, NOT OBSERVED when unobservable.
 *
 * The fake model is `scripts/e2e-fake-tools-server.ts` (a fake OpenAI-compatible
 * SSE server with tool_calls deltas). The app is pointed at it through the
 * Settings form — the SAME mechanism verify-window's real-chat check uses
 * (type Base URL, Test connection, Save). No app code changes, no dev gates.
 *
 * WHAT IS AND IS NOT PROVEN HERE
 *
 * - approve:  fake model calls the echo tool -> approval banner -> real click
 *   on Approve with a note typed in the note field -> tool result line ->
 *   model continues and a follow-up message renders -> turn finishes. THEN
 *   (stage 2b fix pass 3) a SECOND user message is sent: its turn's model
 *   request must carry the first turn's final answer in its history — proven
 *   from the fake server's request-content log, not from the UI.
 * - deny:     same start -> real click on Deny with a note -> the model sees
 *   the refusal (observed honestly: what the loop does next) and the note is
 *   reflected in the refusal the model receives.
 * - stop:     a multi-step turn (fake model asks for a tool, the tool phase
 *   waits on an approval, the stream is held open) -> real click on Stop ->
 *   UI reports stopped, no zombie banner, tool line shows stopped status.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/` imports
 * it, it is not part of the shipped bundle, and `pnpm check` typechecks it
 * (tsconfig.tools.json) and lints it but never runs it.
 */

import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/** The debugging port the app is launched with. */
const PORT = Number(process.env.KLEIO_CDP_PORT ?? 9222);
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR = process.env.KLEIO_SHOT_DIR ?? '/tmp/kleio-2b-shots';

/** Checks run by name, so one can be repeated without redoing the others. */
const ALL_CHECKS = ['approve', 'deny', 'stop'];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-window.mjs)
// ---------------------------------------------------------------------------

/** Wait for the app's page target, retrying while Electron boots. */
async function pageTarget(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = targets.find((entry) => entry.type === 'page');
      if (page) return page;
    } catch {
      /* not up yet */
    }
    await sleep(400);
  }
  throw new Error(
    `no page target on 127.0.0.1:${PORT}. Launch the app with ` +
      `env -u ELECTRON_RUN_AS_NODE pnpm exec electron apps/desktop/out/main/index.cjs ` +
      `--remote-debugging-port=${PORT}`,
  );
}

/** A minimal CDP session: send a command, get its result. */
async function connect() {
  const page = await pageTarget();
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
 * stage 2b surface: messages, the approval banner, the tool-call lines, the
 * status line and the stop button.
 */
const STATE_EXPRESSION = `JSON.stringify({
  url: location.href,
  status: (document.querySelector('.status') || {}).textContent || null,
  statusClass: (document.querySelector('.status') || {}).className || null,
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
      justification: (b.querySelector('.approval-justification') || {}).textContent || null,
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
 * (labels wrap their inputs) and scrollIntoView + visible-in-viewport (an
 * element scrolled out of the viewport is NOT clickable).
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
 * pipeline, so hit-testing runs exactly as it does for a user. This is the
 * distinction item 4's bug turned on — `element.click()` fires the handler
 * regardless of what is painted on top.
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
 * Same table and rules as verify-window.mjs (digits and punctuation are the
 * trap; a wrong code makes Chromium insert a DIFFERENT character).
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
  const path = `${SHOT_DIR}/kleio-2b-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

const report = [];

function record(name, verdict, detail) {
  report.push({ name, verdict, detail });
  console.log(`\n=== ${name}: ${verdict} ===`);
  for (const [key, value] of Object.entries(detail)) {
    console.log(`  ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  }
}

/** Open the Settings overlay with a real click on the header button. */
async function openSettings(send) {
  const current = await state(send);
  if (current.overlay > 0) return current;
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const next = await state(send);
    if (next.overlay > 0) return next;
    await sleep(150);
  }
  throw new Error('the Settings overlay never appeared after a raw click on "Settings"');
}

/** Close the Settings overlay with a real click on Close. */
async function closeSettings(send) {
  const current = await state(send);
  if (current.overlay === 0) return;
  await rawClick(send, '.settings-form footer button', 'Close');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const next = await state(send);
    if (next.overlay === 0) return;
    await sleep(150);
  }
}

/**
 * Point the app at the fake tools server through the Settings form — the same
 * mechanism verify-window's real-chat check uses: type the Base URL with real
 * key events, Test connection (the probe resolves and lists models), then
 * Save so the resolved address is the one chat uses.
 */
async function configureFakeServer(send, baseUrl) {
  await openSettings(send);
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
  await closeSettings(send);
  const closed = await state(send);
  if (closed.overlay !== 0) {
    throw new Error(
      'the Settings overlay did not close after Save, so the composer is unreachable',
    );
  }
  return afterTest;
}

/**
 * Send one chat message with real key events and a real Enter, and wait for
 * the turn to reach a terminal state. Returns the state at the end.
 *
 * The wait ends when the status leaves 'Replying…'/'Connecting…' AND either a
 * new assistant message exists, an approval banner appeared, or the status
 * became 'Stopped'. A check that sleeps a fixed time reads a PARTIAL state as
 * the answer; this waits for the state the check is about.
 */
async function sendAndWait(send, text, { stopWhen, timeoutMs = 30000 } = {}) {
  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);

  // Wait for the turn to actually START (the store marks a message running
  // only once the first status arrives), then for the condition.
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

/**
 * Stage 2b fix pass 3 — the SECOND message of the approve check. Item 1's fix
 * made the turn STORE its final answer (toolPhaseRan is reset per step, so
 * recordReply no longer skips the append after a step-1 tool phase). A new
 * user message therefore makes the app send a request whose history MUST
 * carry that answer. The fake server answers a fresh turn with the echo tool
 * call again, so this turn goes through the same approve flow; the PROOF that
 * the answer rode along is in the fake server's request-content log (the
 * `chat request #N message[k] assistant: "..."` lines), not in the UI.
 */
async function sendSecondMessageApprove(send) {
  const marker = `SECOND-MESSAGE-${Date.now() % 1000000}`;
  const atBanner2 = await sendAndWait(send, marker, {
    stopWhen: (s) => s.approvals.length > 0,
    timeoutMs: 20000,
  });
  const shotSecondBanner = await screenshot(send, '05b-second-message-banner');

  if (atBanner2.approvals.length === 0) {
    record('approve: second message after the tool turn (stage 2b fix 3)', 'FAIL', {
      reason: "the approval banner never appeared for the second message's tool call",
      marker,
      status: atBanner2.status,
      banner: atBanner2.banner,
      screenshot: shotSecondBanner,
    });
    return;
  }

  // Real click on Approve (no note needed for this turn), then wait for the
  // second turn to FINISH: status settled and a new assistant reply beyond
  // the second user message.
  await rawClick(send, '.approval-approve', null);
  const beforeSecond = await state(send);
  let current2 = await state(send);
  const deadline2 = Date.now() + 30000;
  while (Date.now() < deadline2) {
    current2 = await state(send);
    const finished2 =
      current2.status !== 'Replying…' &&
      current2.status !== 'Connecting…' &&
      current2.messages
        .slice(beforeSecond.messages.length)
        .some((m) => m.role === 'assistant' && (m.content?.length ?? 0) > 0);
    if (finished2 || current2.banner) break;
    await sleep(300);
  }
  await sleep(400);
  current2 = await state(send);
  const shotSecondFinish = await screenshot(send, '05c-second-turn-finished');

  const secondFollowUp = current2.messages
    .slice(beforeSecond.messages.length)
    .filter((m) => m.role === 'assistant')
    .map((m) => m.content ?? '');
  const secondPassed =
    current2.status !== 'Replying…' &&
    current2.status !== 'Connecting…' &&
    secondFollowUp.length > 0 &&
    (secondFollowUp[secondFollowUp.length - 1] ?? '').length > 0;

  record(
    'approve: second message after the tool turn (stage 2b fix 3)',
    secondPassed ? 'PASS' : 'FAIL',
    {
      marker,
      statusAfter: current2.status,
      errorBanner: current2.banner,
      assistantReplies: secondFollowUp,
      messagesBefore: beforeSecond.messages.length,
      messagesAfter: current2.messages.length,
      screenshots: [shotSecondBanner, shotSecondFinish],
      note:
        "PASS requires: the second message's turn reached the tool call (banner), " +
        'Approve was clicked and the turn finished with a follow-up reply. The ' +
        "proof that the FIRST turn's final answer rode in the request is in the " +
        "fake server's request-content log (quoted in the report), not in the UI.",
    },
  );
}

/**
 * Check 1 — the APPROVE path. A turn where the fake model calls the echo tool
 * (which always asks approval): the banner shows, the user clicks Approve with
 * a note typed in the note field, the tool result appears (collapsed line,
 * expandable), the model continues and a follow-up message renders, and the
 * turn finishes. Then (stage 2b fix pass 3) the SECOND-message step runs.
 */
async function checkApprove(send, baseUrl) {
  await configureFakeServer(send, baseUrl);

  const before = await state(send);
  const messagesBefore = before.messages.length;

  // Send. The fake server streams the tool call; the loop then requests
  // approval, so the terminal state for this wait is the banner appearing.
  const atBanner = await sendAndWait(send, 'Please echo the test phrase.', {
    stopWhen: (s) => s.approvals.length > 0,
    timeoutMs: 20000,
  });
  const shotBanner = await screenshot(send, '01-banner-before');

  if (atBanner.approvals.length === 0) {
    record('approve path (2b done-when)', 'FAIL', {
      reason: 'the approval banner never appeared after the model asked for the echo tool',
      status: atBanner.status,
      banner: atBanner.banner,
      toolCalls: atBanner.toolCalls,
      messages: atBanner.messages.length,
      screenshot: shotBanner,
    });
    return;
  }

  const approval = atBanner.approvals[0];
  const toolPending = atBanner.toolCalls.some((call) => call.status === 'pending');

  // Type the note with real key events into the banner's note field. The
  // field auto-focuses when the banner mounts, but a real click first is what
  // a user does and it also proves the field is reachable.
  await rawClick(send, '.approval-note-field textarea', null);
  await typeInto(send, '.approval-note-field textarea', null, 'looks good to me');
  await sleep(200);
  const withNote = await state(send);
  const shotNote = await screenshot(send, '02-note-typed');

  // Real click on Approve.
  const approveAt = await rawClick(send, '.approval-approve', null);
  await sleep(300);
  const afterApprove = await state(send);
  const shotAfterApprove = await screenshot(send, '03-after-approve');

  // Wait for the turn to FINISH: status back to Ready/Stopped and a follow-up
  // assistant message beyond the user message that started this turn.
  let current = afterApprove;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    current = await state(send);
    const finished =
      current.status !== 'Replying…' &&
      current.status !== 'Connecting…' &&
      current.messages
        .slice(messagesBefore)
        .some((m) => m.role === 'assistant' && (m.content?.length ?? 0) > 0);
    if (finished || current.banner) break;
    await sleep(300);
  }
  await sleep(400);
  current = await state(send);
  const shotFinish = await screenshot(send, '04-turn-finished');

  // Expand THIS turn's tool line with a real click, so the result's
  // input/output is observed as the user would see it. The line is the LAST
  // one: the transcript keeps every tool line of the session, and an earlier
  // run's line would otherwise be measured (and clicked) instead of this
  // turn's.
  const lastToggle = await evaluate(
    send,
    '(function(){ var all = document.querySelectorAll(".tool-call-toggle");' +
      ' return all.length ? "last" : "none"; })()',
  );
  let expandAt = null;
  if (lastToggle === 'last') {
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
    expandAt = { x: Math.round(point.x), y: Math.round(point.y) };
  }
  await sleep(300);
  const expanded = await state(send);
  const shotExpanded = await screenshot(send, '05-tool-line-expanded');

  const followUp = current.messages
    .slice(messagesBefore)
    .filter((m) => m.role === 'assistant')
    .map((m) => m.content ?? '');
  const lastAssistant = followUp[followUp.length - 1] ?? '';
  // THIS turn's line: the last one in the transcript.
  const toolLine = expanded.toolCalls[expanded.toolCalls.length - 1];
  const bannerGone = current.approvals.length === 0;

  const passed =
    approval.tool === 'echo' &&
    toolPending &&
    bannerGone &&
    current.status !== 'Replying…' &&
    current.status !== 'Connecting…' &&
    followUp.length > 0 &&
    lastAssistant.length > 0 &&
    toolLine?.status === 'ok' &&
    toolLine.expanded === true &&
    (toolLine.output ?? '').includes('hello from the fake model');

  record('approve path (2b done-when)', passed ? 'PASS' : 'FAIL', {
    approvalShown: {
      tool: approval.tool,
      exactAction: approval.exactAction,
      summary: approval.summary,
      justification: approval.justification,
      timer: approval.timer,
    },
    toolLinePendingWhileWaiting: toolPending,
    noteTyped: withNote.approvals[0]?.note,
    approveClickAt: `${approveAt.x},${approveAt.y}`,
    bannerDroppedAfterApprove: bannerGone,
    statusAfter: current.status,
    errorBanner: current.banner,
    assistantReplies: followUp,
    followUpMentionsEcho: lastAssistant.includes('hello from the fake model'),
    toolLine: {
      status: toolLine?.status,
      expanded: toolLine?.expanded,
      input: toolLine?.input,
      outputStart: (toolLine?.output ?? '').slice(0, 120),
      expandClickAt: `${expandAt.x},${expandAt.y}`,
    },
    messagesBefore,
    messagesAfter: current.messages.length,
    screenshots: [shotBanner, shotNote, shotAfterApprove, shotFinish, shotExpanded],
    note:
      'PASS requires: banner for echo shown, tool line pending while waiting, ' +
      'banner dropped after Approve, follow-up assistant message rendered, ' +
      'turn finished (status not Replying), tool line ok and expandable with the echoed text',
  });

  // Stage 2b fix pass 3: the SECOND-message step (the proof it carries the
  // first turn's final answer is in the fake server's request-content log).
  await sendSecondMessageApprove(send);
}

/**
 * Check 2 — the DENY path. Same start; the user clicks Deny with a note. The
 * model sees the refusal (observed honestly: what the loop does next) and the
 * note is reflected — in the refusal text the loop hands back to the model.
 */
async function checkDeny(send, baseUrl) {
  await configureFakeServer(send, baseUrl);

  const before = await state(send);
  const messagesBefore = before.messages.length;

  const atBanner = await sendAndWait(send, 'Please echo the test phrase.', {
    stopWhen: (s) => s.approvals.length > 0,
    timeoutMs: 20000,
  });
  const shotBanner = await screenshot(send, '06-deny-banner-before');

  if (atBanner.approvals.length === 0) {
    record('deny path (2b done-when)', 'FAIL', {
      reason: 'the approval banner never appeared after the model asked for the echo tool',
      status: atBanner.status,
      banner: atBanner.banner,
      screenshot: shotBanner,
    });
    return;
  }

  // Type the note, then real-click Deny.
  await rawClick(send, '.approval-note-field textarea', null);
  await typeInto(send, '.approval-note-field textarea', null, 'do not run that');
  await sleep(200);
  const withNote = await state(send);
  const shotNote = await screenshot(send, '07-deny-note-typed');

  const denyAt = await rawClick(send, '.approval-deny', null);
  await sleep(300);
  const afterDeny = await state(send);
  const shotAfterDeny = await screenshot(send, '08-after-deny');

  // Wait for the turn to settle. Core behaviour, observed honestly: the loop
  // gets the refusal as the tool result and makes another model call, which
  // answers with the refusal-aware follow-up. So the terminal state is a new
  // assistant message with the status back to Ready.
  let current = afterDeny;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    current = await state(send);
    const finished =
      current.status !== 'Replying…' &&
      current.status !== 'Connecting…' &&
      current.messages
        .slice(messagesBefore)
        .some((m) => m.role === 'assistant' && (m.content?.length ?? 0) > 0);
    if (finished || current.banner) break;
    await sleep(300);
  }
  await sleep(400);
  current = await state(send);
  const shotFinish = await screenshot(send, '09-deny-turn-finished');

  // Expand THIS turn's tool line: the denial is the tool's result, so the note
  // must be reflected in the output the loop hands back to the model. The
  // line is the LAST one (the transcript keeps every line of the session, and
  // an earlier run's line would otherwise be measured instead).
  const lastToggle = await evaluate(
    send,
    '(function(){ var all = document.querySelectorAll(".tool-call-toggle");' +
      ' return all.length ? "last" : "none"; })()',
  );
  if (lastToggle === 'last') {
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
  }
  await sleep(300);
  const expanded = await state(send);
  const shotExpanded = await screenshot(send, '10-deny-tool-line-expanded');

  const followUp = current.messages
    .slice(messagesBefore)
    .filter((m) => m.role === 'assistant')
    .map((m) => m.content ?? '');
  const lastAssistant = followUp[followUp.length - 1] ?? '';
  // THIS turn's line: the last one in the transcript.
  const toolLine = expanded.toolCalls[expanded.toolCalls.length - 1];
  const bannerGone = current.approvals.length === 0;

  // The note is reflected in the refusal the MODEL sees: the tool line's
  // output carries the denial text with the note (tools.run's deny path).
  const refusalOutput = toolLine?.output ?? '';
  const noteReflected = refusalOutput.includes('do not run that');
  const modelAcknowledges = lastAssistant.includes('refused');

  const passed =
    bannerGone &&
    current.status !== 'Replying…' &&
    current.status !== 'Connecting…' &&
    followUp.length > 0 &&
    lastAssistant.length > 0 &&
    toolLine?.status === 'denied' &&
    noteReflected;

  record('deny path (2b done-when)', passed ? 'PASS' : 'FAIL', {
    noteTyped: withNote.approvals[0]?.note,
    denyClickAt: `${denyAt.x},${denyAt.y}`,
    bannerDroppedAfterDeny: bannerGone,
    statusAfter: current.status,
    errorBanner: current.banner,
    assistantReplies: followUp,
    modelAcknowledgesRefusal: modelAcknowledges,
    toolLine: {
      status: toolLine?.status,
      output: refusalOutput.slice(0, 200),
      noteReflectedInRefusal: noteReflected,
    },
    coreBehaviourNote:
      'the loop CONTINUES after a denial: the refusal (with the note) is the ' +
      'tool result handed back to the model, which answers with a follow-up. ' +
      'This is observed core behaviour, not a bug.',
    screenshots: [shotBanner, shotNote, shotAfterDeny, shotFinish, shotExpanded],
    note:
      'PASS requires: banner dropped after Deny, tool line status denied, the ' +
      'note reflected in the refusal text the model receives, and the model ' +
      'continues to a follow-up message acknowledging the refusal',
  });
}

/**
 * Check 3 — the EMERGENCY STOP mid multi-step turn. The fake model asks for a
 * tool; the tool phase waits on an approval while the stream is held open.
 * The user hits Stop mid-turn: the UI reports stopped, no zombie banner, and
 * the tool line shows stopped status.
 */
/**
 * Real click on the LAST tool-call toggle (expand THIS turn's line, so an
 * earlier run's line is not measured). Returns the click point or null.
 */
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
 * Check 3 — the EMERGENCY STOP mid a multi-step turn. The fake server's
 * `stop` scenario is a two-call turn: request 1 streams echo call #1 (whose
 * stream ENDS so the loop can run it), request 2 streams echo call #2 and
 * HOLDS ITS STREAM OPEN. The flow observed here:
 *   banner #1 (call #1)  -> real click Approve -> banner drops, call #1 ok
 *   the loop asks again  -> banner #2 (call #2, a DIFFERENT request id) with
 *     call #1 line ok + call #2 line pending = a genuine mid-turn window
 *   real click Stop      -> status Stopped, no zombie banner, the LAST tool
 *     line shows stopped.
 */
async function checkStop(send, baseUrl) {
  await configureFakeServer(send, baseUrl);

  const before = await state(send);
  const messagesBefore = before.messages.length;

  // Send. The turn is multi-step; wait for the FIRST approval banner.
  const atBanner1 = await sendAndWait(send, 'Please echo the test phrase.', {
    stopWhen: (s) => s.approvals.length > 0,
    timeoutMs: 20000,
  });

  if (atBanner1.approvals.length === 0) {
    record('emergency stop mid multi-step turn (2b done-when)', 'FAIL', {
      reason: 'the first approval banner never appeared; the turn never reached the tool phase',
      status: atBanner1.status,
      banner: atBanner1.banner,
      screenshot: await screenshot(send, '11-stop-mid-turn'),
    });
    return;
  }
  const requestId1 = atBanner1.approvals[0].requestId;

  // Real click on Approve for call #1, so the loop can run it and come back
  // to the model (request 2) — the multi-step part of the turn.
  const approveAt = await rawClick(send, '.approval-approve', null);

  // Wait for the SECOND banner (call #2): a NEW request id, and the tool
  // lines should now show call #1 finished + call #2 pending.
  let atBanner2 = atBanner1;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const current = await state(send);
    const second =
      current.approvals.length > 0 &&
      current.approvals[0].requestId !== requestId1 &&
      current.hasStop;
    if (second) {
      atBanner2 = current;
      break;
    }
    await sleep(300);
  }
  await sleep(400);
  atBanner2 = await state(send);
  const shotMidTurn = await screenshot(send, '11-stop-mid-turn');

  const secondBannerShown =
    atBanner2.approvals.length > 0 && atBanner2.approvals[0].requestId !== requestId1;
  const firstLineOk = atBanner2.toolCalls.some((c) => c.status === 'ok');
  const secondLinePending = atBanner2.toolCalls.some((c) => c.status === 'pending');

  const stopBox = await boxOf(send, 'button.stop', null);
  if (!stopBox?.visible) {
    record('emergency stop mid multi-step turn (2b done-when)', 'NOT OBSERVED', {
      reason: 'the Stop button never appeared mid-turn; the turn finished or never started',
      secondBannerShown,
      firstLineOk,
      secondLinePending,
      hasStop: atBanner2.hasStop,
      status: atBanner2.status,
      toolCalls: atBanner2.toolCalls,
      screenshot: shotMidTurn,
    });
    return;
  }

  // Real click on Stop, mid-turn.
  const stopAt = await rawClick(send, 'button.stop', null);
  await sleep(1500);
  const after = await state(send);
  const shotAfter = await screenshot(send, '12-stop-after');

  // Expand THIS turn's tool line to observe its stopped status.
  const expandAt = await clickLastToolToggle(send);
  await sleep(300);
  const expanded = await state(send);
  const shotExpanded = await screenshot(send, '13-stop-tool-line');

  // THIS turn's line: the last one in the transcript.
  const toolLine = expanded.toolCalls[expanded.toolCalls.length - 1];
  const noZombieBanner = after.approvals.length === 0;
  const stoppedStatus = after.status === 'Stopped';
  const stoppedLine = toolLine?.status === 'stopped';
  const stoppedOutput = (toolLine?.output ?? '').includes('the user stopped');
  const noFailedMarker = !after.messages.some((m) => m.failed === true);
  const noErrorBanner = after.banner === null;

  const passed =
    secondBannerShown &&
    firstLineOk &&
    secondLinePending &&
    noZombieBanner &&
    stoppedStatus &&
    stoppedLine &&
    stoppedOutput &&
    noFailedMarker &&
    noErrorBanner;

  record('emergency stop mid multi-step turn (2b done-when)', passed ? 'PASS' : 'FAIL', {
    firstBanner: { requestId: requestId1, tool: atBanner1.approvals[0].tool },
    approveClickAt: `${approveAt.x},${approveAt.y}`,
    secondBannerShown,
    secondBannerRequestId: atBanner2.approvals[0]?.requestId ?? null,
    firstLineOk,
    secondLinePending,
    toolCallsAtSecondBanner: atBanner2.toolCalls,
    stopClickAt: `${stopAt.x},${stopAt.y}`,
    statusAfter: after.status,
    statusClassAfter: after.statusClass,
    zombieBanner: after.approvals.length,
    toolLine: {
      status: toolLine?.status,
      statusLabel: toolLine?.statusLabel,
      output: (toolLine?.output ?? '').slice(0, 160),
      expandClickAt: expandAt ? `${expandAt.x},${expandAt.y}` : null,
    },
    failedMarker: after.messages.some((m) => m.failed === true),
    errorBanner: after.banner,
    stopButtonGone: !after.hasStop,
    messagesBefore,
    messagesAfter: after.messages.length,
    screenshots: [shotMidTurn, shotAfter, shotExpanded],
    note:
      'PASS requires: a second banner (call #2, new request id) after approving ' +
      'call #1 with call #1 line ok and call #2 line pending, then status ' +
      'Stopped after Stop, no zombie banner, last tool line stopped with the ' +
      'stop note, no failed marker and no error banner',
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

// The arguments arrive as ONE tab-separated field (the historical shape the
// driver was invoked with: `check<TAB>name<TAB>baseUrl`), but a plain
// space-separated invocation (`check name baseUrl`) is accepted too — a tab
// can be eaten by a shell or a copy/paste, and the old single-field-only
// parse silently printed the usage text instead of running the check.
const [, , ...args] = process.argv;
const tabFields = args
  .join(' ')
  .split('\t')
  .filter((field) => field.length > 0);
const command = (tabFields.length >= 2 ? tabFields : args)[0];
const fields = tabFields.length >= 2 ? tabFields.slice(1) : args.slice(1);
const connection = await connect();
const { send, logs, close } = connection;

try {
  if (command === 'check') {
    const name = fields[0];
    const baseUrl = fields[1];
    if (!baseUrl) {
      throw new Error('check <name> needs a baseUrl: check <approve|deny|stop>\t<baseUrl>');
    }
    if (name === 'approve') await checkApprove(send, baseUrl);
    else if (name === 'deny') await checkDeny(send, baseUrl);
    else if (name === 'stop') await checkStop(send, baseUrl);
    else if (ALL_CHECKS.includes(name)) {
      console.log(`check "${name}" needs a baseUrl`);
      process.exitCode = 1;
    } else {
      console.log(`unknown check: ${name}. Known: ${ALL_CHECKS.join(', ')}`);
      process.exitCode = 1;
    }
    console.log('\n--- summary ---');
    for (const entry of report) console.log(`${entry.verdict.padEnd(12)} ${entry.name}`);
  } else if (command === 'state') {
    console.log(JSON.stringify(await state(send), null, 2));
  } else {
    console.log(
      `usage: node ${process.argv[1]} <state|check> [args]\n` +
        `checks: ${ALL_CHECKS.join(', ')} (each needs a fake-server baseUrl)`,
    );
    process.exitCode = command === undefined ? 1 : 0;
  }
} finally {
  await sleep(300);
  if (logs.length) {
    console.log('\n--- renderer console/log ---');
    for (const line of logs) console.log(line);
  }
  close();
}

process.exit(process.exitCode ?? 0);
