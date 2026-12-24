# Stage 2I Report: settings and prompt fix pass

**Date:** 2026-12-24
**Commit range:** `5b02737` → this commit (6 commits: the 5 item commits + this report)
**Status:** Complete. All 6 items implemented, tested, committed. Items 1–4 verified with unit/wire tests; item 5 verified in the REAL window (all 7 checks PASS, screenshots + server logs in `/tmp/kleio-2i-shots/`, overridable with `KLEIO_2I_SHOT_DIR`).

Stage 2i is a small fix pass on top of stage 3a: six items — the wide two-pane settings layout, the large system-prompt box with default-when-never-saved semantics, the two-layer system prompt, a readable rules row, a real-window verification driver for all of it, and this report. The pass touches settings UI, prompt layering, CSS and tests; it changes no design decision (decision 028 is amended with two sections recording the new semantics — see item 3).

**Safety statement:** every window scenario ran in a fresh temp HOME / XDG_RUNTIME_DIR / KLEIO_DATA_DIR (`mkdtemp`); only the fake tools server was used (no real model server was ever contacted); no real user settings or database was touched; nothing was pushed.

## The 6 items

### Item 1: Settings wide two-pane layout (commit `5b0273723a40afbbada5b218ec58e8baae68a2e1`)

The settings overlay became a wide two-pane panel: a left nav (`data-testid="settings-nav"`) with six sections in order — Connection, Models, Terminal, System Prompt, Rules, System Checks (nav buttons `data-testid="settings-nav-button-<id>"`) — and a right content pane (`data-testid="settings-content"`) that is the only scroller. Card width `min(1100px, 94vw)`, `max-height: 86vh` kept, footer unchanged.

- The sections were extracted into components (`ModelsSection`, `TerminalSection`, `SystemPromptSection`, `RulesSection`, `SystemChecksSection`) to respect Biome's complexity limits — an extraction, not a redesign.
- **Tests:** the pinned contracts in `apps/desktop/src/renderer/settings-layout.test.ts` were updated DELIBERATELY — extended, not deleted — plus a two-way class↔CSS check; the driver contract `.settings-form label:nth-of-type(1) input` === Base URL is now pinned by a new unit test. `settings-layout.test.ts` 4→7, `settings.test.tsx` 74→81.
- `pnpm check` at this commit: 64 files, **1574 tests** green.
- **Window proof:** check `settings-wide` and `settings-scrolls` (item 5).

### Item 2: Large system-prompt box, default-when-never-saved, exact saved value (commit `8e8bb2060c84896be9050c5e6536af9dabf6574a`)

The System Prompt section's textarea is now `rows=12` with `.settings-system-prompt { min-height: 240px; resize: vertical }`, declaration-pinned by a test.

- `DEFAULT_SYSTEM_PROMPT` is exported from `packages/protocol/src/connection.ts`, so the UI and the core share ONE constant within the import boundaries (DESIGN.md §3).
- **Semantics (three cases, all tested):** never-saved (`undefined`) → the default text is sent; saved empty (`""`) → NO global layer is sent; saved non-empty → the saved value is sent verbatim.
- **Two real gaps fixed:** `startupSettingsCommand` (`apps/desktop/src/main/index.ts`) and the core's `applySettings` (`agent-service.ts`) previously DROPPED `systemPrompt` — a saved prompt never reached the wire. Both now carry it.
- **Proof:** wire tests through a real `node:http` recording server via the real `clientFor` path prove cases (a)/(b)/(c) exactly. `pnpm check`: 64 files, **1582 tests**.
- **Window proof:** checks `prompt-box-large`, `fresh-profile-default-prompt`, `saved-custom-prompt-verbatim`, `saved-empty-no-global` (item 5).

### Item 3: Two-layer system prompt (commit `2c2adb06ee8683b6b983a264d827cb1736b31662`)

- Built-in constant `DEFAULT_AGENT_SYSTEM_PROMPT = "You are Kleio, the user's main assistant."` in `packages/core/src/agent/agent-service.ts` — NOT configurable, no Settings field; it moves into the Kleio character card in stage 5.
- `systemPromptLayersFor(config)` is the single layering seam: `[global?]` then `[agent]`. `runTurn` gained a `systemLayers` option; `initialMessages` unshifts the layers in order. **Wire order: global → agent → tools field → messages.**
- `docs/decisions/028-global-system-prompt.md` was amended with two sections: the item-2 semantics (superseding "empty sends nothing") and the two-layer rule + order.
- **Proof:** wire tests (a)–(d), including "changed global changes only the first layer" and "global never names the agent". Honest note on (d): the default text names the program "Kleio Atelier" per spec and delegates the agent's name to the character, so (d) asserts a neutral custom global contains no "Kleio" and that the default layer does not claim the agent role. `pnpm check`: 64 files, **1587 tests**.
- **Window proof:** checks `fresh-profile-default-prompt`, `saved-custom-prompt-verbatim`, `saved-empty-no-global` read the real wire (item 5).

### Item 4: Readable rules row (commit `ec4d5462091d866bf0e478cac768d8244ab7740b`)

CSS-only, in `apps/desktop/src/renderer/styles.css`:

- `.rule-row` — flex with 10px gaps.
- `.rule-tool` — a chip: `background: var(--panel-2)`, border, `padding: 2px 8px`, `border-radius: 999px`, `flex-shrink: 0`.
- `.rule-words` — monospace via a new `:root` `--font-mono`, `flex: 1`, `min-width: 0`, ellipsis.
- `.rule-decision` — a bordered pill label; `.rule-always` → `--ok`, `.rule-never` → `--danger`.
- `.rule-broad-warning`, `.rule-row-buttons`, `.rule-editor*` styled.

- **Tests:** a declaration test plus a unit test assert SEPARATE elements (chip text === the tool name, monospace words, an "Always"/"Never" label). All driver contracts (`rule-row-*`, `rule-words`, `rule-decision`, `rule-editor-*`, `rule-save-*` test ids) are preserved. `pnpm check`: 64 files, **1589 tests**.
- **Window proof:** check `rules-row-readable` (item 5).

### Item 5: Real-window verification (commit `67813a0448dc87de1d669f95959ee57abcfde134`)

New driver `apps/desktop/scripts/verify-2i-window.mjs`, on the decision-019 discipline: fresh temp HOME / XDG_RUNTIME_DIR / KLEIO_DATA_DIR per scenario, the fake tools server only, real `Input.dispatchMouseEvent`/`Input.dispatchKeyEvent` only (never `element.click()`), `Runtime.evaluate` for state, screenshots + server.log copies. Added to `tsconfig.tools.json`.

**Run:** `pnpm run build && node apps/desktop/scripts/verify-2i-window.mjs all`. Screenshots default to `/tmp/kleio-2i-shots` (env `KLEIO_2I_SHOT_DIR`). **All 7 checks PASS** on the final full run:

| Check                          | Result | Key measurements (observed)                                                                                                                          |
| ------------------------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settings-wide`                | PASS   | card width 1034px ≥ 900 of `innerWidth` 1100; nav left of content; six sections in order; content pane `overflow-y: auto`; card visible              |
| `settings-scrolls`             | PASS   | real wheel event moved `scrollTop` 0 → 364.7; nav/card/header/footer rects unchanged                                                                 |
| `prompt-box-large`             | PASS   | textarea 240px ≥ 200; `resize: vertical`; vs the 28px connection input                                                                               |
| `fresh-profile-default-prompt` | PASS   | saved `settings.json` keys `["provider","model"]` — no `systemPrompt`; wire msg0 = the default prompt, msg1 = the agent constant, msg2 = user "hi"   |
| `saved-custom-prompt-verbatim` | PASS   | msg0 === `"You are a pirate. Arr."` exactly; msg1 = the agent constant                                                                               |
| `saved-empty-no-global`        | PASS   | persisted `systemPrompt: ""`; msg0 IS the agent constant — no system message before it                                                               |
| `rules-row-readable`           | PASS   | rule created through the real approval → Always → rule-dialog flow; chip "terminal", monospace words, "Always" label; gaps 10px/10px ≥ 4; no overlap |

Screenshots: `kleio-2i-01-settings-wide.png`, `02-scroll-before.png`, `03-scroll-after.png`, `04-prompt-box-large.png`, `05-fresh-default-chat.png`, `06-custom-prompt-chat.png`, `07-empty-prompt-chat.png`, `08-run-banner-always.png`, `09-rules-list.png`, `10-rule-row-geometry.png`; the fake-server logs are copied into the shots dir.

**First-run driver failures (all driver-side, fixed in the driver, no product change):** unknown scenario name `fixpass` → used the existing `plain`/`rules-manage` scenarios; `term-open-run`'s first ask is the terminal OPEN (no Always button) → check 7 uses `rules-manage`; the scroll pane did not overflow with an empty textarea → the check measures the tall Connection section first; textarea clearing needed Ctrl+A + Backspace with text `"\b"` (a bare CDP Delete does not delete a selection in a Chromium textarea); `parseLastRequest` initially read the title call → now filters by request shape.

### Item 6: This report + PROGRESS.md update (this commit)

`docs/STAGE-2I-REPORT.md` (this file) and the "Stage 2i fix pass" entry in `docs/PROGRESS.md`. This commit's hash is the HEAD of `main` after it lands (a commit cannot contain its own hash).

## Items table

| #   | Item                                        | Commit      | Test proof                                                        | Window proof / screenshot                                                                                   |
| --- | ------------------------------------------- | ----------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 1   | Settings wide two-pane layout               | `5b02737`   | settings-layout 4→7, settings.test 74→81; two-way class↔CSS check | `settings-wide`, `settings-scrolls` (shots 01–03)                                                           |
| 2   | Large prompt box + default-when-never-saved | `8e8bb20`   | declaration pin; real `node:http` wire tests (a)/(b)/(c)          | `prompt-box-large`, `fresh-profile-default-prompt`, `saved-custom-prompt-verbatim`, `saved-empty-no-global` |
| 3   | Two-layer system prompt                     | `2c2adb0`   | wire tests (a)–(d) incl. layer isolation and the agent-role check | msg0/msg1 order proven by the three prompt checks (shots 05–07)                                             |
| 4   | Readable rules row                          | `ec4d546`   | declaration test + unit test (separate elements)                  | `rules-row-readable` (shots 08–10)                                                                          |
| 5   | Real-window verification                    | `67813a0`   | driver added to `tsconfig.tools.json`                             | ALL 7 CHECKS PASS (10 screenshots + server logs in `/tmp/kleio-2i-shots/`)                                  |
| 6   | Report + PROGRESS                           | this commit | `pnpm check` green at this commit                                 | —                                                                                                           |

## What I ran and saw

`pnpm check` after each item commit (64 test files every time):

| Commit    | Item | `pnpm check` tests |
| --------- | ---- | ------------------ |
| `5b02737` | 1    | 1574 passed        |
| `8e8bb20` | 2    | 1582 passed        |
| `2c2adb0` | 3    | 1587 passed        |
| `ec4d546` | 4    | 1589 passed        |

Test-count progression across the pass: **1564 → 1574 → 1582 → 1587 → 1589** (baseline: stage 3a close).

The final driver run — `pnpm run build && node apps/desktop/scripts/verify-2i-window.mjs all` — exited 0 with **7/7 PASS** (the table in item 5 above), with the key measurements observed via `Runtime.evaluate` on the real window: card 1034px of innerWidth 1100, scrollTop 0 → 364.7 on a real wheel event with all surrounding rects unchanged, the 240px/vertical-resize textarea vs the 28px connection input, the three wire-message shapes for the never-saved / custom / empty prompt cases, and the rules-row chip/monospace/label geometry with ≥ 4px gaps.

At this documentation commit `pnpm check` was re-run to confirm the tree is still green (docs do not affect it): **1589 tests in 64 files, all passing**.

## What I could not verify

1. **Check 4's default-prompt assertion is a LOG-TRUNCATED match.** The fake tools server truncates logged message content at 200 chars (`scripts/e2e-fake-tools-server.ts`, `describeHistory` ~line 833) and the default prompt is longer, so the driver asserts the logged text equals the constant's first 197 chars + `"..."`. Full character-for-character equality of the default prompt on the wire is pinned by the UNIT tests (the protocol constant + the agent-service wire test (a)), not by the window log. Checks 5 and 6 ARE exact — those strings are short.
2. **The background title call was excluded from the wire assertions.** The title request (stage 3a item 6) fires after each turn; the driver parses the LAST turn request and reports `titleRequestCount` separately, so the assertions read only the chat turn's request shape.
3. **jsdom has no layout engine.** Real-window geometry and pixels are proven only by the driver's `Runtime.evaluate` measurements + screenshots; the declaration tests prove the CSS declarations exist, not that a browser renders them at those numbers. The driver is what bridges that gap for the seven checks.
4. **No real model server was ever contacted** — fake model only, per the pass's safety rule. The real-Studio end-to-end (stage 2d item 3) remains pending, user-run by hand.
5. **No real user settings/database was touched** — every scenario used `mkdtemp` temp dirs.
6. **`startupSettingsCommand` has no direct unit test** — there is no `apps/desktop/src/main/index.test.ts`. Its fixed behaviour is covered indirectly: the core `applySettings` wire test and the main settings-store file test, plus the window check `fresh-profile-default-prompt` which exercises the real startup path end to end.
7. **Cleanup note:** six temp dirs from the FIRST failed driver run remain in `/tmp` (`/tmp/kleio-2i-*-…`, fake-server data only). They are harmless; they were left rather than deleted mid-session.

## Closing

Nothing was pushed (AGENTS.md). The working tree was clean at `67813a0` when this report was written; the report and the PROGRESS.md update are this pass's final commit.

## After the fix pass: merge + format follow-up

After the fix-pass commits landed, the branch was merged with `origin/main` (merge commit `dcaa648ca3b7c3cc083e93cae3eebe582de9baa9`), bringing in `756708b267cf368b298a9d514da05ec522f3b8c5` and `c6670380128cb51fb2ee85893aa33d0d5e44b2c4` (chat state / character docs). `c667038` introduced a biome table-format violation in `docs/DESIGN.md`, fixed by formatting-only follow-up commit `a06817c9b367400fa18741282a76cd5d3f6bbd7b`. Everything was pushed (`origin/main` == local `main` at `a06817c`).
