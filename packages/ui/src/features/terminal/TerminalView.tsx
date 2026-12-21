import type { ChatStore, ChatStoreState } from '../../state/chat-store.js';
import { TerminalPane } from './TerminalPane.js';
import { TerminalTabs } from './TerminalTabs.js';

export interface TerminalViewProps {
  store: ChatStore;
  state: ChatStoreState;
}

/**
 * Stage 2c item 4 (decision 016): the terminal workspace — the tab strip
 * plus the active terminal's pane.
 *
 * This is the FIRST tab surface in the UI (there is no dockview/tab
 * infrastructure yet; App.tsx was a single ChatView plus a settings overlay).
 * It is deliberately minimal: a tab strip and one pane for the active
 * terminal. The full docked workspace is a later stage.
 *
 * The pane is rendered for the ACTIVE terminal only: switching tabs does not
 * keep every terminal's xterm alive (a later stage can keep them warm). The
 * pane catches up on mount through `store.readTerminal` (the ring-buffer
 * path, decision 013), so a tab opened later still shows its history.
 *
 * Renders NOTHING when the chat has no terminals — an empty workspace is the
 * honest state, not an error (the tab strip renders nothing either).
 */
export function TerminalView({ store, state }: TerminalViewProps): React.ReactNode {
  const active = state.terminals.find((tab) => tab.terminalId === state.activeTerminalId);

  return (
    <section className="terminal-view" aria-label="Terminal workspace">
      <TerminalTabs state={state} onSelect={(terminalId) => store.setActiveTerminal(terminalId)} />
      {active && <TerminalPane store={store} terminalId={active.terminalId} />}
    </section>
  );
}
