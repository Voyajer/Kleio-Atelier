import type { ContextPin } from '@kleio/protocol';

import type { ChatStore, ChatStoreState, UiMessage } from '../../state/chat-store.js';

/**
 * Stage 4b item 5: the context panel — the right-hand workspace that shows
 * what the NEXT model request contains, with an approximate token count per
 * message and the total against the context size. Messages can be pinned
 * (they survive pruning and summarising) or removed from what is sent without
 * deleting them from the history.
 *
 * The estimates are the SAME rough rule the core's budget uses (about 4
 * characters per token, one flat constant per image), so the panel's numbers
 * and the pruning decisions never disagree. The core owns the pins
 * (`chats.context_pinned_json`); this view only sends `set-context-pins`
 * with the whole list and renders what comes back.
 */

/** The token estimate rule, mirrored from the core's `context-budget.ts`. */
const CHARS_PER_TOKEN = 4;
/** One image's flat token estimate, mirrored from the core's budget. */
const IMAGE_TOKEN_ESTIMATE = 765;

/** The effective context size: the manual override wins, else the detection. */
export function effectiveContextSize(state: ChatStoreState): number | undefined {
  return state.config?.contextSizeOverride ?? state.connectionState?.detectedContextSize;
}

/** The estimated tokens of one message's text (about 4 chars per token). */
function textTokens(message: UiMessage): number {
  return Math.ceil(message.content.length / CHARS_PER_TOKEN);
}

/** The estimated tokens of the images this message carries. */
function imageTokens(message: UiMessage): number {
  const images = message.attachments?.length ?? 0;
  return images * IMAGE_TOKEN_ESTIMATE;
}

/** The estimated tokens of one message (text + images). */
export function estimateMessageTokens(message: UiMessage): number {
  return textTokens(message) + imageTokens(message);
}

/** The estimated tokens of the whole request the panel describes. */
export function estimateRequestTokens(messages: readonly UiMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/** A pin's human label: the row id, the call id or the attachment name. */
function pinLabel(pin: ContextPin): string {
  if (pin.rowId !== undefined) return `message ${pin.rowId}`;
  if (pin.callId !== undefined) return `tool call ${pin.callId}`;
  return pin.attachmentName ?? '';
}

export interface ContextViewProps {
  store: ChatStore;
  state: ChatStoreState;
}

/**
 * Render one entry of the panel's list. The pin toggle is disabled on a
 * message the core has not stored yet (no row id — nothing to address), the
 * same rule decision 043 gives every message operation.
 */
function PinRow({
  message,
  pinned,
  onToggle,
}: {
  message: UiMessage;
  pinned: boolean;
  onToggle: (pin: ContextPin | undefined) => void;
}): React.ReactNode {
  const rowId = message.rowId;
  const label =
    message.role === 'user'
      ? `You: ${message.content.slice(0, 40)}`
      : message.role === 'assistant'
        ? `Assistant: ${message.content.slice(0, 40)}`
        : `Note: ${message.content.slice(0, 40)}`;
  return (
    <li className="context-row" data-testid={`context-row-${message.id}`}>
      <span className="context-row-label" title={message.content}>
        {label}
      </span>
      <span className="context-row-tokens" data-testid={`context-tokens-${message.id}`}>
        ~{estimateMessageTokens(message)} tok
      </span>
      {rowId === undefined ? (
        <span className="context-row-nopin" title="This message is not stored yet">
          not stored
        </span>
      ) : (
        <button
          type="button"
          className="context-pin-toggle"
          data-testid={`context-pin-${rowId}`}
          aria-pressed={pinned}
          onClick={() => onToggle(pinned ? undefined : { rowId })}
        >
          {pinned ? 'Pinned' : 'Pin'}
        </button>
      )}
    </li>
  );
}

export function ContextView({ store, state }: ContextViewProps): React.ReactNode {
  const size = effectiveContextSize(state);
  const total = estimateRequestTokens(state.messages);
  const pinnedRowIds = new Set(
    state.contextPins
      .map((pin) => pin.rowId)
      .filter((rowId): rowId is string => rowId !== undefined),
  );

  /** Send the whole list with one pin added or removed. */
  const togglePin = (message: UiMessage, pin: ContextPin | undefined): void => {
    const rowId = message.rowId;
    if (rowId === undefined) return;
    const others = state.contextPins.filter((entry) => entry.rowId !== rowId);
    const next = pin === undefined ? others : [...others, pin];
    void store.setContextPins(next);
  };

  return (
    <div className="context-view" data-testid="context-view">
      <header className="context-view-header">
        <h2>Context</h2>
        <p className="context-view-total" data-testid="context-total">
          {size === undefined
            ? `About ${total} tokens of the next request — no context size known, nothing is pruned`
            : `About ${total} of ${size} tokens of the next request`}
        </p>
      </header>
      <ul className="context-view-rows" data-testid="context-rows">
        {state.messages.length === 0 && <li className="context-row-empty">No messages yet.</li>}
        {state.messages.map((message) => (
          <PinRow
            key={message.id}
            message={message}
            pinned={message.rowId !== undefined && pinnedRowIds.has(message.rowId)}
            onToggle={(pin) => togglePin(message, pin)}
          />
        ))}
      </ul>
      {state.contextPins.length > 0 && (
        <div className="context-view-pins" data-testid="context-pins">
          <h3>Pinned</h3>
          <ul>
            {state.contextPins.map((pin) => (
              <li
                key={`${pin.rowId ?? pin.callId ?? pin.attachmentName}`}
                data-testid="context-pin-entry"
              >
                {pinLabel(pin)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
