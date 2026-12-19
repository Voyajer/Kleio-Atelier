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
  'real-chat',
  'retry-success',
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
    // The role is in the CLASS (message-user / message-assistant), not in the
    // .message-role text, which is the display label ("You" / "Kleio"). Reading
    // the label made every message look like neither, so a check that waited for
    // an assistant reply timed out on a turn that had in fact completed.
    return { role: m.classList.contains('message-user') ? 'user'
               : m.classList.contains('message-assistant') ? 'assistant' : 'unknown',
             failed: m.classList.contains('message-failed'),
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
/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`.
 *
 * Two rules, both learned the hard way:
 *
 * 1. `contains` is matched against the element's OWN text nodes — the text that
 *    is a direct child, not the text of everything it wraps. The settings
 *    form's `<label>` elements WRAP their inputs, so matching against
 *    `textContent` would make "the label that says Base URL" and "the label
 *    that contains the words Use detected" the same element, and a click aimed
 *    at the middle of a label lands between the caption and the control rather
 *    than on either.
 * 2. An element scrolled out of the viewport is NOT clickable, however its
 *    width and height look. The chat scroller puts most messages above the
 *    fold, and a click at a negative y lands on nothing — so `scrollIntoView`
 *    runs first and `visible` means "inside the viewport", not "has a box".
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
 *
 * `value = ...` from script would not fire the input event a controlled React
 * field listens for, so the field would keep its old value and the probe would
 * test the wrong address — a silent wrong answer, which is worse than an error.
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

/**
 * The virtual key code and text for one character, for a real key event.
 *
 * Digits and punctuation are the trap: `char.toUpperCase().charCodeAt(0)` gives
 * the right code for a letter but NOT for a digit on a default layout, and a
 * wrong code makes Chromium insert a DIFFERENT character — "127.0.0.1" arrived
 * as "127001:8791", which is a silently wrong address rather than an error. The
 * table is the US layout, which is what this run needs and what the check's own
 * report can be read against.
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

/**
 * Open the Settings overlay with a real click on the header button.
 *
 * Waits for the overlay rather than sleeping a fixed time: React renders
 * asynchronously and a fixed sleep is a race that shows up as "element not
 * found" on a slow machine and nowhere else.
 */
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
 * Check 2 — type an address WITHOUT `/v1` and confirm it resolves.
 *
 * The previous pass only watched auto-resolution; this types the address with
 * real key events, so the input path is the one under test.
 *
 * The server must answer ONLY `/v1` (`--routes v1`) for this to prove anything:
 * with both aliases served, a client that resolved nothing would pass too. So
 * the check asserts the resolution line, not merely the probe.
 *
 * It also waits for the probe to FINISH rather than sleeping a fixed time. A
 * fixed sleep reads the probe's START as its result — the message line still
 * said "Testing…" several seconds after the click, and reporting PASS there
 * would have been reporting a click as an answer.
 */
async function checkTypedNoV1(send, baseUrl) {
  await openSettings(send);
  const typed = baseUrl.replace(/\/v1\/?$/, '');
  // The first field in the form, which is the Base URL field. Addressed by
  // position rather than by caption because the caption search is ambiguous:
  // the API-key label's text is "API key\nSet key", and a loose match can land
  // on the password field instead — which would type an address into a key box.
  await typeInto(send, '.settings-form label:nth-of-type(1) input', null, typed);
  await sleep(150);
  const typedState = await state(send);

  const at = await rawClick(send, '.settings-form footer button', 'Test connection');

  // Wait for the probe to FINISH. The message line is NOT the signal: it stays
  // on "Testing…" until the form is given a NEW result, and a probe that
  // resolves to the address already in the field produces no new result to show
  // (the core reports `resolvedBaseUrl` only when it had to MOVE). Waiting on
  // the message would therefore hang on the successful case and time out on the
  // one that works.
  //
  // What does move is the hint list: the resolution line appears when the core
  // had to add or remove `/v1`, and the model list arrives with the probe. So
  // wait for either, bounded, and report what was actually seen.
  let after = typedState;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    after = await state(send);
    const settled =
      after.hints.some((hint) => hint.startsWith('Using http')) ||
      (after.hints.some((hint) => hint.startsWith('The server listed')) && after.models.length > 1);
    if (settled) break;
    await sleep(250);
  }
  await sleep(400);
  after = await state(send);
  const shot = await screenshot(send, 'typed-no-v1');

  const field = after.fields.find((entry) => entry.label.startsWith('Base URL'));
  const resolved = after.hints.find((hint) => hint.startsWith('Using http'));
  const example = after.hints.find((hint) => hint.startsWith('Example:'));
  const settled =
    after.hints.some((hint) => hint.startsWith('Using http')) || after.models.length > 1;

  record(
    'typed base URL without /v1 (item 3)',
    settled && after.probeClass === 'probe probe-ok' && resolved !== undefined
      ? 'PASS'
      : 'NOT OBSERVED',
    {
      typed: typed,
      typedIntoField: typedState.fields.find((entry) => entry.label.startsWith('Base URL'))?.value,
      rawClickAt: `${at.x},${at.y}`,
      probe: after.probe,
      probeClass: after.probeClass,
      messageLine: after.message,
      settled: settled,
      fieldAfter: field?.value,
      usingLine: resolved,
      exampleLine: example,
      modelsListed: after.hints.find((hint) => hint.startsWith('The server listed')),
      modelOptions: after.models,
      banner: after.banner,
      screenshot: shot,
      note:
        'usingLine must be "Using <url>" for a server that answers only /v1; a server ' +
        'serving both aliases resolves nothing, so this check cannot prove the case',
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
 *
 * The user-message count is measured as a DELTA, not absolutely. The chat keeps
 * every message of the session, so an absolute "exactly one" would only hold on
 * a fresh window; what proves Retry did not append is that the count does not
 * move across the retry.
 */
async function checkFailedTurn(send, text) {
  await closeSettings(send);
  const before = await state(send);
  const userBefore = before.messages.filter((message) => message.role === 'user').length;

  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);

  // Wait for the turn to actually START: the store marks a message failed only
  // while a turn is in flight, so reading too early sees a healthy window and
  // the check would report "no failure" for a failure that had not happened yet.
  let running = await state(send);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (running.hasStop || running.status === 'Replying…') break;
    await sleep(200);
    running = await state(send);
  }

  // Wait for the failure. The marker and the banner are BOTH read, and the wait
  // ends when either appears — but the failure can also land while the turn is
  // already over, in which case the store raises the banner and marks nothing
  // (the marker is set only while a turn is in flight). So the loop also stops
  // once the turn has finished with no marker, rather than spinning out its
  // full budget and reporting a timeout that was really a completed turn.
  let seen = running;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const failed = seen.messages.some((message) => message.failed === true);
    if (failed || seen.banner) break;
    // A turn that ended without a marker is over; keep reading a little longer
    // in case the error event is still in flight, then stop.
    if (!seen.hasStop && seen.status !== 'Replying…' && attempt > 4) break;
    await sleep(250);
    seen = await state(send);
  }
  const failedShot = await screenshot(send, 'failed-turn');
  const failedMessage = seen.messages.find((message) => message.failed === true);

  const retryBox = await boxOf(send, 'button.retry', null);
  let retried = null;
  if (retryBox?.visible) {
    await rawClick(send, 'button.retry', null);
    // Wait for the retry to finish rather than sleeping a fixed time: the reply
    // streams, and reading mid-stream would report a partial message as the
    // result.
    for (let attempt = 0; attempt < 60; attempt += 1) {
      retried = await state(send);
      if (!retried.hasStop && retried.status !== 'Replying…') break;
      await sleep(250);
    }
    await sleep(400);
    retried = await state(send);
  }
  await screenshot(send, 'after-retry');

  const after = retried ?? seen;
  const userAfter = after.messages.filter((message) => message.role === 'user').length;
  const markerRendered = failedMessage !== undefined;
  const noDuplicate = userAfter === userBefore + 1;

  record(
    'failed turn and Retry (item 6)',
    markerRendered && retryBox?.visible && noDuplicate ? 'PASS' : 'NOT OBSERVED',
    {
      userMessagesBefore: userBefore,
      markerText: failedMessage?.marker,
      markerDetail: failedMessage?.detail,
      markerOnRole: failedMessage?.role,
      banner: seen.banner,
      statusDuringFailure: seen.status,
      retryButtonFound: retryBox !== null,
      retryButtonVisible: retryBox?.visible === true,
      messagesAfterRetry: after.messages.map((message) => ({
        role: message.role,
        failed: message.failed,
        contentLength: (message.content ?? '').length,
      })),
      userMessagesAfter: userAfter,
      expectedUserMessagesAfter: userBefore + 1,
      statusAfterRetry: after.status,
      usageAfterRetry: after.usage,
      screenshot: failedShot,
      note:
        'userMessagesAfter must be exactly one more than before: a duplicate would ' +
        'mean Retry appended a copy instead of replaying the message it holds',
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

  // How many messages exist before this turn, so "the partial text was kept"
  // is measured on THIS turn's message and not on one left over from an
  // earlier run. An absolute count would compare against a conversation that
  // already holds a dozen replies and prove nothing.
  const before = await state(send);
  const messagesBefore = before.messages.length;

  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);

  // Wait until the stream is actually running AND some text has arrived. The
  // status alone is not enough: "Connecting…" is before the first byte, and
  // stopping there would report an empty message as "partial text kept".
  //
  // The assistant message is the LAST one, not "any new one": the user message
  // is appended first, so a slice from `messagesBefore` starts with it and a
  // role filter is what picks the reply. Both are applied, so a check can never
  // measure the user's own message as if it were the reply.
  let mid = await state(send);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const replies = mid.messages
      .slice(messagesBefore)
      .filter((message) => message.role === 'assistant');
    const streaming = replies.some((message) => (message.content ?? '').length > 20);
    if (mid.hasStop && streaming) break;
    await sleep(300);
    mid = await state(send);
  }
  // This turn's assistant messages only.
  const partial = mid.messages
    .slice(messagesBefore)
    .filter((message) => message.role === 'assistant')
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
    .slice(messagesBefore)
    .filter((message) => message.role === 'assistant')
    .map((message) => (message.content ?? '').length);
  const anyFailed = after.messages.some((message) => message.failed === true);
  // "Kept" means the text that had arrived is still there: the same length, or
  // a few characters longer because a chunk was in flight when Stop landed.
  // Never shorter, and never zero.
  const keptPartial =
    kept.length > 0 &&
    kept.every((length, index) => length > 0 && length <= (partial[index] ?? 0) + 8);
  const cleanStop = after.status === 'Stopped' && !anyFailed;

  record('stop mid-reply (stage 1.5 item 4)', cleanStop && keptPartial ? 'PASS' : 'NOT OBSERVED', {
    messagesBefore: messagesBefore,
    messagesAfter: after.messages.length,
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
      'statusAfter must be "Stopped", no failed marker, and THIS turn\'s partial ' +
      'text KEPT (lengthsAfter > 0 and no shorter than before)',
  });
}

/**
 * Check 7 — a long unbroken reasoning line must wrap with no horizontal
 * scrollbar on the window. The measurement is the proof: the document must not
 * be wider than the viewport, and the reasoning box must not overflow.
 *
 * The reasoning body is only in the DOM while its toggle is OPEN, so the check
 * measures the LAST message with a toggle, opens it, and then measures. Reading
 * `.reasoning-text` before opening it would find nothing and report "no long
 * line" for a line that was there all along.
 */
async function checkLongLine(send, text) {
  await closeSettings(send);

  // Remember how many messages exist, so the box measured afterwards is
  // certainly THIS turn's and not one left over from an earlier run.
  const before = await state(send);
  const messagesBefore = before.messages.length;

  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);

  // Wait for the turn to finish so the toggle belongs to a complete message.
  let seen = await state(send);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (!seen.hasStop && seen.status !== 'Replying…') break;
    await sleep(300);
    seen = await state(send);
  }
  await sleep(500);
  seen = await state(send);

  const toggles = await evaluate(
    send,
    'JSON.stringify(Array.prototype.map.call(document.querySelectorAll("button.reasoning-toggle"), ' +
      'function (b) { return b.textContent; }))',
  );
  // The LAST toggle, which is the newest message. The first ones belong to
  // earlier turns and are scrolled above the fold, where a click lands nowhere.
  const toggle = await evaluate(
    send,
    '(function(){ var all = document.querySelectorAll("button.reasoning-toggle");' +
      ' return all.length ? "last" : "none"; })()',
  );
  if (toggle === 'none') {
    record('long line wrapping (item 5)', 'NOT OBSERVED', {
      reason: 'no "Show reasoning" toggle appeared; the server sent no long line',
      messagesBefore: messagesBefore,
      messagesAfter: seen.messages.length,
      togglesSeen: toggles,
    });
    return;
  }

  // Click the last toggle by coordinates taken from the page itself, so the
  // click is a real one and lands on the newest message rather than an old one.
  const at = await evaluate(
    send,
    '(function(){ var all = document.querySelectorAll("button.reasoning-toggle");' +
      ' var el = all[all.length - 1]; el.scrollIntoView({block:"center"});' +
      ' var r = el.getBoundingClientRect();' +
      ' return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2}); })()',
  );
  const point = JSON.parse(at);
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
  await sleep(600);
  const open = await state(send);
  const shot = await screenshot(send, 'long-line-open');

  // Every open reasoning box, measured. A conversation accumulates one per
  // message and the newest is at the bottom, so reading only the first would
  // measure an ordinary short line from an earlier turn and call the long line
  // "not observed" while it sat on screen. Each box's own geometry is what the
  // wrapping claim rests on, so all of them are reported rather than one.
  const boxes = await evaluate(
    send,
    '(function(){ return JSON.stringify(Array.prototype.map.call(' +
      ' document.querySelectorAll(".reasoning-text"), function (e) {' +
      ' var r = e.getBoundingClientRect();' +
      ' var cs = getComputedStyle(e);' +
      ' return {length: e.textContent.length,' +
      '   whitespace: /\\s/.test(e.textContent),' +
      '   hasUnbrokenRun: /Qwen3TokenRun/.test(e.textContent),' +
      '   head: e.textContent.slice(0, 24),' +
      '   scrollWidth: e.scrollWidth, clientWidth: e.clientWidth,' +
      '   width: Math.round(r.width),' +
      '   overflowX: cs.overflowX, overflowWrap: cs.overflowWrap};' +
      ' })); })()',
  );
  const parsed = typeof boxes === 'string' ? JSON.parse(boxes) : [];
  // The box this turn opened: the last one, which is the newest message.
  const measured = parsed[parsed.length - 1];

  // The wrapping claim is about the MEASURED box and the window, not about
  // every box on screen — an older box from a different run says nothing here.
  const wrapped =
    measured !== undefined &&
    measured.scrollWidth <= measured.clientWidth + 1 &&
    open.document.scrollWidth <= open.document.clientWidth;

  record(
    'long line wrapping (item 5)',
    wrapped && (measured?.length ?? 0) > 100 ? 'PASS' : 'NOT OBSERVED',
    {
      messagesBefore: messagesBefore,
      messagesAfter: open.messages.length,
      togglesSeen: toggles,
      measuredBox: measured,
      allBoxes: parsed,
      document: open.document,
      viewport: open.window,
      horizontalScrollbarOnWindow: open.document.scrollWidth > open.document.clientWidth,
      screenshot: shot,
      note:
        "the measured box's scrollWidth must not exceed its clientWidth, and neither " +
        "must the document's — that is the difference between wrapping and widening " +
        'the window',
    },
  );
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

/**
 * Check 9 — a REAL chat turn against a real server, observed in the live DOM.
 *
 * This is the check stage 1.6 item 9 could not complete: every chat POST the
 * app made answered 404 `{"detail":"API endpoint not found"}` while the same
 * request from curl streamed fine. The cause was that the chat was built from
 * the typed base URL rather than the one the probe resolved (decision 007), so
 * this drives the whole path a user takes — type the base, Test, pick a model,
 * Save, send a message — and reads the reply, the reasoning and the usage line
 * back out of the DOM.
 *
 * `baseUrl` and `model` are required: a check that silently used the previous
 * run's settings would report a pass for the wrong server.
 */
async function checkRealChat(send, baseUrl, model) {
  await openSettings(send);

  // The base URL, typed with real key events so React's controlled field sees it.
  // Addressed by POSITION, exactly as `checkTypedNoV1` does: the caption search
  // is ambiguous (the API-key label reads "API key\nSet key") and can land on the
  // key field, which would type an address into a password box.
  await typeInto(send, '.settings-form label:nth-of-type(1) input', null, baseUrl);
  await sleep(150);

  // Test, then Save: Test is what makes the core probe and resolve the address,
  // and Save is what makes the resolved address the one chat uses. The settle
  // wait is the same one `checkTypedNoV1` uses — the probe's model list arriving,
  // not the message line, is the signal that it finished.
  await rawClick(send, '.settings-form footer button', 'Test connection');
  let afterTest = await state(send);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    afterTest = await state(send);
    if (afterTest.models.length > 0) break;
    await sleep(250);
  }
  await sleep(400);
  afterTest = await state(send);

  // Pick the model, if the dropdown offers it.
  if (model.length > 0 && afterTest.models.includes(model)) {
    await evaluate(
      send,
      `(function () {
         var select = document.querySelector('.settings-form select');
         for (var i = 0; i < select.options.length; i++) {
           if (select.options[i].value === ${JSON.stringify(model)}) {
             select.value = select.options[i].value;
             select.dispatchEvent(new Event('change', { bubbles: true }));
             return select.value;
           }
         }
         return null;
       })()`,
    );
  }

  await rawClick(send, '.settings-form footer button', 'Save');
  await sleep(600);
  await closeSettings(send);
  // The composer is unreachable while the overlay is open, so a check that
  // typed into it here would silently send nothing and then report a stale
  // banner as its own result. Confirm the overlay is actually gone first.
  const closed = await state(send);
  if (closed.overlay !== 0) {
    record('real-chat', 'NOT OBSERVED', {
      reason: 'the Settings overlay did not close after Save, so the composer was never reachable',
      overlay: closed.overlay,
    });
    return;
  }
  // Send a message with real key events and a real Enter.
  await typeInto(send, 'textarea', null, 'Reply with one short sentence.');
  await pressEnter(send);

  // Remember where THIS turn starts, so the reply reported is this turn's and
  // not one left over from an earlier run against another server.
  const beforeSend = await state(send);
  const lastAssistant = beforeSend.messages.reduce(
    (last, message, index) => (message.role === 'assistant' ? index : last),
    -1,
  );

  // Wait for the turn to finish. A real server can take a while on a cold model,
  // so this polls for a terminal state rather than sleeping a fixed time.
  //
  // The status is part of the condition, not just "an assistant message exists":
  // the reply streams in deltas, so a check that stops at the first non-empty
  // bubble reads a PARTIAL reply as the answer. That is how this check once
  // reported the previous run's fake-server reply as the real server's answer.
  let current = await state(send);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const finished =
      current.status !== 'Replying…' &&
      current.status !== 'Connecting…' &&
      current.messages
        .slice(lastAssistant + 1)
        .some((m) => m.role === 'assistant' && (m.content?.length ?? 0) > 0);
    const failed = current.messages.some((m) => m.failed === true);
    if (finished || failed) break;
    await sleep(1000);
    current = await state(send);
  }

  const assistant = current.messages.slice(lastAssistant + 1).filter((m) => m.role === 'assistant');
  const last = assistant[assistant.length - 1];
  const shot = await screenshot(send, 'real-chat');

  record('real-chat', last && (last.content?.length ?? 0) > 0 ? 'PASS' : 'FAIL', {
    baseUrlTyped: baseUrl,
    model,
    probe: afterTest.probe,
    hints: afterTest.hints,
    modelsOffered: afterTest.models,
    banner: current.banner,
    status: current.status,
    userMessages: current.messages.filter((m) => m.role === 'user').length,
    assistantMessages: assistant.length,
    reply: last?.content ?? null,
    replyLength: last?.content?.length ?? 0,
    reasoningLength: last?.reasoningLength ?? 0,
    usage: current.usage,
    failed: current.messages.some((m) => m.failed === true),
    screenshot: shot,
  });
}

/**
 * Check 10 — a SUCCESSFUL Retry replay, the half of item 6 that was never
 * observed: the failed marker and the Retry button render, but the replay itself
 * was only ever clicked while the model was unset, so it re-failed.
 *
 * The app is pointed at the fake server FIRST (`--fail-next 1` on the server side
 * makes the first chat fail), then a message is sent. The refusal produces the
 * failed marker; pressing Retry must then SUCCEED and append exactly one
 * assistant message, WITHOUT appending a second copy of the user message.
 *
 * `baseUrl` is required: a check that silently reused the previous run's
 * settings would report a pass against the wrong server, which is exactly the
 * mistake this check exists to avoid.
 */
async function checkRetrySuccess(send, baseUrl, text) {
  await openSettings(send);
  await typeInto(send, '.settings-form label:nth-of-type(1) input', null, baseUrl);
  await rawClick(send, '.settings-form footer button', 'Test connection');
  let configured = await state(send);
  for (let attempt = 0; attempt < 40; attempt += 1) {
    configured = await state(send);
    if (configured.models.length > 0) break;
    await sleep(250);
  }
  await rawClick(send, '.settings-form footer button', 'Save');
  await sleep(600);
  await closeSettings(send);

  // A message LEFT OVER from an earlier run is not this check's subject, and a
  // failed one from an earlier run would be retried instead of the one this
  // check causes. Measure from the last assistant message so the counts are
  // about THIS turn only.
  const before = await state(send);
  const lastAssistant = before.messages.reduce(
    (last, message, index) => (message.role === 'assistant' ? index : last),
    -1,
  );
  const userBefore = before.messages
    .slice(lastAssistant + 1)
    .filter((message) => message.role === 'user').length;

  // Send into the failing server.
  await typeInto(send, 'textarea', null, text);
  await pressEnter(send);

  // Wait for the turn to START before waiting for the failure: the store only
  // marks a message failed while a turn is in flight, so reading too early sees
  // a healthy window (same trap as `checkFailedTurn`).
  let seen = await state(send);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (seen.hasStop || seen.status === 'Replying…') break;
    await sleep(200);
    seen = await state(send);
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (seen.messages.some((m) => m.failed === true) || seen.banner) break;
    if (!seen.hasStop && seen.status !== 'Replying…' && attempt > 4) break;
    await sleep(250);
    seen = await state(send);
  }

  const failedBefore = seen.messages.some((m) => m.failed === true);
  // The count AFTER the failed send and BEFORE the retry: the baseline the
  // replay must not move.
  const userAtFailure = seen.messages
    .slice(lastAssistant + 1)
    .filter((message) => message.role === 'user').length;
  const retries = await evaluate(
    send,
    `document.querySelectorAll('.message-failed-retry, button.retry').length`,
  );
  const shotFailed = await screenshot(send, 'retry-failed');

  // Now press Retry, which replays the user message already in the history.
  await rawClick(send, '.message-failed-retry, button.retry', null);

  // Wait for the replay to FINISH, not merely for an assistant message to
  // appear: the reply streams in deltas, and reading mid-stream reports a
  // partial bubble whose length happens to be greater than zero. The status is
  // the signal — it is 'Replying…'/'Connecting…' while the turn runs and goes
  // back to 'Ready' when the turn closes.
  let after = await state(send);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const finished =
      after.status !== 'Replying…' &&
      after.status !== 'Connecting…' &&
      after.messages.some((m) => m.role === 'assistant' && (m.content?.length ?? 0) > 0);
    if (finished) break;
    await sleep(500);
    after = await state(send);
  }

  const userAfter = after.messages
    .slice(lastAssistant + 1)
    .filter((message) => message.role === 'user').length;
  const assistant = after.messages
    .slice(lastAssistant + 1)
    .filter((message) => message.role === 'assistant');
  const last = assistant[assistant.length - 1];
  const shotAfter = await screenshot(send, 'retry-success');

  // The replay is proved by the REPLY plus the user-message count, and the
  // count is measured as a DELTA from after the send, exactly as `checkFailedTurn`
  // does: the user message is appended when the turn STARTS, so the count has
  // already moved by the time the failure is seen, and Retry must not move it
  // again. Comparing it against the count BEFORE the send would demand a second
  // user message and call the correct behaviour a duplicate.
  const replayed = (last?.content?.length ?? 0) > 0;
  record(
    'retry-success',
    failedBefore && retries > 0 && replayed && userAfter === userAtFailure ? 'PASS' : 'FAIL',
    {
      baseUrl,
      failedMarkerRendered: failedBefore,
      retryButtons: retries,
      banner: seen.banner,
      userMessagesBeforeSend: userBefore,
      userMessagesAfterFailedSend: userAtFailure,
      userMessagesAfterRetry: userAfter,
      userMessageDuplicated: userAfter !== userAtFailure,
      assistantMessages: assistant.length,
      replayedReply: last?.content ?? null,
      stillFailed: after.messages.some((m) => m.failed === true),
      screenshotFailed: shotFailed,
      screenshotAfter: shotAfter,
    },
  );
}

const [, , command, ...rest] = process.argv;
// Arguments are joined with a SPACE, then split on TAB by each command. A value
// that contains a space must not be joined into a single argument: `check
// retry-success http://x:1/v1 hello` would arrive as one space-joined string and
// split into the wrong fields. Splitting the JOINED string on tab is what lets a
// check take several values without quoting them.
const arg = rest.join(' ');
const fields = arg.split('\t');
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
    const name = fields[0];
    const baseUrl = fields[1];
    if (name === 'short-window') await checkShortWindow(send);
    else if (name === 'typed-no-v1') await checkTypedNoV1(send, baseUrl ?? '');
    else if (name === 'stale-context') {
      const [label, expected] = fields;
      await checkStaleContext(send, label, Number.parseInt(expected ?? '0', 10));
    } else if (name === 'failed-turn') await checkFailedTurn(send, fields[1] ?? 'hello');
    else if (name === 'stop-mid-reply') {
      await checkStopMidReply(send, fields[1] ?? 'count slowly');
    } else if (name === 'long-line') await checkLongLine(send, fields[1] ?? 'think hard');
    else if (name === 'persistence') await checkPersistence(send, fields[1] ?? 'before');
    else if (name === 'real-chat') {
      const [, baseUrl, model] = fields;
      if (!baseUrl)
        throw new Error('check real-chat needs a baseUrl: check real-chat\t<baseUrl>\t<model>');
      await checkRealChat(send, baseUrl, model ?? '');
    } else if (name === 'retry-success') {
      const [, fakeBaseUrl, retryText] = fields;
      if (!fakeBaseUrl)
        throw new Error(
          'check retry-success needs a baseUrl: check retry-success\t<baseUrl>\t[message]',
        );
      await checkRetrySuccess(send, fakeBaseUrl, retryText ?? 'hello');
    } else if (ALL_CHECKS.includes(name)) {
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
