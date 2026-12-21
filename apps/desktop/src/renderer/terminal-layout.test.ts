// @vitest-environment node
/**
 * The terminal workspace's layout contract, checked against the stylesheet
 * that implements it (stage 2c item 4, decision 016).
 *
 * Same pattern as `chat-layout.test.ts` and `settings-layout.test.ts`: jsdom
 * computes no geometry, so nothing here can prove the workspace sized itself
 * correctly. What these tests prove is that the declarations the arrangement
 * depends on are present, on the selectors the components actually render,
 * and coherent — so a regression in the CSS fails here even though nothing in
 * the DOM changed. DESIGN.md §3 forbids `ui` from importing the desktop
 * renderer, so the assertions live next to the stylesheet.
 *
 * The DOM half — that the tab strip and pane really carry these classes — is
 * in `packages/ui/src/features/terminal/terminal-tabs.test.tsx`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const stylesheetPath = fileURLToPath(new URL('./styles.css', import.meta.url));
const stylesheet = readFileSync(stylesheetPath, 'utf8');
/**
 * Every rule in the file as `{ selector list, declarations }`, with comments
 * and newlines stripped. Parsed rather than searched with `indexOf` because a
 * selector can be one member of a list; comments are removed FIRST so a
 * `/* … { … }` comment is never mistaken for a rule body.
 */
interface Rule {
  selectors: string[];
  declarations: string[];
}

const withoutComments = stylesheet.replace(/\/\*[\s\S]*?\*\//g, '');

const rules: Rule[] = [...withoutComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
  selectors: (match[1] ?? '')
    .split(',')
    .map((part) => part.trim().replace(/\s+/g, ' '))
    .filter((part) => part.length > 0),
  declarations: (match[2] ?? '')
    .split(';')
    .map((declaration) => declaration.trim().replace(/\s+/g, ' '))
    .filter((declaration) => declaration.length > 0),
}));

/** The declarations of the FIRST rule that lists `selector`, spaces collapsed. */
function rule(selector: string): string[] {
  const found = rules.find((entry) => entry.selectors.includes(selector));
  if (!found) throw new Error(`no rule for ${selector} in styles.css`);
  return found.declarations;
}

function has(selector: string, declaration: string): boolean {
  return rule(selector).includes(declaration);
}

/** True when some rule's selector list contains `selector`. */
function definesRule(selector: string): boolean {
  return rules.some((entry) => entry.selectors.includes(selector));
}

/**
 * Every class the terminal side renders, as it appears in `styles.css`. Kept
 * here as the single list both directions of the divergence check read, so
 * the two cannot drift from each other (the stage 1.6 item 5 lesson).
 */
const TERMINAL_SELECTORS = [
  // App.tsx: the row that holds the chat and, when open, the workspace.
  '.app-main-row',
  // TerminalView.tsx
  '.terminal-view',
  // TerminalTabs.tsx
  '.terminal-tabs',
  '.terminal-tab',
  '.terminal-tab-active',
  '.terminal-tab-label',
  '.terminal-tab-sudo',
  '.terminal-tab-closed',
  // TerminalPane.tsx
  '.terminal-pane',
];

describe('terminal workspace layout (stage 2c item 4)', () => {
  it('gives the workspace its own space in the row, without pushing the chat out', () => {
    // The row is the arrangement the workspace lives in: a flex row that can
    // give up space. Without `min-height: 0` the row refuses to shrink and
    // the window grows past the viewport (the item-4/item-5 failure mode).
    expect(has('.app-main-row', 'display: flex')).toBe(true);
    expect(has('.app-main-row', 'flex-direction: row')).toBe(true);
    expect(has('.app-main-row', 'flex: 1')).toBe(true);
    expect(has('.app-main-row', 'min-height: 0')).toBe(true);
    expect(has('.app-main-row', 'min-width: 0')).toBe(true);
    // The workspace is a column: strip on top, pane filling the rest.
    expect(has('.terminal-view', 'display: flex')).toBe(true);
    expect(has('.terminal-view', 'flex-direction: column')).toBe(true);
    expect(has('.terminal-view', 'flex: 1')).toBe(true);
    expect(has('.terminal-view', 'min-height: 0')).toBe(true);
    expect(has('.terminal-view', 'min-width: 0')).toBe(true);
  });

  it('lets the pane take the remaining space and lets xterm own the viewport', () => {
    // `flex: 1` + `min-height: 0` is the house pattern for the box that fills
    // what is left (`.messages`, `.settings-form-fields`): without
    // `min-height: 0` the pane refuses to shrink and the tab strip is pushed
    // off the top of the workspace.
    expect(has('.terminal-pane', 'flex: 1')).toBe(true);
    expect(has('.terminal-pane', 'min-height: 0')).toBe(true);
    // The pane CLIPS, never scrolls: xterm owns its own viewport and
    // scrollback, so a second scroller here would fight it.
    expect(has('.terminal-pane', 'overflow: hidden')).toBe(true);
    // The belt-and-braces half: xterm's DOM must never widen the row.
    expect(has('.terminal-pane', 'min-width: 0')).toBe(true);
  });

  it('keeps the tab strip on one line and out of the horizontal fight', () => {
    // The strip is a fixed-height band: it must not grow with the terminals
    // (the cap keeps the count small, but the band must not push the pane).
    expect(has('.terminal-tabs', 'display: flex')).toBe(true);
    expect(has('.terminal-tabs', 'flex-direction: row')).toBe(true);
    expect(has('.terminal-tabs', 'flex-shrink: 0')).toBe(true);
    // When the strip outgrows the window it scrolls horizontally HERE, not
    // by widening the row.
    expect(has('.terminal-tabs', 'overflow-x: auto')).toBe(true);
    expect(has('.terminal-tabs', 'overflow-y: hidden')).toBe(true);
    // A tab is a fixed-size chip: it may not be squeezed by a long strip.
    expect(has('.terminal-tab', 'flex-shrink: 0')).toBe(true);
    expect(has('.terminal-tab', 'max-width: 180px')).toBe(true);
    // The label clips to one line instead of widening the chip.
    expect(has('.terminal-tab-label', 'white-space: nowrap')).toBe(true);
    expect(has('.terminal-tab-label', 'overflow: hidden')).toBe(true);
    expect(has('.terminal-tab-label', 'text-overflow: ellipsis')).toBe(true);
    expect(has('.terminal-tab-label', 'min-width: 0')).toBe(true);
  });

  it('styles every class the terminal side renders, and no class it does not', () => {
    // The divergence check, asserted in BOTH directions (the stage 1.6 item 5
    // lesson): every class the components emit has a rule, and the
    // stylesheet defines no rule for a name nothing emits.
    for (const name of TERMINAL_SELECTORS) {
      expect(
        definesRule(name),
        `styles.css has no rule for ${name}, which the terminal side renders`,
      ).toBe(true);
    }
    // Stale aliases that must never come back (the chat-side lesson).
    for (const stale of ['.terminal-view-tabs', '.terminal-tab-strip', '.terminal-xterm']) {
      expect(
        definesRule(stale),
        `styles.css still defines ${stale}, a name no component renders`,
      ).toBe(false);
    }
  });

  it('turns no pointer events off anywhere in the workspace', () => {
    // A `pointer-events: none` would make the tabs unhittable however correct
    // they look — the item-4 signature of a hit-target bug.
    expect(stylesheet).not.toMatch(/pointer-events:\s*none/);
  });
});

describe('renderer CSP stays unchanged for the terminal (decision 016)', () => {
  const indexPath = fileURLToPath(new URL('./index.html', import.meta.url));
  const html = readFileSync(indexPath, 'utf8');

  it('keeps the CSP meta tag exactly as the stage-1 baseline (no new directives)', () => {
    // The terminal must not need a new CSP directive: xterm core is
    // eval-free, the CSS is BUNDLED (never linked or runtime-injected), and
    // the DOM renderer is the default (no webgl/canvas addon, so no
    // worker-src/wasm). A changed meta tag here means the workspace forced a
    // policy change — which decision 016 forbids without a recorded reason.
    expect(html).toContain(
      "content=\"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:\"",
    );
    // No new directive slipped in: the policy is exactly the baseline.
    const meta = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
    expect(meta?.[1]).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
    );
  });

  it('links no external stylesheet or script anywhere in the shell', () => {
    // A CDN <link> (or an injected one at runtime) would be a second
    // stylesheet source the CSP must then allow — and `style-src 'self'`
    // forbids it. The xterm CSS is imported in TerminalPane.tsx and bundled
    // into the app's stylesheet; nothing here may add a link tag.
    expect(html).not.toMatch(/<link[^>]+href="https?:\/\//);
    expect(html).not.toMatch(/<script[^>]+src="https?:\/\//);
    // And the shell's only script is the bundled module.
    expect(html).toContain('<script type="module" src="./main.tsx"></script>');
  });
});
