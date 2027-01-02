import { useEffect, useState } from 'react';
import type { ContextBreakdownResult, ContextBreakdownPart, ContextPin } from '@kleio/protocol';

import type { ChatStore, ChatStoreState, UiMessage } from '../../state/chat-store.js';

/**
 * Stage 4b fix pass item 4: the context panel — the right-hand workspace that
 * shows what the NEXT model request will REALLY contain.
 *
 * The breakdown is computed by the CORE with the SAME code that builds the
 * request (the system layers, the core facts, the summary, the messages, the
 * tool results and the total), so the panel's numbers and the wire never
 * drift. This view no longer mirrors the estimate rule.
 *
 * Messages can be pinned (they survive pruning and summarising) or removed
 * from what is sent WITHOUT deleting them from the history — the removal is a
 * mark the core's request builder reads, a tool call goes together with its
 * result, and it is undoable. The compaction note rides collapsed with the
 * summary expandable.
 */

/** The pin label a pin shows: the message TEXT, not the raw ids. */
function pinTextFor(pin: ContextPin, messages: readonly UiMessage[]): string {
  if (pin.rowId !== undefined) {
    const message = messages.find((entry) => entry.rowId === pin.rowId);
    if (message !== undefined) {
      const prefix =
        message.role === 'user' ? 'You: ' : message.role === 'assistant' ? 'Assistant: ' : `Note: `;
      return `${prefix}${message.content.slice(0, 60)}`;
    }
    return `message ${pin.rowId}`;
  }
  if (pin.callId !== undefined) return `tool call ${pin.callId}`;
  return pin.attachmentName ?? '';
}

/** The label a breakdown part shows: its own text, or its kind. */
function partLabel(part: ContextBreakdownPart): string {
  return part.label;
}

/** One part of the breakdown, rendered as a row. */
function BreakdownRow({
  part,
  pinned,
  onTogglePin,
  onRemove,
}: {
  part: ContextBreakdownPart;
  pinned: boolean;
  onTogglePin: (part: ContextBreakdownPart) => void;
  onRemove: (part: ContextBreakdownPart, undo: boolean) => void;
}): React.ReactNode {
  const rowId = part.rowId;
  const canPin = rowId !== undefined;
  const isSummary = part.kind === 'summary';
  // Fix item 4: the removed state comes FROM THE CORE (the breakdown part
  // carries `removed`), so the mark survives a re-mount (reopen): the core
  // reads the durable mark and re-lists the row the same way.
  const removed = part.removed === true;
  return (
    <li
      className={`context-row${removed ? ' context-row-removed' : ''}`}
      data-testid={`context-row-${part.label}`}
    >
      <span className="context-row-label" title={part.label}>
        {partLabel(part)}
      </span>
      <span className="context-row-tokens" data-testid={`context-tokens-${part.label}`}>
        ~{part.tokens} tok
      </span>
      {isSummary && (
        <span className="context-row-note" data-testid="context-summary-note">
          summarised
        </span>
      )}
      {removed && (
        <span className="context-row-note" data-testid={`context-removed-note-${rowId}`}>
          removed
        </span>
      )}
      {canPin && (
        <button
          type="button"
          className="context-pin-toggle"
          data-testid={`context-pin-${rowId}`}
          aria-pressed={pinned}
          onClick={() => onTogglePin(part)}
        >
          {pinned ? 'Pinned' : 'Pin'}
        </button>
      )}
      {canPin && !isSummary && !removed && (
        <button
          type="button"
          className="context-remove-toggle"
          data-testid={`context-remove-${rowId}`}
          onClick={() => onRemove(part, false)}
        >
          Remove
        </button>
      )}
      {canPin && !isSummary && removed && (
        <button
          type="button"
          className="context-restore-toggle"
          data-testid={`context-restore-${rowId}`}
          onClick={() => onRemove(part, true)}
        >
          Restore
        </button>
      )}
    </li>
  );
}

export interface ContextViewProps {
  store: ChatStore;
  state: ChatStoreState;
}

export function ContextView({ store, state }: ContextViewProps): React.ReactNode {
  // The breakdown is the core's answer; the view holds it locally and
  // refreshes on open and on every message change. The REMOVED state is the
  // core's too (each part carries `removed`), so it survives a re-mount: the
  // mark lives in the store and the core re-lists the row on every breakdown.
  const [breakdown, setBreakdown] = useState<ContextBreakdownResult | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    void store.getContextBreakdown().then((result) => {
      if (!cancelled) setBreakdown(result);
    });
    return () => {
      cancelled = true;
    };
  }, [store, state.messages]);

  const size = breakdown?.size;
  const total = breakdown?.totalTokens ?? 0;
  const parts = breakdown?.breakdown ?? [];
  const pinnedRowIds = new Set(
    state.contextPins
      .map((pin) => pin.rowId)
      .filter((rowId): rowId is string => rowId !== undefined),
  );

  /** Send the whole list with one pin added or removed. */
  const togglePin = (part: ContextBreakdownPart): void => {
    const rowId = part.rowId;
    if (rowId === undefined) return;
    const others = state.contextPins.filter((entry) => entry.rowId !== rowId);
    const next = pinnedRowIds.has(rowId) ? others : [...others, { rowId }];
    void store.setContextPins(next);
  };

  /** Remove one message from the context (or undo the removal). */
  const remove = (part: ContextBreakdownPart, undo: boolean): void => {
    const rowId = part.rowId;
    if (rowId === undefined) return;
    void store.removeFromContext(rowId, undo).then(() => {
      // Refresh the breakdown so the panel shows exactly what the next request
      // carries after the removal (the core is the single holder — it reads
      // the durable mark and re-lists the row marked or unmarked).
      void store.getContextBreakdown().then((result) => setBreakdown(result));
    });
  };

  return (
    <div className="context-view" data-testid="context-view">
      <header className="context-view-header">
        <h2>Context</h2>
        <p className="context-view-total" data-testid="context-total">
          {breakdown === undefined
            ? 'Loading the next request…'
            : size === undefined
              ? `About ${total} tokens of the next request — no context size known, nothing is pruned`
              : `About ${total} of ${size} tokens of the next request`}
        </p>
      </header>
      <ul className="context-view-rows" data-testid="context-rows">
        {breakdown !== undefined && parts.length === 0 && (
          <li className="context-row-empty">No messages yet.</li>
        )}
        {parts.map((part) => (
          <BreakdownRow
            key={`${part.kind}-${part.label}-${part.rowId ?? 'none'}`}
            part={part}
            pinned={part.rowId !== undefined && pinnedRowIds.has(part.rowId)}
            onTogglePin={togglePin}
            onRemove={remove}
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
                {pinTextFor(pin, state.messages)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
