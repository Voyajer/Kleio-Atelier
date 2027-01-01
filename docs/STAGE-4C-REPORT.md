# Stage 4C Report: Document Readers

**Date:** 2027-01-01
**Commit range:** `2a95172` → item-5 commit (items 1–4), plus the item-5 commit (real-window
checks + this report)
**Status:** All 5 items of stage 4C are implemented, tested and committed. `pnpm check` green at
every item commit (typecheck clean, lint 0 errors, tests green — 2764 tests / 105 files at the
item-3 head; the item-4 and item-5 commits add only test/tooling files and scripts, no runtime
code). The real-window verification passed **3/3** against the built app with the fake model
server and temp HOME/data folders (item 5). Every screenshot was opened and confirmed.

## What was built, per item

### Item 1 — The extraction module (commit `2a95172`)

- New `packages/core/src/documents/` module: `detect.ts` (content sniffing — PDF `%PDF-` header,
  OOXML ZIP classified by its FIRST entry name, ODF mimetype, CSV/plain-text heuristics; ZIP
  reader with central-directory parsing), `pdf.ts` (a built-in PDF text parser: page tree,
  FlateDecode streams, `Tj`/`TJ` operators, literal-string and hex-string decoding, encrypted-PDF
  refusal), `xml.ts` (docx paragraphs/headings/tables/comments, xlsx sheets/shared strings/inline
  strings, pptx slides/notes, ODF readers), `extract.ts` (per-kind extraction, the item-2 map/text
  rules, the character caps), `types.ts` (the `DocumentHost` boundary: `read`, `readPart`, `map`,
  `limits`).
- `apps/desktop/src/core-host/node-document-host.ts`: the real host — `node:zlib`
  `inflateRawSync` with `maxOutputLength` enforced INSIDE the call (a decompression bomb is
  refused by zlib before it grows past the cap), built-in JavaScript only, no external parsing
  dependency.
- Limits: 20 MB file, 64 MB decompressed, 10 s parse (`DOCUMENT_MAX_BYTES`,
  `DOCUMENT_MAX_DECOMPRESSED_BYTES`, `DOCUMENT_MAX_TIME_MS`).
- Proof: `detect.test.ts`, `pdf.test.ts`, `extract.test.ts`, `read-document.test.ts` (new tests
  next to the code, per AGENTS.md); `pnpm check` exit 0.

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

## What was verified

- **Tests:** `pnpm check` exit 0 at every item commit (2764 tests / 105 files at the item-3 head;
  items 4–5 add test/tooling files and scripts only). The item-3 commit's two suite fixes
  (`chat-history.test.ts`, `protocol.test.ts` bad-mime fixtures) keep the widened mime rule
  honest.
- **Live smoke:** `pnpm smoke:model` 16/16 PASS against the real server, including the two new
  document actions.
- **Real window:** 3/3 checks PASS end to end in `all` mode (exit 0), observed in the BUILT app
  with the fake model server; the wire proofs are read from the fake server's own request log,
  not the UI. Temp HOME / XDG_RUNTIME_DIR / KLEIO_DATA_DIR per check; the fake server only; the
  documents are fixtures built in the driver — no real user document is ever read.
- **Safety rules honoured:** no `any`, no disabled lint, no skipped tests; tests next to the code;
  TS strict; the driver is a tool, not app code (nothing imports it; `pnpm check` lints it but
  never runs it).

## What could NOT be verified / known gaps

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
