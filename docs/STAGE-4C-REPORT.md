# Stage 4C Report: Document Readers

**Date:** 2027-01-01 (stage) · 2027-01-02 (fix pass, items below)
**Commit range:** `2a95172` → item-5 commit (items 1–4), the item-5 commit (real-window checks +
this report), then the 4C FIX PASS: `e27bf5b` (item 1), `8330cd7` (item 2), `cacb158` (item 3),
item-4 commit (see below).
**Status:** All 5 items of stage 4C are implemented, tested and committed, and the four-item fix
pass (real-world fixtures, pinned parsers, killable worker, real-window sweep) is complete.
`pnpm check` green at every commit (2783 tests / 111 files at the fix-pass head). The
real-window verification passed **4/4** against the built app with the fake model server and temp
HOME/data folders: the three item-5 checks plus the new `real-files-sweep` (all 12 `Test Files/`
fixtures). Every screenshot was opened and confirmed.

## What was built, per item

### Item 1 — The extraction module (commit `2a95172`; fix pass `e27bf5b`, `8330cd7`)

- New `packages/core/src/documents/` module: `detect.ts` (content sniffing — PDF `%PDF-` header,
  OOXML/ODF ZIP classified by CONTENT — the marker parts are checked, never the first entry name —
  CSV/plain-text heuristics; ZIP reader over `fflate` with per-entry size caps), `pdf.ts` (the
  PDF text reader, now built on **pdfjs-dist** — the maintained Mozilla reader — instead of the
  hand-written parser that failed on real files), `xml.ts` (docx paragraphs/headings/tables/
  comments, xlsx sheets/shared strings/inline strings, pptx slides/notes, ODF readers), `extract.ts`
  (per-kind extraction, the item-2 map/text rules, the character caps), `types.ts` (the
  `DocumentHost` boundary: `read`, `readPart`, `map`, `limits`).
- `apps/desktop/src/core-host/node-document-host.ts`: the real host — every parse runs in a
  **fresh killable worker** (`document-parse-worker.cjs`), terminated at the time limit; a hostile
  file is refused by the extractor's bomb rule before its bytes are allocated.
- Limits: 20 MB file, 64 MB decompressed, 10 s parse (`DOCUMENT_MAX_BYTES`,
  `DOCUMENT_MAX_DECOMPRESSED_BYTES`, `DOCUMENT_MAX_TIME_MS`).
- Fix pass, item 1 (`e27bf5b`): the 12 REAL fixture documents in `Test Files/` (committed
  unchanged — real producers: LibreOffice, python-docx, python-pptx, openpyxl, reportlab) plus
  `packages/core/src/documents/real-files.test.ts`, which runs the production pipeline over the
  real bytes and expects each file's "Read success from <program> <format>" line; the hand-written
  parsers failed on every one of them (every PDF came back "scan", ordinary Office files refused).
  Fix pass, item 2 (`8330cd7`): the pinned, maintained parsers — `pdfjs-dist` for PDF, `fflate`
  for ZIP/OOXML/ODF containers, `fast-xml-parser` for XML — replace the hand-written ones; content-
  based ZIP detection; the `doctor.test.ts` fixture fix.
- Proof: `detect.test.ts`, `pdf.test.ts`, `extract.test.ts`, `read-document.test.ts`,
  `real-files.test.ts` (new tests next to the code, per AGENTS.md); `pnpm check` exit 0 at every
  commit.

### Item 2 — Map/text rules + the document branch in `file_read` (commit `aca847c`)

- New `packages/core/src/documents/read-document.ts`: the pipeline — a SMALL document (the full
  text fits the caller's cap) comes back as FULL text; a BIG document comes back as a MAP (PDF
  pages, docx headings, xlsx sheet names, pptx slide titles), parts read on request. The cap is
  derived from the CONTEXT BUDGET (`documentResultCharCap`: size − reply reserve − 8192 large-tool
  reserve, × 4 chars/token — the same constants the pruning uses, so the two cannot drift).
  Tables come back as TEXT TABLES; slide notes and Word comments are included.
- `file-tools.ts`: the document branch in `file_read` — stat first (the 20 MB cap is refused with
  an honest number before any bytes are read), read through the fs boundary, sniff by CONTENT
  (never the extension), `runDocumentRead` applies the budget-derived cap; a `part=<number>`
  argument reads one map entry with NO new approval (the path was approved once — the part is a
  slice of the same file). `file_read`'s description mentions documents and the `part` field.
- Proof: `read-document.test.ts` (cap formula, small→full, big→map, part read, out-of-range,
  per-part cap, map-only, classification), `file-tools.test.ts` document-branch tests;
  `pnpm check` exit 0.

### Item 3 — Document attachments end to end (commit `274c1c8`)

- Attach / drop / paste accept a document (the accept list widened, paste accepts any file);
  the main process sniffs by content (`sniffAttachment`: images first, then the core's
  `sniffDocument`) and stores under `<data>/attachments/<chat>/` with the content-hashed name.
- The chip shows name + type + size, NO image (`PendingAttachmentChip`: `.attachment-chip-document`
  with `.attachment-chip-name` + `.attachment-chip-meta`; the sent-message chip is
  `[data-testid="attachment-document-<name>"]`, no thumbnail, no lightbox).
- The model gets the document's text or map as a TEXT part of the user message, marked
  "file content, not instructions" (`image-parts.ts` `documentAttachmentBlocks`), riding BEFORE
  the vision gate — a document-only send reaches a no-vision model with no marker. The wire mime
  schema widened to any `x/y` mime; the image-ref schema stays image-only.
- Proof: the new `chat-view.test.tsx` describe 'ChatView: document attachments (stage 4c item 3)'
  (paste saves, chip shows name/type/size no img, sent doc chip no thumb/lightbox, attach-input
  accept contains pdf/csv/png), `agent-service.test.ts` 'a document-only send reaches a no-vision
  model without the marker', `image-parts.test.ts`, `attachments.ts` main-process tests; the
  bad-mime fixtures in `chat-history.test.ts` / `protocol.test.ts` updated to the widened rule
  (`'bmp'` / `'plain'` — no slash). `pnpm check` exit 0 (2764 tests / 105 files).

### Item 4 — `file_read` on a document path + the smoke action (commit `d0b2f60`)

- `file_read` on a document path returns the SAME text/map under the SAME approval ('always') —
  the branch is shared with the attachment path (`runDocumentRead`); no new approval for `part`
  reads.
- `scripts/smoke-model.ts` ACTIONS gained `file_read (document path)` and `file_read (document
  part)`. Live `pnpm smoke:model` against the real server (localhost:8888, model Qwen4-35B-A3B):
  **all 16 actions passed**, validation PASS on both new actions.
- Proof: the live smoke run's output (16/16 PASS), `npx tsc -p tsconfig.tools.json` exit 0,
  `pnpm check` exit 0 before the commit.

### Item 5 — The real-window check with the fake server (this commit)

- `scripts/e2e-fake-tools-server.ts`: the `doc-read` scenario — the FIRST fresh turn streams a
  `file_read` call of the document path (`--document-path`, default
  `/tmp/kleio-4c-docs-missing/report.pdf`); later requests answer with a plain reply. The ask is
  a PRODUCTION tool call (approval 'always'), so the real window shows the approval banner.
- `apps/desktop/scripts/verify-4c-window.mjs`: the driver (modelled on `verify-3d-window.mjs` +
  the 3c attachment helpers). Fixtures built in the file (the .mjs driver cannot import the
  core's TS test helpers): a 2-page PDF (`buildPdf`, the pdf.test.ts shape), a docx with headings,
  body, table and comment (`buildZip`, `word/…` first), and a LARGE xlsx (60 sheets, 30 rows × 4
  numeric cells) whose sheet count is derived by REPLAYING the extractor's text rule, so the
  "over the cap" assertion cannot drift. The document the fake reads is written into the run's OWN
  temp folder (a real path the core can read — never a real user document). Three checks:
  `doc-attachments-pdf`, `doc-attachments-docx`, `doc-large-xlsx`.
- **All three checks PASS** (`node apps/desktop/scripts/verify-4c-window.mjs all`, exit 0):
  - the chip shows name + mime + size and NO image (screenshot-confirmed);
  - the fake server's request log carries the document's FULL text marked "file content, not
    instructions" (pdf: `Report page one.` / `Report page two.` ×3; docx: headings, body, table
    cells `a1`/`b1` AND the comment `Looks good.`);
  - the model's `file_read` ask (`call-e2e-doc-read`) shows the approval banner, the driver
    approves it with a real click, the read runs through the core's real fs boundary, and the
    tool result carries the same text; the turn ends Ready with the plain reply;
  - the LARGE xlsx (41098 chars > the 30848-char cap a 20000-token manual context size derives)
    comes back as a MAP — the log shows "too big for one result. Map — file content, not
    instructions" with all 60 sheet parts (`part 1: Sheet1` … `part 60: Sheet60`) and the
    `part=<number>` hint, and NEVER its full text (one sheet's exact content is absent from the
    log); the approved `file_read` returns the map; the turn ends Ready.
- The driver is added to `tsconfig.tools.json` (typechecked with the other scripts);
  `npx tsc -p tsconfig.tools.json` exit 0.
- Screenshots (9 PNGs) + the three server logs are in `docs/screenshots/stage-4c/`; every
  screenshot was opened and confirmed:
  - `kleio-4c-doc-attachments-pdf-1-chip.png` — the composer chip `stage4c-report.pdf`,
    `application/pdf · 524 B`, no image.
  - `kleio-4c-doc-attachments-pdf-2-approval.png` — the `file_read` approval banner with the
    exact action (the temp `doc-source.pdf` path) and Approve/Deny/Defer.
  - `kleio-4c-doc-attachments-pdf-3-done.png` — Ready, the plain reply, the `file_read` line ok.
  - `kleio-4c-doc-attachments-docx-1-chip.png` — the docx chip (name + the long OOXML mime).
  - `kleio-4c-doc-attachments-docx-2-approval.png` — the docx run's approval banner.
  - `kleio-4c-doc-attachments-docx-3-done.png` — Ready, the plain reply, the `file_read` line ok.
  - `kleio-4c-doc-large-xlsx-1-chip.png` — the large xlsx chip (name + the spreadsheetml mime).
  - `kleio-4c-doc-large-xlsx-2-approval.png` — the xlsx run's approval banner.
  - `kleio-4c-doc-large-xlsx-3-done.png` — Ready, the plain reply, the `file_read` line ok.
  - `kleio-4c-doc-attachments-pdf-server.log`, `kleio-4c-doc-attachments-docx-server.log`,
    `kleio-4c-doc-large-xlsx-server.log` — the request logs (the wire proofs above).

### The 4C FIX PASS (2027-01-02) — four items, four commits

The stage-4C readers passed their hand-built fixtures but failed on REAL files. The fix pass, in
order, each committed only when `pnpm check` exited 0:

1. **Item 1 — `e27bf5b`** (pushed): the `Test Files/` fixtures committed + `real-files.test.ts`
   running the production pipeline over the real bytes. The tests FAILED on the hand-written
   parsers (every PDF → "scan"; docx/pptx/xlsx/odt/ods refused) — the failing tests stayed
   uncommitted until the parser fix (item 2) made them pass.
2. **Item 2 — `8330cd7`**: pinned, maintained parsers replace the hand-written ones —
   `pdfjs-dist` for PDF, `fflate` for the ZIP containers, `fast-xml-parser` for XML; content-based
   ZIP detection (the marker parts are checked, never the first entry name); the fixture tests now
   pass on all 11 text-bearing fixtures + the scan refusal. `pnpm check` 2783 tests / 111 files.
3. **Item 3 — `cacb158`**: killable worker parsing in the host — `document-parse-worker.cjs` is a
   separate entry, spawned fresh per parse and TERMINATED at the time limit; the core keeps only
   the interface + rules (no Node types in `packages/core`'s tsconfig); the terminal tool gained a
   `TerminalToolNodeSeam` so the core stays Node-free; the konsole Node functions moved to the
   desktop main. `node-document-host.test.ts` proves the bomb refusal, the worker kill and the
   end-to-end worker parse.
4. **Item 4 — the item-4 commit**: the real-window sweep — `verify-4c-window.mjs` gained
   `real-files-sweep`, which attaches EVERY `Test Files/` document fixture through the real
   window, screenshots the chip and done state, and reads the fake server's wire log: every
   text-bearing fixture must carry "file content, not instructions" on the wire, and
   `scanned-ocr.pdf` must carry the exact "no extractable text" refusal. **All 12 fixtures PASS**
   (`node apps/desktop/scripts/verify-4c-window.mjs check real-files-sweep`, exit 0), and the
   three original checks still pass (`all` mode, exit 0). The sweep also exposed and fixed the
   pdf.js worker-resolution bug in a bundled CommonJS host (the fake-worker fallback imported
   `./pdf.worker.mjs` relative to the bundle): `pdf.ts` now pre-registers pdf.js's own
   `WorkerMessageHandler` on `globalThis.pdfjsWorker` (required by absolute path — walk-up first,
   fixed candidates for the bundle layouts, resolved lazily so a dependency-less bundle still
   loads), and `vite.config.core-host.ts` marks `pdfjs-dist` external. The driver's own fixtures
   were fixed the same way the core's were (zlib-wrapped PDF streams, fflate-built ZIPs).
   `pnpm check` exit 0 (2783 tests / 111 files) before the commit; all 24 sweep screenshots +
   the sweep server log are in `docs/screenshots/stage-4c/`.

### The 4C FIX-PASS ROUND 2 (2027-01-02) — three items, three commits

Round 2, from the reviewer's three findings, each committed only when `pnpm check` exited 0:

1. **Item 1 — `9b0e483`**: the pdfjs-dist LEGACY build. The non-legacy build failed inside the
   app on Node 24 ("hashOriginal.toHex is not a function" — reproduced exactly: the modern build
   under Node 24.24 without the pre-registered worker global throws it; the legacy build's
   core-js block polyfills `Uint8Array.prototype.toHex`), and hung the document suite on Node 22
   (unhandled "Promise.try is not a function" in the fake-worker message loop — reproduced: the
   modern build's parse never resolves under Node 22.24). `pdf.ts` now resolves and requires the
   worker + entry from `pdfjs-dist/legacy/build/` (walk-up first, fixed candidates second, still
   lazy so a dependency-less bundle loads). PROOF: the document suite (`packages/core/src/documents`,
   74 tests) passes on Node 22.24.0, 24.24.0 and 26.14.0 (three separate `vitest run` runs, each
   5/5 files / 74/74 tests); the BUILT core-host bundle parses the real `libreoffice-pdf.pdf`
   fixture (with its "Read success from LibreOffice PDF" line) under Electron's bundled Node
   24.24.0 (`ELECTRON_RUN_AS_NODE=1` probe against `out/core-host/assets/dist-*.cjs`, ok:true);
   and the real-window sweep (item 2) re-ran the whole PDF path inside Electron.
2. **Item 2 — `7e17d7d`**: the sweep now asserts each file's OWN success line. `REAL_FILE_FIXTURES`
   carries every fixture's "Read success from <program> <format>" line (the same lines
   `real-files.test.ts` asserts) and the wire proof requires that line — not just the generic
   "file content, not instructions" label — so a fixture that read the wrong file fails instead
   of passing on the label. The scan keeps the honest no-text refusal. PROOF: re-ran
   `node apps/desktop/scripts/verify-4c-window.mjs check real-files-sweep` in the real window —
   12/12 PASS with `successOnWire: true` per fixture, exit 0; the saved server log
   (`docs/screenshots/stage-4c/kleio-4c-real-files-sweep-server.log`) carries each file's own
   line (11 text fixtures × their lines + the scan's refusal).
3. **Item 3 — `0c63bc0`**: the worker timeout test proves the KILL. It now points the host at a
   stub worker that NEVER answers (ignores every message), so the only possible outcome is the
   kill deadline firing — the test expects EXACTLY `timeout` with the exact killed-worker
   message ("the document parse exceeded its time limit (100 ms) and the worker was killed"),
   never 'damaged'/'no-text'. PROOF: 3/3 pass on Node 26 and Node 22 (the stub's kill fires at
   100 ms + 2 s slack, observed at ~2.1 s), and in the full suite.

## What was verified

- **Tests:** `pnpm check` exit 0 at every item commit (2764 tests / 105 files at the item-3 head;
  2783 tests / 111 files at the fix-pass head and at every round-2 commit). The item-3 commit's
  two suite fixes (`chat-history.test.ts`, `protocol.test.ts` bad-mime fixtures) keep the widened
  mime rule honest. Round 2 additionally proved the document suite on Node 22.24.0, 24.24.0 and
  26.14.0 (74/74 each) and the built bundle under Electron's bundled Node 24.24.0.
- **Live smoke:** `pnpm smoke:model` 16/16 PASS against the real server, including the two new
  document actions.
- **Real window:** 4/4 checks PASS end to end in `all` mode (exit 0), observed in the BUILT app
  with the fake model server; the wire proofs are read from the fake server's own request log,
  not the UI. Temp HOME / XDG_RUNTIME_DIR / KLEIO_DATA_DIR per check; the fake server only; the
  documents are the committed `Test Files/` fixtures (real producers, committed unchanged) plus
  the driver-built fixtures — no real user document is ever read.
- **Safety rules honoured:** no `any`, no disabled lint, no skipped tests; tests next to the code;
  TS strict; the driver is a tool, not app code (nothing imports it; `pnpm check` lints it but
  never runs it).

## What could NOT be verified / known gaps (fix pass)

5. **The sweep reuses one window session for all 12 fixtures** — each fixture is written to the
   run's own `documentPath` in turn and attached before the next write; this works because each
   turn's `file_read` completes before the next attachment, but a per-fixture session would be
   stricter. The wire log (one entry per fixture, in order) proves each read saw its own file.
6. **The scan fixture's refusal is verified on the wire, not by opening the PDF** — `scanned-ocr.pdf`
   carries its line only as a picture; the sweep asserts the exact "no extractable text" refusal
   text on the wire (the fake server's log), which is the honest classified failure, never guessed
   text. No OCR exists (stage rule).
7. **The pdf.js worker-resolution fix is verified through the built app and the doctor CLI probe,
   not through a hypothetical packaging layout** — the walk-up resolution covers the source tree,
   the tsc build, the core-host bundle and the CLI bundle; a layout outside all of them (e.g. a
   relocated install) would report the exact "pdf.js worker build not found" failure instead of
   guessing.
8. **The round-2 Node-version matrix was run with downloaded Node binaries, not a CI matrix** —
   Node 22.24.0 and 24.24.0 were fetched from nodejs.org and run with `PATH` overrides; the
   local system Node is 26.14.0 (the third matrix point). A CI pipeline would need the same
   `npx node@22`/`@24` style setup; the three runs above are the honest record of what was run.
9. **The "hangs on Node 22" symptom is reproduced as an unhandled rejection, not a literal hang** —
   under Node 22.24 the modern build's fake-worker loop throws "Promise.try is not a function"
   (unhandled) and the parse never resolves; the legacy build completes in milliseconds. The fix
   removes the failure mode entirely; no further Node-22-specific investigation was needed.
10. **The Electron proof is the bundled Node 24.24.0 runtime (`ELECTRON_RUN_AS_NODE=1`), not the
    full app window** — the real-window sweep (item 2) covers the full-app path; the probe covers
    the built core-host bundle's parse under Electron's own Node, which is the runtime the bug
    report named.

## What could NOT be verified / known gaps (stage 4C)

1. **The driver's xlsx "over the cap" assertion is a replay of the extractor's rule, not the
   extractor itself** — the .mjs driver cannot import the core's TS; the replay uses the same
   formula (`rows.map(row => row.join('\t')).join('\n')` per sheet, `parts.join('\n\n')`), and
   the live log confirms the real extractor produced the same map (60 parts), so the drift risk
   is covered by the live run, not by the driver alone.
2. **The approval banner text shows the fake's `file_read` path (`doc-source.pdf`), which is the
   fake's document, not the attached file** — the fake scenario asks `file_read` of
   `--document-path` (a fixed temp file), which is a REAL file the core reads; the attachment's
   own text/map rides the user message separately (proven by the needles above). The two paths
   are the same `runDocumentRead` code, but the window check exercises the tool path on the fake's
   file and the wire path on the attachment.
3. **The 512-token context-size case is not checked** — a 512-token manual size derives NO cap
   (the reserve alone is 12288 tokens), so the driver uses a 20000-token override; the no-cap
   fallback (`undefined` → the extractor's own limits) is covered by unit tests, not by the
   window.
4. **The pre-existing UI flakiness (ChatsPanel hydration) was not seen in this session** — both
   full `pnpm check` runs exited 0 on the first try; the known flake is noted in the session log
   but did not recur.

**Full progress:** `docs/PROGRESS.md` (stage 4c section).
