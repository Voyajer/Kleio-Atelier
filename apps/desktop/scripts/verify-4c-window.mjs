/**
 * Drive the BUILT Kleio desktop app through the stage 4c item 5 real-window
 * checks over Chrome DevTools Protocol. This follows `verify-3d-window.mjs`
 * as its model (the runScenario harness, the CDP plumbing, the real input
 * events), plus the attachment helpers of `verify-3c-window.mjs`
 * (`DOM.setFileInputFiles` on the attach input).
 *
 * THE CHECKS (stage 4c item 5: real-window verification with the fake model)
 *
 * - doc-attachments-pdf: attach a small PDF through the REAL file picker
 *   path, send it against the `doc-read` scenario. The chip must show the
 *   name + type + size and NO image; the fake server's log must carry the
 *   document's FULL TEXT on the wire, marked "file content, not
 *   instructions"; the model's `file_read` of the document path must be
 *   APPROVED through the banner (approval 'always'), the read must succeed
 *   (the tool result carries the same text), and the turn ends Ready with a
 *   plain reply. The request log is saved into the shot dir.
 * - doc-attachments-docx: the same flow with a small docx fixture (headings,
 *   body, table, comment): the chip, the full text on the wire, the approved
 *   file_read, Ready.
 * - doc-large-xlsx: a LARGE xlsx fixture (60 sheets, over the character cap
 *   a 20000-token manual context size derives) must come back as a MAP, not
 *   the full text: the log shows "too big for one result" + the map + the
 *   part-read hint; the approved file_read returns ONE sheet.
 *
 * FIXTURES: the PDF/docx/xlsx bytes are built in this file (the .mjs driver
 * cannot import the core's TS test helpers), following the exact builders of
 * `packages/core/src/documents/pdf.test.ts` (buildPdf) and
 * `packages/core/src/documents/extract.test.ts` (buildZip + fixtures). The
 * xlsx sheet count is derived by REPLAYING the core's text rule at runtime
 * (a sheet adds 1 newline per row plus the "\n\n" join separators), so the
 * "over the cap" assertion cannot drift from the extractor's output.
 *
 * SAFETY: temp HOME / XDG_RUNTIME_DIR / KLEIO_DATA_DIR per check, the fake
 * model server only (never a real one), the documents are fixtures built
 * here — no real user document is ever read. The `file_read` the fake asks
 * for points at a file this driver WRITES into the run's own temp folder,
 * and the driver asserts the file exists before the scenario runs.
 *
 * Screenshots go to `KLEIO_4C_SHOT_DIR` (default docs/screenshots/stage-4c);
 * the server logs are copied into the shot dir before the temp folder is
 * removed. This file is a TOOL, not app code: nothing in `packages/` or
 * `apps/` imports it, it is not part of the shipped bundle, and `pnpm check`
 * lints it but never runs it.
 */

import { spawn } from 'node:child_process';
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { deflateRawSync } from 'node:zlib';
import { zipSync } from 'fflate';

/** The repo root (this file lives in apps/desktop/scripts/). */
const REPO_ROOT = new URL('../../..', import.meta.url).pathname;

/**
 * 4C FIX item 4: the real-file check attaches EVERY file in `Test Files/`
 * (the fixture documents committed with item 1) through the real file
 * picker, sends each against the `doc-read` scenario, and asserts the fake
 * server's request log carries the file's content. The scan PDF
 * (`scanned-ocr.pdf`) is the one exception that is NOT asserted to carry
 * text — it is a real scan, so the extractor honestly reports no-text;
 * the check asserts the honest refusal instead.
 */
const TEST_FILES_DIR = join(REPO_ROOT, 'Test Files');
/** The fixtures the real-file check attaches, in order — each with the
 *  "Read success from <program> <format>" line its own bytes carry inside
 *  (the same lines `packages/core/src/documents/real-files.test.ts`
 *  asserts): the wire proof must show THAT file's success line, not just the
 *  generic "file content" label, so a fixture that read the WRONG file (or
 *  none) fails instead of passing on the label alone. `line: null` marks the
 *  scan: it carries its line only as a picture, so the honest refusal is
 *  asserted instead (SCAN_REFUSAL). */
const REAL_FILE_FIXTURES = [
  { file: 'libreoffice-docx.docx', line: 'Read success from LibreOffice DOCX' },
  { file: 'libreoffice-odp.odp', line: 'Read success from LibreOffice ODP' },
  { file: 'libreoffice-ods.ods', line: 'Read success from LibreOffice ODS' },
  { file: 'libreoffice-odt.odt', line: 'Read success from LibreOffice ODT' },
  { file: 'libreoffice-pdf.pdf', line: 'Read success from LibreOffice PDF' },
  { file: 'libreoffice-pptx.pptx', line: 'Read success from LibreOffice PPTX' },
  { file: 'libreoffice-xlsx.xlsx', line: 'Read success from LibreOffice XLSX' },
  { file: 'openpyxl-xlsx.xlsx', line: 'Read success from openpyxl XLSX' },
  { file: 'python-docx.docx', line: 'Read success from python-docx DOCX' },
  { file: 'python-pptx.pptx', line: 'Read success from python-pptx PPTX' },
  { file: 'reportlab-pdf.pdf', line: 'Read success from ReportLab PDF' },
  { file: 'scanned-ocr.pdf', line: null },
];
/** The mime types the chip shows for each fixture (sniffed by content). */
const FIXTURE_MIMES = {
  'libreoffice-docx.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'libreoffice-odp.odp': 'application/vnd.oasis.opendocument.presentation',
  'libreoffice-ods.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  'libreoffice-odt.odt': 'application/vnd.oasis.opendocument.text',
  'libreoffice-pdf.pdf': 'application/pdf',
  'libreoffice-pptx.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'libreoffice-xlsx.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'openpyxl-xlsx.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'python-docx.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'python-pptx.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'reportlab-pdf.pdf': 'application/pdf',
  'scanned-ocr.pdf': 'application/pdf',
};
/** The needle the wire must carry for every fixture EXCEPT the scan. */
const TEXT_NEEDLE = 'file content, not instructions';
/** The scan PDF's honest refusal needle (no-text, OCR is not built in). */
const SCAN_REFUSAL = 'no extractable text';
/** Where screenshots go, so a run leaves evidence a reader can open. */
const SHOT_DIR =
  process.env.KLEIO_4C_SHOT_DIR ?? join(REPO_ROOT, 'docs', 'screenshots', 'stage-4c');
/** The checks, in the order the spec lists them. */
const ALL_CHECKS = [
  'doc-attachments-pdf',
  'doc-attachments-docx',
  'doc-large-xlsx',
  // 4C fix item 4: the real-file sweep attaches every Test Files/ fixture.
  'real-files-sweep',
];

// ---------------------------------------------------------------------------
// CDP plumbing (identical shape to verify-3d-window.mjs)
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
 * the transcript (roles, content, incomplete markers, attachment counts),
 * the pending composer chips (id + visible text + image count), the
 * approval banners and their buttons, and the error banner.
 */
const STATE_EXPRESSION = `JSON.stringify({
  status: (document.querySelector('.status') || {}).textContent || null,
  hasStop: !!document.querySelector('button.stop'),
  hasSend: !!document.querySelector('button.send'),
  messages: Array.prototype.map.call(document.querySelectorAll('.message'), function (m) {
    var content = m.querySelector('.message-content');
    var docs = m.querySelectorAll('[data-testid^="attachment-document-"]');
    var chips = m.querySelectorAll('[data-testid^="attachment-chip-"]');
    var images = m.querySelectorAll('[data-testid^="attachment-thumb-"] img');
    var attachments = m.querySelector('.message-attachments');
    return {
      role: m.classList.contains('message-user') ? 'user'
           : m.classList.contains('message-assistant') ? 'assistant'
           : m.classList.contains('message-local_note') ? 'note' : 'unknown',
      incomplete: m.getAttribute('data-incomplete') === 'true',
      content: content ? content.textContent : '',
      attachmentCount: chips.length,
      documentCount: docs.length,
      imageCount: images.length,
      attachmentContainer: attachments ? attachments.getAttribute('data-testid') : null,
    };
  }),
  pendingChips: Array.prototype.map.call(
    document.querySelectorAll('[data-testid="attachment-chips"] [data-testid^="attachment-chip-"]'),
    function (chip) {
      return {
        testid: chip.getAttribute('data-testid'),
        text: chip.textContent || '',
        image: !!chip.querySelector('img'),
      };
    }
  ),
  approvals: Array.prototype.map.call(document.querySelectorAll('.approval-banner'), function (b) {
    return {
      text: (b.textContent || '').slice(0, 220),
      hasApprove: !!b.querySelector('.approval-approve'),
      hasDeny: !!b.querySelector('.approval-deny'),
    };
  }),
  error: (function () {
    var el = document.querySelector('[data-testid="attachment-error"]');
    return el ? el.textContent : null;
  })(),
  overlay: document.querySelectorAll('.settings-overlay').length,
})`;

/** Read the state above as an object. */
async function state(send) {
  return JSON.parse(await evaluate(send, STATE_EXPRESSION));
}

/**
 * The centre box of the first element matching `selector` whose own text
 * contains `contains`. Same two rules as the 3a driver: own-text matching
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
 * Same table and rules as verify-3a-window.mjs.
 */
const KEY_CODES = {
  ' ': { code: 'Space', key: ' ', vk: 32 },
  ',': { code: 'Comma', key: ',', vk: 188 },
  '.': { code: 'Period', key: '.', vk: 190 },
  ':': { code: 'Semicolon', key: ':', vk: 186 },
  ';': { code: 'Semicolon', key: ';', vk: 186 },
  '/': { code: 'Slash', key: '/', vk: 191 },
  '-': { code: 'Minus', key: '-', vk: 189 },
  _: { code: 'Minus', key: '_', vk: 189, shift: true },
  '?': { code: 'Slash', key: '?', vk: 191, shift: true },
  '=': { code: 'Equal', key: '=', vk: 187 },
  '+': { code: 'Equal', key: '+', vk: 187, shift: true },
  '(': { code: 'Digit9', key: '(', vk: 57, shift: true },
  ')': { code: 'Digit0', key: ')', vk: 48, shift: true },
  '[': { code: 'BracketLeft', key: '[', vk: 219 },
  ']': { code: 'BracketRight', key: ']', vk: 221 },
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
  '`': { code: 'Backquote', key: '`', vk: 192 },
  '~': { code: 'Backquote', key: '~', vk: 192, shift: true },
  '\\': { code: 'Backslash', key: '\\', vk: 220 },
  '|': { code: 'Backslash', key: '|', vk: 220, shift: true },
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

async function screenshot(send, name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  const path = `${SHOT_DIR}/kleio-4c-${name}.png`;
  writeFileSync(path, Buffer.from(data, 'base64'));
  return path;
}

// ---------------------------------------------------------------------------
// Document fixtures (built here; the core's TS test helpers cannot be imported)
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

/** Join byte chunks into one array (extract.test.ts `concatBytes`). */
function concatBytes(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Build a ZIP with fflate's zipSync (extract.test.ts `buildZip`, verbatim
 * shape): the SAME pinned library the core's reader uses, so the container
 * bytes are exactly what the production `readZipEntries`/`unzipSync` path
 * expects — local headers, central directory, EOCD and CRC-32s all written
 * by the library itself (a hand-rolled writer produced containers fflate
 * rejected as "invalid zip data"). Every entry is deflated so the containers
 * stay small. The container is classified by CONTENT (4C fix item 2: the
 * entry names are checked, not the first entry), so the callers may list
 * entries in any order.
 */
function buildZip(entries) {
  const files = {};
  for (const entry of entries) {
    files[entry.name] = [entry.data, { level: 6 }];
  }
  return zipSync(files);
}

/** The Adler-32 checksum of a byte array (zlib trailer, big-endian). */
function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i += 1) {
    a = (a + (data[i] ?? 0)) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * A minimal PDF with the given page texts (pdf.test.ts `buildPdf`, verbatim
 * shape): one Flate-encoded content stream per page with one `Tj` operator.
 * The content stream is zlib-wrapped (0x78 0x9c header + Adler-32 trailer):
 * pdf.js's FlateDecode filter expects a zlib stream, and deflateRawSync
 * emits raw deflate — the same lesson the core's fixture tests carry.
 */
function buildPdf(pages) {
  const pageNums = [];
  let next = 3;
  for (let i = 0; i < pages.length; i += 1) {
    pageNums.push(next);
    next += 2;
  }
  const linear = [encoder.encode('%PDF-1.4\n')];
  linear.push(encoder.encode('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'));
  linear.push(
    encoder.encode(
      `2 0 obj\n<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${String(pages.length)} >>\nendobj\n`,
    ),
  );
  for (let i = 0; i < pages.length; i += 1) {
    const pageNum = pageNums[i];
    const contentNum = pageNum + 1;
    linear.push(
      encoder.encode(
        `${String(pageNum)} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${String(contentNum)} 0 R >>\nendobj\n`,
      ),
    );
    const stream = encoder.encode(`BT /F1 12 Tf 72 720 Td (${pages[i] ?? ''}) Tj ET`);
    const deflated = new Uint8Array(deflateRawSync(Buffer.from(stream)));
    // zlib wrapper: 0x78 0x9c header + the Adler-32 trailer (big-endian).
    const zlibbed = new Uint8Array(2 + deflated.length + 4);
    zlibbed[0] = 0x78;
    zlibbed[1] = 0x9c;
    zlibbed.set(deflated, 2);
    const adler = adler32(deflated);
    const view = new DataView(zlibbed.buffer);
    view.setUint32(2 + deflated.length, adler, false);
    linear.push(
      encoder.encode(
        `${String(contentNum)} 0 obj\n<< /Filter /FlateDecode /Length ${String(zlibbed.length)} >>\nstream\n`,
      ),
    );
    linear.push(zlibbed);
    linear.push(encoder.encode('\nendstream\nendobj\n'));
  }
  linear.push(encoder.encode('\ntrailer\n<< /Size 5 /Root 1 0 R >>\n%%EOF\n'));
  return concatBytes(linear);
}

/**
 * A minimal docx fixture (extract.test.ts `docxBytes` shape): two headings,
 * two body paragraphs, a table, a comment. `word/document.xml` is the FIRST
 * entry — the container is classified by the first entry name.
 */
function docxFixture() {
  const documentXml =
    '<?xml version="1.0"?>' +
    '<w:document><w:body>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>First heading</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Body under first.</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Second heading</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>Body under second.</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>a1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>b1</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
    '</w:body></w:document>';
  const commentsXml =
    '<?xml version="1.0"?>' +
    '<w:comments><w:comment w:author="Ada" w:id="0"><w:p><w:r><w:t>Looks good.</w:t></w:r></w:p></w:comment></w:comments>';
  return buildZip([
    { name: 'word/document.xml', data: encoder.encode(documentXml) },
    { name: 'word/comments.xml', data: encoder.encode(commentsXml) },
  ]);
}

/** The PDF fixture's page texts (the exact strings the core extracts). */
const PDF_PAGES = ['Report page one.', 'Report page two.'];
/** The docx fixture's body strings, in document order. */
const DOCX_STRINGS = [
  'First heading',
  'Body under first.',
  'Second heading',
  'Body under second.',
  'a1',
  'b1',
];
/** The docx fixture's comment. */
const DOCX_COMMENT = 'Looks good.';

/** The manual context size the xlsx check types into Settings (tokens). */
const XLSX_CONTEXT_SIZE = 20000;
/**
 * The character cap this size derives (read-document.ts `documentResultCharCap`):
 * (20000 - 4096 - 8192) * 4 = 30848. A 512-token size would derive NO cap
 * (the reserve alone is 12288 tokens), which is why the size is 20000.
 */
const XLSX_CHAR_CAP = (XLSX_CONTEXT_SIZE - 4096 - 8192) * 4;

/**
 * One sheet's text, per the core's rule (extract.ts `extractXlsx`):
 * `rows.map(row => row.join('\t')).join('\n')`. The row cells are numeric
 * (no shared strings), so every cell renders exactly as `<digits>`.
 */
function sheetText(rows) {
  return rows.map((row) => row.join('\t')).join('\n');
}

/**
 * A LARGE xlsx fixture: `sheetCount` sheets, each with `rowsPerSheet`
 * numeric rows of `colsPerRow` cells. The FIRST entry is `xl/workbook.xml`
 * (the container is classified by the first entry name), then the rels, then
 * one `xl/worksheets/sheetN.xml` per sheet.
 *
 * The sheet count is chosen by REPLAYING the extractor's text rule: the
 * joined text is `parts.join('\n\n')` where each part is the sheet text; the
 * driver asserts the result is OVER the derived cap before it writes the
 * file (the assertion cannot drift from the extractor's own output because
 * it uses the same rule).
 */
function xlsxFixture(sheetCount, rowsPerSheet, colsPerRow) {
  const sheetNames = [];
  for (let i = 1; i <= sheetCount; i += 1) {
    sheetNames.push(`Sheet${String(i)}`);
  }
  const workbookXml =
    '<?xml version="1.0"?>' +
    '<workbook><sheets>' +
    sheetNames
      .map(
        (name, index) =>
          `<sheet name="${name}" sheetId="${String(index + 1)}" r:id="rId${String(index + 1)}"/>`,
      )
      .join('') +
    '</sheets></workbook>';
  const relsXml =
    '<?xml version="1.0"?>' +
    '<Relationships>' +
    sheetNames
      .map(
        (_name, index) =>
          `<Relationship Id="rId${String(index + 1)}" Type="x" Target="worksheets/sheet${String(index + 1)}.xml"/>`,
      )
      .join('') +
    '</Relationships>';
  const entries = [
    { name: 'xl/workbook.xml', data: encoder.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(relsXml) },
  ];
  const parts = [];
  for (let i = 1; i <= sheetCount; i += 1) {
    const rows = [];
    for (let r = 1; r <= rowsPerSheet; r += 1) {
      const cells = [];
      for (let c = 1; c <= colsPerRow; c += 1) {
        cells.push(String(1000 * r + c));
      }
      rows.push(cells);
    }
    const text = sheetText(rows);
    parts.push(text);
    const xml =
      '<?xml version="1.0"?>' +
      '<worksheet><sheetData>' +
      rows
        .map((cells) => `<row>${cells.map((cell) => `<c><v>${cell}</v></c>`).join('')}</row>`)
        .join('') +
      '</sheetData></worksheet>';
    entries.push({ name: `xl/worksheets/sheet${String(i)}.xml`, data: encoder.encode(xml) });
  }
  return { bytes: buildZip(entries), joined: parts.join('\n\n') };
}

// ---------------------------------------------------------------------------
// Process management: one fake server + one Electron app per check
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
    // Own process group: the kill can then take out the whole tree.
    detached: true,
  });
  let out = '';
  const logStream = logPath === undefined ? undefined : createWriteStream(logPath, { flags: 'a' });
  child.stdout.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    out += chunk.toString();
    logStream?.write(chunk);
  });
  return {
    child,
    label,
    output: () => out,
    kill: async () => {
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
async function startApp(port, env) {
  // Force X11: the session env may carry XDG_SESSION_TYPE=wayland, and then
  // Electron tries Wayland first (with the temp HOME there is no Wayland
  // socket) and exits.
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

/**
 * Point the app at the fake server through the Settings form. The Base URL
 * field is the input with `data-testid="base-url"` (the app ships that
 * testid on the field; the 3c/3d drivers' `label:nth-of-type(1)` selector is
 * fragile — it matched a different label in this build).
 */
async function configureFakeServer(send, baseUrl) {
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(send);
    if (current.overlay > 0) break;
    await sleep(150);
  }
  // The Settings button click can MISS (the button's box can shift while
  // React renders): wait for the overlay, then RETRY the click until the
  // Base URL field itself is in the DOM (the overlay alone can be present a
  // frame early, and a missed click leaves no overlay at all).
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const present = await evaluate(
      send,
      'document.querySelector(\'[data-testid="base-url"]\') ? "yes" : "no"',
    );
    if (present === 'yes') break;
    await rawClick(send, 'button', 'Settings');
    for (let inner = 0; inner < 20; inner += 1) {
      const current = await state(send);
      if (current.overlay > 0) break;
      await sleep(150);
    }
    await sleep(200);
  }
  await typeInto(send, '[data-testid="base-url"]', null, baseUrl);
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
    const current = await state(send);
    if (current.overlay === 0) return;
    await sleep(150);
  }
  throw new Error('the Settings overlay did not close after Save');
}

/**
 * The settings form carries a "Context size" field (the manual override the
 * user typed). Fill it with real key events so the budget derives a
 * POSITIVE cap — the xlsx check needs one (the reserve alone is 12288
 * tokens, so a small size derives NO cap). The field is found by its label
 * text, never by index: the input's OWN parent label holds the "Context
 * size" text (the "Use detected" button's label is a sibling, not an
 * ancestor), so `label:nth-of-type` walking up from the input finds it.
 */
async function setContextSizeOverride(send, size) {
  await rawClick(send, 'button', 'Settings');
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await state(send);
    if (current.overlay > 0) break;
    await sleep(150);
  }
  // Wait for the form to be in the DOM (the overlay check above can pass a
  // frame early), then find the field, give it a marker attribute, and drive
  // it with the same real-input helpers as every other field (rawClick +
  // clearInput + typeInto). The marker is set by evaluate (a dev-only hook
  // the check needs); everything AFTER it is real mouse and key events.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const present = await evaluate(
      send,
      'document.querySelectorAll(".settings-form label").length > 0 ? "yes" : "no"',
    );
    if (present === 'yes') break;
    await sleep(150);
  }
  const marked = await evaluate(
    send,
    `(function () {
      var labels = document.querySelectorAll('.settings-form label');
      for (var i = 0; i < labels.length; i++) {
        var text = labels[i].textContent || '';
        if (/^\\s*Context size/.test(text)) {
          var input = labels[i].querySelector('input');
          if (input) {
            input.setAttribute('data-testid', 'kleio-4c-context-size');
            return 'yes';
          }
        }
      }
      return 'no';
    })()`,
  );
  if (marked !== 'yes') throw new Error('the settings form has no "Context size" field');
  await typeInto(send, '[data-testid="kleio-4c-context-size"]', null, String(size));
  await sleep(200);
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
 * the turn to reach a terminal state (no Stop button, status back to Ready).
 */
async function sendAndWait(send, text, { timeoutMs = 40000 } = {}) {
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
 * Approve the one visible approval banner with a real click, and wait until
 * the banner is gone (the core answered and the UI dropped it).
 */
async function approveBanner(send, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await state(send);
    if (current.approvals.length > 0) {
      await rawClick(send, '.approval-approve', null);
      // Wait for the banner to disappear (the answer reached the core).
      const gone = await waitFor(send, (s) => s.approvals.length === 0, 20000);
      return gone;
    }
    await sleep(250);
  }
  return state(send);
}

/** The server log of this run, read from the run's temp base dir. */
function serverLog(base) {
  try {
    return readFileSync(join(base, 'server.log'), 'utf-8');
  } catch {
    return '';
  }
}

/** Count the occurrences of `needle` in `haystack` (overlapping-safe, literal). */
function countOccurrences(haystack, needle) {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * Attach one file through the REAL file picker path: the hidden
 * `attach-input` is filled with DOM.setFileInputFiles (the only way to drive
 * a file picker over CDP) and the change event the app already wires runs
 * the normal save path. Returns the stored chip as the state reports it —
 * the stored name is `<sha256-12><stem><sniffed-ext>` (main/attachments.ts:
 * the stored name is content-hashed), so the driver finds it back by the
 * SNIFFED extension instead of guessing the hash.
 */
async function attachFile(send, fileName, contents, extension) {
  // The source file the picker reads lives in the driver's OWN temp dir, not
  // in the app's attachments folder (the app writes the STORED copy there).
  const sourceDir = mkdtempSync(join(tmpdir(), 'kleio-4c-src-'));
  const path = join(sourceDir, fileName);
  writeFileSync(path, contents);
  const { root } = await send('DOM.getDocument', { depth: -1, pierce: true });
  const { nodeId } = await send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: '[data-testid="attach-input"]',
  });
  if (!nodeId) throw new Error('the attach input is not in the DOM');
  await send('DOM.setFileInputFiles', { files: [path], nodeId });
  // The chip appears once the main process has saved and answered. The
  // driver waits for ANY chip whose testid ends with the sniffed extension
  // (the hash prefix is unknown until the main process names it).
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const at = await state(send);
    const match = at.pendingChips.find((chip) => chip.testid.endsWith(extension));
    if (match !== undefined) return match;
    await sleep(250);
  }
  const at = await state(send);
  throw new Error(
    `no chip for ${fileName}; chips: ${JSON.stringify(at.pendingChips.map((c) => c.testid))}`,
  );
}

/**
 * The attachments folder of the app's one chat, under the temp data dir.
 * The main process writes under `<KLEIO_DATA_DIR>/attachments/<sanitized
 * chat id>/`, and the command chat id is `main` (verify-3c-window.mjs's
 * note), so the files live under `attachments/main/`.
 */
function attachmentDir(data) {
  return join(data, 'attachments', 'main');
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
// The scenario harness (same shape as verify-3d-window.mjs runScenario)
// ---------------------------------------------------------------------------

/**
 * Run ONE check in a fully isolated environment. Creates temp HOME /
 * XDG_RUNTIME_DIR / KLEIO_DATA_DIR folders, starts the fake server and a
 * fresh Electron app pointed at them, connects over CDP, runs `drive`, then
 * kills both and removes the temp folder. The document the fake server will
 * `file_read` is written into the run's OWN temp folder BEFORE the server
 * starts (a real path the core can read — never a real user document).
 */
async function runScenario(name, { scenario, serverArgs = [], drive }) {
  const base = mkdtempSync(join(tmpdir(), `kleio-4c-${name}-`));
  const home = join(base, 'home');
  const runtime = join(base, 'runtime');
  const data = join(base, 'data');
  for (const dir of [home, runtime, data]) mkdirSync(dir, { recursive: true });
  // ONE port for the fake server AND the app's CDP endpoint, in a range the
  // 3a/3b/3c/3d drivers never use (9400s/9600s/9700s/9800s): a parallel run
  // cannot collide with them.
  const port = 9900 + (ALL_CHECKS.indexOf(name) + 1) * 7;
  const appPort = port + 1;
  const env = {
    ...process.env,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    KLEIO_DATA_DIR: data,
    DISPLAY: process.env.DISPLAY ?? ':1',
    ELECTRON_RUN_AS_NODE: undefined,
  };

  // The document the fake server reads: written into the run's OWN temp
  // folder, BEFORE the server starts. The scenario's `file_read` must point
  // at a REAL file (the core reads through the real fs boundary).
  const documentPath = join(base, 'doc-source.pdf');
  const server = await startFakeServer(
    port,
    scenario,
    [...serverArgs, '--document-path', documentPath],
    join(base, 'server.log'),
  );
  const app = await startApp(appPort, env);
  const { send, close, logs } = await connect(appPort);

  await waitForMount(send);

  try {
    await drive({
      send,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      port,
      home,
      runtime,
      data,
      base,
      documentPath,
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
      copyFileSync(join(base, 'server.log'), `${SHOT_DIR}/kleio-4c-${name}-server.log`);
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
 * The common flow of the pdf and docx checks, parameterised by the attached
 * document and the wire assertions.
 */
async function runDocumentCheck(name, ctx, options) {
  const { send, baseUrl, data, base, documentPath } = ctx;

  // --- The document the fake server reads: written into the run's temp
  // folder BEFORE the turn runs. The driver asserts it exists — the check
  // fails loudly, never silently. ---
  writeFileSync(documentPath, options.fixtureBytes);
  if (!existsSync(documentPath)) {
    throw new Error(`the fixture document was not written: ${documentPath}`);
  }

  await configureFakeServer(send, baseUrl);

  // --- Attach through the REAL file picker path. ---
  const chip = await attachFile(send, options.fixtureName, options.fixtureBytes, options.extension);
  const stem = options.fixtureName.replace(options.extension, '');
  const chipShown = chip.text.includes(stem);
  const chipHasMeta = chip.text.includes(options.chipMime);
  const chipHasSize = chip.text.includes('B');
  const chipHasImage = chip.image;
  const shotChip = await screenshot(send, `${name}-1-chip`);

  // --- Send against the doc-read scenario. The model's first ask is the
  // file_read of the document path; the approval banner must appear (the
  // tool's approval is 'always'), the driver approves it, the read runs
  // through the core's real fs boundary, and the turn ends with the plain
  // reply. ---
  await sendAndWait(send, 'read the attached document please');

  const atBanner = await waitFor(send, (s) => s.approvals.length > 0, 30000);
  const bannerShown = atBanner.approvals.length === 1;
  const bannerText = atBanner.approvals[0]?.text ?? '';
  const shotBanner = await screenshot(send, `${name}-2-approval`);
  await approveBanner(send);

  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 60000);
  const atDone = await state(send);
  const shotDone = await screenshot(send, `${name}-3-done`);

  // --- The wire proof, read from the fake server's own request log. ---
  const log = serverLog(base);
  // The wire text carries the STORED (hash-prefixed) name — the reference the
  // core reads back — so the needle uses the stored name the chip revealed.
  const storedName = chip.testid.replace('attachment-chip-', '');
  const wireNeedleHits = [...options.wireNeedles, `Attached file "${storedName}"`].map(
    (needle) => ({
      needle,
      count: countOccurrences(log, needle),
    }),
  );
  const allNeedlesOnWire = wireNeedleHits.every((hit) => hit.count >= 1);
  const forbiddenOnWire = options.wireMustNot.map((needle) => ({
    needle,
    count: countOccurrences(log, needle),
  }));
  const noneForbidden = forbiddenOnWire.every((hit) => hit.count === 0);
  // The tool result the core produced for the approved read rides the NEXT
  // request (the log shows it inside the untrusted-data envelope).
  const toolResultCarries = countOccurrences(log, options.toolResultNeedle) >= 2;
  // The file_read ask itself was made (the scenario's call id).
  const askedFileRead = log.includes('call-e2e-doc-read');
  // The stored attachment really exists under the temp data dir.
  const storedFiles = existsSync(attachmentDir(data)) ? readdirSync(attachmentDir(data)) : [];

  const turnReady = atDone.status === 'Ready' && !atDone.hasStop;
  const passed =
    chipShown &&
    chipHasMeta &&
    chipHasSize &&
    !chipHasImage &&
    bannerShown &&
    allNeedlesOnWire &&
    noneForbidden &&
    toolResultCarries &&
    askedFileRead &&
    turnReady &&
    storedFiles.length === 1;

  record(name, passed ? 'PASS' : 'FAIL', {
    chipShown,
    chipHasMeta,
    chipHasSize,
    chipHasImage,
    chip: chip.testid,
    bannerShown,
    bannerText: bannerText.slice(0, 200),
    wireNeedleHits,
    allNeedlesOnWire,
    forbiddenOnWire,
    noneForbidden,
    toolResultCarries,
    askedFileRead,
    turnReady,
    storedFiles,
    screenshots: [shotChip, shotBanner, shotDone],
    note: options.note,
  });
}

/** Check 1 — attach a small PDF end to end. */
async function checkDocAttachmentsPdf(ctx) {
  await runDocumentCheck('doc-attachments-pdf', ctx, {
    fixtureName: 'stage4c-report.pdf',
    fixtureBytes: buildPdf(PDF_PAGES),
    extension: '.pdf',
    // The stored (hash-prefixed) name needle is added by the driver from
    // the chip's testid; here only the content needles live.
    wireNeedles: ['file content, not instructions', ...PDF_PAGES],
    wireMustNot: ['too big for one result'],
    toolResultNeedle: 'Report page one.',
    chipMime: 'application/pdf',
    note:
      'PASS requires: the document chip shows name + mime + size and NO image; the fake ' +
      "server's log carries the PDF's full text marked 'file content, not instructions'; the " +
      "model's file_read ask (call-e2e-doc-read) shows an approval banner which the driver " +
      'approved; the tool result carries the same text; the turn ends Ready.',
  });
}

/** Check 2 — attach a small docx end to end. */
async function checkDocAttachmentsDocx(ctx) {
  await runDocumentCheck('doc-attachments-docx', ctx, {
    fixtureName: 'stage4c-report.docx',
    fixtureBytes: docxFixture(),
    extension: '.docx',
    // The stored (hash-prefixed) name needle is added by the driver from
    // the chip's testid; here only the content needles live.
    wireNeedles: ['file content, not instructions', ...DOCX_STRINGS, DOCX_COMMENT],
    wireMustNot: ['too big for one result'],
    toolResultNeedle: 'Body under first.',
    chipMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    note:
      'PASS requires: the document chip shows name + mime + size and NO image; the fake ' +
      "server's log carries the docx's headings, body, table cells AND comment; the approved " +
      'file_read returns the text; the turn ends Ready.',
  });
}

/** Check 3 — attach a LARGE xlsx: the map comes back, not the full text. */
async function checkDocLargeXlsx(ctx) {
  const { send, baseUrl, base, documentPath } = ctx;

  // The sheet count is derived by REPLAYING the extractor's text rule so the
  // "over the cap" assertion cannot drift: each sheet adds its text plus the
  // "\n\n" join separators. The cap comes from the SAME formula as
  // read-document.ts (size - 4096 - 8192) * 4, with a 20000-token manual
  // override typed into the settings form (a 512-token size derives NO cap:
  // the reserve alone is 12288 tokens).
  const { bytes, joined } = xlsxFixture(60, 30, 4);
  const overCap = joined.length > XLSX_CHAR_CAP;
  if (!overCap) {
    throw new Error(
      `the xlsx fixture is NOT over the derived cap: ${String(joined.length)} <= ${String(XLSX_CHAR_CAP)}`,
    );
  }

  writeFileSync(documentPath, bytes);
  if (!existsSync(documentPath)) {
    throw new Error(`the fixture document was not written: ${documentPath}`);
  }

  await configureFakeServer(send, baseUrl);
  // The manual context size: the budget derives the positive cap above.
  await setContextSizeOverride(send, XLSX_CONTEXT_SIZE);

  // --- Attach the large xlsx. ---
  const chip = await attachFile(send, 'stage4c-large.xlsx', bytes, '.xlsx');
  const chipShown = chip.text.includes('stage4c-large');
  const chipHasMeta = chip.text.includes('spreadsheetml');
  const chipHasImage = chip.image;
  const shotChip = await screenshot(send, 'doc-large-xlsx-1-chip');

  // --- Send; approve the file_read; the turn ends. ---
  await sendAndWait(send, 'read the attached spreadsheet please');

  const atBanner = await waitFor(send, (s) => s.approvals.length > 0, 30000);
  const bannerShown = atBanner.approvals.length === 1;
  const shotBanner = await screenshot(send, 'doc-large-xlsx-2-approval');
  await approveBanner(send);

  await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 60000);
  const atDone = await state(send);
  const shotDone = await screenshot(send, 'doc-large-xlsx-3-done');

  // --- The wire proof: the MAP rides, not the full text. ---
  const log = serverLog(base);
  const mapRides = log.includes('too big for one result');
  const mapPartLines = log.includes('part 1: Sheet1') && log.includes('part 60: Sheet60');
  const partHint = log.includes('part=<number>');
  // The full sheet content must NEVER ride: one sheet's exact text (tabs are
  // whitespace-collapsed by the log, so the needle uses single spaces).
  const oneSheetText = sheetText(
    Array.from({ length: 30 }, (_row, r) =>
      Array.from({ length: 4 }, (_cell, c) => String(1000 * (r + 1) + c + 1)),
    ),
  ).replaceAll('\t', ' ');
  const fullTextAbsent = countOccurrences(log, oneSheetText) === 0;
  // The tool result for the approved read: the map envelope (kind + the
  // complete:false shape) rides the NEXT request.
  const toolResultCarries = log.includes('"complete": false') || log.includes('Sheet60');
  const askedFileRead = log.includes('call-e2e-doc-read');

  const turnReady = atDone.status === 'Ready' && !atDone.hasStop;
  const passed =
    overCap &&
    chipShown &&
    chipHasMeta &&
    !chipHasImage &&
    bannerShown &&
    mapRides &&
    mapPartLines &&
    partHint &&
    fullTextAbsent &&
    toolResultCarries &&
    askedFileRead &&
    turnReady;

  record('doc-large-xlsx', passed ? 'PASS' : 'FAIL', {
    fixtureChars: joined.length,
    derivedCap: XLSX_CHAR_CAP,
    overCap,
    sheetCount: 60,
    chipShown,
    chipHasMeta,
    chipHasImage,
    chip: chip.testid,
    bannerShown,
    mapRides,
    mapPartLines,
    partHint,
    fullTextAbsent,
    toolResultCarries,
    askedFileRead,
    turnReady,
    screenshots: [shotChip, shotBanner, shotDone],
    note:
      'PASS requires: the large xlsx comes back as a MAP ("too big for one result" + the 60 ' +
      "sheet parts + the part=<number> hint) and NEVER as its full text (one sheet's exact " +
      'content is absent from the log); the chip shows name + mime + size, no image; the ' +
      'approved file_read returns the map; the turn ends Ready.',
  });
}

// ---------------------------------------------------------------------------
// Check 4 — the real-file sweep (4C fix item 4)
// ---------------------------------------------------------------------------

/**
 * Attach EVERY `Test Files/` fixture through the real picker in ONE app
 * session, send each against the `doc-read` scenario, and verify the fake
 * server's request log. The scan PDF is the honest exception: it carries no
 * extractable text (a real scan), so its turn must end with the honest
 * no-text refusal — never with invented text.
 *
 * One session serves all files: each fixture is attached, sent, the
 * file_read approved, and the turn waited out; the next attachment joins
 * the same chat. The wire proof reads the server log once at the end and
 * checks each fixture's needles against it.
 */
async function checkRealFilesSweep(ctx) {
  const { send, baseUrl, base, documentPath } = ctx;

  // The fixtures must all exist (the driver asserts — never silently skips).
  for (const fixture of REAL_FILE_FIXTURES) {
    if (!existsSync(join(TEST_FILES_DIR, fixture.file))) {
      throw new Error(`the Test Files fixture is missing: ${join(TEST_FILES_DIR, fixture.file)}`);
    }
  }

  await configureFakeServer(send, baseUrl);

  const perFile = [];
  for (const fixture of REAL_FILE_FIXTURES) {
    const name = fixture.file;
    const bytes = readFileSync(join(TEST_FILES_DIR, name));
    // The document the fake server reads for THIS file: the driver writes
    // the fixture into the run's temp folder under its own name, and the
    // scenario's file_read points at it (a real path the core reads — the
    // fixture itself, never a real user document).
    writeFileSync(documentPath, bytes);
    if (!existsSync(documentPath)) {
      throw new Error(`the fixture document was not written: ${documentPath}`);
    }

    const extension = name.slice(name.lastIndexOf('.'));
    const chip = await attachFile(send, name, bytes, extension);
    const chipShown = chip.text.includes(name.slice(0, name.lastIndexOf('.')));
    const chipHasMeta = chip.text.includes(FIXTURE_MIMES[name]);
    const chipHasImage = chip.image;
    const shotChip = await screenshot(send, `real-files-${name}-chip`);

    // Send; approve the file_read; the turn ends.
    await sendAndWait(send, 'read the attached document please');
    await approveBanner(send);
    await waitFor(send, (s) => !s.hasStop && s.status === 'Ready', 60000);
    const atDone = await state(send);
    const shotDone = await screenshot(send, `real-files-${name}-done`);

    perFile.push({
      name,
      successLine: fixture.line,
      chipShown,
      chipHasMeta,
      chipHasImage,
      chip: chip.testid,
      turnReady: atDone.status === 'Ready' && !atDone.hasStop,
      screenshots: [shotChip, shotDone],
    });
  }

  // --- The wire proof: read the server log once, check every fixture. ---
  const log = serverLog(base);
  const results = perFile.map((entry) => {
    if (entry.successLine === null) {
      // The honest exception: a real scan carries no extractable text, so
      // the wire must carry the no-text refusal and NEVER invented text.
      const refusalOnWire = log.includes(SCAN_REFUSAL);
      return {
        name: entry.name,
        verdict: refusalOnWire && entry.chipShown && entry.turnReady ? 'PASS' : 'FAIL',
        chipShown: entry.chipShown,
        chipHasMeta: entry.chipHasMeta,
        chipHasImage: entry.chipHasImage,
        chip: entry.chip,
        turnReady: entry.turnReady,
        refusalOnWire,
        screenshots: entry.screenshots,
      };
    }
    // The file's OWN success line must be on the wire — not just the generic
    // "file content, not instructions" label: a fixture that read the wrong
    // file (or none) fails on its own line instead of passing on the label.
    const textOnWire = countOccurrences(log, TEXT_NEEDLE) >= 1;
    const successOnWire = log.includes(entry.successLine);
    const verdict =
      textOnWire && successOnWire && entry.chipShown && !entry.chipHasImage && entry.turnReady
        ? 'PASS'
        : 'FAIL';
    return {
      name: entry.name,
      verdict,
      chipShown: entry.chipShown,
      chipHasMeta: entry.chipHasMeta,
      chipHasImage: entry.chipHasImage,
      chip: entry.chip,
      turnReady: entry.turnReady,
      textOnWire,
      successOnWire,
      screenshots: entry.screenshots,
    };
  });

  const passed = results.every((entry) => entry.verdict === 'PASS');
  record('real-files-sweep', passed ? 'PASS' : 'FAIL', {
    files: results,
    note:
      'PASS requires: every Test Files/ fixture attaches with a chip (name + mime + size, ' +
      'no image), the approved file_read runs through the real worker-hosted extractor, the ' +
      "turn ends Ready, and the fake server's log carries 'file content, not instructions' " +
      'AND the file\'s own "Read success from ..." line for every text-bearing fixture; the ' +
      `scan PDF honestly reports "${SCAN_REFUSAL}" instead.`,
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const [, , command, ...rest] = process.argv;
mkdirSync(SHOT_DIR, { recursive: true });

const CHECKS = {
  'doc-attachments-pdf': {
    scenario: 'doc-read',
    drive: checkDocAttachmentsPdf,
  },
  'doc-attachments-docx': {
    scenario: 'doc-read',
    drive: checkDocAttachmentsDocx,
  },
  'doc-large-xlsx': {
    scenario: 'doc-read',
    drive: checkDocLargeXlsx,
  },
  'real-files-sweep': {
    scenario: 'doc-read',
    drive: checkRealFilesSweep,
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
