import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { placeMenu, type MenuViewport } from './menu-position.js';

export interface ContextMenuProps {
  /**
   * The element the menu is anchored to. The menu measures it with
   * `getBoundingClientRect()` and asks `placeMenu` where to go, so the anchor
   * can live anywhere in the document — including inside an
   * `overflow: hidden` panel, which is exactly the case that used to clip the
   * menu (stage 3b fix pass item 6).
   */
  anchorRef: React.RefObject<HTMLElement | null>;
  /** The chat (or row) the menu belongs to, echoed onto the menu for tests. */
  chatId: string;
  /** Close the menu (Escape, an outside click, a resize or a window blur). */
  onClose: () => void;
  children: React.ReactNode;
}

/**
 * Where the menu ended up, kept in state so the first paint is already in the
 * right place (a menu that paints at 0,0 and jumps is a visible flicker).
 */
interface PositionedMenu {
  left: number;
  top: number;
  height: number;
  scrolls: boolean;
}

/** The viewport, read once per place. `window` is only touched here, never in `placeMenu`. */
function readViewport(): MenuViewport {
  return { width: window.innerWidth, height: window.innerHeight };
}

/**
 * Stage 3b fix pass (item 6): the context menu that stays inside the window.
 *
 * The user's report: "The '...' menu sticks out of the window." Two causes,
 * both fixed here:
 *
 * 1. **Clipping.** The menu used to render in the flow of the chats panel, so
 *    every ancestor with `overflow: hidden` cut it off and the row it was
 *    opened from pushed it past the window edge. It now renders through
 *    `createPortal` into `document.body`, where no panel rule can clip it.
 * 2. **Position.** Its coordinates come from the PURE `placeMenu()` function
 *    (`menu-position.ts`), which flips the menu when it would overflow below
 *    or right and clamps it inside the viewport otherwise.
 *
 * A menu taller than the available space does not overflow: `placeMenu` caps
 * the height to the space and flags `scrolls`, and the menu is given that
 * `max-height` with `overflow-y: auto`, so it scrolls inside itself.
 *
 * It closes on: **Escape**, a click **outside** the menu, a window **resize**
 * and a window **blur** (focus loss). All four are asserted in
 * `context-menu.test.tsx`. A resize RE-PLACES the menu rather than closing it:
 * the user changed the window, they did not dismiss the menu.
 *
 * The stage-3a item-10 rule still holds: a click INSIDE the menu never reaches
 * the close listener, so a menu item's own handler runs before the menu goes.
 */
export function ContextMenu({
  anchorRef,
  chatId,
  onClose,
  children,
}: ContextMenuProps): React.ReactNode {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<PositionedMenu | null>(null);

  /** Measure the anchor and place the menu. The maths is pure; see `placeMenu`. */
  const reposition = useCallback((): void => {
    const anchor = anchorRef.current;
    if (anchor === null) return;
    const anchorRect = anchor.getBoundingClientRect();
    const measured = menuRef.current?.getBoundingClientRect();
    const menuSize =
      measured !== undefined && measured.width > 0 && measured.height > 0
        ? { width: measured.width, height: measured.height }
        : // Before the first layout pass the menu has no box of its own. The
          // fallback is the natural size of a small menu; the layout effect
          // below re-measures the moment it exists, so the user never sees a
          // wrong box for longer than one frame.
          { width: 180, height: 220 };
    const placement = placeMenu(anchorRect, menuSize, readViewport());
    setPosition({
      left: placement.left,
      top: placement.top,
      height: placement.height,
      scrolls: placement.scrolls,
    });
  }, [anchorRef]);

  // Place the menu before the browser paints it, so there is no flash at the
  // anchor's old position.
  useLayoutEffect(() => {
    reposition();
  }, [reposition]);

  // Close on Escape, on a click outside, on a window blur; re-place on resize.
  // All four are the user's list, verbatim (item 6).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    const onPointerDown = (event: MouseEvent | TouchEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      // A click on the anchor itself is a TOGGLE (the row's button decides
      // that), so it must not be treated as "outside".
      if (anchorRef.current !== null && anchorRef.current.contains(target)) return;
      if (menuRef.current !== null && menuRef.current.contains(target)) return;
      onClose();
    };
    const onResize = (): void => {
      // The window changed size: the placement is stale, so it is recomputed.
      // The menu stays open — the user resized, they did not dismiss it.
      reposition();
    };
    const onBlur = (): void => {
      // Focus left the window entirely (the user clicked another app, or the
      // window lost focus). A menu left open over another application is a
      // zombie, so it closes.
      onClose();
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('touchstart', onPointerDown, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('touchstart', onPointerDown, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onBlur);
    };
  }, [anchorRef, onClose, reposition]);

  const placed = position !== null && position.scrolls;
  // Every inline coordinate carries its unit: a bare number in a React inline
  // `left`/`top` is emitted as a unitless value, which CSS rejects (and which
  // reads back as `NaN`/`''`). `px` is the unit this menu is placed in.
  const style: React.CSSProperties = {
    position: 'fixed',
    left: `${String(position?.left ?? 0)}px`,
    top: `${String(position?.top ?? 0)}px`,
    // The cap IS the scroll: a menu taller than the space scrolls inside
    // itself instead of sticking out of the window (item 6, clause 3).
    ...(placed && position !== null ? { maxHeight: `${String(position.height)}px` } : {}),
    overflowY: 'auto',
    // Hidden until the first placement, so the menu never paints at 0,0.
    visibility: position === null ? 'hidden' : 'visible',
  };

  return createPortal(
    <div
      ref={menuRef}
      className="chat-context-menu"
      role="menu"
      data-chat-id={chatId}
      style={style}
    >
      {children}
    </div>,
    document.body,
  );
}
