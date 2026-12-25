/**
 * Stage 3b fix pass (item 6): where a context menu goes.
 *
 * The user's report: "The '...' menu sticks out of the window." A menu that is
 * positioned in the flow of the panel it belongs to is clipped by every
 * ancestor with `overflow: hidden` and pushed off the edge of the window by
 * the row it was opened from. The fix is two-part: the menu renders through a
 * portal (see `ContextMenu.tsx`) so no ancestor can clip it, and its
 * coordinates come from this module so they cannot leave the viewport.
 *
 * The function here is PURE on purpose: it takes the anchor's rect, the menu's
 * size and the viewport size, and returns the rect the menu must occupy. It
 * touches no DOM, no `window` and no React, so it can be tested at every edge
 * and corner (`menu-position.test.ts` drives the whole table without a window).
 *
 * Rules, in order:
 *
 * 1. Prefer the anchor's BOTTOM-LEFT edge (the conventional context-menu spot).
 * 2. FLIP vertically when the menu would overflow below: it is placed above the
 *    anchor's top edge instead.
 * 3. FLIP horizontally when the menu would overflow to the right: it is placed
 *    so its right edge sits on the anchor's right edge.
 * 4. Otherwise CLAMP both axes inside the viewport (a menu taller than the
 *    viewport is pinned to the top edge; the anchor being partly off-screen
 *    cannot push the menu out).
 * 5. Never scroll the page: the caller gives the menu a `max-height` and
 *    `overflow-y: auto` (computed from the available height), so a menu taller
 *    than the viewport SCROLLS inside itself instead of overflowing.
 *
 * A `margin` (default 4 px) keeps the menu off the very edge of the window, so
 * the shadow and the border stay visible.
 */

/** One box in CSS coordinates (`left`, `top`, `width`, `height`, all ≥ 0). */
export interface MenuBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The space the menu may occupy: the viewport minus its own scrollbars. */
export interface MenuViewport {
  width: number;
  height: number;
}

/** What the menu ends up doing about its height. */
export type MenuPlacementVertical = 'below' | 'above' | 'clamped';

/** What the menu ends up doing about its width. */
export type MenuPlacementHorizontal = 'aligned-left' | 'flipped' | 'clamped';

/**
 * The final geometry plus the honest description of how it was reached, so the
 * caller can style it (and the tests can assert the decision, not just the
 * numbers).
 */
export interface MenuPlacement {
  /** Where the menu's box goes. Always fully inside the viewport. */
  left: number;
  top: number;
  /** The menu's own width — it never grows past the viewport. */
  width: number;
  /**
   * The menu's own height AFTER the available-space cap: the caller applies
   * this as `max-height` and the menu scrolls when the content is taller.
   */
  height: number;
  /** The height the menu WANTED before the cap (the uncapped content height). */
  desiredHeight: number;
  /** True when the content is taller than the box, i.e. it scrolls inside. */
  scrolls: boolean;
  vertical: MenuPlacementVertical;
  horizontal: MenuPlacementHorizontal;
}

/** The space a menu keeps from the window edges by default. */
export const MENU_MARGIN = 4;

/** The largest share of the viewport a menu may take, on either axis. */
export const MENU_MAX_FRACTION = 0.95;

const clampPosition = (position: number, size: number, limit: number): number => {
  if (limit <= 0 || size <= 0) return Math.max(0, position);
  const maximum = Math.max(0, limit - size);
  return Math.min(Math.max(0, position), maximum);
};

/**
 * Place one menu box inside `viewport`, given the anchor it belongs to.
 *
 * `anchor` is the rect the menu was opened from (usually the "⋮" button's
 * `getBoundingClientRect()`); `menu` is the menu's measured size; `viewport` is
 * the space available (`window.innerWidth/innerHeight` minus scrollbars).
 */
export function placeMenu(
  anchor: MenuBox,
  menu: { width: number; height: number },
  viewport: MenuViewport,
  options: { margin?: number; maxFraction?: number } = {},
): MenuPlacement {
  const margin = Math.max(0, options.margin ?? MENU_MARGIN);
  const maxFraction = Math.min(1, Math.max(0, options.maxFraction ?? MENU_MAX_FRACTION));

  // The usable box inside the viewport. A viewport smaller than twice the
  // margin still leaves a non-negative space, so nothing here can produce a
  // negative width or a position past the edge.
  const usableWidth = Math.max(0, viewport.width - margin * 2);
  const usableHeight = Math.max(0, viewport.height - margin * 2);

  const width = Math.max(0, Math.min(menu.width, Math.round(usableWidth * maxFraction)));
  const height = Math.max(0, Math.min(menu.height, Math.round(usableHeight * maxFraction)));
  const desiredHeight = Math.max(0, menu.height);

  // Vertical: below the anchor when it fits, else above it (the FLIP), else
  // pinned to the top edge (the menu is taller than the space on either side).
  const belowTop = anchor.top + anchor.height;
  const aboveTop = anchor.top - desiredHeight;
  const fitsBelow = belowTop + height <= viewport.height - margin;
  const fitsAbove = aboveTop >= margin;

  let top: number;
  let vertical: MenuPlacementVertical;
  if (fitsBelow) {
    top = belowTop;
    vertical = 'below';
  } else if (fitsAbove) {
    top = aboveTop;
    vertical = 'above';
  } else {
    // No room on either side (the anchor sits in the middle of a viewport
    // shorter than the menu, or the menu is taller than the viewport): the
    // menu takes the top edge and scrolls inside itself.
    top = margin;
    vertical = 'clamped';
  }

  // Horizontal: left edge on the anchor when it fits, else the right edge on
  // the anchor's right edge (the FLIP), else clamped into the viewport.
  const alignedLeft = anchor.left;
  const flippedLeft = anchor.left + anchor.width - width;
  const fitsRight = alignedLeft + width <= viewport.width - margin;
  const fitsLeft = flippedLeft >= margin;

  let left: number;
  let horizontal: MenuPlacementHorizontal;
  if (fitsRight) {
    left = alignedLeft;
    horizontal = 'aligned-left';
  } else if (fitsLeft) {
    left = flippedLeft;
    horizontal = 'flipped';
  } else {
    left = margin;
    horizontal = 'clamped';
  }

  // The final clamp. Every branch above already respects the margins, but a
  // caller that passes a rect wider than the viewport (a broken measurement)
  // must still get a box inside the window rather than one sticking out.
  return {
    left: clampPosition(left, width, viewport.width),
    top: clampPosition(top, height, viewport.height),
    width,
    height,
    desiredHeight,
    scrolls: desiredHeight > height,
    vertical,
    horizontal,
  };
}

/**
 * The space the menu reports below and above the anchor, so a caller can say
 * "the menu is taller than the space here" without measuring the DOM twice.
 * Used by `ContextMenu.tsx` to pick a `max-height` before the menu mounts.
 */
export function availableHeight(
  anchor: MenuBox,
  viewport: MenuViewport,
  options: { margin?: number } = {},
): { below: number; above: number } {
  const margin = Math.max(0, options.margin ?? MENU_MARGIN);
  return {
    below: Math.max(0, viewport.height - margin - (anchor.top + anchor.height)),
    above: Math.max(0, anchor.top - margin),
  };
}
