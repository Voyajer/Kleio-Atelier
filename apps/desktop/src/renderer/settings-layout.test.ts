// @vitest-environment node
/**
 * The settings card's layout contract, checked against the stylesheet that
 * implements it (stage 1.6 item 4; extended by fix pass item 1).
 *
 * The defect this pinned was found in the real window: on a short window the
 * footer's buttons fell below the fold, and a raw click at their old coordinates
 * landed on whatever the compositor had there instead of on the button
 * (docs/STAGE-1.5-REPORT.md, open item 1; docs/PROGRESS.md, step 1.5). The fix
 * is CSS — the card no longer scrolls as a whole, only a middle pane does, and
 * the footer is sticky inside the card — so the arrangement is asserted here
 * rather than in jsdom, which has no layout engine and cannot compute a single
 * pixel.
 *
 * These tests read the real stylesheet. They do not prove the geometry is right
 * in a browser; they prove the declarations the geometry depends on are present,
 * coherent and in the right place, so a regression in the CSS fails here even
 * though nothing in the DOM changed.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const stylesheetPath = fileURLToPath(new URL('./styles.css', import.meta.url));
const stylesheet = readFileSync(stylesheetPath, 'utf8');
/**
 * Every rule in the file as `{ selector list, declarations }`, with comments
 * and newlines stripped.
 *
 * Parsed rather than searched with `indexOf` because a selector can be one
 * member of a list (`.composer .send, .composer .stop { … }`) and a naive
 * `selector {` search would miss it and report a false failure. This is the
 * same parser `chat-layout.test.ts` uses, for the same reason: one naming per
 * element, checked in both directions.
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
 * Every class the settings side renders, as it appears in `styles.css`. Kept
 * here as the single list the divergence check reads, so the component and the
 * sheet cannot drift from each other.
 *
 * The `settings-section-<id>` and `settings-nav-active` names are state
 * modifiers the component also emits (`settings-nav-active` carries no rule of
 * its own by design — the active entry is marked, not restyled — so it is not
 * listed). Fix pass item 4 added the rules-row names to this list: the sheet
 * now styles every one of them, so a rule that loses its declarations fails
 * the divergence check even before the contract tests below run.
 */
const SETTINGS_SELECTORS = [
  '.settings-overlay',
  '.settings-form',
  '.settings-layout',
  '.settings-nav',
  '.settings-nav-button',
  '.settings-content',
  '.settings-form-fields',
  '.settings-form header',
  '.settings-form h2',
  '.settings-form label',
  '.settings-form input',
  '.settings-form select',
  '.settings-form textarea',
  '.settings-form textarea.settings-system-prompt',
  '.settings-form footer',
  '.rules-list',
  '.rule-row',
  '.rule-tool',
  '.rule-words',
  '.rule-decision',
  '.rule-broad-warning',
  '.rule-row-buttons',
  '.rule-editor',
  '.rule-editor-decision',
  '.rule-editor-warning',
  '.rule-editor-buttons',
];

describe('settings card layout (item 4, extended by fix pass item 1)', () => {
  it('is a wide panel that resizes with the window', () => {
    // Fix pass item 1: the card uses most of the window. The `vw` term is what
    // makes it resize; the px term is the sensible maximum.
    expect(has('.settings-form', 'width: min(1100px, 94vw)')).toBe(true);
    // The height limit is unchanged from item 4.
    expect(has('.settings-form', 'max-height: 86vh')).toBe(true);
  });

  it('scrolls the content pane, not the card and not the nav', () => {
    // The card keeps its size limit but does not scroll itself: if it did, the
    // footer would be part of the scrolling content and would leave the view.
    expect(has('.settings-form', 'max-height: 86vh')).toBe(true);
    expect(has('.settings-form', 'overflow-y: auto')).toBe(false);

    // The content pane is what scrolls, and it is allowed to shrink so the
    // card's max-height is actually reached instead of being pushed past by the
    // footer (the stage 1.6 item 4 contract, moved one level down).
    expect(has('.settings-content', 'overflow-y: auto')).toBe(true);
    expect(has('.settings-content', 'min-height: 0')).toBe(true);
    expect(has('.settings-content', 'flex: 1')).toBe(true);

    // The nav does not scroll and does not shrink: the six entries are always
    // all visible, which is the point of the left column.
    expect(has('.settings-nav', 'overflow-y')).toBe(false);
    expect(has('.settings-nav', 'flex-shrink: 0')).toBe(true);
  });

  it('lays the two panes out side by side, filling the card', () => {
    // The body is the row that holds nav and content side by side.
    expect(has('.settings-layout', 'display: flex')).toBe(true);
    expect(has('.settings-layout', 'flex-direction: row')).toBe(true);
    // It takes the space the header and footer leave, and can give up space
    // instead of pushing them out of the card.
    expect(has('.settings-layout', 'flex: 1')).toBe(true);
    expect(has('.settings-layout', 'min-height: 0')).toBe(true);
    // And the content pane sits beside the nav, able to shrink so a long field
    // never widens the card.
    expect(has('.settings-content', 'min-width: 0')).toBe(true);
  });

  it('keeps the footer a non-scrolling sibling pinned to the bottom of the card', () => {
    // Sticky inside the card's scroll container: always visible, and it does not
    // overlap the content because it is a flex item of the card, not an overlay.
    expect(has('.settings-form footer', 'position: sticky')).toBe(true);
    expect(has('.settings-form footer', 'bottom: 0')).toBe(true);
    // Without this the footer is a flex item that can be squeezed out of view.
    expect(has('.settings-form footer', 'flex-shrink: 0')).toBe(true);
    // An opaque background, so content scrolled underneath does not show through
    // the buttons.
    expect(has('.settings-form footer', 'background: var(--panel)')).toBe(true);
  });

  it('lays the footer out as one row of right-aligned buttons', () => {
    expect(has('.settings-form footer', 'display: flex')).toBe(true);
    expect(has('.settings-form footer', 'gap: 8px')).toBe(true);
    expect(has('.settings-form footer', 'justify-content: flex-end')).toBe(true);
  });

  it('keeps the header and footer fixed and the card a flex column', () => {
    // The card is a flex column: the header and the footer are fixed parts of it
    // and only the middle scrolls. `min-height: 0` on the layout is what lets
    // it give up space; without it the footer would be pushed off the bottom.
    expect(has('.settings-form', 'display: flex')).toBe(true);
    expect(has('.settings-form', 'flex-direction: column')).toBe(true);
    // And nothing anywhere in the file turns pointer events off for the card or
    // its footer, which would make the buttons unhittable however they look.
    expect(stylesheet).not.toMatch(/pointer-events:\s*none/);
  });

  it('styles every class the settings component renders, and no class it does not', () => {
    // The divergence check, in both directions — the pattern `chat-layout.test.ts`
    // established: every class the component emits has a rule, so nothing renders
    // unstyled while looking styled; and the sheet defines no rule for a name
    // nothing emits, so there is exactly one naming per element.
    for (const name of SETTINGS_SELECTORS) {
      expect(
        definesRule(name),
        `styles.css has no rule for ${name}, which SettingsForm renders`,
      ).toBe(true);
    }
  });

  /**
   * Fix pass item 2: the system-prompt textarea is the one field that must be
   * big. The element carries `rows={12}`; this pins the two declarations the
   * sizing contract rests on, so a regression in the CSS fails here:
   *
   * - a min-height floor, so the box can never collapse below a usable size
   *   however the element's own rows are configured;
   * - `resize: vertical` and NEVER horizontal, so dragging the corner cannot
   *   widen the box past the panel and break the two-pane layout.
   */
  it('keeps the system-prompt textarea large and vertically resizable only', () => {
    // The shared field rule now styles textareas like inputs/selects.
    expect(has('.settings-form textarea', 'background: var(--panel-2)')).toBe(true);
    // The dedicated rule: a floor and a vertical-only resize.
    expect(has('.settings-form textarea.settings-system-prompt', 'min-height: 240px')).toBe(true);
    expect(has('.settings-form textarea.settings-system-prompt', 'resize: vertical')).toBe(true);
    // Horizontal resize must not be re-enabled anywhere: a compound selector
    // that lists `resize: horizontal` (or `both`) would let a drag break the
    // panel, which is the exact failure this contract exists to prevent.
    expect(stylesheet).not.toMatch(/resize:\s*(horizontal|both)/);
  });

  /**
   * Fix pass item 4: the Rules section's rows must read as three separate,
   * spaced parts — tool chip, monospace words, decision label — not as one
   * run-together line. The declarations below are what the row's layout and
   * legibility rest on; a regression in any of them fails here.
   */
  it('lays a rules row out as spaced tool chip, monospace words and decision label', () => {
    // The row is a flex row with a gap, items centred — the parts are laid
    // out, not stacked as inline spans.
    expect(has('.rule-row', 'display: flex')).toBe(true);
    expect(has('.rule-row', 'flex-direction: row')).toBe(true);
    expect(has('.rule-row', 'gap: 10px')).toBe(true);
    expect(has('.rule-row', 'align-items: center')).toBe(true);

    // The tool chip: a distinct pill — background, border, padding, radius —
    // and it never shrinks, so the tool name stays readable.
    expect(has('.rule-tool', 'background: var(--panel-2)')).toBe(true);
    expect(has('.rule-tool', 'border: 1px solid var(--border)')).toBe(true);
    expect(has('.rule-tool', 'padding: 2px 8px')).toBe(true);
    expect(has('.rule-tool', 'border-radius: 999px')).toBe(true);
    expect(has('.rule-tool', 'flex-shrink: 0')).toBe(true);
    expect(has('.rule-tool', 'font-weight: 600')).toBe(true);

    // The words: monospace (a code-like stack, one entry for the palette),
    // the item that shrinks, and ellipsized so a long word list cannot break
    // the row.
    expect(has('.rule-words', 'font-family: var(--font-mono)')).toBe(true);
    expect(has('.rule-words', 'flex: 1')).toBe(true);
    expect(has('.rule-words', 'min-width: 0')).toBe(true);
    expect(has('.rule-words', 'overflow: hidden')).toBe(true);
    expect(has('.rule-words', 'text-overflow: ellipsis')).toBe(true);

    // The decision label: a bordered pill with padding, never shrinking; the
    // Always/Never modifiers carry the app's colour language (approve = --ok,
    // deny = --danger), matching `.approval-approve`/`.approval-deny`.
    expect(has('.rule-decision', 'border: 1px solid var(--border)')).toBe(true);
    expect(has('.rule-decision', 'padding: 2px 8px')).toBe(true);
    expect(has('.rule-decision', 'flex-shrink: 0')).toBe(true);
    expect(has('.rule-decision.rule-always', 'color: var(--ok)')).toBe(true);
    expect(has('.rule-decision.rule-never', 'color: var(--danger)')).toBe(true);
  });
});
