// @vitest-environment jsdom
/**
 * The raw-pointer path of the settings footer (stage 1.6 item 4).
 *
 * A real mouse click on the footer's "Test connection" button landed on the
 * button but did not fire the React handler, while `element.click()` on the
 * same node fired it instantly (docs/STAGE-1.5-REPORT.md, open item 1). That
 * asymmetry — raw input misses, a synthetic click hits — is the signature of a
 * HIT-TARGET problem, not of a handler problem: raw input goes through real hit
 * testing, `element.click()` does not.
 *
 * jsdom has no layout engine and no hit testing (asserted below, measured rather
 * than assumed), so it CANNOT reproduce a pixel-level overlap and this file does
 * not claim to. What it can check is the other half: the DOM facts a real hit
 * test resolves against. Every test here would fail if the cause were
 * reintroduced in the DOM. The stylesheet half is checked against the real CSS
 * in `apps/desktop/src/renderer/settings-layout.test.ts`, and the geometry —
 * whether the buttons are actually where they look on a short window — is
 * unverified until the real window is driven (item 9).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import type { RuleUi } from '../../state/chat-store.js';
import { SettingsForm } from './SettingsForm.js';

const baseProps = {
  config: undefined,
  models: ['qwen3', 'llama'],
  detectedContextSize: undefined,
  connectionState: undefined,
  contextSizeDetectionFailed: undefined,
  // Pre-Part-2a fix: the four honest probe states replace the boolean.
  probeStatus: 'unchecked' as const,
  hasApiKey: false,
  warning: undefined,
  onSave: vi.fn(),
  onTest: vi.fn(),
  onRefreshModels: vi.fn(),
  onSetApiKey: vi.fn(),
  onClearApiKey: vi.fn(),
  // Stage 2d fix item 2: the rules list the store holds (empty = no rules yet).
  rules: [] as RuleUi[],
  onClose: vi.fn(),
};

/** Every node from `node` up to (and including) `document`. */
function eventPath(node: Element): Element[] {
  const path: Element[] = [];
  let current: Element | null = node;
  while (current) {
    path.push(current);
    current = current.parentElement;
  }
  return path;
}

/**
 * A raw pointer sequence, dispatched on the node a real hit test would return.
 *
 * jsdom 31 implements `PointerEvent`, so these are real pointer events and real
 * mouse events, in the order Chromium dispatches them: pointerdown, mousedown,
 * focus, pointerup, mouseup, click. React 19 listens for `click` and synthesises
 * `onClick` from it, so this is the sequence a raw mouse click produces.
 *
 * `view` is deliberately left out. jsdom 31's constructors reject every window
 * object they are handed in this environment — measured: both the global
 * `window` and `ownerDocument.defaultView` throw "member view is not of type
 * Window", because the check compares against a window identity jsdom's own
 * wrappers do not expose here. Omitting it is jsdom's default, React does not
 * read `view` for `onClick`, and everything this test depends on — the event
 * types, the bubbling, the target, the focus — is unaffected.
 */
function rawPointerClick(target: Element): void {
  const mouse = { bubbles: true, cancelable: true, detail: 1, button: 0 };
  const pointer = { ...mouse, pointerId: 1, pointerType: 'mouse', isPrimary: true };

  target.dispatchEvent(new PointerEvent('pointerdown', pointer));
  target.dispatchEvent(new MouseEvent('mousedown', mouse));
  // A real button takes focus on mousedown; the handler must not depend on that.
  (target as HTMLButtonElement).focus();
  target.dispatchEvent(new PointerEvent('pointerup', pointer));
  target.dispatchEvent(new MouseEvent('mouseup', mouse));
  target.dispatchEvent(new MouseEvent('click', mouse));
}

describe('what jsdom can and cannot check', () => {
  afterEach(cleanup);

  /**
   * The boundary of this file's claim, asserted rather than assumed. If a future
   * jsdom grows hit testing, or a browser environment is added to the suite,
   * this fails and the header's "jsdom cannot reproduce it" has to be revisited.
   */
  it('has no hit testing and no geometry, so only the DOM half is checkable here', () => {
    render(<SettingsForm {...baseProps} />);
    const button = screen.getByRole('button', { name: 'Test connection' });

    // No hit testing at all: jsdom 31 does not implement the method, so there is
    // no way to ask this environment which node a raw pointer at a coordinate
    // would hit. That is exactly the question the manual click asked.
    expect(
      (document as unknown as { elementFromPoint?: unknown }).elementFromPoint,
    ).toBeUndefined();

    // No geometry either: a real layout engine would give the button a box.
    const rect = button.getBoundingClientRect();
    expect(rect.width).toBe(0);
    expect(rect.height).toBe(0);
    expect(rect.top).toBe(0);
    expect(rect.bottom).toBe(0);
  });
});

describe('settings footer, raw pointer path (item 4)', () => {
  afterEach(cleanup);

  /**
   * The button is reachable by a raw pointer at all. A raw click is delivered to
   * the deepest node under the pointer and then bubbles to the handler, so the
   * button must be connected, enabled, and have nothing blocking it along the
   * path.
   */
  it('leaves the footer buttons hittable: connected, enabled, nothing blocking them', () => {
    render(<SettingsForm {...baseProps} />);

    for (const name of ['Test connection', 'Save', 'Close']) {
      const button = screen.getByRole('button', { name });
      expect(button.isConnected).toBe(true);
      expect((button as HTMLButtonElement).disabled).toBe(false);
      // Not the overlay backdrop, and not a detached copy: the whole path from
      // the button to the document is live nodes.
      for (const node of eventPath(button)) {
        expect(node.isConnected).toBe(true);
      }
    }
  });

  /**
   * The overlay is a backdrop, not an interceptor.
   *
   * It has no click, pointerdown or mousedown handler of its own — it never
   * closes on an outside click — so nothing can unmount the button between
   * mousedown and click. That was one of the candidate causes of the raw click
   * missing, and this pins it: the only way for the form to close is Close.
   */
  it('has no backdrop handler that could swallow the click or close the form', () => {
    const onClose = vi.fn();
    const onTest = vi.fn();
    const { container } = render(<SettingsForm {...baseProps} onClose={onClose} onTest={onTest} />);
    const overlay = container.querySelector('.settings-overlay');
    expect(overlay).not.toBeNull();

    // Dispatch the raw sequence on the OVERLAY ITSELF, where the backdrop of a
    // full-screen overlay is. Nothing may happen: no probe, no close.
    rawPointerClick(overlay ?? document.body);

    expect(onTest).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // And the form is still mounted afterwards, so nothing unmounted the target.
    expect(screen.getByRole('button', { name: 'Test connection' }).isConnected).toBe(true);
  });

  /**
   * Nothing in the markup this component ships blocks pointer events on the
   * footer or its buttons, and no ancestor intercepts them.
   *
   * The stylesheet is checked in `apps/desktop/src/renderer/settings-layout.test.ts`
   * instead: `ui` may not import the desktop renderer's CSS (DESIGN.md §3 —
   * `ui` imports `protocol` only), so this file can only speak for the DOM.
   */
  it('blocks nothing: no pointer-events override and no ancestor handler', () => {
    render(<SettingsForm {...baseProps} />);
    const footer = document.querySelector('.settings-form footer');
    expect(footer).not.toBeNull();

    const nodes: Element[] =
      footer === null ? [] : [footer, ...Array.from(footer.querySelectorAll('button'))];
    for (const node of nodes) {
      // No inline override at all. An empty string means "inherit the sheet",
      // which the stylesheet test checks; anything else here is a red flag.
      expect((node as HTMLElement).style.pointerEvents).toBe('');
    }

    // No ancestor carries a handler that could stop propagation or prevent the
    // default — what a backdrop close-handler would have to do to eat a click
    // between mousedown and click. React attaches listeners, not attributes, so
    // the attribute check is paired with the dispatch tests above and below,
    // which are the real evidence; this one catches a hand-written DOM handler.
    for (const node of footer === null ? [] : eventPath(footer)) {
      expect(node.getAttribute('onclick')).toBeNull();
      expect(node.getAttribute('onmousedown')).toBeNull();
      expect(node.getAttribute('onpointerdown')).toBeNull();
    }
  });

  /**
   * A raw click on "Test connection" fires the handler, and the node the events
   * were dispatched on is still the node in the document afterwards — i.e. the
   * button is not replaced between mousedown and click, which would leave the
   * click landing on a detached node.
   */
  it('fires the handler for a raw pointer sequence and keeps the same button node', () => {
    const onTest = vi.fn();
    render(<SettingsForm {...baseProps} onTest={onTest} />);

    const button = screen.getByRole('button', { name: 'Test connection' });
    rawPointerClick(button);

    expect(onTest).toHaveBeenCalledTimes(1);
    expect(button.isConnected).toBe(true);
    expect(screen.getByRole('button', { name: 'Test connection' })).toBe(button);
  });

  /**
   * The same, driven the way the manual test drove it: a raw click, then a probe
   * result arriving as a new prop. The click's own state update re-renders the
   * form and the arriving result re-renders it again, and the footer button must
   * survive both as the SAME node. A re-render that replaces the footer would be
   * the other candidate cause of a raw click landing on nothing.
   */
  it('keeps the button node across the re-renders a probe result causes', () => {
    const onTest = vi.fn();
    const view = render(<SettingsForm {...baseProps} onTest={onTest} />);

    const button = screen.getByRole('button', { name: 'Test connection' });
    rawPointerClick(button);
    expect(onTest).toHaveBeenCalledTimes(1);
    // The form re-rendered on the click's own state update ("Testing…").
    expect(button.isConnected).toBe(true);
    expect(screen.getByRole('button', { name: 'Test connection' })).toBe(button);

    // The core's answer arrives as a new connectionState prop, as the store
    // delivers it in the app.
    view.rerender(
      <SettingsForm
        {...baseProps}
        onTest={onTest}
        probeStatus="reachable"
        connectionState={{ reachable: true, models: ['qwen3'] }}
      />,
    );

    expect(button.isConnected).toBe(true);
    expect(screen.getByRole('button', { name: 'Test connection' })).toBe(button);
    expect(screen.getByText('Server reachable')).toBeTruthy();
  });
});
