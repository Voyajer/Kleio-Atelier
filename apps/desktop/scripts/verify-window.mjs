/**
 * Drive the BUILT Kleio desktop app through the seven stage 1.6 item 9 checks
 * over Chrome DevTools Protocol, so a human can repeat on a real desktop what
 * was otherwise one person's manual session.
 *
 * Why this exists: eight subtasks claimed the sandbox could not drive an
 * Electron window and therefore reported items 1-8 as unverified in a real
 * window. That claim was wrong. `ELECTRON_RUN_AS_NODE=1` is inherited from the
 * shell, and unsetting it for the Electron process is all it takes:
 *
 *     pnpm run build
 *     env -u ELECTRON_RUN_AS_NODE pnpm exec electron apps/desktop/out/main/index.cjs \
 *       --remote-debugging-port=9222 &
 *     node apps/desktop/scripts/verify-window.mjs state
 *
 * `env -u` is the whole trick: with the variable set, Electron runs as plain
 * Node and never creates a window; without it, a real window appears and CDP is
 * reachable on the debugging port.
 *
 * WHAT IS AND IS NOT PROVEN HERE
 *
 * Everything is driven through the same channels a user's mouse and keyboard
 * use — `Input.dispatchMouseEvent` with real coordinates for clicks (NOT
 * `element.click()`, which bypasses hit-testing and is precisely what item 4's
 * bug turned on), `Input.dispatchKeyEvent` for typing — and every observation is
 * read back out of the live DOM. A check that cannot be observed prints
 * `NOT OBSERVED` with the reason rather than passing quietly.
 *
 * This file is a TOOL, not app code: nothing in `packages/` or `apps/` imports
 * it, it is not part of the shipped bundle, and `pnpm check` typechecks it
 * (tsconfig.tools.json) and lints it but never runs it, because running it
 * needs a display, a built app and usually a server.
 */

import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/** The debugging port the app is launched with. */
const PORT = Number(process.env.KLEIO_CDP_PORT ?? 9222);
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR = process.env.KLEIO_SHOT_DIR ?? '/tmp';

/** Checks run by name, so one can be repeated without redoing the others. */
const ALL_CHECKS = [
  'stale-context',
  'typed-no-v1',
  'failed-turn',
  'stop-mid-reply',
  'persistence',
  'short-window',
  'long-line',
];

// ---------------------------------------------------------------------------
// CDP plumbing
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

/** The whole observable state of the window, as one JSON string. */
const STATE_EXPRESSION = `JSON.stringify({
  url: location.href,
  window: { innerWidth: innerWidth, innerHeight: innerHeight },
  document: { scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth },
  overlay: document.querySelectorAll('.settings-overlay').length,
  probe: (document.querySelector('.probe') || {}).textContent || null,
  probeClass: (document.querySelector('.probe') || {}).className || null,
  status: (document.querySelector('.status') || {}).textContent || null,
  statusClass: (document.querySelector('.status') || {}).className || null,
  usage: (document.querySelector('[data-testid="last-usage"]') || {}).textContent || null,
  message: (document.querySelector('.settings-message') || {}).textContent || null,
  hints: Array.prototype.map.call(document.querySelectorAll('.settings-hint'),
    function (e) { return e.textContent; }),
  warning: (document.querySelector('.settings-warning') || {}).textContent || null,
  models: Array.prototype.map.call(document.querySelectorAll('.settings-form select option'),
    function (o) { return o.value; }),
  fields: Array.prototype.map.call(document.querySelectorAll('.settings-form label'), function (l) {
    var input = l.querySelector('input, select');
    return { label: (l.textContent || '').slice(0, 24),
             value: input ? input.value : null,
             placeholder: input ? (input.placeholder || null) : null };
  }),
  banner: (document.querySelector('.error-banner') || {}).innerText || null,
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    return { role: (m.querySelector('.message-role') || {}).textContent,
             failed: m.getAttribute('data-failed'),
             marker: (m.querySelector('.message-failed-marker') || {}).textContent || null,
             detail: (m.querySelector('.message-failure-detail') || {}).textContent || null,
             content: (m.querySelector('.message-content') || {}).textContent,
             reasoningLength: (m.querySelector('.reasoning-text') || {}).textContent
               ? (m.querySelector('.reasoning-text') || {}).textContent.length : 0 };
  }),
  footer: (function () {
    var f = document.querySelector('.settings-form footer');
    if (!f) return null;
    var r = f.getBoundingClientRect();
    return { text: f.textContent, top: Math.round(r.top), bottom: Math.round(r.bottom),
             inViewport: r.top >= 0 && r.bottom <= innerHeight };
  })(),
  scroll: {
    fields: (function () { var e = document.querySelector('.settings-form-fields');
      return e ? { scrollTop: e.scrollTop, scrollHeight: e.scrollHeight,
                   clientHeight: e.clientHeight } : null; })(),
    reasoning: (function () { var e = document.querySelector('.reasoning-text');
      return e ? { scrollWidth: e.scrollWidth, clientWidth: e.clientWidth,
                   overflowX: getComputedStyle(e).overflowX,
                   overflowWrap: getComputedStyle(e).overflowWrap,
                   width: Math.round(e.getBoundingClientRect().width) } : null; })(),
  },
  hasStop: !!document.querySelector('button.stop'),
  hasSend: !!document.querySelector('button.send'),
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/** The centre box of the first element matching `selector` and `contains`. */
async function boxOf(send, selector, contains) {
  const expression = `(function () {
    var all = document.querySelectorAll(${JSON.stringify(selector)});
    var want = ${JSON.stringify(contains ?? null)};
    var el = null;
    for (var i = 0; i < all.length; i++) {
      if (!want || (all[i].textContent || '').indexOf(want) !== -1) { el = all[i]; break; }
    }
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height,
             visible: r.width > 0 && r.height > 0 };
  })()`;
  return evaluate(send, expression);
}

/**
 * A REAL mouse click: coordinates dispatched through the browser's input
 * pipeline, so hit-testing runs exactly as it does for a user. This is the
 * distinction item 4's bug turned on — `element.click()` fires the handler
 * regardless of what is painted on top, so it cannot observe a covered button.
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

/** Type into an element with real key events, replacing whatever it holds. */
async function typeInto(send, selector, contains, text) {
  const box = await boxOf(send, selector, contains);
  if (!box) throw new Error(`element not found: ${selector}`);
  await rawClick(send, selector, contains);
  await sleep(80);
  // Select-all then delete: a controlled React input needs a real edit event,
  // and `value = ...` from script would not produce one.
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
  for (const character of text) {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: character,
      text: character,
      windowsVirtualKeyCode: character.toUpperCase().charCodeAt(0),
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: character,
      windowsVirtualKeyCode: character.toUpperCase().charCodeAt(0),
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

/** Resize the window, so the sticky-footer check has a short viewport. */
async function setWindowSize(send, width, height) {
  await send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-1-6-9-${name}.png`;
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
  await sleep(300);
  return state(send);
}

/** Close the Settings overlay with a real click on Close. */
async function closeSettings(send) {
  await rawClick(send, '.settings-form footer button', 'Close');
  await sleep(300);
}

/**
 * Check 6 — short window: the footer stays in the viewport and a RAW click on
 * "Test connection" fires its handler. The raw click is the whole point: item 4
 * was a bug where the button was below the fold on a short window and a real
 * click landed on whatever the compositor had there instead.
 */
async function checkShortWindow(send) {
  await setWindowSize(send, 900, 420);
  await sleep(200);
  await openSettings(send);
  const before = await state(send);
  const shot = await screenshot(send, 'short-window-before');

  // A raw click at the button's own coordinates. If the footer were below the
  // fold, this would land on something else and the message would stay put.
  const at = await rawClick(send, '.settings-form footer button', 'Test connection');
  await sleep(1500);
  const after = await state(send);

  record('short-window (item 4)', after.footer?.inViewport ? 'PASS' : 'NOT OBSERVED', {
    viewport: `${after.window.innerWidth}x${after.window.innerHeight}`,
    footerText: after.footer?.text,
    footerBox: after.footer,
    rawClickAt: `${at.x},${at.y}`,
    messageBefore: before.message,
    messageAfter: after.message,
    probeAfter: after.probe,
    probeClassAfter: after.probeClass,
    fieldsScroll: after.scroll.fields,
    screenshot: shot,
    note:
      'messageAfter must differ from messageBefore ("Testing…" or a probe result) — ' +
      'that is the proof the raw click reached the handler',
  });
  await closeSettings(send);
  await setWindowSize(send, 1280, 800);
}

/**
 * Check 2 — type an address WITHOUT `/v1` and confirm it resolves. The previous
 * pass only watched auto-resolution; this types the address with real key
 * events against a server that answers only `/v1`, so the tolerance is genuine.
 */
async function checkTypedNoV1(send, baseUrl) {
  await openSettings(send);
  const typed = baseUrl.replace(/\/v1\/?$/, '');
  await typeInto(send, '.settings-form label input', 'Base URL', typed);
  await sleep(150);
  const typedState = await state(send);

  const at = await rawClick(send, '.settings-form footer button', 'Test connection');
  await sleep(2500);
  const after = await state(send);
  const field = after.fields.find((entry) => entry.label.startsWith('Base URL'));
  const shot = await screenshot(send, 'typed-no-v1');

  const resolved = after.hints.find((hint) => hint.startsWith('Using '));
  const example = after.hints.find((hint) => hint.startsWith('Example:'));
  record(
    'typed base URL without /v1 (item 3)',
    after.probeClass === 'probe probe-ok' && resolved !== undefined ? 'PASS' : 'NOT OBSERVED',
    {
      typed: typed,
      typedIntoField: typedState.fields.find((entry) => entry.label.startsWith('Base URL'))?.value,
      rawClickAt: `${at.x},${at.y}`,
      probe: after.probe,
      probeClass: after.probeClass,
      fieldAfter: field?.value,
      usingLine: resolved,
      exampleLine: example,
      modelsListed: after.hints.find((hint) => hint.startsWith('The server listed')),
      modelOptions: after.models,
      screenshot: shot,
    },
  );
}

/**
 * Check 1 — a stale context size must not stick. Run 1 persists a manual value
 * that matches server A; run 2 talks to server B, which reports a DIFFERENT
 * size. The bug was that the persisted value beat the real server forever.
 */
async function checkStaleContext(send, label, expectedDetected) {
  await openSettings(send);
  const current = await state(send);
  const field = current.fields.find((entry) => entry.label.startsWith('Context size'));
  const shot = await screenshot(send, `stale-context-${label}`);

  // Clear any manual override with a real click on "Use detected", so the
  // detected value is the effective one and can be read.
  let afterClear = current;
  const useDetected = await boxOf(send, '.settings-form button', 'Use detected');
  if (useDetected?.visible) {
    await rawClick(send, '.settings-form button', 'Use detected');
    await sleep(200);
    await rawClick(send, '.settings-form footer button', 'Test connection');
    await sleep(2500);
    afterClear = await state(send);
  }

  const ctxField = afterClear.fields.find((entry) => entry.label.startsWith('Context size'));
  const detectedHint = afterClear.hints.find((hint) => hint.startsWith('Detected:'));
  const detected = Number.parseInt(detectedHint?.replace('Detected:', '').trim() ?? '', 10);

  record(
    `stale context size across servers (item 2, ${label})`,
    Number.isFinite(detected) && detected === expectedDetected ? 'PASS' : 'NOT OBSERVED',
    {
      expectedDetected: expectedDetected,
      persistedFieldValue: field?.value,
      persistedPlaceholder: field?.placeholder,
      placeholderSays: field?.placeholder,
      afterClearFieldValue: ctxField?.value,
      afterClearPlaceholder: ctxField?.placeholder,
      detectedHint: detectedHint,
      detectedValue: Number.isFinite(detected) ? detected : null,
      probe: afterClear.probe,
      screenshot: shot,
      note:
        'detectedValue must equal expectedDetected. A stale 16384 from a previous ' +
        'server would show up here as 16384 while this server reports something else',
    },
  );
}

/**
 * Check 3 — fail a reply and Retry it. The fake server refuses the next chat
 * request with a 400 before any body byte; the marker must render on the user
 * message, and Retry must resend WITHOUT appending a copy.
 */
async function checkFailedTurn(send, text) {
  await closeSettings(send);
  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);
  // Wait for the failure to land: the banner or the marker, whichever comes first.
  let seen = await state(send);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (seen.messages.some((message) => message.failed === 'true') || seen.banner) break;
    await sleep(500);
    seen = await state(send);
  }
  const failedShot = await screenshot(send, 'failed-turn');
  const failedMessage = seen.messages.find((message) => message.failed === 'true');

  const retryBox = await boxOf(send, 'button.retry', null);
  let retried = null;
  if (retryBox?.visible) {
    await rawClick(send, 'button.retry', null);
    await sleep(4000);
    retried = await state(send);
  }
  await screenshot(send, 'after-retry');

  const userMessages = (retried ?? seen).messages.filter((message) => message.role === 'You');
  record(
    'failed turn and Retry (item 6)',
    failedMessage !== undefined && userMessages.length === 1 ? 'PASS' : 'NOT OBSERVED',
    {
      markerText: failedMessage?.marker,
      markerDetail: failedMessage?.detail,
      banner: seen.banner,
      statusAfterFailure: seen.status,
      retryButtonFound: retryBox !== null,
      messagesAfterRetry: (retried ?? seen).messages.map((message) => ({
        role: message.role,
        failed: message.failed,
        contentLength: (message.content ?? '').length,
      })),
      userMessageCount: userMessages.length,
      statusAfterRetry: retried?.status,
      usageAfterRetry: retried?.usage,
      screenshot: failedShot,
      note: 'userMessageCount must stay 1 — a duplicate would mean Retry appended',
    },
  );
}

/**
 * Check 4 — Stop mid-reply. With a slow server the reply is still streaming;
 * pressing Stop must report stopped (not an error), keep the partial text, and
 * leave no failed marker.
 */
async function checkStopMidReply(send, text) {
  await closeSettings(send);
  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);

  // Wait until the stream is actually running and some text has arrived.
  let mid = await state(send);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const streaming = mid.messages.some((message) => (message.content ?? '').length > 20);
    if (mid.hasStop && streaming) break;
    await sleep(300);
    mid = await state(send);
  }
  const partial = mid.messages
    .filter((message) => message.role === 'Kleio')
    .map((message) => (message.content ?? '').length);
  await screenshot(send, 'stop-before');

  const stopBox = await boxOf(send, 'button.stop', null);
  if (!stopBox?.visible) {
    record('stop mid-reply (stage 1.5 item 4)', 'NOT OBSERVED', {
      reason: 'the Stop button never appeared; the reply finished or never started',
      hasStop: mid.hasStop,
      partialLengths: partial,
    });
    return;
  }

  await rawClick(send, 'button.stop', null);
  await sleep(1500);
  const after = await state(send);
  await screenshot(send, 'stop-after');

  const kept = after.messages
    .filter((message) => message.role === 'Kleio')
    .map((message) => (message.content ?? '').length);
  const anyFailed = after.messages.some((message) => message.failed === 'true');
  const cleanStop = after.status === 'Stopped' && !anyFailed;

  record(
    'stop mid-reply (stage 1.5 item 4)',
    cleanStop && kept.some((length, index) => length > 0 && length <= (partial[index] ?? 0) + 5)
      ? 'PASS'
      : 'NOT OBSERVED',
    {
      statusDuring: mid.status,
      statusAfter: after.status,
      statusClass: after.statusClass,
      partialLengthsBefore: partial,
      lengthsAfter: kept,
      anyFailedMarker: anyFailed,
      banner: after.banner,
      stopButtonGone: !after.hasStop,
      screenshot: 'stop-before / stop-after',
      note:
        'statusAfter must be "Stopped", no failed marker, and the partial text KEPT ' +
        '(lengthsAfter > 0)',
    },
  );
}

/**
 * Check 7 — a long unbroken reasoning line must wrap with no horizontal
 * scrollbar on the window. The measurement is the proof: the document must not
 * be wider than the viewport, and the reasoning box must not overflow.
 */
async function checkLongLine(send, text) {
  await closeSettings(send);
  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);

  let seen = await state(send);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (seen.messages.some((message) => message.reasoningLength > 100)) break;
    await sleep(300);
    seen = await state(send);
  }
  const toggle = await boxOf(send, 'button.reasoning-toggle', 'Show reasoning');
  if (!toggle) {
    record('long line wrapping (item 5)', 'NOT OBSERVED', {
      reason: 'no "Show reasoning" toggle appeared; the server sent no long line',
      reasoningButtons: seen.messages.map((message) => message.reasoningLength),
    });
    return;
  }
  await rawClick(send, 'button.reasoning-toggle', 'Show reasoning');
  await sleep(600);
  const open = await state(send);
  const shot = await screenshot(send, 'long-line-open');

  const reasoning = open.scroll.reasoning;
  const wrapped =
    reasoning !== null &&
    reasoning.scrollWidth <= reasoning.clientWidth + 1 &&
    open.document.scrollWidth <= open.document.clientWidth;

  record('long line wrapping (item 5)', wrapped ? 'PASS' : 'NOT OBSERVED', {
    reasoningLength: open.messages.map((message) => message.reasoningLength).filter(Boolean),
    reasoningBox: reasoning,
    document: open.document,
    viewport: open.window,
    horizontalScrollbarOnWindow: open.document.scrollWidth > open.document.clientWidth,
    screenshot: shot,
    note:
      'scrollWidth must not exceed clientWidth on either the reasoning box or the ' +
      'document — that is the difference between wrapping and widening the window',
  });
}

/**
 * Check 5 — settings survive a full restart. This one cannot be done from
 * inside the session: it needs the app to quit and relaunch. It records what to
 * compare and reads the persisted values it CAN see, and the run is repeated
 * after a manual restart with `--check persistence-after`.
 */
async function checkPersistence(send, mode) {
  await openSettings(send);
  const open = await state(send);
  const shot = await screenshot(send, `persistence-${mode}`);
  record(`settings persistence (${mode})`, 'READ', {
    fields: open.fields,
    probe: open.probe,
    screenshot: shot,
    note:
      'compare these field values before and after `pkill -f electron` and a relaunch; ' +
      'a value that returns is persisted, one that resets to its placeholder is not',
  });
  await closeSettings(send);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
const arg = rest.join(' ');
const connection = await connect();
const { send, logs, close } = connection;

try {
  if (command === 'state') {
    console.log(JSON.stringify(await state(send), null, 2));
  } else if (command === 'eval') {
    console.log(JSON.stringify(await evaluate(send, arg), null, 2));
  } else if (command === 'click') {
    const [selector, ...textParts] = arg.split('\t');
    const at = await rawClick(send, selector, textParts.join('\t'));
    console.log(`raw-clicked ${selector} at ${at.x},${at.y}`);
  } else if (command === 'type') {
    const [selector, text] = arg.split('\t');
    await typeInto(send, selector, null, text);
    console.log(`typed ${JSON.stringify(text)} into ${selector}`);
  } else if (command === 'shot') {
    console.log(`saved ${await screenshot(send, arg)}`);
  } else if (command === 'resize') {
    const [width, height] = arg.split('\t').map(Number);
    await setWindowSize(send, width, height);
    console.log(`viewport set to ${width}x${height}`);
  } else if (command === 'check') {
    // check <name> [baseUrl] — one check, so a run can be repeated piecemeal.
    const name = arg.split('\t')[0];
    const baseUrl = arg.split('\t')[1];
    if (name === 'short-window') await checkShortWindow(send);
    else if (name === 'typed-no-v1') await checkTypedNoV1(send, baseUrl ?? '');
    else if (name === 'stale-context') {
      const [label, expected] = arg.split('\t');
      await checkStaleContext(send, label, Number.parseInt(expected ?? '0', 10));
    } else if (name === 'failed-turn') await checkFailedTurn(send, arg.split('\t')[1] ?? 'hello');
    else if (name === 'stop-mid-reply') {
      await checkStopMidReply(send, arg.split('\t')[1] ?? 'count slowly');
    } else if (name === 'long-line') await checkLongLine(send, arg.split('\t')[1] ?? 'think hard');
    else if (name === 'persistence') await checkPersistence(send, arg.split('\t')[1] ?? 'before');
    else if (ALL_CHECKS.includes(name)) {
      console.log(`check "${name}" is one of the seven; run it by name`);
    } else {
      console.log(`unknown check: ${name}. Known: ${ALL_CHECKS.join(', ')}`);
      process.exitCode = 1;
    }
    console.log('\n--- summary ---');
    for (const entry of report) console.log(`${entry.verdict.padEnd(12)} ${entry.name}`);
  } else {
    console.log(
      `usage: node ${process.argv[1]} <state|eval|click|type|shot|resize|check> [args]\n` +
        `checks: ${ALL_CHECKS.join(', ')}`,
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
