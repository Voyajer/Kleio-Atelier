import type { ChatStoreState } from '../../state/chat-store.js';

export interface TerminalTabsProps {
  state: ChatStoreState;
  /** Select a terminal tab (the UI owns the selection; the core never does). */
  onSelect: (terminalId: string) => void;
}

/**
 * Stage 2c item 4 (decision 016): the FIRST tab surface in the UI.
 *
 * There is no dockview/tab infrastructure yet (App.tsx was a single ChatView
 * plus a settings overlay), so this is a minimal tab strip: one tab per live
 * terminal of the chat, the active one marked. It is deliberately NOT the
 * full workspace — that is a later stage.
 *
 * The tabs are DISCOVERED through events (the core emits `terminal-created`
 * / `terminal-closed`; the store applies them) and reconciled through the
 * `terminal-list` command (a window that opens late lists what exists). The
 * strip renders nothing when the chat has no terminals — an empty strip is
 * the honest state, not an error.
 *
 * The class names here are the ones `apps/desktop/src/renderer/styles.css`
 * defines; the layout test (`terminal-layout.test.ts`) pins both directions
 * of that contract, the same pattern as the chat and settings stylesheets.
 */
export function TerminalTabs({ state, onSelect }: TerminalTabsProps): React.ReactNode {
  if (state.terminals.length === 0) return null;

  return (
    <div className="terminal-tabs" role="tablist" aria-label="Terminals">
      {state.terminals.map((tab) => {
        const active = tab.terminalId === state.activeTerminalId;
        return (
          <button
            key={tab.terminalId}
            type="button"
            role="tab"
            aria-selected={active}
            className={`terminal-tab${active ? ' terminal-tab-active' : ''}`}
            title={tab.cwd}
            onClick={() => onSelect(tab.terminalId)}
          >
            <span className="terminal-tab-label">{tab.terminalId}</span>
            {tab.sudoPromptPending && (
              // Decision 014: while a sudo password prompt waits, the tab says
              // so — the user types the password HERE, in the tab, and the
              // bytes never leave through any event (decision 013). The marker
              // is announced to assistive tech through the img role (a glyph
              // alone would be unreadable); the label is the state, not a
              // decoration.
              <span className="terminal-tab-sudo" role="img" aria-label="waiting for password">
                🔒
              </span>
            )}
            {!tab.running && <span className="terminal-tab-closed">closed</span>}
          </button>
        );
      })}
    </div>
  );
}
