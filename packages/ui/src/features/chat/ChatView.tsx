import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';

import type { ChatStateWire, ConnectionConfig, SwipeGroup } from '@kleio/protocol';

import { capabilityBadges } from '../settings/SettingsForm.js';

import {
  isImageAttachment,
  type AttachmentRefUi,
  type ChatStoreState,
  type ToolCallUi,
  type UiMessage,
} from '../../state/chat-store.js';
import { ApprovalBanner } from './ApprovalBanner.js';
import { MarkdownRenderer, hasMarkdown } from './MarkdownRenderer.js';
import { QueuedApprovals } from './QueuedApprovals.js';
import type { SlashCommandUi } from './slash-commands.js';
import {
  isStateToggleCommand,
  knownSlashCommand,
  matchingSlashCommands,
} from './slash-commands.js';
import { ToolCallLine } from './ToolCallLine.js';

/**
 * Stage 3e item 7: whether a provider's base URL points at a LOCAL server.
 * localhost / 127.0.0.1 / ::1 (and their explicit-port forms) are local; the
 * comparison is on the hostname only, so a trailing path or port does not
 * matter. A malformed URL is treated as NON-local (fail closed: the warning
 * shows when Kleio cannot tell, which is the honest answer for a temporary
 * chat that promises not to store).
 */
function isLocalProvider(config: ConnectionConfig): boolean {
  try {
    const url = new URL(config.provider.baseUrl);
    const host = url.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export interface ChatViewProps {
  state: ChatStoreState;
  onSend: (text: string) => void;
  /** Retry the failed message (stage 1.6 item 6). Resends it, no new copy. */
  onRetry: () => void;
  onStop: () => void;
  onOpenSettings: () => void;
  /** Stage 2c item 4: toggle the terminal workspace beside the chat. */
  onOpenTerminal: () => void;
  /**
   * Stage 4b item 5: toggle the context panel beside the chat. One at a time
   * with the terminal — the App switches the right-hand slot between them.
   */
  onOpenContext: () => void;
  /** Stage 2a: answer a pending approval request. */
  onAnswerApproval: (
    requestId: string,
    decision: 'approve' | 'deny' | 'defer' | 'dismiss',
    note?: string,
  ) => void;
  /** Stage 2d item 1: create a rule from an approval ("Always"/"Never" buttons). */
  onAlwaysRule?: (input: { words: string[]; decision: 'always' | 'never'; tool: string }) => void;
  /**
   * Stage 2g item 1: save one rule per selected segment from the per-segment
   * dialog. Called once per row the user marked Always or Never. Absent when
   * the connection cannot save rules — the banner then shows no "Always"
   * button even when segments are present.
   */
  onAlwaysSegment?: (input: {
    words: string[];
    decision: 'always' | 'never';
    tool: string;
  }) => void;
  /** Stage 2a: update the note draft for a pending approval. */
  onUpdateApprovalNote: (requestId: string, note: string) => void;
  /**
   * Stage 2a gap fix: ask the CORE to pause the countdown (focus/hover detected).
   * The UI owns no timer; it sends the command and renders what the core reports.
   */
  onPauseApprovalTimer: (requestId: string) => void;
  /** Stage 2a gap fix: ask the CORE to resume a paused countdown. */
  onResumeApprovalTimer: (requestId: string) => void;
  /**
   * Stage 3b item 8: export this chat. Absent when the shell has no export
   * surface — the header then shows no export buttons at all.
   */
  onExport?: (format: 'markdown' | 'json') => void;
  /**
   * Stage 3c item 2: the attachment surface (paste, drop, attach). Absent when
   * the shell has none (tests, a headless host) — the composer then shows no
   * attach affordance and paste/drop do nothing, rather than failing.
   */
  attachments?: {
    /** The chat the attachments belong to (the thumbnails read from it). */
    chatId: string;
    /**
     * Save one image by BYTES (the renderer never writes files: the main
     * process sniffs, caps, sanitizes, hashes and stores it). Returns the
     * stored reference or a classified refusal.
     */
    save(
      bytes: Uint8Array,
      fileName: string | undefined,
    ): Promise<{ ok: true; ref: AttachmentRefUi } | { ok: false; code: string; message: string }>;
    /**
     * Read one attachment back as a base64 data URL (the inline thumbnail and
     * the click-for-larger view). Only a sniffable image is returned.
     */
    read(
      name: string,
    ): Promise<{ ok: true; dataUrl: string } | { ok: false; code: string; message: string }>;
    /** Queue one stored reference (the paste/drop/attach path adds it). */
    add(ref: AttachmentRefUi): void;
    /** Drop one queued reference (the chip's remove button). */
    remove(name: string): void;
    /** The queued references, oldest first (the chips above the composer). */
    pending: AttachmentRefUi[];
  };
  /**
   * Stage 3b item 6: edit a user message in place. Decision 043: `rowId` is the
   * message's STORED row id (`messages.id`) — the durable identity every
   * operation is addressed by. A message with no row has no id and no operations.
   */
  onEditMessage?: (rowId: string, content: string) => void;
  /**
   * Decision 044 (Part A item A1): delete ONE message (its whole tool step when
   * it is part of one, all swipe candidates when it is a swiped reply). The
   * confirmation in the view says that deleting does NOT undo anything on the
   * computer when the removed rows ran tools.
   */
  onDeleteMessage?: (rowId: string) => void;
  /**
   * Decision 044 (Part A item A2): "Delete from here" — a separate action with
   * its own confirmation. Removes this message and everything after it.
   */
  onDeleteFromHere?: (rowId: string) => void;
  /** Stage 3b item 6: regenerate from a message (confirmation in view). */
  onRegenerateFrom?: (rowId: string) => void;
  /** Stage 3b item 7: branch from a message into a new chat. */
  onBranchFrom?: (rowId: string) => void;
  /**
   * Stage 3b fix pass (decision 042): swipe a reply — regenerate it as a new
   * candidate. Only the LAST assistant reply of a no-tools turn swipes; the
   * view hides the arrows when the core refuses (a tool turn keeps the
   * "Regenerate from here" flow). Decision 043: addressed by the row id.
   */
  onSwipeRegenerate?: (rowId: string) => void;
  /**
   * Stage 3b fix pass (decision 042): switch the active candidate of a swipe
   * group (the `‹ n/m ›` arrows). `groupId`/`targetId` are the core's ids.
   */
  onSwipeSwitch?: (groupId: string, targetId: string) => void;
  /**
   * Stage 3b fix pass (item 3): set the per-message markdown/raw toggle.
   * The core is the single holder (the `markdown_toggle` column), so this
   * sends the `set-markdown-toggle` command. Decision 043: `rowId` is the
   * message's STORED row id.
   */
  onSetMarkdownToggle?: (rowId: string, showRaw: boolean) => void;
  /**
   * Stage 3b fix pass (item 7, decision 035 amendment): dismiss the quiet
   * title-failure notice. The notice itself lives in `state.titleNotice`;
   * this only clears it (the store's `dismissTitleNotice`).
   */
  onDismissTitleNotice?: () => void;
  /**
   * Stage 3D item 5: dismiss the turn notice from loop detection or
   * invalid-arguments brake. The notice itself lives in `state.turnNotice`;
   * this only clears it (the store's `dismissTurnNotice`).
   */
  onDismissTurnNotice?: () => void;
  /**
   * Stage 3e item 5: drop one queued approval (the away queue). The entry
   * itself lives in `state.queuedApprovals`; this only sends the
   * `dismiss-queued-approval` command. Absent when the connection cannot
   * dismiss — the list then renders read-only.
   */
  onDismissQueued?: (requestId: string) => void;
  /**
   * Stage 3b fix pass (item 5): the id of the DRAFT chat the view is showing,
   * when it is one (a chat "+ New" created that has stored nothing yet). The
   * view renders a visible empty-state affordance for it and focuses the
   * composer, so the switch is SEEABLE — the bug report was that "+ New"
   * appeared to do nothing. Absent for a stored chat.
   */
  draftChatId?: string;
  /**
   * Stage 3e item 7: the id of the TEMPORARY chat the view is showing, when
   * it is one. The view renders the "Temporary" label in the header, the
   * "Keep this chat" button and the one-per-chat non-local-provider warning
   * for it. Absent for every stored chat (the honest default).
   */
  temporaryChatId?: string;
  /**
   * Stage 3e item 7: "Keep this chat" — promote the temporary chat into the
   * database. Absent when the view is not showing a temporary chat (no
   * button is rendered) or the shell cannot promote. Carries the chat id so
   * the shell knows what to promote even if it tracks several.
   */
  onKeepChat?: (chatId: string) => void;
  /**
   * Stage 3e fix pass item 2: toggle the chat's state (away / read-only /
   * careful) through the store's `setChatState` — the same command the slash
   * commands use. The header chip renders from `state.chatState` and calls
   * this with the new WHOLE state, so the core stays the single holder.
   * Absent when the shell cannot toggle: the chip still shows the state,
   * but its menu items do nothing (there is no path to change it).
   */
  onSetChatState?: (state: ChatStateWire) => void;
  /**
   * Stage 3c item 6: the no-vision prompt state. When the user has queued an
   * image but the current model has NO vision, the composer shows a clear
   * prompt with the three choices (remove the image, send without it, use the
   * vision model). The view renders it from this flag; the store sets it when
   * the core refuses a send with the no-vision marker. Absent (undefined)
   * means "no prompt needed" — the exact shape before item 6.
   *
   * Item 1: Added `unknown` field to distinguish between vision explicitly off
   * and vision unknown (the model's capabilities could not be determined).
   * Item 3: Removed `onRemoveImages` (the chip has an x).
   */
  noVisionPrompt?: {
    /** Whether the prompt is shown (the user queued an image, model lacks vision). */
    visible: boolean;
    /** The model id that lacks vision (shown in the prompt text). */
    model: string;
    /** The configured vision model id, when one is set (offers the switch). */
    visionModel?: string;
    /** Whether vision is unknown (can't tell) rather than explicitly off. */
    unknown: boolean;
    /** Send the text without the images and dismiss the prompt. */
    onSendWithout: () => void;
    /** Send the text WITH the images anyway (when vision is unknown). */
    onSendAnyway: () => void;
    /** Switch to the configured vision model and dismiss the prompt. */
    onUseVisionModel: () => void;
  };
}

/**
 * One message bubble. Reasoning stays collapsed until opened.
 *
 * The class names here are the ones `apps/desktop/src/renderer/styles.css`
 * defines. Stage 1.6 item 5 found the two lists had diverged — the component
 * emitted `.messages`, `.empty`, `.composer`, `.error-banner`, `.reasoning-text`
 * and `.message-content` while the stylesheet defined `.chat-messages`,
 * `.chat-empty`, `.chat-composer`, `.banner` and nothing at all for the last
 * three — which is why the chat scroller had no `flex: 1` / `min-height: 0` /
 * `overflow` and a long line could widen the window. The component's names won,
 * because they are the ones the tests and the DOM already assert; the stylesheet
 * was brought in line and the stale aliases are gone.
 */
/**
 * Stage 3b fix pass (item 3): the per-message markdown/raw toggle is now
 * DB-backed (the `markdown_toggle` column, migration v5 — the column itself is
 * item 3's work and was never given a decision number of its own; this file
 * used to cite "decision 043" for it, which was wrong, because 043 is the
 * ADDRESSING decision, see
 * docs/decisions/043-message-addressing-by-row-id.md). The store owns the
 * state (`markdownToggles` keyed by the message's STORED row id); the view
 * reads from `state.markdownToggles[message.rowId]` and sends the
 * `set-markdown-toggle` command on click. The core is the single holder — the
 * DB is the source of truth, not localStorage.
 *
 * Decision 043: the toggle is addressed by the stored row id and NOT by
 * position. A message with no row id (an echoed local bubble the core has not
 * stored) gets no toggle at all, because there is no row to write a preference
 * to.
 */

/**
 * Stage 3c item 2: one inline attachment thumbnail in a message bubble. The
 * reference is read back through the shell as a base64 data URL (the main
 * process sniffs the bytes again and returns only a sniffable image — never
 * a file path the window could navigate to). Clicking the thumbnail opens
 * the larger view (a modal overlay with the same data URL); Escape or a
 * click on the overlay closes it. Absent `read` (no shell surface) renders
 * an inert chip with the file name instead — honest absence, never a guess.
 *
 * Stage 4c item 3: a DOCUMENT attachment renders as a chip (name + type +
 * size) instead of a thumbnail — there is no image to show, and the model
 * reads the document's text/map through the core's wire path.
 */
function AttachmentThumbnail({
  ref: attachment,
  chatId,
  read,
}: {
  ref: AttachmentRefUi;
  chatId: string | undefined;
  read:
    | ((
        name: string,
      ) => Promise<{ ok: true; dataUrl: string } | { ok: false; code: string; message: string }>)
    | undefined;
}): React.ReactNode {
  if (!isImageAttachment(attachment)) {
    // Stage 4c item 3: a document chip — name, type and size, no image.
    // Fix item 6: the chip shows the ORIGINAL name (the reference's
    // `originalName`, else the stored name minus its hash prefix) — never
    // the hash-prefixed stored name.
    return (
      <span
        className="attachment-thumb attachment-thumb-document"
        data-testid={`attachment-document-${attachment.name}`}
        title={`${attachment.mime}, ${String(attachment.size)} bytes`}
      >
        {attachment.originalName ?? stripStoredNamePrefix(attachment.name)}
      </span>
    );
  }
  return <ImageAttachmentThumbnail ref={attachment} chatId={chatId} read={read} />;
}

function ImageAttachmentThumbnail({
  ref: attachment,
  chatId,
  read,
}: {
  ref: AttachmentRefUi;
  chatId: string | undefined;
  read:
    | ((
        name: string,
      ) => Promise<{ ok: true; dataUrl: string } | { ok: false; code: string; message: string }>)
    | undefined;
}): React.ReactNode {
  const [dataUrl, setDataUrl] = useState<string | undefined>(undefined);
  const [larger, setLarger] = useState(false);
  // Fix item 6: the DISPLAY name — the reference's `originalName`, else the
  // stored name minus its 12-hex hash prefix (an older reference). The
  // test ids, keys and the bytes read stay keyed by the STORED name.
  const displayName = attachment.originalName ?? stripStoredNamePrefix(attachment.name);
  // The overlay is a dialog: Escape closes it (the same rule as the
  // slash-menu's Escape), and the overlay itself is click-to-close.
  useEffect(() => {
    if (!larger) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setLarger(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [larger]);
  useEffect(() => {
    if (read === undefined || chatId === undefined) return;
    let cancelled = false;
    void read(attachment.name).then((result) => {
      if (!cancelled && result.ok) setDataUrl(result.dataUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [attachment.name, chatId, read]);

  if (read === undefined || chatId === undefined) {
    return (
      <span
        className="attachment-thumb attachment-thumb-inert"
        data-testid={`attachment-inert-${attachment.name}`}
      >
        {displayName}
      </span>
    );
  }
  if (dataUrl === undefined) {
    return (
      <span
        className="attachment-thumb attachment-thumb-loading"
        data-testid={`attachment-loading-${attachment.name}`}
      >
        …
      </span>
    );
  }
  return (
    <>
      <button
        type="button"
        className="attachment-thumb"
        data-testid={`attachment-thumb-${attachment.name}`}
        aria-label={`View ${displayName} larger`}
        onClick={() => setLarger(true)}
      >
        <img src={dataUrl} alt={displayName} className="attachment-thumb-img" />
      </button>
      {larger && (
        // The overlay is a click-to-close dialog. The a11y rule wants every
        // mouse action to have a keyboard equivalent: Escape (registered on
        // the window while the overlay is open, above) IS that equivalent —
        // the click is a convenience, never the only way out.
        // biome-ignore lint/a11y/useKeyWithClickEvents: Escape on the window closes the overlay while it is open (the effect above).
        <div
          className="attachment-lightbox"
          role="dialog"
          aria-label={`${displayName} larger view`}
          data-testid={`attachment-lightbox-${attachment.name}`}
          onClick={() => setLarger(false)}
        >
          <img src={dataUrl} alt={displayName} className="attachment-lightbox-img" />
        </div>
      )}
    </>
  );
}

/**
 * Stage 4 follow-up item 4: the honest incomplete-marker text, one line per
 * cause. The cause comes from the STORED row (migration 14's column, read
 * through the get-state result's `incompleteCauses`), so the text is the
 * same after a reopen as it was live. An absent cause is the restart case —
 * and also every row written before the column existed — which is the only
 * honest reading left for it.
 */
function incompleteText(cause: 'stopped' | 'loop' | undefined): string {
  if (cause === 'stopped') {
    return 'Stopped — you pressed Stop, so the reply was cut short.';
  }
  if (cause === 'loop') {
    return 'Stopped — a repeating reply was cut short.';
  }
  return 'Reply was incomplete — Kleio restarted before it finished.';
}

function MessageBubble({
  message,
  showRaw,
  onRetry,
  chatId,
  readAttachment,
  toolRender,
  toolCalls,
  userLabel,
}: {
  message: UiMessage;
  /** The store's tool list — the single holder of the calls the splits point at. */
  toolCalls: ToolCallUi[];
  /**
   * Stage 4b item 2: the label a user message bubble carries. The user's name
   * when they set one in Settings ("What should Kleio call you?"); 'You'
   * otherwise. The message itself is untouched — role 'user' and the content
   * are exactly as they are — only the label above it changes.
   */
  userLabel: string;
  /** The stored markdown/raw preference (stage 3b fix pass item 3). */
  showRaw: boolean;
  onRetry: () => void;
  /** Stage 3c item 2: the chat the bubble belongs to (the thumbnail reads). */
  chatId: string | undefined;
  /** Stage 3c item 2: the shell's attachment read path, when there is one. */
  readAttachment:
    | ((
        name: string,
      ) => Promise<{ ok: true; dataUrl: string } | { ok: false; code: string; message: string }>)
    | undefined;
  /**
   * Stage 4 follow-up (item 2): the tool row that renders INSIDE this bubble,
   * at the split point the store stamped on it. The bubble cuts its content
   * at the split's offset and renders the row between the slices, so the
   * text written before the call stays above it and the text after below.
   * Undefined for a bubble that carries no tool call.
   */
  toolRender?: (call: ToolCallUi) => React.ReactNode;
}): React.ReactNode {
  const [open, setOpen] = useState(false);
  // Fix item 5: a compaction note renders as ONE collapsed line with the
  // summary expandable — the toggle starts closed, the summary is revealed
  // on click. The flag comes from the store (the live replacement event or
  // the stored row after a reopen).
  const [summaryOpen, setSummaryOpen] = useState(false);
  const failed = message.failed;
  // Stage 4 follow-up (item 2): the bubble's split points and the tool calls
  // they point at (the store's tool list is the single holder; the bubble
  // only references the keys, and the parent renders each row through
  // `toolRender`).
  const splits = message.toolSplits ?? [];
  const splitCalls = toolCalls.filter((call) => splits.some((split) => split.callKey === call.key));

  // Stage 3b item 1: Determine if this is an assistant message with markdown content
  const isAssistant = message.role === 'assistant';
  const shouldRenderMarkdown =
    isAssistant && hasMarkdown(message.content) && !message.streaming && !showRaw;

  // Fix item 5: a compaction note is ONE collapsed line — a toggle button
  // reveals the summary. The stale "Summarising…" text never survives (the
  // core replaced the row in place), so the toggle only ever carries the
  // summary. Plain notes (no flag) keep the normal rendering below.
  if (message.role === 'local_note' && message.compaction === true) {
    return (
      <div
        className="message message-local_note message-compaction"
        data-testid={`compaction-note-${message.rowId ?? message.id}`}
      >
        <div className="message-role">Note</div>
        <button
          type="button"
          className="compaction-toggle"
          aria-expanded={summaryOpen}
          onClick={() => setSummaryOpen((previous) => !previous)}
        >
          {summaryOpen ? 'Hide summary' : 'Show summary'}
        </button>
        {summaryOpen && (
          <div className="message-content">
            <div className="message-content-text">{message.content}</div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={`message message-${message.role}${failed ? ' message-failed' : ''}${message.incomplete ? ' message-incomplete' : ''}`}
      data-failed={failed ? 'true' : undefined}
      data-incomplete={message.incomplete ? 'true' : undefined}
    >
      <div className="message-role">
        {message.role === 'user' ? userLabel : message.role === 'local_note' ? 'Note' : 'Kleio'}
      </div>
      {message.reasoning.length > 0 && (
        <div className="reasoning">
          <button
            type="button"
            className="reasoning-toggle"
            aria-expanded={open}
            onClick={() => setOpen((previous) => !previous)}
          >
            {open ? 'Hide reasoning' : 'Show reasoning'}
          </button>
          {open && (
            // The reasoning body is its own scrolling box: a long line wraps
            // inside the bubble and a long block scrolls inside this max-height
            // instead of pushing the conversation out of view (item 5).
            // Stage 3b item 1: Reasoning stays plain monospace
            <pre className="reasoning-text">{message.reasoning}</pre>
          )}
        </div>
      )}
      {/* Stage 4 follow-up (item 2): the bubble's content, cut at each tool
          split the store stamped on it, with the tool row between the slices.
          A bubble with no splits renders its content exactly as before.
          Follow-up item 2: EVERY segment of a split bubble renders through
          the markdown renderer when it carries markdown — a bubble with a
          tool row used to show its text plain, which is why a mid-reply
          call turned the whole reply into raw markdown. The segments render
          independently (each is a complete slice), so an open code fence
          that spans a split renders as an incomplete block in both halves —
          the streaming renderer's honest fallback. */}
      <div className="message-content">
        {splits.length > 0 && toolRender !== undefined ? (
          splits.map((split, splitIndex) => {
            const previousOffset = splitIndex === 0 ? 0 : (splits[splitIndex - 1]?.offset ?? 0);
            const isLast = splitIndex === splits.length - 1;
            const call = splitCalls.find((entry) => entry.key === split.callKey);
            // Follow-up item 1: the text AFTER the last split belongs BELOW
            // that split's tool row, in its own segment — the pre-call text
            // above the row, the post-call text under it. (It used to share
            // the row's text segment, which put it above the row.)
            const textAfter = isLast ? message.content.slice(split.offset) : '';
            const textBefore = message.content.slice(previousOffset, split.offset);
            // Follow-up item 2: a segment carries markdown when the WHOLE
            // segment does (the same gate as the non-split path); plain
            // segments keep the `.message-content-text` box. A markdown
            // segment renders the same way the non-split path does — the
            // renderer's own `.message-content-markdown` box, NOT wrapped in
            // `.message-content-text`, so the flex column's gap and the
            // bubble's pre-wrap never fight the block-level markdown.
            const segmentIsMarkdown = isAssistant && !showRaw && hasMarkdown(textBefore);
            return (
              <div key={split.callKey} className="message-tool-split">
                {segmentIsMarkdown ? (
                  <MarkdownRenderer
                    content={textBefore}
                    isStreaming={message.streaming && isLast}
                  />
                ) : (
                  <div className="message-content-text">
                    {textBefore}
                    {message.streaming && isLast && (
                      <span className="cursor" aria-hidden="true">
                        ▍
                      </span>
                    )}
                  </div>
                )}
                {call !== undefined && toolRender(call)}
                {textAfter.length > 0 &&
                  (isAssistant && !showRaw && hasMarkdown(textAfter) ? (
                    <MarkdownRenderer content={textAfter} />
                  ) : (
                    <div className="message-content-text">{textAfter}</div>
                  ))}
              </div>
            );
          })
        ) : shouldRenderMarkdown ? (
          <MarkdownRenderer content={message.content} isStreaming={message.streaming} />
        ) : (
          <>
            {message.content}
            {message.streaming && (
              <span className="cursor" aria-hidden="true">
                ▍
              </span>
            )}
          </>
        )}
        {/* Fix pass item 5b: the Raw/Rendered button lives in the Delete/Branch
            ACTION ROW, not inside the bubble — the bubble carries only the
            text, the actions row carries the controls. */}
      </div>
      {/* Stage 3c item 2: the inline thumbnails — one per attachment
          reference, click for a larger view. Absent on a text-only message
          (the exact shape today). */}
      {message.attachments !== undefined && message.attachments.length > 0 && (
        <div
          className="message-attachments"
          data-testid={`message-attachments-${message.rowId ?? message.id}`}
        >
          {message.attachments.map((attachment) => (
            <AttachmentThumbnail
              key={attachment.name}
              ref={attachment}
              chatId={chatId}
              read={readAttachment}
            />
          ))}
        </div>
      )}
      {failed && (
        // The failed marker and the Retry button live ON the message (stage 1.6
        // item 6): the user message stays visible, says what went wrong, and
        // offers to resend it. Retry does not add a copy — the core replays the
        // message it already holds.
        //
        // NO `role="alert"` here on purpose: the error BANNER is the alert, and
        // a second one would make `getByRole('alert')` ambiguous and put two
        // live regions on screen for one failure. The marker is a label, read
        // in place; `data-failed` on the bubble is what the tests and any CSS
        // hook key off.
        <div className="message-failure">
          <span className="message-failed-marker">Failed</span>
          <span className="message-failure-detail">{failed.message}</span>
          <button type="button" className="retry" onClick={onRetry}>
            Retry
          </button>
        </div>
      )}
      {message.incomplete && (
        // Stage 3a item 3 (decision 032): the reply cut short. The partial is
        // real content the user saw being written, so it stays visible — this
        // marker says honestly what happened. A label, not an alert (same
        // reasoning as the failed marker above).
        //
        // Stage 4 follow-up item 4: the marker says WHAT happened, from the
        // cause stored ON the row — a user stop, a loop, or the restart. The
        // old text claimed the restart for every cut-short reply, which was
        // a lie for a stopped or looped one. The cause survives a reopen
        // because it lives in the database, not in the event that ended it.
        <div className="message-incomplete-marker" data-testid="incomplete-marker">
          {incompleteText(message.incompleteCause)}
        </div>
      )}
    </div>
  );
}

/**
 * Stage 3b item 6: the action bar under a message. Edit on a user message;
 * delete on any message; regenerate and branch on an assistant message. The
 * regenerate/delete actions confirm in place — the spec asks for a
 * confirmation, and an inline dialog keeps the user's place in the transcript.
 * Hidden entirely when the shell supplies no message-operation handlers.
 *
 * Decision 043: every action is addressed by the message's STORED row id and
 * is rendered ONLY when that id exists. A bubble the core has not stored yet
 * (an echoed local message) therefore offers NO action bar, because there is
 * no row to address — an unknown id is an error and changes nothing, so the
 * view never sends one.
 *
 * Decision 044 (Part A items A1/A2): "Delete" removes ONLY this message (its
 * whole tool step when it is part of one, all swipe candidates when it is a
 * swiped reply) and its confirmation says so — including that deleting does
 * NOT undo anything on the computer when the removed rows ran tools.
 * "Delete from here" is a SEPARATE action with its OWN confirmation and does
 * what Delete did before (this message and everything after it). Edit and
 * regenerate keep their current behaviour.
 */
function MessageActions({
  message,
  showRaw,
  isLastAssistant,
  ranTools,
  onEditMessage,
  onDeleteMessage,
  onDeleteFromHere,
  onRegenerateFrom,
  onBranchFrom,
  onSwipeRegenerate,
  onSetMarkdownToggle,
}: {
  message: UiMessage;
  /** The stored markdown/raw preference (stage 3b fix pass item 3). */
  showRaw: boolean;
  isLastAssistant: boolean;
  /**
   * Decision 044 (Part A item A1): true when the message's turn ran tool
   * calls. The Delete confirmation says so honestly — deleting does NOT undo
   * anything a tool did on the computer. Computed by the caller from the
   * transcript (the view's own record of the turn's tool lines).
   */
  ranTools: boolean;
  onEditMessage?: (rowId: string, content: string) => void;
  onDeleteMessage?: (rowId: string) => void;
  onDeleteFromHere?: (rowId: string) => void;
  onRegenerateFrom?: (rowId: string) => void;
  onBranchFrom?: (rowId: string) => void;
  /**
   * Fix pass item 5a: present when the swipe control renders a Regenerate
   * entry point for this message — the action bar then hides its own, so the
   * latest reply carries exactly ONE Regenerate button.
   */
  onSwipeRegenerate?: (rowId: string) => void;
  /** Fix pass item 5b: the Raw/Rendered toggle, now part of this action row. */
  onSetMarkdownToggle?: (rowId: string, showRaw: boolean) => void;
}): React.ReactNode {
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.content);
  const [confirming, setConfirming] = useState<'regenerate' | 'delete' | 'delete-from' | null>(
    null,
  );

  // Decision 043: no stored row, no operations. Read ONCE into a local so the
  // JSX below narrows the optional id and the handlers below it can use it.
  const rowId = message.rowId;
  if (rowId === undefined) return null;
  if (
    onEditMessage === undefined &&
    onDeleteMessage === undefined &&
    onDeleteFromHere === undefined &&
    onRegenerateFrom === undefined &&
    onBranchFrom === undefined
  ) {
    return null;
  }

  const saveEdit = (): void => {
    const next = editDraft.trim();
    if (next.length > 0 && next !== message.content) {
      onEditMessage?.(rowId, next);
    }
    setEditing(false);
  };

  // Decision 044 (Part A item A1): the Delete confirmation says honestly
  // that deleting does NOT undo anything on the computer when the message
  // being removed ran tools (a tool step).
  const toolWarning = ranTools
    ? 'This message ran tools — deleting it does NOT undo anything they did on the computer.'
    : '';

  return (
    <div className="message-actions">
      {message.role === 'user' && !message.streaming && onEditMessage !== undefined && (
        <button
          type="button"
          data-testid={`edit-message-${rowId}`}
          onClick={() => {
            setEditDraft(message.content);
            setEditing(true);
          }}
        >
          Edit
        </button>
      )}
      {onDeleteMessage !== undefined && (
        <button
          type="button"
          data-testid={`delete-message-${rowId}`}
          onClick={() => setConfirming('delete')}
        >
          Delete
        </button>
      )}
      {onDeleteFromHere !== undefined && (
        <button
          type="button"
          data-testid={`delete-from-here-${rowId}`}
          onClick={() => setConfirming('delete-from')}
        >
          Delete from here
        </button>
      )}
      {/* Fix pass item 5a: ONE Regenerate button on the latest reply. The
          swipe control (SwipeControl) renders its own Regenerate entry point
          for a no-tool turn; this action-bar button is the tool-turn path
          (the core refuses a swipe on a tool turn). When the swipe control
          will render for this message the action bar stays out of the way, so
          the latest reply never carries two. */}
      {message.role === 'assistant' &&
        isLastAssistant &&
        !message.streaming &&
        onRegenerateFrom !== undefined &&
        onSwipeRegenerate === undefined && (
          <button
            type="button"
            data-testid={`regenerate-message-${rowId}`}
            onClick={() => setConfirming('regenerate')}
          >
            Regenerate
          </button>
        )}
      {onBranchFrom !== undefined && (
        <button
          type="button"
          data-testid={`branch-message-${rowId}`}
          onClick={() => onBranchFrom(rowId)}
        >
          Branch
        </button>
      )}
      {/* Fix pass item 5b: the Raw/Rendered toggle (stage 3b fix pass item 3)
          moved here, into the Delete/Branch action row. */}
      {message.role === 'assistant' && !message.streaming && onSetMarkdownToggle !== undefined && (
        <button
          type="button"
          className="markdown-toggle"
          data-testid={`markdown-toggle-${rowId}`}
          onClick={() => onSetMarkdownToggle(rowId, !showRaw)}
          aria-label={showRaw ? 'Show rendered markdown' : 'Show raw markdown'}
          title={showRaw ? 'Show rendered markdown' : 'Show raw markdown'}
          aria-pressed={showRaw}
        >
          {showRaw ? 'Rendered' : 'Raw'}
        </button>
      )}
      {editing && (
        <div className="message-edit" data-testid={`edit-form-${rowId}`}>
          <textarea
            value={editDraft}
            aria-label="Edit message"
            onChange={(event) => setEditDraft(event.target.value)}
          />
          <button type="button" data-testid={`edit-save-${rowId}`} onClick={saveEdit}>
            Save
          </button>
          <button type="button" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </div>
      )}
      {confirming !== null && (
        <div className="message-confirm" role="alertdialog" data-testid={`confirm-${confirming}`}>
          {confirming === 'regenerate' ? (
            <span>
              Discard everything after this message and ask again? This does NOT undo anything a
              later turn did on the computer.
            </span>
          ) : confirming === 'delete-from' ? (
            <span>
              Delete this message and everything after it? This does NOT undo anything a turn did on
              the computer.
            </span>
          ) : (
            <span>Delete only this message? {toolWarning}</span>
          )}
          <button
            type="button"
            data-testid={`confirm-yes-${confirming}`}
            onClick={() => {
              if (confirming === 'regenerate') onRegenerateFrom?.(rowId);
              else if (confirming === 'delete-from') onDeleteFromHere?.(rowId);
              else onDeleteMessage?.(rowId);
              setConfirming(null);
            }}
          >
            {confirming === 'regenerate'
              ? 'Regenerate'
              : confirming === 'delete-from'
                ? 'Delete from here'
                : 'Delete'}
          </button>
          <button type="button" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Whether the transcript message at `index` is the LAST assistant message —
 * the only one the spec offers "regenerate from here" / swipe on. True when no
 * later entry carries an assistant message.
 */
function isLastAssistantMessage(transcript: ChatStoreState['transcript'], index: number): boolean {
  const entry = transcript[index];
  if (entry === undefined || entry.kind !== 'message' || entry.message.role !== 'assistant') {
    return false;
  }
  for (let i = index + 1; i < transcript.length; i += 1) {
    const later = transcript[i];
    if (later !== undefined && later.kind === 'message' && later.message.role === 'assistant') {
      return false;
    }
  }
  return true;
}

/**
 * Stage 3b fix pass (decision 042): whether the turn the assistant reply at
 * `index` belongs to ran tool calls. The transcript interleaves tool-call
 * lines with the messages of the turn they belong to, so the reply's turn
 * spans from the previous user message up to and including this reply; any
 * tool-call line in that span proves the turn ran tools, and the swipe is
 * refused (the reply keeps the "Regenerate from here" flow instead). The
 * CORE enforces the same rule on the stored rows (a tool_call part on the
 * turn's rows, or a tool-result row, refuses the swipe); this is the view's
 * mirror so the entry point never offers a swipe the core would refuse.
 */
function turnRanToolCalls(transcript: ChatStoreState['transcript'], index: number): boolean {
  for (let i = index - 1; i >= 0; i -= 1) {
    const entry = transcript[i];
    if (entry === undefined) continue;
    if (entry.kind === 'tool-call') return true;
    if (entry.kind === 'message' && entry.message.role === 'user') return false;
  }
  return false;
}

/**
 * Decision 044 (Part A item A1): whether the message at `index` belongs to a
 * turn that ran tool calls — a tool-call line BEFORE it in the same turn (the
 * assistant asked, the tools ran) or AFTER it up to the next user message (the
 * assistant's step carries tool calls). Used for the Delete confirmation's
 * honest "does NOT undo anything on the computer" warning: the deletion may
 * sweep a whole tool step, and the user must know what that step did.
 */
function messageRanToolCalls(transcript: ChatStoreState['transcript'], index: number): boolean {
  // Before: a tool-call line since the previous user message.
  for (let i = index - 1; i >= 0; i -= 1) {
    const entry = transcript[i];
    if (entry === undefined) continue;
    if (entry.kind === 'tool-call') return true;
    if (entry.kind === 'message' && entry.message.role === 'user') break;
  }
  // After: a tool-call line before the next user message.
  for (let i = index + 1; i < transcript.length; i += 1) {
    const entry = transcript[i];
    if (entry === undefined) continue;
    if (entry.kind === 'tool-call') return true;
    if (entry.kind === 'message' && entry.message.role === 'user') break;
  }
  return false;
}

/**
 * Stage 3b fix pass (decision 042): the swipe control under the LATEST
 * assistant reply of a no-tools turn. It is the UI's entry point to the
 * swipe flow: a single-candidate reply (nothing swiped yet) shows ONLY the
 * Regenerate button — no ‹ n/m › arrows, there is nothing to switch to —
 * and clicking it sends `swipe-regenerate`, which creates the group. Once
 * the group has 2+ candidates the SAME control becomes the `‹ n/m ›` arrows
 * (with the Regenerate button kept for further candidates). The Regenerate
 * button's testid (`swipe-regenerate-<rowId>`) is stable across both
 * shapes, so a driver that clicks it works before and after the first swipe.
 *
 * Decision 043: the control is keyed by the reply's STORED row id, and no
 * control is rendered for a reply the core has not stored (there is no row to
 * swipe).
 *
 * A tool-turn reply never reaches this component: the view renders it only
 * for the latest assistant reply of a turn that ran no tools, and the core
 * refuses a swipe on a tool turn anyway (the "Regenerate from here" flow
 * with its warning stays the tool-turn path).
 */
function SwipeArrows({
  group,
  rowId,
  onSwipeRegenerate,
  onSwipeSwitch,
}: {
  /** The stored group when one exists; undefined before the first swipe. */
  group: SwipeGroup | undefined;
  /** The rendered reply's stored row id (decision 043). */
  rowId: string;
  onSwipeRegenerate?: (rowId: string) => void;
  onSwipeSwitch?: (groupId: string, targetId: string) => void;
}): React.ReactNode {
  // A single-candidate group and "no group yet" render the SAME shape: the
  // entry point (the Regenerate button only). Only 2+ candidates show the
  // ‹ n/m › arrows — there is nothing to switch to otherwise.
  const total = group?.candidates.length ?? 0;
  const activeIndex =
    group === undefined
      ? -1
      : group.candidates.findIndex((candidate) => candidate.id === group.activeId);
  const showArrows = total >= 2;
  const previous =
    group !== undefined && activeIndex > 0
      ? group.candidates[activeIndex - 1]
      : group !== undefined
        ? group.candidates[total - 1]
        : undefined;
  const next =
    group !== undefined && activeIndex < total - 1
      ? group.candidates[activeIndex + 1]
      : group !== undefined
        ? group.candidates[0]
        : undefined;
  return (
    <div className="swipe-arrows" data-testid={`swipe-arrows-${rowId}`}>
      {showArrows && (
        <>
          <button
            type="button"
            className="swipe-prev"
            data-testid={`swipe-prev-${rowId}`}
            aria-label="Previous candidate"
            disabled={onSwipeSwitch === undefined || previous === undefined}
            onClick={() => {
              if (group !== undefined && previous !== undefined) {
                onSwipeSwitch?.(group.groupId, previous.id);
              }
            }}
          >
            ‹
          </button>
          <span className="swipe-position" data-testid={`swipe-position-${rowId}`}>
            {String(activeIndex + 1)}/{String(total)}
          </span>
          <button
            type="button"
            className="swipe-next"
            data-testid={`swipe-next-${rowId}`}
            aria-label="Next candidate"
            disabled={onSwipeSwitch === undefined || next === undefined}
            onClick={() => {
              if (group !== undefined && next !== undefined) {
                onSwipeSwitch?.(group.groupId, next.id);
              }
            }}
          >
            ›
          </button>
        </>
      )}
      {onSwipeRegenerate !== undefined && (
        <button
          type="button"
          className="swipe-regenerate"
          data-testid={`swipe-regenerate-${rowId}`}
          title="Regenerate this reply as a new candidate"
          onClick={() => onSwipeRegenerate(rowId)}
        >
          Regenerate
        </button>
      )}
    </div>
  );
}

/**
 * Stage 3b fix pass (decision 042): render the swipe control for one
 * transcript entry. Returns the `‹ n/m ›` arrows (or, before the first
 * swipe, the lone Regenerate entry point) ONLY for the LATEST assistant
 * reply of a turn that ran no tools:
 *
 *  - not the latest assistant reply → nothing (the spec swipes the latest
 *    reply only);
 *  - the latest reply of a turn that ran tool calls → nothing: the reply
 *    keeps the existing "Regenerate from here" flow with its warning
 *    (MessageActions), and the core refuses a swipe on a tool turn;
 *  - a reply with no stored row id → nothing (decision 043: there is no row
 *    to swipe, so the entry point is not offered);
 *  - otherwise → the control, wired to the stored group when one exists.
 *
 * Decision 043: the group is found by the ACTIVE candidate's row id
 * (`activeId`), never by a position — the group carries no position field.
 */
function SwipeControl({
  message,
  transcript,
  index,
  swipeGroups,
  onSwipeRegenerate,
  onSwipeSwitch,
}: {
  message: UiMessage;
  transcript: ChatStoreState['transcript'];
  index: number;
  swipeGroups: SwipeGroup[];
  onSwipeRegenerate?: (rowId: string) => void;
  onSwipeSwitch?: (groupId: string, targetId: string) => void;
}): React.ReactNode {
  const rowId = message.rowId;
  if (rowId === undefined) return null;
  if (!isLastAssistantMessage(transcript, index)) return null;
  if (turnRanToolCalls(transcript, index)) return null;
  const group = swipeGroups.find((candidate) => candidate.activeId === rowId);
  return (
    <SwipeArrows
      group={group}
      rowId={rowId}
      onSwipeRegenerate={onSwipeRegenerate}
      onSwipeSwitch={onSwipeSwitch}
    />
  );
}

/**
 * The last turn's token counts, or nothing at all (stage 1.6 item 8).
 *
 * DESIGN.md §4: "Unknown is shown as unknown, not zero." Decision 003 records
 * that the wire reports usage in three shapes and that "absent stays absent,
 * never zero". So this component has exactly three behaviours and each is
 * tested:
 *
 *  - both counters present  → "12 in / 34 out tokens";
 *  - one counter present    → show ONLY that one, never inventing the other;
 *  - neither present        → render NOTHING: no element, no "0 tokens", no
 *                             placeholder, no empty box taking up space.
 *
 * The counters are never summed and never defaulted to 0. A total would be a
 * number the server did not report, which is the exact failure mode this line
 * must not have.
 */
function UsageLine({ usage }: { usage: ChatStoreState['lastUsage'] }): React.ReactNode {
  if (!usage) return null;
  const { inputTokens, outputTokens } = usage;
  // Belt-and-braces: the store already refuses to record an empty report, so
  // this guard should be unreachable. It stays because the failure it prevents
  // — an empty line that looks like a placeholder — is the one this item exists
  // to prevent, and a view should not depend on a store invariant it cannot see.
  if (inputTokens === undefined && outputTokens === undefined) return null;

  const parts: string[] = [];
  if (inputTokens !== undefined) parts.push(`${inputTokens} in`);
  if (outputTokens !== undefined) parts.push(`${outputTokens} out`);

  return (
    <span className="usage" data-testid="last-usage">
      {parts.join(' / ')} tokens
    </span>
  );
}

/**
 * Stage 3e fix pass (item 2): the header chip for the chat's state.
 *
 * The chip is a compact read-out of what is currently tightened for this chat
 * — "Normal" when nothing is, otherwise the active states joined ("Away",
 * "Read-only", "Away, read-only") — coloured when any state is on. Clicking
 * it opens a small menu with the three toggles (away, read-only, careful),
 * each of which sends the WHOLE new state through `onSetChatState` — the same
 * `set-chat-state` command the `/away`, `/readonly` and `/careful` slash
 * commands use, so there is exactly one path that changes the state.
 *
 * The chip works while a reply is running: it only sends a command and the
 * core decides what the running turn does with it (item 1). Nothing here
 * depends on the turn.
 *
 * `state` is the store's `chatState`, undefined until the core has answered
 * `get-chat-state`. The chip still renders — it shows the default state — and
 * the menu is inert (a toggle would need a state to build on that the core
 * has not reported yet), which is the honest behaviour for a state the UI has
 * not loaded.
 */
function ChatStateChip({
  state,
  onToggle,
}: {
  state: ChatStateWire | undefined;
  onToggle: ((next: ChatStateWire) => void) | undefined;
}): React.ReactNode {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  // Click outside the chip closes the menu (the same pattern the attachment
  // lightbox uses: a listener on the window, removed on unmount).
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      const node = wrapRef.current;
      if (node !== null && event.target instanceof Node && !node.contains(event.target)) {
        setOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  if (state === undefined) {
    // The core has not answered `get-chat-state` yet. The chip says so rather
    // than guessing "Normal" — an unread state is not the default state.
    return (
      <span className="chat-state-chip chat-state-chip-unknown" data-testid="chat-state-chip">
        Chat state: not loaded
      </span>
    );
  }

  // The menu offers the four states the user can toggle from here (stage 4a
  // item 4: memory off joins away, read-only and careful). A temporary chat's
  // memoryOff is forced on by the core (the state only tightens), so the chip
  // SHOWS it and the toggle exists like every other — the core decides what a
  // temporary chat does with it.
  const active: string[] = [];
  if (state.attendance === 'away') active.push('Away');
  if (state.readOnly) active.push('Read-only');
  if (state.careful) active.push('Careful');
  if (state.memoryOff) active.push('Memory off');
  const on = active.length > 0;
  const label = on ? active.join(', ') : 'Normal';

  const toggle = (key: 'attendance' | 'readOnly' | 'careful' | 'memoryOff'): void => {
    setOpen(false);
    if (onToggle === undefined) return;
    onToggle({
      ...state,
      ...(key === 'attendance'
        ? { attendance: state.attendance === 'away' ? 'present' : 'away' }
        : { [key]: !state[key] }),
    });
  };

  return (
    <span className="chat-state-chip-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`chat-state-chip${on ? ' chat-state-chip-active' : ''}`}
        data-testid="chat-state-chip"
        title="This chat's state — click to change"
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => setOpen((value) => !value)}
      >
        {label}
      </button>
      {open && (
        <span className="chat-state-menu" data-testid="chat-state-menu" role="menu">
          <button
            type="button"
            role="menuitemcheckbox"
            data-testid="chat-state-toggle-away"
            aria-checked={state.attendance === 'away'}
            onClick={() => toggle('attendance')}
          >
            {state.attendance === 'away' ? 'Back (present)' : 'Away'}
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            data-testid="chat-state-toggle-read-only"
            aria-checked={state.readOnly}
            onClick={() => toggle('readOnly')}
          >
            Read-only
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            data-testid="chat-state-toggle-careful"
            aria-checked={state.careful}
            onClick={() => toggle('careful')}
          >
            Careful
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            data-testid="chat-state-toggle-memory-off"
            aria-checked={state.memoryOff}
            onClick={() => toggle('memoryOff')}
          >
            Memory off
          </button>
        </span>
      )}
    </span>
  );
}

/**
 * Stage 3b item 9: the one-line confirmation for an unknown `/…`. Extracted
 * from `ChatView` so the composer's keyboard handling stays out of the main
 * component's cognitive complexity budget.
 */
function SlashConfirm({
  text,
  onSend,
  onCancel,
}: {
  text: string;
  onSend: (text: string) => void;
  onCancel: () => void;
}): React.ReactNode {
  return (
    <div className="slash-confirm" role="alertdialog" data-testid="slash-confirm">
      <span>“{text}” is not a known command. Send it as a normal message?</span>
      <button type="button" data-testid="slash-confirm-yes" onClick={() => onSend(text)}>
        Send
      </button>
      <button type="button" data-testid="slash-confirm-no" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

/**
 * The composer's slash-command autocomplete menu (stage 3b item 9). Extracted
 * from `ChatView` for complexity; selection fills the draft with `/name `.
 */
function SlashMenu({
  matches,
  index,
  onHover,
  onSelect,
}: {
  matches: readonly SlashCommandUi[];
  index: number;
  onHover: (index: number) => void;
  onSelect: (name: string) => void;
}): React.ReactNode {
  return (
    <div className="slash-menu" data-testid="slash-menu" role="listbox">
      {matches.map((command, commandIndex) => (
        <button
          key={command.name}
          type="button"
          role="option"
          aria-selected={commandIndex === index}
          data-testid={`slash-option-${command.name}`}
          className={commandIndex === index ? 'slash-option active' : 'slash-option'}
          onMouseEnter={() => onHover(commandIndex)}
          onClick={() => {
            onSelect(command.name);
          }}
        >
          <span className="slash-name">/{command.name}</span>
          <span className="slash-description">{command.description}</span>
          {!command.implemented && <span className="slash-stage">not available yet</span>}
        </button>
      ))}
    </div>
  );
}

/**
 * The composer's key handling while the slash menu is open (stage 3b item 9):
 * arrow keys move the selection, Enter/Tab selects, Escape clears. Returns
 * true when the key was consumed by the menu. Extracted from `ChatView` for
 * cognitive complexity.
 */
function handleSlashKeys(
  event: React.KeyboardEvent<HTMLTextAreaElement>,
  matches: readonly SlashCommandUi[],
  index: number,
  setIndex: (updater: (index: number) => number) => void,
  setDraft: (draft: string) => void,
): boolean {
  if (matches.length === 0) return false;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    setIndex(() => (index + 1) % matches.length);
    return true;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    setIndex(() => (index - 1 + matches.length) % matches.length);
    return true;
  }
  if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
    const selected = matches[index];
    if (selected !== undefined) {
      event.preventDefault();
      setDraft(`/${selected.name} `);
      return true;
    }
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    setDraft('');
    return true;
  }
  return false;
}

/** Clear states for server down, model loading and other errors. */
function ErrorBanner({
  error,
  onDismiss,
}: {
  error: NonNullable<ChatStoreState['error']>;
  onDismiss: () => void;
}): React.ReactNode {
  const label =
    error.code === 'server-unreachable'
      ? 'Server not reachable'
      : error.code === 'server-slow'
        ? 'Server is still working'
        : error.code === 'model-loading'
          ? 'Model is loading'
          : error.code === 'unauthorized'
            ? 'Server rejected the API key'
            : error.code === 'model-not-found'
              ? 'Model not found'
              : 'Problem';

  return (
    <div className={`error-banner error-${error.code}`} role="alert">
      <strong>{label}.</strong> <span>{error.message}</span>
      {error.retryable && <span className="error-hint"> You can try again.</span>}
      <button type="button" onClick={onDismiss} aria-label="Dismiss error">
        ×
      </button>
    </div>
  );
}

/** Whether the scroller sits at (or within a few px of) the bottom. */
function isScrollerAtBottom(node: HTMLDivElement): boolean {
  return node.scrollHeight - node.scrollTop - node.clientHeight <= 24;
}

/** The total message content length of a transcript (the auto-scroll's signal). */
/**
 * Stage 4 item 2: strip the 12-hex content-hash prefix the main process adds
 * to a stored name (`<sha256-12><sanitized-name>`, attachments.ts
 * `uniqueStoredName`), so the composer shows the ORIGINAL file name as a
 * tooltip instead of the stored one. Only a leading run of 12 hex characters
 * is stripped; a name without that prefix (an older build, or a plain name)
 * is returned unchanged.
 */
export function stripStoredNamePrefix(name: string): string {
  return name.replace(/^[0-9a-f]{12}/, '');
}

function transcriptLength(transcript: ChatStoreState['transcript']): number {
  return transcript.reduce(
    (sum, entry) => sum + (entry.kind === 'message' ? entry.message.content.length : 0),
    0,
  );
}

/**
 * The index of the FIRST transcript entry that is an anchored pending
 * approval's card (stage 2g item 3), or -1 when none is anchored. Module-level
 * so the component's cognitive complexity stays down; the match is the same
 * one the inline-card render uses.
 */
function firstApprovalTranscriptIndex(
  pendingApprovals: ChatStoreState['pendingApprovals'],
  transcript: ChatStoreState['transcript'],
): number {
  for (const approval of pendingApprovals) {
    if (approval.toolCallKey === undefined) continue;
    const index = transcript.findIndex(
      (entry) => entry.kind === 'tool-call' && String(entry.call.key) === approval.toolCallKey,
    );
    if (index >= 0) return index;
  }
  return -1;
}

/**
 * Stage 4 follow-up (item 2): the id of the message whose bubble carries the
 * FIRST anchored pending approval's card (the pill's scroll target). A tool
 * call that renders INSIDE a streaming bubble has no top-level transcript
 * entry, so the scroll target is found through the bubble's splits instead.
 * Undefined when no anchored approval lives on a bubble.
 */
function firstApprovalMessageId(
  pendingApprovals: ChatStoreState['pendingApprovals'],
  transcript: ChatStoreState['transcript'],
): string | undefined {
  for (const approval of pendingApprovals) {
    if (approval.toolCallKey === undefined) continue;
    const entry = transcript.find(
      (candidate) =>
        candidate.kind === 'message' &&
        (candidate.message.toolSplits ?? []).some(
          (split) => String(split.callKey) === approval.toolCallKey,
        ),
    );
    if (entry !== undefined && entry.kind === 'message') return entry.message.id;
  }
  return undefined;
}

/**
 * The composer footer (stage 3c item 2): the queued attachment chips, the
 * no-vision prompt, the attachment error, the attach button and its file
 * picker, the slash-command menu, the message textarea and the send/stop
 * button. Extracted from `ChatView` so the component's cognitive complexity
 * stays under the cap; every piece of behaviour is unchanged.
 */
/**
 * Stage 4 item 2: one queued attachment as a THUMBNAIL chip. The composer used
 * to show the stored file name, which carries the 12-hex content-hash prefix
 * (`abcdef012345shot.png`) — noise to the user. The chip now reads the image
 * back through the shell surface (the same `read` the inline bubble thumbnail
 * uses) and shows it as a small image, with the ORIGINAL name (the stored name
 * minus the hash prefix) as a tooltip. The remove button keeps working.
 *
 * Honest absence: without a shell surface (or before the bytes arrive) the chip
 * falls back to the inert name chip — a real chip, never a broken image.
 *
 * Stage 4c item 3: a DOCUMENT chip shows the ORIGINAL name plus the sniffed
 * type and the size (name / type / size) — there is no image to read back.
 */
/** Format a byte count for the chip (honest, plain: "1.2 MB", "345 KB"). */
function formatBytes(size: number): string {
  if (size < 1024) return `${String(size)} B`;
  if (size < 1024 * 1024) return `${String(Math.round(size / 1024))} KB`;
  return `${String(Math.round((size / (1024 * 1024)) * 10) / 10)} MB`;
}

function PendingAttachmentChip({
  ref: attachment,
  chatId,
  read,
  onRemove,
}: {
  ref: AttachmentRefUi;
  chatId: string | undefined;
  read:
    | ((
        name: string,
      ) => Promise<{ ok: true; dataUrl: string } | { ok: false; code: string; message: string }>)
    | undefined;
  onRemove: (name: string) => void;
}): React.ReactNode {
  const [dataUrl, setDataUrl] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (read === undefined || chatId === undefined) return;
    let cancelled = false;
    void read(attachment.name).then((result) => {
      if (!cancelled && result.ok) setDataUrl(result.dataUrl);
    });
    return () => {
      cancelled = true;
    };
  }, [attachment.name, chatId, read]);

  // Fix item 6: prefer the reference's own `originalName`; strip the stored
  // name's hash prefix only as the fallback (an older reference).
  const originalName = attachment.originalName ?? stripStoredNamePrefix(attachment.name);
  const removeButton = (
    <button
      type="button"
      className="attachment-chip-remove"
      data-testid={`attachment-remove-${attachment.name}`}
      aria-label={`Remove ${originalName}`}
      onClick={() => onRemove(attachment.name)}
    >
      ×
    </button>
  );

  // Stage 4c item 3: a DOCUMENT chip shows name, type and size (no image to
  // read back — the document's text/map rides the core's wire path).
  if (!isImageAttachment(attachment)) {
    return (
      <span
        className="attachment-chip attachment-chip-document"
        data-testid={`attachment-chip-${attachment.name}`}
        title={`${attachment.mime}, ${String(attachment.size)} bytes`}
      >
        <span className="attachment-chip-name">{originalName}</span>
        <span className="attachment-chip-meta">
          {attachment.mime} · {formatBytes(attachment.size)}
        </span>
        {removeButton}
      </span>
    );
  }

  if (read === undefined || chatId === undefined || dataUrl === undefined) {
    // No shell surface, or the bytes have not arrived yet: the honest inert
    // chip with the original name (never the hash-prefixed stored name).
    return (
      <span
        className="attachment-chip attachment-chip-inert"
        data-testid={`attachment-chip-${attachment.name}`}
        title={originalName}
      >
        <span className="attachment-chip-name">{originalName}</span>
        {removeButton}
      </span>
    );
  }
  return (
    <span
      className="attachment-chip attachment-chip-thumb"
      data-testid={`attachment-chip-${attachment.name}`}
      title={originalName}
    >
      <img src={dataUrl} alt={originalName} className="attachment-chip-thumb-img" />
      {removeButton}
    </span>
  );
}

function ComposerFooter({
  state,
  draft,
  setDraft,
  slashMatches,
  slashIndex,
  setSlashIndex,
  attachments,
  noVisionPrompt,
  attachmentError,
  setAttachmentError,
  handlePaste,
  handleAttachFiles,
  submit,
  onStop,
  composerRef,
  fileInputRef,
}: {
  state: ChatStoreState;
  draft: string;
  setDraft: (draft: string) => void;
  slashMatches: readonly SlashCommandUi[];
  slashIndex: number;
  setSlashIndex: (updater: (index: number) => number) => void;
  attachments: ChatViewProps['attachments'];
  noVisionPrompt: ChatViewProps['noVisionPrompt'];
  attachmentError: string | undefined;
  setAttachmentError: (error: string | undefined) => void;
  handlePaste: (event: React.ClipboardEvent) => void;
  handleAttachFiles: (files: FileList | null) => void;
  submit: () => void;
  onStop: () => void;
  composerRef: React.RefObject<HTMLTextAreaElement | null>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
}): React.ReactNode {
  return (
    // Stage 4 item 3: the drop handlers moved to the whole chat view (the
    // `.chat-view` section), so the composer is no longer its own drop zone —
    // it only keeps the paste handler.
    <footer className="composer" onPaste={handlePaste}>
      {/* Stage 3c item 2: the queued attachments — one chip per reference,
          each with a remove button. Shown above the composer so the user
          sees exactly what will be sent. */}
      {attachments !== undefined && attachments.pending.length > 0 && (
        <div className="attachment-chips" data-testid="attachment-chips">
          {attachments.pending.map((ref) => (
            <PendingAttachmentChip
              key={ref.name}
              ref={ref}
              chatId={attachments.chatId}
              read={attachments.read}
              onRemove={attachments.remove}
            />
          ))}
        </div>
      )}
      {/* Stage 3c item 6: the no-vision prompt. When the user has queued an
          image but the current model has NO vision, the composer shows a
          clear prompt with the three choices: remove the image, send without
          it, or use the configured vision model. Shown ABOVE the chips so
          the user sees the warning before acting on the queue. */}
      {noVisionPrompt?.visible === true && (
        <div className="no-vision-prompt" role="alert" data-testid="no-vision-prompt">
          <span>
            {noVisionPrompt.unknown
              ? `Can't tell whether this model sees images.`
              : `The current model (${noVisionPrompt.model}) cannot see images.`}
          </span>
          <div className="no-vision-actions">
            {/* Item 3: Removed "Remove image" button (the chip has an x) */}
            <button
              type="button"
              data-testid="no-vision-send-without"
              onClick={noVisionPrompt.onSendWithout}
            >
              Send without image
            </button>
            {noVisionPrompt.unknown && (
              <button
                type="button"
                data-testid="no-vision-send-anyway"
                onClick={noVisionPrompt.onSendAnyway}
              >
                Send anyway
              </button>
            )}
            {noVisionPrompt.visionModel !== undefined && (
              <button
                type="button"
                data-testid="no-vision-use-vision-model"
                onClick={noVisionPrompt.onUseVisionModel}
              >
                Use vision model ({noVisionPrompt.visionModel})
              </button>
            )}
          </div>
        </div>
      )}
      {/* Stage 3c item 2: the clear error for a refused attachment (over the
          20 MB cap, an unsupported type, an empty file). Dismissible. */}
      {attachmentError !== undefined && (
        <div className="attachment-error" role="alert" data-testid="attachment-error">
          <span>{attachmentError}</span>
          <button
            type="button"
            data-testid="attachment-error-dismiss"
            aria-label="Dismiss the attachment error"
            onClick={() => setAttachmentError(undefined)}
          >
            ×
          </button>
        </div>
      )}
      {/* Stage 3c item 2: the attach button and its hidden file picker. The
          picker accepts exactly the four sniffed types; the main process
          sniffs the bytes again, so a lying extension is refused there. */}
      {attachments !== undefined && (
        <>
          <button
            type="button"
            className="attach"
            data-testid="attach-button"
            aria-label="Attach a file"
            onClick={() => fileInputRef.current?.click()}
          >
            📎
          </button>
          {/* Stage 4c item 3: the picker accepts images AND documents. The
              accept list is a HINT only — the main process sniffs the bytes
              and refuses anything it does not accept, so a lying extension
              is refused there (the stage 3c item 7 rule). */}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.oasis.opendocument.text,application/vnd.oasis.opendocument.spreadsheet,application/vnd.oasis.opendocument.presentation,text/csv,text/plain"
            multiple
            data-testid="attach-input"
            hidden
            onChange={(event) => {
              handleAttachFiles(event.target.files);
              event.target.value = '';
            }}
          />
        </>
      )}
      {/* Stage 3b item 9: the slash-command autocomplete. Shown while the
          draft is a bare `/` or `/partial`; arrow keys move, Enter/Tab
          selects, Escape clears. */}
      {slashMatches.length > 0 && (
        <SlashMenu
          matches={slashMatches}
          index={slashIndex}
          onHover={(index) => setSlashIndex(() => index)}
          onSelect={(name) => setDraft(`/${name} `)}
        />
      )}
      <textarea
        ref={composerRef}
        value={draft}
        placeholder="Message Kleio…"
        aria-label="Message"
        data-testid="composer"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (handleSlashKeys(event, slashMatches, slashIndex, setSlashIndex, setDraft)) return;
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {state.running ? (
        <button type="button" className="stop" onClick={onStop}>
          Stop
        </button>
      ) : (
        <button
          type="button"
          className="send"
          onClick={submit}
          // Stage 3c item 2: an attachment-only send is enabled — the store
          // refuses a blank message with no attachments, so nothing blank is
          // ever stored or sent.
          disabled={draft.trim().length === 0 && (attachments?.pending.length ?? 0) === 0}
        >
          Send
        </button>
      )}
    </footer>
  );
}

/**
 * Stage 3b item 9: the slash-command autocomplete state for the composer.
 * Shown while the draft is a bare `/` or `/partial` (no space yet): the
 * matching commands from the shared registry. The selection index resets
 * whenever the draft changes — derived state, so it is computed during
 * render instead of in an effect (React's "adjusting state when props
 * change" pattern; no extra commit, no effect dependency). Module-level so
 * the component stays within the complexity budget; the behaviour is
 * unchanged.
 */
function useSlashSelection(draft: string): {
  slashMatches: readonly SlashCommandUi[];
  slashIndex: number;
  setSlashIndex: Dispatch<SetStateAction<number>>;
} {
  const slashMatches =
    draft.startsWith('/') && !draft.includes(' ') ? matchingSlashCommands(draft.slice(1)) : [];
  const [slashIndex, setSlashIndex] = useState(0);
  const [prevDraft, setPrevDraft] = useState(draft);
  if (prevDraft !== draft) {
    setPrevDraft(draft);
    setSlashIndex(0);
  }
  return { slashMatches, slashIndex, setSlashIndex };
}

export function ChatView({
  state,
  draftChatId,
  temporaryChatId,
  onKeepChat,
  onSetChatState,
  noVisionPrompt,
  onSend,
  onRetry,
  onStop,
  onOpenSettings,
  onOpenTerminal,
  onOpenContext,
  onAnswerApproval,
  onAlwaysRule,
  onAlwaysSegment,
  onUpdateApprovalNote,
  onPauseApprovalTimer,
  onResumeApprovalTimer,
  onExport,
  attachments,
  onEditMessage,
  onDeleteMessage,
  onDeleteFromHere,
  onRegenerateFrom,
  onBranchFrom,
  onSwipeRegenerate,
  onSwipeSwitch,
  onSetMarkdownToggle,
  onDismissTitleNotice,
  onDismissTurnNotice,
  onDismissQueued,
}: ChatViewProps): React.ReactNode {
  const [draft, setDraft] = useState('');
  // Stage 3b fix pass (item 5): the composer element, so "+ New" can put the
  // caret in it. A ref (not `autoFocus`) is deliberate: `autoFocus` fires on
  // MOUNT only, and the composer is already mounted when the user clicks
  // "+ New" — the focus has to be an explicit effect on the switch.
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bannerRef = useRef<HTMLDivElement | null>(null);
  const lastCount = useRef(0);
  const lastBannerCount = useRef(0);
  // Stage 2g item 3: whether the user is at the bottom of the transcript. The
  // auto-scroll follows the stream ONLY from the bottom — a user reading
  // backwards must not be yanked down by a new token. Tracked from scroll
  // events, not from content changes, so a scroll the USER made is respected
  // and a scroll the COMPONENT made does not flip the flag against itself.
  const atBottomRef = useRef(true);
  // Stage 2g item 3: the pill's click target — the first pending approval's
  // card. Scroll to it only when the user clicks the pill; an approval that
  // arrives off-screen does NOT move the viewport on its own.
  const firstApprovalRef = useRef<HTMLDivElement | null>(null);

  const handleScroll = (): void => {
    const node = scrollRef.current;
    if (node === null) return;
    atBottomRef.current = isScrollerAtBottom(node);
  };

  // Follow the stream: scroll to the bottom when new content arrives, but ONLY
  // while the user is already at the bottom (stage 2g item 3). A user scrolled
  // up is reading, and pulling them to the bottom would lose their place.
  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const total = transcriptLength(state.transcript);
    if (total !== lastCount.current) {
      lastCount.current = total;
      if (atBottomRef.current) {
        node.scrollTop = node.scrollHeight;
      }
    }
  }, [state.transcript]);

  // Stage 3e item 7 (real-window fix): the non-local warning for a temporary
  // chat STAYS visible while the chat is temporary and the provider is not
  // local. It used to be marked "shown" the moment it rendered, so the next
  // re-render (the mark is a state change) removed it — the warning lived one
  // painted frame and the user never read it (the real-window 3e-temp check
  // found this: the store provably held the remote config, the label and Keep
  // button rendered, the warning was in the DOM for a single frame). The
  // store's `tempWarningShown` flag is still the mechanism that hides it
  // (`markTempWarningShown`, tested on its own in the store tests); nothing in
  // the view sets it automatically any more.

  // Stage 2g item 3 (REPLACES stage 2e item 5): an approval that appears while
  // the user is scrolled up does NOT scroll the page. It would be a jump out
  // of whatever they were reading, and the approval is still visible — the
  // pill above the composer says how many are waiting and clicking it goes to
  // the first one. When the user IS at the bottom, the new content's own
  // auto-scroll above already brought the card into view, so nothing more is
  // done here: no scrollIntoView, no page jump.
  useEffect(() => {
    lastBannerCount.current = state.pendingApprovals.length;
  }, [state.pendingApprovals.length]);

  // Stage 2g item 3: the pill above the composer scrolls to the FIRST waiting
  // approval's card (the ref lands on the card found by
  // `firstApprovalTranscriptIndex`).
  const findFirstApprovalIndex = (): number =>
    firstApprovalTranscriptIndex(state.pendingApprovals, state.transcript);

  // Stage 4 follow-up (item 2): the pill's scroll target when the first
  // waiting approval's card renders INSIDE a streaming bubble — the bubble
  // carries the row, so the target is the message, not a transcript entry.
  const firstApprovalMsgId = firstApprovalMessageId(state.pendingApprovals, state.transcript);

  /** The pill's action: scroll to the first waiting approval's card. */
  const scrollToFirstApproval = (): void => {
    const node = firstApprovalRef.current;
    if (node === null) return;
    // jsdom has no scrollIntoView; the real browser does. Guarded so the
    // component never throws in a test environment that lacks it.
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center' });
    }
    atBottomRef.current = false;
  };

  // Stage 2a gap fix: the UI owns NO countdown timer. The core owns the
  // deadline, the pause state and the expiry behaviour (it defers on its own
  // schedule, independent of this renderer). The view renders a countdown
  // DERIVED from the core-provided `expiresAt` plus pause state (see
  // ApprovalBanner), and sends pause/resume/answer commands. There is no tick
  // here, no `remainingMs` arithmetic, and no UI-initiated defer on expiry —
  // so whether the window is hidden, unfocused or closed changes nothing about
  // what happens when expiry occurs.

  // Stage 3b item 9: the one-line confirmation for an unknown `/…`. Local
  // state: the text is NOT sent until the user confirms; confirming sends it
  // as-is and the core treats it as normal text (its dispatch reports
  // `unknown`, and the core's send-message path stores it as a user message).
  const [pendingConfirmation, setPendingConfirmation] = useState<string | null>(null);

  // Stage 3b item 9: the slash-command autocomplete. Shown while the draft is
  // a bare `/` or `/partial` (no space yet): the matching commands from the
  // shared registry. Selecting one fills the draft with `/name ` so the user
  // can type its arguments. The selection state lives in the module-level
  // hook above (the component stays within the complexity budget).
  const { slashMatches, slashIndex, setSlashIndex } = useSlashSelection(draft);

  // Stage 3b fix pass (item 5): "+ New" focuses the composer. The focus runs
  // in a layout effect on the switch TO a draft chat, so the caret lands in
  // the input even though the element was already mounted. It is a deliberate
  // focus (the user asked for a new chat), never a steal: no other path
  // changes `draftChatId` to a draft, so a stored chat's composer is left
  // alone (decision 029(c) — no focus stealing).
  useLayoutEffect(() => {
    if (draftChatId === undefined) return;
    composerRef.current?.focus();
  }, [draftChatId]);

  const submit = (): void => {
    const text = draft.trim();
    // Stage 3c item 2: an attachment-only send (no text) is allowed — the
    // store refuses a blank message with no attachments, so nothing blank is
    // ever stored or sent.
    const hasAttachments = (attachments?.pending.length ?? 0) > 0;
    if (text.length === 0 && !hasAttachments) return;
    // Stage 3e fix pass (item 8): while a reply is running, exactly the three
    // chat-state toggles (`/away`, `/readonly`, `/careful`, `/away` may carry
    // a duration) still run — they are commands, not messages, and the store
    // dispatches them without touching the running turn. Any other text is
    // refused and STAYS in the box (the draft is not cleared).
    if (state.running) {
      if (!isStateToggleCommand(text)) {
        // An unknown or mistyped slash command while a reply runs: show the usage
        // hint and leave the running state alone (stage 4a item 0 fix).
        // For now we do nothing; the draft stays in the box.
        return;
      }
      setDraft('');
      onSend(text);
      return;
    }
    // An unknown `/…` is sent as normal text only after a one-line
    // confirmation (the spec, stage 3b item 9).
    if (text.startsWith('/') && !knownSlashCommand(text)) {
      setPendingConfirmation(text);
      setDraft('');
      return;
    }
    setDraft('');
    onSend(text);
  };

  const [dragOver, setDragOver] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  /**
   * Stage 3c item 2: save one image through the shell (paste, drop or the
   * attach button all land here). The renderer never writes files: the main
   * process sniffs the type, enforces the 20 MB cap, sanitizes the name,
   * hashes and stores it under `<data>/attachments/<chat id>/` and returns
   * the reference, which joins the queue as a chip above the composer.
   */
  const saveImage = useCallback(
    (bytes: Uint8Array, name: string | undefined): void => {
      if (attachments === undefined) return;
      void attachments.save(bytes, name).then((result) => {
        if (result.ok) attachments.add(result.ref);
        else setAttachmentError(result.message);
      });
    },
    [attachments],
  );

  /**
   * Stage 3c item 2: the paste handler. A paste carrying FILE data (an image
   * or, stage 4c item 3, a document) goes to the main process through
   * `saveImage`; a paste with no file data (plain text) falls through to the
   * browser's default paste. The main process sniffs the bytes and refuses
   * anything it does not accept, so the paste never guesses a type.
   */
  const handlePaste = useCallback(
    (event: React.ClipboardEvent): void => {
      if (attachments === undefined) return;
      const items = event.clipboardData?.items;
      if (items === undefined) return;
      let found = false;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        // Stage 4c item 3: a FILE item of ANY type is a candidate — the
        // main process sniffs the bytes and refuses what it cannot accept.
        if (item === undefined || item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file === null) continue;
        found = true;
        void file.arrayBuffer().then((buffer) => saveImage(new Uint8Array(buffer), file.name));
      }
      if (found) event.preventDefault();
    },
    [attachments, saveImage],
  );
  /**
   * Stage 4 item 3: the window-level guard. A file dropped ANYWHERE in the
   * window — including outside the chat view — must never make the window
   * navigate away to the file (the browser's default drop behaviour opens the
   * file in the window). The chat view's own drop handlers prevent the default
   * on their events, but a drop that lands outside them (the header, the
   * sidebar, the terminal) would still navigate. This guard swallows every
   * file drop on the window; the chat view's handlers run first (they are
   * inside the window) and consume their own drops before this sees them.
   */
  useEffect(() => {
    const guard = (event: DragEvent): void => {
      if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
        event.preventDefault();
      }
    };
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => {
      window.removeEventListener('dragover', guard);
      window.removeEventListener('drop', guard);
    };
  }, []);

  /**
   * Stage 4 item 3: the drag-over handler for the whole chat window. The
   * highlight is shown whenever a file is dragged over the chat view (the
   * composer is inside it, so the highlight covers the whole window).
   */
  const handleDragOver = useCallback(
    (event: React.DragEvent): void => {
      if (attachments === undefined) return;
      event.preventDefault();
      setDragOver(true);
    },
    [attachments],
  );

  const handleDragLeave = useCallback((): void => {
    setDragOver(false);
  }, []);

  /**
   * Stage 3c item 2: the drag-and-drop handler. A dropped image file goes
   * through the same main-process save path as a paste; a dropped non-image
   * is refused with the same clear error the attach button shows. Stage 4
   * item 3: the handler lives on the whole chat view, so a drop anywhere in
   * the window is accepted, and `preventDefault` (plus the window guard above)
   * keeps a dropped file from navigating the window away.
   */
  const handleDrop = useCallback(
    (event: React.DragEvent): void => {
      event.preventDefault();
      setDragOver(false);
      if (attachments === undefined) return;
      const files = event.dataTransfer?.files;
      if (files === undefined || files.length === 0) return;
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (file === undefined) continue;
        void file.arrayBuffer().then((buffer) => saveImage(new Uint8Array(buffer), file.name));
      }
    },
    [attachments, saveImage],
  );

  /** Stage 3c item 2: the attach button's file picker. */
  const handleAttachFiles = useCallback(
    (files: FileList | null): void => {
      if (attachments === undefined || files === null) return;
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        if (file === undefined) continue;
        void file.arrayBuffer().then((buffer) => saveImage(new Uint8Array(buffer), file.name));
      }
    },
    [attachments, saveImage],
  );

  return (
    // Stage 4 item 3: the WHOLE chat view is the drop target. A file dropped
    // anywhere in the window is accepted (the highlight shows the chat is a
    // drop zone), and preventDefault keeps the window from navigating away to
    // the file. The composer is inside this section, so its own drop handlers
    // are no longer needed — the section's cover every pixel of the chat.
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop zone is not a static element; drag events are its only interaction.
    <section
      className={`chat-view${dragOver ? ' chat-view-dragover' : ''}`}
      data-testid="chat-view"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <header className="chat-header">
        {/* Stage 3e item 7: the TEMPORARY chat's label and promotion. The
            label is always visible while the chat is temporary (the user must
            know it leaves no trace); the button promotes it into the database
            ("Keep this chat" — then it is an ordinary stored chat). */}
        {temporaryChatId !== undefined && (
          <span className="chat-temporary-label" data-testid={`temporary-label-${temporaryChatId}`}>
            Temporary
          </span>
        )}
        {temporaryChatId !== undefined && onKeepChat !== undefined && (
          <button
            type="button"
            className="chat-keep-button"
            data-testid={`keep-chat-${temporaryChatId}`}
            title="Keep this chat: copy it into the database as a normal chat"
            onClick={() => onKeepChat(temporaryChatId)}
          >
            Keep this chat
          </button>
        )}
        {/* Stage 3e fix pass (item 2): the chat-state chip. A compact
            read-out of what is tightened for this chat, with a menu that
            toggles away / read-only / careful through the same
            `set-chat-state` command the slash commands use. It renders and
            works while a reply is running — it only sends a command. */}
        <ChatStateChip state={state.chatState} onToggle={onSetChatState} />
        <span className={`status status-${state.status}`}>
          {state.status === 'streaming'
            ? 'Replying…'
            : state.status === 'connecting'
              ? 'Connecting…'
              : state.status === 'stopped'
                ? 'Stopped'
                : 'Ready'}
        </span>
        {/* Stage 2c item 6 (decision 018(i)): the chat's working folder —
            the folder new terminals start in and file tools resolve relative
            paths against. Shown only once the core has announced it (a
            `working-folder-changed` event); before that it renders NOTHING —
            the honest "not announced yet" state, never a guessed default.
            A minimal, honest display: the task asks for the folder to be
            "shown in the UI"; a full change affordance is optional and
            deliberately not built in 2c (it would have to say "affects new
            terminals only"). */}
        {state.workingFolder !== undefined && (
          <span className="working-folder" data-testid="working-folder" title="Working folder">
            Folder: {state.workingFolder}
          </span>
        )}
        {/* Small and unobtrusive, in the header rather than on the bubble: the
            counts describe the LAST turn, not this message, and a per-message
            footer would imply a per-message accuracy the event does not carry.
            Renders nothing when the server reported no usage. */}
        <UsageLine usage={state.lastUsage} />
        {/* Stage 3c item 1: the capability badges — the same honest display the
            Settings Models section shows (detected / manual / unknown). No
            badge is claimed when the server said nothing.
            Stage 3c item 6: the badges report the RESOLVED value, so a saved
            per-model vision setting (Auto / On / Off) is what the header shows
            — the setting when the user answered, the detection when they left
            it on Auto, and "unknown" when neither said anything. */}
        <span className="capability-badges" data-testid="chat-capability-badges">
          {capabilityBadges(
            state.connectionState?.detectedCapabilities,
            state.config?.modelProfiles?.[state.config?.model ?? ''],
          ).map((badge) => (
            <span
              key={badge.label}
              className={`capability-badge capability-badge-${badge.value}`}
              data-testid={`chat-capability-badge-${badge.label.toLowerCase().replace(/ /g, '-')}`}
              title={
                badge.source === 'detected'
                  ? 'Reported by the server'
                  : badge.source === 'manual'
                    ? 'Set manually'
                    : 'The server reported nothing'
              }
            >
              {badge.label}: {badge.value}
            </span>
          ))}
        </span>
        <button type="button" onClick={onOpenSettings}>
          Settings
        </button>
        {/* Stage 2c item 4 (decision 016): toggle the terminal workspace beside
            the chat. The workspace shows itself only when the chat has terminals
            — an empty strip is the honest state, not an error. */}
        <button type="button" data-testid="open-terminal" onClick={onOpenTerminal}>
          Terminal
        </button>
        {/* Stage 4b item 5: toggle the context panel beside the chat. One at a
            time with the terminal — the App switches the right-hand slot. */}
        <button type="button" data-testid="open-context" onClick={onOpenContext}>
          Context
        </button>
        {/* Stage 3b item 8: export through the shell's save dialog. The UI only
            asks; the main process owns the dialog and the file. */}
        {onExport !== undefined && (
          <button
            type="button"
            data-testid="export-md"
            title="Export this chat as Markdown"
            onClick={() => onExport('markdown')}
          >
            Export .md
          </button>
        )}
        {onExport !== undefined && (
          <button
            type="button"
            data-testid="export-json"
            title="Export this chat as JSON"
            onClick={() => onExport('json')}
          >
            Export .json
          </button>
        )}
      </header>

      {/* Fix pass item 7 (decision 035 amendment): a failed title
          regeneration is a QUIET INLINE NOTICE — muted, non-blocking,
          dismissible, with a stable testid. Never the red error banner: the
          title flow is background work and the log stays loud through the
          core's onLog. */}
      {state.titleNotice !== undefined && (
        <div className="title-failure-notice" data-testid="title-failure-notice" role="status">
          <span>{state.titleNotice}</span>
          <button
            type="button"
            className="title-failure-notice-dismiss-button"
            data-testid="title-failure-notice-dismiss"
            aria-label="Dismiss title notice"
            onClick={onDismissTitleNotice}
          >
            ×
          </button>
        </div>
      )}

      {/* Stage 3D item 5: the turn notice from loop detection or invalid-arguments
          brake. Shown when a turn ended for a reason the user must understand.
          Renders nothing when there is nothing to say. */}
      {state.turnNotice !== undefined && (
        <div className="turn-notice" data-testid="turn-notice" role="status">
          <span>{state.turnNotice}</span>
          <button
            type="button"
            className="turn-notice-dismiss-button"
            data-testid="turn-notice-dismiss"
            aria-label="Dismiss turn notice"
            onClick={onDismissTurnNotice}
          >
            ×
          </button>
        </div>
      )}

      {state.error && <ErrorBanner error={state.error} onDismiss={() => undefined} />}

      {/* Stage 3a item 3 (decision 032): the restart recovery notice. Shown
          once after a restart that found something to repair (orphaned tool
          calls or an incomplete message); the chat comes back idle and the
          notice says so in the user's terms. Renders nothing when there is
          nothing to say. */}
      {state.recoveryNotice !== undefined && (
        <div className="recovery-notice" data-testid="recovery-notice" role="status">
          {state.recoveryNotice}
        </div>
      )}

      {/* Stage 2e item 4: the transcript in CONVERSATION ORDER — user messages,
          assistant step messages (each with its own reasoning), and the tool
          calls of each step, interleaved as they happened. The store keeps one
          ordered list; the view renders it, so the transcript reads as a
          conversation instead of three separate blocks. */}
      {/* Stage 3b fix pass (item 5): the DRAFT chat's visible identity. A
          chat "+ New" created has stored nothing, so its transcript is empty —
          and an empty transcript with no marker is exactly why the user
          reported "+ New appears to do nothing". This affordance says what
          happened: a new, unsaved chat, with the composer focused and ready.
          It renders NOTHING for a stored chat — and fix pass item 5c: NOT
          for a draft that already has messages (the notice lies once the
          first message has been stored). */}
      {draftChatId !== undefined && state.transcript.length === 0 && (
        <div className="draft-chat-notice" data-testid={`draft-chat-${draftChatId}`} role="status">
          {temporaryChatId === draftChatId
            ? 'Temporary chat — nothing is stored. It disappears when you close it or restart Kleio.'
            : 'New chat — nothing is stored until you send the first message.'}
        </div>
      )}
      {/* Stage 3e item 7: the non-local-provider warning for a TEMPORARY chat.
          Stays for the chat while it is temporary and the provider is not
          local (the real-window fix: the old once-per-render auto-mark made it
          live a single frame, so the user never read it). The model's server
          still receives the conversation even though Kleio stores nothing; the
          warning protects what Kleio stores, not what a remote provider sees.
          The store's `tempWarningShown` flag hides it (markTempWarningShown,
          store-tested); local providers (localhost / 127.0.0.1 / ::1) never
          show it. */}
      {temporaryChatId !== undefined &&
        !state.tempWarningShown &&
        state.config !== undefined &&
        !isLocalProvider(state.config) && (
          <div
            className="temp-provider-warning"
            data-testid={`temp-provider-warning-${temporaryChatId}`}
            role="status"
          >
            This chat is temporary, but the model's server ({state.config.provider.name}) still
            receives the conversation. Kleio stores nothing; the provider sees what you send.
          </div>
        )}

      <div className="messages" ref={scrollRef} onScroll={handleScroll}>
        {state.transcript.length === 0 && draftChatId === undefined && (
          <p className="empty">
            No messages yet. Configure a server in Settings, then say something.
          </p>
        )}
        {state.transcript.length === 0 && draftChatId !== undefined && (
          <p className="empty empty-draft" data-testid="draft-empty-transcript">
            This chat is empty. Type below to start it.
          </p>
        )}
        {state.transcript.map((entry, index) =>
          entry.kind === 'message' ? (
            // Fix B: the wrapper carries the ROLE class so the bubble and its
            // action bar align together — user messages sit on the right,
            // assistant/notes on the left (styles.css `.message-row-user`).
            <div key={entry.message.id} className={`message-row message-row-${entry.message.role}`}>
              {/* Decision 043: the toggle is read by the message's STORED row
                  id; a message with no row id reads as "not set" (rendered),
                  which is the honest default. */}
              <MessageBubble
                message={entry.message}
                toolCalls={state.toolCalls}
                // Stage 4b item 2: the user's name when they set one; 'You'
                // otherwise. Read from the live config so a save is visible
                // on the next render without a restart.
                userLabel={state.config?.userName?.trim() || 'You'}
                showRaw={
                  entry.message.rowId === undefined
                    ? false
                    : (state.markdownToggles[entry.message.rowId] ?? false)
                }
                onRetry={onRetry}
                // Stage 3c item 2: the thumbnail reads through the shell; the
                // chat id comes from the attachments surface (the view renders
                // one chat, and the surface knows its id).
                chatId={attachments?.chatId}
                readAttachment={attachments?.read}
                // Stage 4 follow-up (item 2): the tool row that renders INSIDE
                // this bubble, with the same approval wiring the top-level
                // line gets (the inline approval card, the pill's scroll ref).
                toolRender={(call) => (
                  <ToolCallLine
                    call={call}
                    approval={state.pendingApprovals.find(
                      (approval) => approval.toolCallKey === String(call.key),
                    )}
                    approvalCardRef={
                      state.pendingApprovals.length > 0 && entry.message.id === firstApprovalMsgId
                        ? firstApprovalRef
                        : undefined
                    }
                    onAnswerApproval={onAnswerApproval}
                    onUpdateApprovalNote={onUpdateApprovalNote}
                    onPauseApprovalTimer={onPauseApprovalTimer}
                    onResumeApprovalTimer={onResumeApprovalTimer}
                    onAlwaysRule={onAlwaysRule}
                    onAlwaysSegment={onAlwaysSegment}
                  />
                )}
              />
              {/* Stage 3b items 6,7: the per-message action bar. Decision 043:
                  every action is addressed by the message's STORED row id; a
                  message with no row id renders no action bar at all. */}
              <MessageActions
                message={entry.message}
                showRaw={
                  entry.message.rowId === undefined
                    ? false
                    : (state.markdownToggles[entry.message.rowId] ?? false)
                }
                isLastAssistant={isLastAssistantMessage(state.transcript, index)}
                ranTools={messageRanToolCalls(state.transcript, index)}
                onEditMessage={onEditMessage}
                onDeleteMessage={onDeleteMessage}
                onDeleteFromHere={onDeleteFromHere}
                onRegenerateFrom={onRegenerateFrom}
                onBranchFrom={onBranchFrom}
                onSwipeRegenerate={onSwipeRegenerate}
                onSetMarkdownToggle={onSetMarkdownToggle}
              />
              {/* Stage 3b fix pass (decision 042): the swipe control. Rendered
                  ONLY for the latest assistant reply of a turn that ran no
                  tools, and only when the reply has a stored row id (decision
                  043): before the first swipe it is the lone Regenerate
                  button (the entry point that creates the group), after it
                  the `‹ n/m ›` arrows with the Regenerate button kept. A
                  tool-turn reply shows nothing here — it keeps the
                  "Regenerate from here" flow (MessageActions) instead. */}
              <SwipeControl
                message={entry.message}
                transcript={state.transcript}
                index={index}
                swipeGroups={state.swipeGroups}
                onSwipeRegenerate={onSwipeRegenerate}
                onSwipeSwitch={onSwipeSwitch}
              />
            </div>
          ) : entry.kind === 'note' ? (
            // Stage 3a item 2: an approval note restored from the stored
            // history. Rendered as a note, never as a user bubble — the same
            // styling the live tool line's note gets.
            <div key={entry.id} className="approval-note-restored" data-testid="restored-note">
              {entry.note}
            </div>
          ) : (
            // Stage 2b item 5: one collapsed line per tool call (name, summary,
            // status), expandable on click. The key is the line's position in
            // the transcript: call ids may repeat (a server that sends none),
            // and the store appends in arrival order, so the position is the
            // only stable identity for a line.
            //
            // Stage 2g item 5: if this tool call has a pending approval, render
            // the approval card INLINE at this position instead of the collapsed
            // line. The approval card shows the exact action, the agent's claim,
            // a note field, the countdown, and Approve/Deny/Defer/Always buttons.
            // When the approval resolves, the card collapses back to a normal
            // tool line with the note.
            //
            // Stage 2g item 3: the FIRST inline approval card gets the ref so the
            // pill above the composer can scroll to it. The pill itself is always
            // shown when approvals are pending (see below); this ref is its
            // scroll target.
            <ToolCallLine
              key={entry.call.key}
              call={entry.call}
              approval={state.pendingApprovals.find(
                (approval) => approval.toolCallKey === String(entry.call.key),
              )}
              approvalCardRef={
                state.pendingApprovals.length > 0 && index === findFirstApprovalIndex()
                  ? firstApprovalRef
                  : undefined
              }
              onAnswerApproval={onAnswerApproval}
              onUpdateApprovalNote={onUpdateApprovalNote}
              onPauseApprovalTimer={onPauseApprovalTimer}
              onResumeApprovalTimer={onResumeApprovalTimer}
              onAlwaysRule={onAlwaysRule}
              onAlwaysSegment={onAlwaysSegment}
            />
          ),
        )}
      </div>

      {/* Stage 2e item 5 (REPLACED by stage 2g item 5): the approval banners used
          to sit above the composer. Now they render INLINE in the transcript at
          the tool call's position (see above). However, for backwards compatibility
          and for approvals that are NOT linked to a tool call (e.g. approvals from
          older events or from tools that don't have a transcript line), we still
          render the banners above the composer. */}
      {state.pendingApprovals.filter((approval) => approval.toolCallKey === undefined).length >
        0 && (
        <div className="approval-banners" data-testid="approval-banners" ref={bannerRef}>
          {state.pendingApprovals
            .filter((approval) => approval.toolCallKey === undefined)
            .map((approval) => (
              <ApprovalBanner
                key={approval.requestId}
                approval={approval}
                onAnswer={(decision) =>
                  onAnswerApproval(approval.requestId, decision, approval.note)
                }
                onNoteChange={(note) => onUpdateApprovalNote(approval.requestId, note)}
                onPause={() => onPauseApprovalTimer(approval.requestId)}
                onResume={() => onResumeApprovalTimer(approval.requestId)}
                onAlways={onAlwaysRule}
                onAlwaysSegment={onAlwaysSegment}
              />
            ))}
        </div>
      )}

      {/* Stage 3e item 5: the away queue. "N waiting while you were away"
          with the exact action, the Always/Never dialog and a Dismiss button —
          NO Approve button (a queued request resumes nothing; the turn is
          gone). Rendered above the composer, next to the pending-approval
          banners, because the queued entries have no live tool call to
          anchor to. */}
      {state.queuedApprovals.length > 0 && (
        <QueuedApprovals
          queued={state.queuedApprovals}
          onDismiss={onDismissQueued}
          onAlways={onAlwaysRule}
          onAlwaysSegment={onAlwaysSegment}
        />
      )}

      {/* Stage 2g item 3: the approvals pill. ALWAYS shown while approvals are
          pending — an honest superset of "only when off-screen": it never
          duplicates a card that is already visible in a confusing way, and it
          removes any need for layout-dependent visibility detection. Clicking
          it scrolls to the first waiting approval's inline card. It steals no
          focus and moves the viewport on its own. */}
      {state.pendingApprovals.length > 0 && (
        <button
          type="button"
          className="approvals-pill"
          data-testid="approvals-pill"
          onClick={scrollToFirstApproval}
        >
          {state.pendingApprovals.length === 1
            ? '1 approval waiting'
            : `${String(state.pendingApprovals.length)} approvals waiting`}
        </button>
      )}

      {/* Stage 3b item 9: the one-line confirmation for an unknown `/…`. */}
      {pendingConfirmation !== null && (
        <SlashConfirm
          text={pendingConfirmation}
          onSend={(text) => {
            setPendingConfirmation(null);
            onSend(text);
          }}
          onCancel={() => setPendingConfirmation(null)}
        />
      )}
      <ComposerFooter
        state={state}
        draft={draft}
        setDraft={setDraft}
        slashMatches={slashMatches}
        slashIndex={slashIndex}
        setSlashIndex={setSlashIndex}
        attachments={attachments}
        noVisionPrompt={noVisionPrompt}
        attachmentError={attachmentError}
        setAttachmentError={setAttachmentError}
        handlePaste={handlePaste}
        handleAttachFiles={handleAttachFiles}
        submit={submit}
        onStop={onStop}
        composerRef={composerRef}
        fileInputRef={fileInputRef}
      />
    </section>
  );
}
