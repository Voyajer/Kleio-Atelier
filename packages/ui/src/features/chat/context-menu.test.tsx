// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ContextMenu } from './ContextMenu.js';

/**
 * Stage 3b fix pass (item 6): the portal context menu's behaviour.
 *
 * The positioning MATHS is proven without a window in `menu-position.test.ts`
 * (the pure function, every edge and corner). What is proven HERE is the part
 * that needs a DOM:
 *
 * - the menu renders through a PORTAL into `document.body`, so it is not inside
 *   the panel that used to clip it (the user's "sticks out of the window");
 * - it closes on Escape, on a click outside, and on a window blur;
 * - a resize RE-PLACES it (the placement is recomputed for the new viewport);
 * - a menu taller than the space is capped and scrollable (`max-height` +
 *   `overflow-y: auto`), never overflowing.
 *
 * jsdom computes no layout: every `getBoundingClientRect()` here is a stub, and
 * `window.innerWidth/innerHeight` are set per test, so the assertions are about
 * the coordinates the pure function produced for a measured box — exactly the
 * contract `placeMenu` owns.
 */

/** One anchor rect, as `getBoundingClientRect` would report it. */
function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

/** Mount a menu anchored to a stubbed button, with a measured box of its own. */
function setup(options: {
  anchor?: { left: number; top: number; width: number; height: number };
  menu?: { width: number; height: number };
  viewport?: { width: number; height: number };
}): { onClose: ReturnType<typeof vi.fn>; anchor: HTMLElement; view: ReturnType<typeof render> } {
  const anchorRect = options.anchor ?? { left: 100, top: 200, width: 24, height: 24 };
  const menuRect = options.menu ?? { width: 160, height: 180 };
  const viewport = options.viewport ?? { width: 1000, height: 700 };

  // The viewport is set BEFORE the menu mounts, so the first placement already
  // uses the size the test means to exercise (jsdom defaults to 1024x768).
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: viewport.width,
  });
  Object.defineProperty(window, 'innerHeight', {
    writable: true,
    configurable: true,
    value: viewport.height,
  });

  const anchor = document.createElement('button');
  anchor.className = 'chat-menu-button';
  anchor.setAttribute('aria-label', 'Actions for Alpha');
  anchor.getBoundingClientRect = (): DOMRect =>
    rect(anchorRect.left, anchorRect.top, anchorRect.width, anchorRect.height);
  document.body.append(anchor);

  const onClose = vi.fn();
  const view = render(
    <ContextMenu anchorRef={{ current: anchor }} chatId="chat-1" onClose={onClose}>
      <button type="button" role="menuitem">
        Pin
      </button>
    </ContextMenu>,
  );

  // The menu's own measured box: stubbed on the rendered portal node, then the
  // menu is re-placed with the real measurement (the first pass used the
  // fallback size, because the node had no box yet).
  const menu = document.body.querySelector<HTMLElement>('.chat-context-menu');
  if (menu !== null) {
    menu.getBoundingClientRect = (): DOMRect => rect(0, 0, menuRect.width, menuRect.height);
  }
  fireEvent(window, new Event('resize'));

  return { onClose, anchor, view };
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('ContextMenu (fix pass item 6)', () => {
  it('renders through a portal into document.body, not inside the panel', () => {
    // The panel is an `overflow: hidden` ancestor in the real app; a menu
    // rendered inside it is clipped. The portal puts it on `body`.
    const panel = document.createElement('div');
    panel.className = 'chats-panel';
    const button = document.createElement('button');
    button.className = 'chat-menu-button';
    button.getBoundingClientRect = (): DOMRect => rect(10, 20, 24, 24);
    panel.append(button);
    document.body.append(panel);

    const view = render(
      <ContextMenu anchorRef={{ current: button }} chatId="chat-1" onClose={() => undefined}>
        <button type="button" role="menuitem">
          Pin
        </button>
      </ContextMenu>,
    );

    const menu = document.body.querySelector<HTMLElement>('.chat-context-menu');
    expect(menu).not.toBeNull();
    // The menu is a DIRECT child of body (the portal target), never inside the
    // panel that clips.
    expect(menu?.parentElement).toBe(document.body);
    expect(panel.contains(menu)).toBe(false);
    expect(view.container.contains(menu)).toBe(false);
  });

  it('is positioned inside the viewport for an anchor near the bottom-right', () => {
    const { anchor } = setup({
      anchor: { left: 980, top: 680, width: 24, height: 24 },
      menu: { width: 160, height: 180 },
      viewport: { width: 1000, height: 700 },
    });
    const menu = document.body.querySelector<HTMLElement>('.chat-context-menu');
    expect(menu).not.toBeNull();
    // Flipped: right edge on the anchor's right edge, opened ABOVE the anchor.
    const style = menu?.style;
    expect(style?.position).toBe('fixed');
    // Inline CSS coordinates carry their unit, so they are parsed, not coerced.
    const left = parseFloat(style?.left ?? '');
    const top = parseFloat(style?.top ?? '');
    expect(Number.isNaN(left)).toBe(false);
    expect(Number.isNaN(top)).toBe(false);
    expect(left + 160).toBeLessThanOrEqual(1000);
    expect(top + 180).toBeLessThanOrEqual(700);
    // The FLIP: the menu opened above the anchor, not below it.
    expect(top).toBeLessThan(680);
    expect(anchor.getAttribute('aria-label')).toBe('Actions for Alpha');
  });

  it('closes on Escape', () => {
    const { onClose } = setup({});
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes on a click outside the menu', () => {
    const { onClose } = setup({});
    const outside = document.createElement('div');
    document.body.append(outside);
    fireEvent.mouseDown(outside, { bubbles: true });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does NOT close on a click inside the menu (the item handler runs first)', () => {
    // The stage-3a item-10 rule: an item click must reach its handler.
    const { onClose } = setup({});
    const item = screen.getByRole('menuitem', { name: 'Pin' });
    fireEvent.mouseDown(item, { bubbles: true });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(item);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does NOT close on a click on the anchor (the row toggles it)', () => {
    const { onClose, anchor } = setup({});
    fireEvent.mouseDown(anchor, { bubbles: true });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on a window blur (focus loss)', () => {
    const { onClose } = setup({});
    fireEvent(window, new Event('blur'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('re-places on resize instead of closing', () => {
    const { onClose } = setup({
      anchor: { left: 100, top: 600, width: 24, height: 24 },
      menu: { width: 160, height: 180 },
      viewport: { width: 1000, height: 700 },
    });
    const menu = document.body.querySelector<HTMLElement>('.chat-context-menu');
    const before = menu?.style.top;
    // A much shorter window: the menu must flip above the anchor.
    Object.defineProperty(window, 'innerHeight', {
      writable: true,
      configurable: true,
      value: 300,
    });
    fireEvent(window, new Event('resize'));
    expect(onClose).not.toHaveBeenCalled();
    expect(menu?.style.top).not.toBe(before);
  });

  it('caps a menu taller than the space and makes it scroll', () => {
    setup({
      anchor: { left: 100, top: 100, width: 24, height: 24 },
      menu: { width: 160, height: 4000 },
      viewport: { width: 1000, height: 400 },
    });
    const menu = document.body.querySelector<HTMLElement>('.chat-context-menu');
    expect(menu).not.toBeNull();
    expect(menu?.style.overflowY).toBe('auto');
    // The cap is set (a number of pixels), so the menu scrolls inside itself
    // rather than sticking out of the window.
    expect(menu?.style.maxHeight.endsWith('px')).toBe(true);
    expect(parseFloat(menu?.style.maxHeight ?? '0')).toBeLessThan(400);
  });

  it('stays visible once it has been placed (never a hidden zombie)', () => {
    setup({});
    const menu = document.body.querySelector<HTMLElement>('.chat-context-menu');
    expect(menu?.style.visibility).toBe('visible');
  });
});
