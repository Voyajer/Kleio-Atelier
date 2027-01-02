// @vitest-environment node
/**
 * The chat's wrapping and scrolling contract, checked against the stylesheet
 * that implements it (stage 1.6 item 5).
 *
 * The user-visible defect was a horizontal scrollbar on the window when a
 * reasoning line got long. The cause was NOT a missing wrapping rule in the
 * abstract — it was that `ChatView` and `styles.css` had drifted apart: the
 * component emitted `.messages`, `.empty`, `.composer`, `.error-banner`,
 * `.reasoning-text` and `.message-content`, while the stylesheet defined
 * `.chat-messages`, `.chat-empty`, `.chat-composer`, `.banner` and nothing at
 * all for the last three. So the element that actually holds the reasoning text
 * carried no `overflow`, no `max-height` and no wrapping declaration of its
 * own, and the conversation scroller had no `flex: 1` / `min-height: 0`.
 *
 * jsdom computes no geometry and has no hit testing, so nothing here can prove
 * a line wrapped or that a scrollbar is absent. What these tests prove is that
 * the declarations the geometry depends on are present, on the selectors the
 * component actually renders, and coherent — so a regression in the CSS fails
 * here even though nothing in the DOM changed. This is the same pattern as
 * `settings-layout.test.ts`, for the same reason: DESIGN.md §3 forbids `ui`
 * from importing the desktop renderer, so the assertions live next to the
 * stylesheet.
 *
 * The DOM half — that the text element really carries `reasoning-text` and
 * holds the whole 5000-character run — is in
 * `packages/ui/src/features/chat/chat-view.test.tsx`.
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
 * `selector {` search would miss it and report a false failure.
 *
 * Comments are removed FIRST: a `/* … { … }` comment would otherwise be
 * mistaken for a rule body, and this stylesheet documents itself at length.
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

/** Every selector of every rule that carries a declaration STARTING WITH `property`. */
function selectorsWith(property: string): string[] {
  return rules
    .filter((entry) =>
      entry.declarations.some((declaration) => declaration.startsWith(`${property}:`)),
    )
    .flatMap((entry) => entry.selectors);
}

/**
 * Every class `ChatView.tsx` renders on the chat side, as it appears in
 * `styles.css`. Kept here as the single list both directions of the divergence
 * check read, so the two cannot drift from each other.
 *
 * `status-<state>`, `error-<code>` and `message-<role>` are state modifiers the
 * component also emits; they carry no rule of their own by design and are not
 * listed.
 */
const CHAT_SELECTORS = [
  '.chat-view',
  // Fix pass item 8: the chats panel's search box — the input and button on
  // ONE row (`.chats-search-row`), the two labelled checkboxes BELOW it
  // (`.chats-search-toggles`), and nothing overflowing the panel.
  '.chats-search',
  '.chats-search-row',
  '.chats-search-toggles',
  '.chats-search-row .chats-search-input',
  '.chats-search-row .chats-search-button',
  '.chats-search-toggles .chats-search-toggle',
  '.chats-search-results',
  '.chats-search-empty',
  '.chats-search-hit',
  '.chats-search-hit-title',
  '.chats-search-hit-snippet',
  '.chat-header',
  '.messages',
  '.empty',
  '.message',
  '.message-user',
  '.message-assistant',
  // Fix B: the message ROW carries the alignment (user right, rest left).
  '.message-row',
  '.message-row-user',
  '.message-row-assistant',
  '.message-role',
  '.reasoning',
  '.reasoning-toggle',
  '.reasoning-text',
  '.message-content',
  // Stage 1.6 item 6: the failed-turn marker and its Retry button.
  '.message-failure',
  '.message-failed-marker',
  '.message-failure-detail',
  '.retry',
  '.composer',
  '.composer textarea',
  '.composer .send',
  '.composer .stop',
  '.error-banner',
  '.error-banner button',
  '.error-hint',
  '.status',
  // Stage 3b fix pass (item 5): the DRAFT chat's visible identity — the notice
  // above the transcript and the draft empty state. Both render only for a
  // chat "+ New" created that has stored nothing yet, which is exactly the
  // case the user reported as "appears to do nothing".
  '.draft-chat-notice',
  // The compound selector the draft empty state actually uses
  // (`.empty.empty-draft`), which is how the stylesheet states it.
  '.empty.empty-draft',
  // Stage 1.6 item 8: the last turn's token counts, in the header. It renders
  // NOTHING when the server reported no usage, so it has no empty or placeholder
  // state to style — but when it does render it must be styled like the other
  // secondary text rather than arriving unstyled.
  '.usage',
  // Stage 3e fix pass (item 2): the chat-state chip in the header. The chip
  // itself, the wrapper that anchors the menu, the active modifier and the menu
  // are all classes `ChatView` emits, so all four need a rule.
  '.chat-state-chip-wrap',
  '.chat-state-chip',
  '.chat-state-chip-active',
  '.chat-state-menu',
  '.cursor',
];

describe('chat wrapping and scrolling (item 5)', () => {
  it('makes the chat header reflow instead of overlapping (item 1)', () => {
    // The defect: with a side panel open (Memory or Terminal) or a narrow
    // window, the header's items — the temporary label, the keep button, the
    // chat-state chip, the status badge, the working folder, the usage line,
    // the capability badges and the five buttons — no longer fit on one line,
    // and a flex row with no wrap squeezed them into each other: overlapping
    // buttons and badges at the minimum window size.
    //
    // The contract these declarations make:
    //  - `flex-wrap: wrap` so the items flow onto further lines instead of
    //    colliding;
    //  - a gap so wrapped items keep breathing room;
    //  - `min-width: 0` on every direct header item so each may shrink and
    //    clip instead of forcing its line wider;
    //  - the text-bearing items ellipsize (`.status`, `.usage`,
    //    `.working-folder`), the buttons keep their shape.
    expect(has('.chat-header', 'flex-wrap: wrap')).toBe(true);
    expect(has('.chat-header', 'gap: 8px')).toBe(true);
    expect(has('.chat-header', 'min-width: 0')).toBe(true);
    expect(has('.chat-header > *', 'min-width: 0')).toBe(true);
    for (const selector of [
      '.chat-header .status',
      '.chat-header .usage',
      '.chat-header .working-folder',
    ]) {
      expect(has(selector, 'overflow: hidden')).toBe(true);
      expect(has(selector, 'text-overflow: ellipsis')).toBe(true);
      expect(has(selector, 'white-space: nowrap')).toBe(true);
    }
    expect(has('.chat-header button', 'white-space: nowrap')).toBe(true);
  });

  it('places the trash button INSIDE the Trash header row, right and centred (item 7)', () => {
    // The defect: the empty-all button was a sibling BELOW the collapsible
    // header. The contract now:
    //  - `.chats-section-toggle` is the header row: flex, items centred, so
    //    the button and caret sit on the same line as the title;
    //  - the empty-all button carries `align-self: center` so it is vertically
    //    centred even if the row grows taller (armed text wraps);
    //  - the toggle is a real BUTTON inside the row (`.chats-section-toggle-
    //    title`) so the section stays keyboard-accessible — a div cannot nest
    //    a button, which is why the row itself is a div;
    //  - the title button carries `margin-right: auto`, so the trash button
    //    sits on the RIGHT immediately before the caret (caret far right)
    //    even when the title text grows — the follow-up pass restatement of
    //    item 7 ("move the trash button to the right, before the caret").
    expect(has('.chats-section-toggle', 'display: flex')).toBe(true);
    expect(has('.chats-section-toggle', 'align-items: center')).toBe(true);
    expect(has('.chats-empty-trash-button', 'align-self: center')).toBe(true);
    expect(has('.chats-section-toggle-title', 'cursor: pointer')).toBe(true);
    expect(has('.chats-section-toggle-title', 'margin-right: auto')).toBe(true);
  });

  it('gives the reasoning body its own wrapping and scrolling declarations', () => {
    // The element that carries the model's thinking. Every declaration here is
    // load-bearing:
    //  - `white-space: pre-wrap` keeps the model's line breaks AND wraps at the
    //    box edge. It is a `<pre>`, so the UA stylesheet's `white-space: pre`
    //    would otherwise win and the line would overflow.
    //  - `overflow-wrap: anywhere` breaks inside a word that has no break
    //    opportunity — an unbroken token run — and, unlike `break-word`,
    //    contributes to intrinsic sizing so the box does not grow to the run's
    //    width.
    //  - `max-height` + `overflow-y: auto` is the vertical scroll: one long
    //    reasoning block scrolls inside the bubble instead of pushing the
    //    conversation out of view.
    //  - `overflow-x: hidden` is the backstop that keeps a stray wide line from
    //    widening the container.
    //  - `min-width`/`min-height: 0` let the box shrink, or the max-height is
    //    never reached.
    expect(has('.reasoning-text', 'white-space: pre-wrap')).toBe(true);
    expect(has('.reasoning-text', 'overflow-wrap: anywhere')).toBe(true);
    expect(has('.reasoning-text', 'max-height: 12em')).toBe(true);
    expect(has('.reasoning-text', 'overflow-y: auto')).toBe(true);
    expect(has('.reasoning-text', 'overflow-x: hidden')).toBe(true);
    expect(has('.reasoning-text', 'min-width: 0')).toBe(true);
    expect(has('.reasoning-text', 'min-height: 0')).toBe(true);
    // The UA `<pre>` margin would add space the max-height does not account for.
    expect(has('.reasoning-text', 'margin: 0')).toBe(true);
  });

  it('makes the reasoning body the scrolling element, so the window need not scroll', () => {
    // The reasoning body must carry a max-height, and it must be the ONLY chat
    // box that does: two competing chat scrollers would each claim a slice of
    // the bubble and neither would be the element the arrangement assumes.
    // (`.settings-form` also carries a max-height — item 4 — and is a different
    // overlay entirely, so it is filtered out rather than treated as a
    // competing chat scroller.)
    const chatMaxHeights = selectorsWith('max-height').filter((selector) =>
      CHAT_SELECTORS.includes(selector),
    );
    expect(chatMaxHeights).toEqual(['.reasoning-text']);
    // The bubble itself must NOT scroll: if it did, the toggle button would be
    // part of the scrolling content and would leave the view — the same failure
    // mode as the settings footer in item 4.
    expect(has('.message', 'overflow-y')).toBe(false);
    expect(has('.reasoning', 'overflow-y')).toBe(false);
    // And the reasoning body must not be `overflow: hidden` alone, which would
    // clip the rest of a long block with no way to reach it.
    expect(has('.reasoning-text', 'overflow-y: auto')).toBe(true);
  });

  it('lets the bubble shrink instead of growing to its content', () => {
    // A flex item refuses to shrink below its content's min-content size. A
    // 5000-character unbroken run has a very large min-content width, so
    // without `min-width: 0` the bubble would be forced wider than the
    // container and push the page sideways — this is the horizontal defect.
    expect(has('.message', 'min-width: 0')).toBe(true);
    expect(has('.message', 'max-width: 80%')).toBe(true);
    // The wrapping declarations are on the bubble too, so the reply body and
    // anything else inside inherits them.
    expect(has('.message', 'white-space: pre-wrap')).toBe(true);
    expect(has('.message', 'overflow-wrap: anywhere')).toBe(true);
    // The reply body states its own rather than relying on inheritance alone.
    expect(has('.message-content', 'white-space: pre-wrap')).toBe(true);
    expect(has('.message-content', 'overflow-wrap: anywhere')).toBe(true);
    expect(has('.message-content', 'min-width: 0')).toBe(true);
  });

  /**
   * Fix B: the alignment contract. The ROW (`.message-row`) carries the
   * alignment, not the bubble: user messages sit on the right, assistant and
   * notes on the left, and the action bar under a user bubble is right-aligned
   * with it. The bubble keeps `max-width: 80%` (sizes to content up to 80% of
   * the pane) and its text stays left-aligned inside the bubble. The row can
   * shrink (`min-width: 0`) so an unbroken run wraps instead of widening the
   * pane — the same guard the bubble itself carries.
   */
  it('aligns user messages right and everything else left, without overflow', () => {
    // The row is a shrinkable flex column.
    expect(has('.message-row', 'display: flex')).toBe(true);
    expect(has('.message-row', 'flex-direction: column')).toBe(true);
    expect(has('.message-row', 'min-width: 0')).toBe(true);
    expect(has('.message-row', 'max-width: 100%')).toBe(true);
    // The row pins ITSELF to one side of the pane (align-self); align-items
    // alone would only align the bubble inside a full-width row.
    expect(has('.message-row', 'align-self: flex-start')).toBe(true);
    // User: right. The action bar rides the same alignment (align-items).
    expect(has('.message-row-user', 'align-self: flex-end')).toBe(true);
    expect(has('.message-row-user', 'align-items: flex-end')).toBe(true);
    // Assistant, local note and system note: left.
    expect(has('.message-row-assistant', 'align-self: flex-start')).toBe(true);
    expect(has('.message-row-assistant', 'align-items: flex-start')).toBe(true);
    // The bubble's text stays left-aligned even when the bubble sits right.
    expect(has('.message', 'text-align: left')).toBe(true);
    // The bubble still sizes to content up to 80% of the pane.
    expect(has('.message', 'max-width: 80%')).toBe(true);
  });

  it('wraps the rendered-markdown box and its code blocks, so a long line cannot widen the pane', () => {
    // Fix B: the renderer's `pre.code-block` keeps line breaks and the UA
    // stylesheet gives `<pre>` white-space: pre — a long unbroken code line
    // would widen the pane. The wrapping declarations are restated on the
    // markdown box and the pre/code/wrapper selectors (the `.reasoning-text`
    // pattern), not inherited.
    // Fix item 7: the markdown BOX is `white-space: normal` — it used to
    // inherit `pre-wrap` from `.message-content`, and the renderer's own
    // newlines between block elements (heading, list, table) rendered as
    // blank lines: visible gaps around every block. The code blocks keep
    // `pre-wrap` (their line breaks must survive); the box keeps the
    // min-width/max-width/overflow-wrap guard so a long code line still
    // cannot widen the pane.
    expect(has('.message-content-markdown', 'white-space: normal')).toBe(true);
    expect(has('.message-content-markdown', 'overflow-wrap: anywhere')).toBe(true);
    expect(has('.message-content-markdown', 'min-width: 0')).toBe(true);
    expect(has('.message-content-markdown pre', 'white-space: pre-wrap')).toBe(true);
    expect(has('.message-content-markdown pre', 'overflow-wrap: anywhere')).toBe(true);
    expect(has('.message-content-markdown pre code', 'white-space: pre-wrap')).toBe(true);
    expect(has('.message-content-markdown .code-block-wrapper', 'max-width: 100%')).toBe(true);
  });

  it('fix item 7: the PLAIN text boxes keep pre-wrap so line breaks survive', () => {
    // The fix must not lose the model's line breaks in the boxes that are NOT
    // markdown: the plain reply body and the user bubble's content.
    expect(has('.message-content', 'white-space: pre-wrap')).toBe(true);
    expect(has('.message', 'white-space: pre-wrap')).toBe(true);
  });

  it('keeps the conversation a flex child that can give up space', () => {
    // `flex: 1` + `min-height: 0` is what makes `.messages` the vertical scroller
    // for the whole conversation. Without `min-height: 0` the composer is pushed
    // off the bottom of the window — the item-4 failure mode, in a second place.
    expect(has('.messages', 'flex: 1')).toBe(true);
    expect(has('.messages', 'min-height: 0')).toBe(true);
    expect(has('.messages', 'overflow-y: auto')).toBe(true);
    // The backstop: nothing inside may widen the window.
    expect(has('.messages', 'overflow-x: hidden')).toBe(true);
    // The chat view itself is a column that can shrink.
    expect(has('.chat-view', 'display: flex')).toBe(true);
    expect(has('.chat-view', 'flex-direction: column')).toBe(true);
    expect(has('.chat-view', 'min-height: 0')).toBe(true);
  });

  it('keeps the composer on screen and out of the horizontal fight', () => {
    expect(has('.composer', 'flex-shrink: 0')).toBe(true);
    expect(has('.composer textarea', 'min-width: 0')).toBe(true);
    // The buttons must not be squeezed out of view by a long message list.
    expect(has('.composer .send', 'flex-shrink: 0')).toBe(true);
    expect(has('.composer .stop', 'flex-shrink: 0')).toBe(true);
  });

  it('keeps the failed-turn marker readable and its Retry button hittable', () => {
    // Stage 1.6 item 6. Two declarations are load-bearing:
    //  - the Retry button must not be squeezed out by a long server message,
    //    which is the item-4 failure mode (an unhittable button);
    //  - the detail line restates `overflow-wrap: anywhere` rather than
    //    inheriting it, because a server message can be one long unbroken run
    //    (a URL, a stack line) with no break opportunity.
    expect(has('.retry', 'flex-shrink: 0')).toBe(true);
    expect(has('.message-failure-detail', 'overflow-wrap: anywhere')).toBe(true);
    // The marker box must not scroll: the bubble is not a scroller, so the
    // button stays in view (the same rule item 5 established for `.reasoning`).
    expect(has('.message-failure', 'overflow-y')).toBe(false);
    // And it must be a distinct box, not prose run into the message.
    expect(has('.message-failure', 'display: flex')).toBe(true);
  });

  it('styles every class ChatView renders, and no class it does not', () => {
    // The divergence this item fixed, asserted in BOTH directions:
    //  1. every class the chat side emits has a rule, so nothing renders
    //     unstyled while looking styled;
    //  2. the stylesheet defines no rule for a name nothing emits, so there is
    //     exactly one naming per element rather than two competing ones.
    for (const name of CHAT_SELECTORS) {
      expect(definesRule(name), `styles.css has no rule for ${name}, which ChatView renders`).toBe(
        true,
      );
    }

    for (const stale of ['.chat-messages', '.chat-empty', '.chat-composer', '.banner']) {
      expect(
        definesRule(stale),
        `styles.css still defines ${stale}, a name no component renders`,
      ).toBe(false);
    }
  });

  it('turns no pointer events off anywhere in the chat', () => {
    // A `pointer-events: none` would make the toggle, Stop and Send unhittable
    // however correct they look. Item 4 established that this string is the
    // signature of a hit-target bug, so it is asserted absent for the whole
    // file rather than only for the chat.
    expect(stylesheet).not.toMatch(/pointer-events:\s*none/);
  });

  /**
   * Stage 4 item 4: the tool-call row must fit its container at a narrow
   * width — no horizontal scrollbar. The row is a flex line (`.tool-call-toggle`);
   * a `flex-shrink: 0` name or status forced the row wider than its container.
   * The declarations that keep the row inside its box are asserted here, the
   * same way the chat list's no-h-scroll contract (item 5e) is.
   */
  it('keeps the tool-call row inside its container at a narrow width', () => {
    // The row clips its own overflow and can shrink.
    expect(has('.tool-call-toggle', 'overflow: hidden')).toBe(true);
    expect(has('.tool-call-toggle', 'min-width: 0')).toBe(true);
    // The name, summary, note and status all clip to one line instead of
    // widening the row: each carries `overflow: hidden`, an ellipsis and
    // `min-width: 0` so it can shrink below its content.
    for (const selector of [
      '.tool-call-name',
      '.tool-call-summary',
      '.tool-call-note',
      '.tool-call-status',
    ]) {
      expect(has(selector, 'overflow: hidden')).toBe(true);
      expect(has(selector, 'text-overflow: ellipsis')).toBe(true);
      expect(has(selector, 'min-width: 0')).toBe(true);
    }
    // No `flex-shrink: 0` on the name or status: that was the overflow cause.
    expect(has('.tool-call-name', 'flex-shrink: 0')).toBe(false);
    expect(has('.tool-call-status', 'flex-shrink: 0')).toBe(false);
  });

  /**
   * Stage 4 item 4: the capability badges (Vision / Audio input) in the chat
   * header had NO rule at all, so the two badges rendered as plain inline text
   * with no space between them. The strip is a flex row with a gap and each
   * badge is a chip — asserted here so the space can never regress.
   */
  it('spaces the capability badges apart as chips', () => {
    expect(has('.capability-badges', 'display: flex')).toBe(true);
    expect(has('.capability-badges', 'gap: 8px')).toBe(true);
    expect(has('.capability-badge', 'border-radius: 999px')).toBe(true);
    expect(has('.capability-badge', 'white-space: nowrap')).toBe(true);
  });

  /**
   * Stage 3e fix pass (item 2): the chat-state chip in the chat header. The
   * chip is a small header item and its menu is an overlay, so two
   * declarations are load-bearing:
   *  - the wrapper is `position: relative` so the absolutely-positioned menu
   *    hangs off the chip instead of flowing into the header row (an item that
   *    pushed the other header buttons sideways would be the item-4 failure
   *    mode);
   *  - the chip does not shrink: a header item squeezed out of view is the
   *    same failure.
   */
  it('anchors the chat-state chip menu and keeps the chip in the header', () => {
    expect(has('.chat-state-chip-wrap', 'position: relative')).toBe(true);
    expect(has('.chat-state-menu', 'position: absolute')).toBe(true);
    expect(has('.chat-state-chip', 'flex-shrink: 0')).toBe(true);
    expect(has('.chat-state-chip', 'white-space: nowrap')).toBe(true);
    // The menu is an overlay, so it must not become a second chat scroller.
    expect(has('.chat-state-menu', 'max-height')).toBe(false);
  });

  /**
   * Fix pass item 8: the chats panel's search box was misaligned — the input,
   * the button and the two labelled checkboxes were laid out by nothing at all,
   * so they flowed as inline boxes in an unpredictable order and could stick
   * out of the 240 px panel. The markup now states the arrangement (one row
   * for input + button, a following row for the two labelled checkboxes) and
   * the stylesheet makes it real. jsdom computes no geometry, so what is
   * asserted here is the same thing `chat-layout.test.ts` always asserts: the
   * DECLARATIONS the arrangement depends on, on the selectors the component
   * actually renders — so a regression in the CSS fails here even though
   * nothing in the DOM changed.
   */
  it('lays the search box out as one input+button row with the checkboxes below, no overflow', () => {
    // The container is a column: the row first, the toggles below.
    expect(has('.chats-search', 'display: flex')).toBe(true);
    expect(has('.chats-search', 'flex-direction: column')).toBe(true);
    // Nothing may stick out of the panel: the box clips its own overflow.
    expect(has('.chats-search', 'overflow: hidden')).toBe(true);
    expect(has('.chats-search', 'min-width: 0')).toBe(true);

    // The ROW: input and button on ONE line.
    expect(has('.chats-search-row', 'display: flex')).toBe(true);
    expect(has('.chats-search-row', 'flex-direction: row')).toBe(true);
    expect(has('.chats-search-row', 'align-items: center')).toBe(true);
    // The input takes the remaining width and can shrink; the button keeps its
    // natural size (it must stay hittable — the item-4 failure mode).
    expect(has('.chats-search-row .chats-search-input', 'flex: 1')).toBe(true);
    expect(has('.chats-search-row .chats-search-input', 'min-width: 0')).toBe(true);
    expect(has('.chats-search-row .chats-search-button', 'flex-shrink: 0')).toBe(true);

    // The TOGGLES row: the two labelled checkboxes BELOW the input row, each
    // on one line, wrapping only when the panel is genuinely too narrow.
    expect(has('.chats-search-toggles', 'display: flex')).toBe(true);
    expect(has('.chats-search-toggles', 'flex-direction: row')).toBe(true);
    expect(has('.chats-search-toggles', 'flex-wrap: wrap')).toBe(true);
    expect(has('.chats-search-toggles .chats-search-toggle', 'white-space: nowrap')).toBe(true);
    // Each label is a flex row so its checkbox and text sit on one line.
    expect(has('.chats-search-toggles .chats-search-toggle', 'display: flex')).toBe(true);
    expect(has('.chats-search-toggles .chats-search-toggle', 'align-items: center')).toBe(true);
  });

  it('keeps the search results inside the panel', () => {
    // The results box must NOT become a second chat scroller: the layout
    // contract above pins `.reasoning-text` as the only chat box with a
    // max-height, and the results list grows instead (the panel's column
    // lays it out). Every hit clips its title to one line with an ellipsis
    // and wraps its snippet, so nothing widens the panel.
    expect(has('.chats-search-results', 'max-height')).toBe(false);
    expect(has('.chats-search-results', 'display: flex')).toBe(true);
    expect(has('.chats-search-hit-title', 'overflow: hidden')).toBe(true);
    expect(has('.chats-search-hit-title', 'text-overflow: ellipsis')).toBe(true);
    expect(has('.chats-search-hit-snippet', 'overflow-wrap: anywhere')).toBe(true);
  });

  /**
   * Fix pass item 5e: the chat LIST must never show a horizontal scrollbar.
   * The rows clip their own titles (ellipsis + `min-width: 0`), so nothing
   * overflows in the first place; the rows themselves fit the list (`width:
   * calc(100% - 8px)` absorbs their 4px inset instead of adding to it), and
   * the list states `overflow-x: hidden` as the belt-and-braces half — the
   * same pattern `.messages` uses for the conversation (the item-4 backstop).
   */
  it('keeps the chat list free of a horizontal scrollbar', () => {
    expect(has('.chats-list', 'overflow-y: auto')).toBe(true);
    expect(has('.chats-list', 'overflow-x: hidden')).toBe(true);
    // The rows shrink and clip instead of widening the panel.
    expect(has('button.chat-title', 'overflow: hidden')).toBe(true);
    expect(has('button.chat-title', 'text-overflow: ellipsis')).toBe(true);
    expect(has('button.chat-title', 'white-space: nowrap')).toBe(true);
    // The rows fit the list: their 4px inset is subtracted from the width,
    // not added on top of it (a `width: 100%` row with `margin: 0 4px` sits
    // 4px past the list's right edge and forces a horizontal scrollWidth).
    expect(has('button.chat-row', 'width: calc(100% - 8px)')).toBe(true);
    expect(has('.chat-row.chat-row-draft', 'width: calc(100% - 8px)')).toBe(true);
  });
});
