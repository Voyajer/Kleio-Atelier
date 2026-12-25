import { describe, expect, it } from 'vitest';

import type { MenuBox, MenuPlacement, MenuViewport } from './menu-position.js';
import { MENU_MARGIN, availableHeight, placeMenu } from './menu-position.js';

/**
 * Stage 3b fix pass (item 6): the context-menu positioning contract, at EVERY
 * edge and corner of the viewport.
 *
 * The user's report was "The '...' menu sticks out of the window." This table
 * is the proof that cannot happen again: every case asserts the returned box
 * is fully inside the viewport (or scrollable inside it, for a menu taller
 * than the window), and the decision the function made (flip / clamp / below /
 * above) is asserted too, so a change of strategy is visible here rather than
 * only in the numbers.
 *
 * The function is PURE — no window, no jsdom, no React — which is why this
 * file needs no `@vitest-environment` pragma: it runs in the repo's default
 * node environment and would run the same anywhere.
 */

const MENU: MenuBox = { left: 0, top: 0, width: 160, height: 200 };

const VIEWPORT: MenuViewport = { width: 1000, height: 700 };

/** A box the menu must occupy, before placement. */
function anchor(left: number, top: number, width = 120, height = 28): MenuBox {
  return { left, top, width, height };
}

/** The right edge of a placed box. */
const right = (placement: MenuPlacement): number => placement.left + placement.width;
/** The bottom edge of a placed box. */
const bottom = (placement: MenuPlacement): number => placement.top + placement.height;

/**
 * The invariant every case asserts: the box is inside the viewport, or — when
 * the menu is taller than the whole viewport — it is pinned to the edge AND
 * flagged `scrolls`, so it scrolls inside itself instead of overflowing.
 *
 * The margin band is asserted ONLY where `placeMenu` chose a position by
 * itself (`clamped` on either axis, or the vertical FLIP). An axis the menu
 * was simply ALIGNED to (its left edge on the anchor's left edge, its top on
 * the anchor's bottom edge) keeps the anchor's own position — the user opened
 * it there and expects it there; a 0px anchor at the window's edge legitimately
 * produces a 0px menu edge. What must NEVER happen on any axis is a box
 * outside the viewport.
 */
function expectInsideViewport(
  placement: MenuPlacement,
  viewport: MenuViewport = VIEWPORT,
  margin = MENU_MARGIN,
): void {
  expect(placement.left).toBeGreaterThanOrEqual(0);
  expect(placement.top).toBeGreaterThanOrEqual(0);
  expect(right(placement)).toBeLessThanOrEqual(viewport.width);
  expect(bottom(placement)).toBeLessThanOrEqual(viewport.height);
  if (placement.horizontal === 'clamped') {
    expect(placement.left).toBe(margin);
  }
  if (placement.vertical === 'clamped') {
    // The menu cannot open below or above the anchor: it takes the top edge
    // (inside the margin) and scrolls, or it is pinned to the bottom when the
    // anchor itself is below the fold.
    expect([margin, viewport.height - placement.height]).toContain(placement.top);
  }
  if (placement.scrolls) {
    expect(placement.height).toBeLessThan(placement.desiredHeight);
  }
}

/** One row of the table: an anchor, a menu size, a viewport, an expectation. */
interface Case {
  name: string;
  anchor: MenuBox;
  menu: { width: number; height: number };
  viewport?: MenuViewport;
  expect: (placement: MenuPlacement, viewport: MenuViewport) => void;
}

/** The corners and edges of a 1000x700 viewport, as anchors. */
const CORNERS: Case[] = [
  {
    name: 'top-left corner: the menu goes below-right of the anchor',
    anchor: anchor(0, 0),
    menu: MENU,
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(placement.vertical).toBe('below');
      expect(placement.horizontal).toBe('aligned-left');
      expect(placement.left).toBe(0);
      expect(placement.top).toBe(28);
    },
  },
  {
    name: 'top-right corner: the menu flips to the left of the anchor',
    anchor: anchor(1000 - 120, 0),
    menu: MENU,
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(placement.horizontal).toBe('flipped');
      expect(placement.vertical).toBe('below');
      // The FLIP lines the menu's RIGHT edge up with the anchor's right edge.
      expect(right(placement)).toBe(1000);
    },
  },
  {
    name: 'bottom-left corner: the menu flips ABOVE the anchor',
    anchor: anchor(0, 700 - 28),
    menu: MENU,
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(placement.vertical).toBe('above');
      expect(placement.horizontal).toBe('aligned-left');
      expect(placement.top).toBe(700 - 28 - 200);
    },
  },
  {
    name: 'bottom-right corner: flips on BOTH axes',
    anchor: anchor(1000 - 120, 700 - 28),
    menu: MENU,
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(placement.vertical).toBe('above');
      expect(placement.horizontal).toBe('flipped');
    },
  },
];

/** Anchors sitting exactly on each of the four viewport edges. */
const EDGES: Case[] = [
  {
    name: 'anchored at the TOP edge: below fits, so it opens downward',
    anchor: anchor(400, 0),
    menu: MENU,
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(placement.vertical).toBe('below');
      expect(placement.top).toBe(28);
    },
  },
  {
    name: 'anchored at the BOTTOM edge: above is the only fit',
    anchor: anchor(400, 700 - 28),
    menu: MENU,
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(placement.vertical).toBe('above');
      expect(bottom(placement)).toBe(700 - 28);
    },
  },
  {
    name: 'anchored at the LEFT edge: aligned left, nothing to flip',
    anchor: anchor(0, 300),
    menu: MENU,
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(placement.horizontal).toBe('aligned-left');
      expect(placement.left).toBe(0);
    },
  },
  {
    name: 'anchored at the RIGHT edge: flipped so the right edges line up',
    anchor: anchor(1000 - 120, 300),
    menu: MENU,
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(placement.horizontal).toBe('flipped');
      expect(right(placement)).toBe(1000);
    },
  },
  {
    name: 'anchor flush with the right edge, a wide menu: still inside',
    anchor: anchor(1000 - 20, 300, 20, 28),
    menu: { width: 400, height: 120 },
    expect: (placement) => {
      expectInsideViewport(placement);
      expect(right(placement)).toBeLessThanOrEqual(1000);
    },
  },
];

/** The "tiny viewport" and "taller menu than the viewport" cases. */
const TIGHT: Case[] = [
  {
    name: 'menu taller than the viewport: pinned to the top and scrollable',
    anchor: anchor(100, 100),
    menu: { width: 160, height: 2000 },
    expect: (placement, viewport) => {
      expectInsideViewport(placement, viewport);
      expect(placement.vertical).toBe('clamped');
      expect(placement.scrolls).toBe(true);
      expect(placement.height).toBeLessThanOrEqual(viewport.height - MENU_MARGIN);
      expect(placement.desiredHeight).toBe(2000);
    },
  },
  {
    name: 'a very small viewport (60x40): the menu is capped and scrollable',
    anchor: anchor(10, 10, 40, 20),
    menu: { width: 300, height: 500 },
    viewport: { width: 60, height: 40 },
    expect: (placement, viewport) => {
      expectInsideViewport(placement, viewport);
      expect(placement.width).toBeLessThanOrEqual(viewport.width);
      expect(placement.height).toBeLessThanOrEqual(viewport.height);
      expect(placement.scrolls).toBe(true);
    },
  },
  {
    name: 'a viewport smaller than the margin: the box still starts at 0',
    anchor: anchor(0, 0),
    menu: { width: 200, height: 300 },
    viewport: { width: 4, height: 4 },
    expect: (placement) => {
      expect(placement.left).toBeGreaterThanOrEqual(0);
      expect(placement.top).toBeGreaterThanOrEqual(0);
      // Nothing is asserted about the size: a 4px viewport cannot hold a menu.
      // The invariant that matters here is that the box never has a NEGATIVE
      // position (which would put it outside the document, not just off-screen).
    },
  },
  {
    name: 'anchor in the middle of a viewport shorter than the menu: clamped',
    anchor: anchor(200, 100),
    menu: { width: 160, height: 900 },
    viewport: { width: 500, height: 300 },
    expect: (placement, viewport) => {
      expectInsideViewport(placement, viewport);
      expect(placement.vertical).toBe('clamped');
      expect(placement.scrolls).toBe(true);
      expect(bottom(placement)).toBeLessThanOrEqual(viewport.height);
    },
  },
];

/** The rest of the edge/corner matrix, as one table. */
const TABLE: Case[] = [...CORNERS, ...EDGES, ...TIGHT];

describe('placeMenu (fix pass item 6): every edge and corner', () => {
  it.each(TABLE)('$name', (testCase) => {
    const viewport = testCase.viewport ?? VIEWPORT;
    const placement = placeMenu(testCase.anchor, testCase.menu, viewport);
    testCase.expect(placement, viewport);
  });

  it('keeps every generated combination inside the viewport', () => {
    // The table above is hand-written; this sweep is the guarantee that no
    // anchor/menu/viewport combination it missed escapes the window. Anchors
    // run past the edges on purpose (a rect measured while the panel scrolls
    // can sit at a negative offset).
    const viewports: MenuViewport[] = [
      { width: 320, height: 240 },
      { width: 1000, height: 700 },
      { width: 1920, height: 1080 },
      { width: 40, height: 40 },
    ];
    const menus = [
      { width: 80, height: 40 },
      { width: 240, height: 160 },
      { width: 900, height: 1500 },
    ];
    let checked = 0;
    for (const viewport of viewports) {
      for (const menu of menus) {
        for (let left = -20; left <= viewport.width + 20; left += 17) {
          for (let top = -20; top <= viewport.height + 20; top += 13) {
            const placement = placeMenu(anchor(left, top, 120, 28), menu, viewport);
            expectInsideViewport(placement, viewport);
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('flips vertically only when the menu would overflow below', () => {
    const justFits = placeMenu(anchor(10, 700 - 28 - 200 - MENU_MARGIN), MENU, VIEWPORT);
    expect(justFits.vertical).toBe('below');
    const onePixelTooLow = placeMenu(anchor(10, 700 - 28 - 200 - MENU_MARGIN + 1), MENU, VIEWPORT);
    expect(onePixelTooLow.vertical).toBe('above');
    expectInsideViewport(onePixelTooLow);
  });

  it('flips horizontally only when the menu would overflow to the right', () => {
    const justFits = placeMenu(anchor(1000 - 160 - MENU_MARGIN, 10), MENU, VIEWPORT);
    expect(justFits.horizontal).toBe('aligned-left');
    const onePixelTooFar = placeMenu(anchor(1000 - 160 - MENU_MARGIN + 1, 10), MENU, VIEWPORT);
    expect(onePixelTooFar.horizontal).toBe('flipped');
    expectInsideViewport(onePixelTooFar);
  });

  it('caps the height to the largest share of the viewport and reports the scroll', () => {
    const placement = placeMenu(anchor(10, 400), { width: 160, height: 900 }, VIEWPORT);
    expect(placement.scrolls).toBe(true);
    expect(placement.desiredHeight).toBe(900);
    // The cap is MENU_MAX_FRACTION of the space between the margins: the menu
    // never takes the whole window, and never more than the content wanted.
    expect(placement.height).toBeLessThanOrEqual(Math.round((VIEWPORT.height - 8) * 0.95));
    expect(placement.height).toBeLessThan(900);
  });

  it('a menu that fits in the space under the anchor is NOT capped', () => {
    const placement = placeMenu(anchor(10, 400), { width: 160, height: 90 }, VIEWPORT);
    expect(placement.vertical).toBe('below');
    expect(placement.scrolls).toBe(false);
    expect(placement.height).toBe(90);
  });

  it('never scrolls a menu that fits', () => {
    const placement = placeMenu(anchor(10, 10), { width: 160, height: 100 }, VIEWPORT);
    expect(placement.scrolls).toBe(false);
    expect(placement.height).toBe(100);
    expect(placement.desiredHeight).toBe(100);
  });

  it('a zero-sized menu or viewport produces no negative coordinate', () => {
    const emptyViewport = placeMenu(anchor(0, 0), MENU, { width: 0, height: 0 });
    expect(emptyViewport.left).toBeGreaterThanOrEqual(0);
    expect(emptyViewport.top).toBeGreaterThanOrEqual(0);
    const emptyMenu = placeMenu(anchor(0, 0), { width: 0, height: 0 }, VIEWPORT);
    expect(emptyMenu.left).toBeGreaterThanOrEqual(0);
    expect(emptyMenu.top).toBeGreaterThanOrEqual(0);
    expect(emptyMenu.scrolls).toBe(false);
  });

  it('a negative anchor offset still lands inside (never a negative left/top)', () => {
    const placement = placeMenu(anchor(-50, -30), MENU, VIEWPORT);
    expect(placement.left).toBeGreaterThanOrEqual(0);
    expect(placement.top).toBeGreaterThanOrEqual(0);
    expectInsideViewport(placement);
  });

  it('a margin of zero lets the menu sit exactly on the edge', () => {
    const placement = placeMenu(anchor(0, 0), MENU, VIEWPORT, { margin: 0 });
    expect(placement.left).toBe(0);
    expect(placement.top).toBe(28);
  });
});

describe('availableHeight (fix pass item 6)', () => {
  it('reports the space below and above an anchor', () => {
    const space = availableHeight(anchor(10, 600, 120, 28), VIEWPORT);
    expect(space.below).toBe(VIEWPORT.height - MENU_MARGIN - 628);
    expect(space.above).toBe(600 - MENU_MARGIN);
  });

  it('an anchor at the very bottom leaves no room below', () => {
    const space = availableHeight(anchor(10, 700 - 28, 120, 28), VIEWPORT);
    expect(space.below).toBe(0);
    expect(space.above).toBeGreaterThan(0);
  });

  it('an anchor at the very top leaves no room above', () => {
    const space = availableHeight(anchor(10, 0, 120, 28), VIEWPORT);
    expect(space.above).toBe(0);
    expect(space.below).toBeGreaterThan(0);
  });
});
