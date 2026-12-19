// @vitest-environment node
/**
 * The settings card's layout contract, checked against the stylesheet that
 * implements it (stage 1.6 item 4).
 *
 * The defect this pins was found in the real window: on a short window the
 * footer's buttons fell below the fold, and a raw click at their old coordinates
 * landed on whatever the compositor had there instead of on the button
 * (docs/STAGE-1.5-REPORT.md, open item 1; docs/PROGRESS.md, step 1.5). The fix
 * is CSS — the card no longer scrolls as a whole, only its fields do, and the
 * footer is sticky inside the card — so the arrangement is asserted here rather
 * than in jsdom, which has no layout engine and cannot compute a single pixel.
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

/** The declarations of one rule, as `property: value` strings with spaces collapsed. */
function rule(selector: string): string[] {
  const start = stylesheet.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`no rule for ${selector} in styles.css`);
  const open = stylesheet.indexOf('{', start);
  const close = stylesheet.indexOf('}', open);
  return stylesheet
    .slice(open + 1, close)
    .split(';')
    .map((declaration) => declaration.trim().replace(/\s+/g, ' '))
    .filter((declaration) => declaration.length > 0);
}

function has(selector: string, declaration: string): boolean {
  return rule(selector).includes(declaration);
}

describe('settings card layout (item 4)', () => {
  it('scrolls the fields container, not the whole card', () => {
    // The card keeps its size limit but no longer scrolls itself: if it did, the
    // footer would be part of the scrolling content and would leave the view.
    expect(has('.settings-form', 'max-height: 86vh')).toBe(true);
    expect(has('.settings-form', 'overflow-y: auto')).toBe(false);

    // The fields are what scroll, and they are allowed to shrink so the limit
    // above is actually reached instead of being pushed past by the footer.
    expect(has('.settings-form-fields', 'overflow-y: auto')).toBe(true);
    expect(has('.settings-form-fields', 'min-height: 0')).toBe(true);
    expect(has('.settings-form-fields', 'flex: 1')).toBe(true);
  });

  it('keeps the footer a non-scrolling sibling pinned to the bottom of the card', () => {
    // Sticky inside the card's scroll container: always visible, and it does not
    // overlap the fields because it is a flex item of the card, not an overlay.
    expect(has('.settings-form footer', 'position: sticky')).toBe(true);
    expect(has('.settings-form footer', 'bottom: 0')).toBe(true);
    // Without this the footer is a flex item that can be squeezed out of view.
    expect(has('.settings-form footer', 'flex-shrink: 0')).toBe(true);
    // An opaque background, so a field scrolled underneath does not show through
    // the buttons.
    expect(has('.settings-form footer', 'background: var(--panel)')).toBe(true);
  });

  it('lays the footer out as one row of right-aligned buttons', () => {
    expect(has('.settings-form footer', 'display: flex')).toBe(true);
    expect(has('.settings-form footer', 'gap: 8px')).toBe(true);
    expect(has('.settings-form footer', 'justify-content: flex-end')).toBe(true);
  });

  it('does not scroll the card itself when the footer is not needed', () => {
    // The card is a flex column: the header and the footer are fixed parts of it
    // and only the middle scrolls. `min-height: 0` on the fields is what lets
    // them give up space; without it the footer would be pushed off the bottom.
    expect(has('.settings-form', 'display: flex')).toBe(true);
    expect(has('.settings-form', 'flex-direction: column')).toBe(true);
    // And nothing anywhere in the file turns pointer events off for the card or
    // its footer, which would make the buttons unhittable however they look.
    expect(stylesheet).not.toMatch(/pointer-events:\s*none/);
  });
});
