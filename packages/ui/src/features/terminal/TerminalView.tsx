import { useEffect, useRef } from 'react';

import type { ChatStore, ChatStoreState } from '../../state/chat-store.js';
import { TerminalPane } from './TerminalPane.js';
import { TerminalTabs } from './TerminalTabs.js';

export interface TerminalViewProps {
  store: ChatStore;
  state: ChatStoreState;
  /**
   * Stage 2g item 2: the terminal theme from the settings. Applied to all
   * terminal panes.
   */
  theme?: {
    fontFamily: string;
    fontSize: number;
    colors: {
      background: string;
      foreground: string;
      cursor: string;
      selection: string;
      black: string;
      red: string;
      green: string;
      yellow: string;
      blue: string;
      magenta: string;
      cyan: string;
      white: string;
      brightBlack: string;
      brightRed: string;
      brightGreen: string;
      brightYellow: string;
      brightBlue: string;
      brightMagenta: string;
      brightCyan: string;
      brightWhite: string;
    };
  };
}

/**
 * Stage 2c item 4 (decision 016), updated for stage 2g item 1: the terminal
 * workspace — the tab strip plus ALL terminal panes, each alive and showing
 * or hidden.
 *
 * This is the FIRST tab surface in the UI (there is no dockview/tab
 * infrastructure yet; App.tsx was a single ChatView plus a settings overlay).
 * It is deliberately minimal: a tab strip and all terminal panes. The full
 * docked workspace is a later stage.
 *
 * STAGE 2G ITEM 1: Terminal tabs are PERSISTENT. Every terminal keeps its
 * xterm instance alive; switching tabs shows/hides the pane instead of
 * destroying and recreating it. This fixes the bug where switching tabs
 * blanked the pane because only the active terminal's xterm existed.
 *
 * A pane created for a terminal that already has output (opened in the
 * background, or the window reloaded) replays the stored output from the
 * ring buffer from cursor 0 first.
 *
 * Renders NOTHING when the chat has no terminals — an empty workspace is the
 * honest state, not an error (the tab strip renders nothing either).
 */
export function TerminalView({ store, state, theme }: TerminalViewProps): React.ReactNode {
  // Track which panes have been created, so we can keep them alive
  const paneRefs = useRef<Map<string, { container: HTMLDivElement | null }>>(new Map());

  useEffect(() => {
    // Update visibility of all panes based on active terminal
    for (const [terminalId, ref] of paneRefs.current.entries()) {
      if (ref.container) {
        const isActive = terminalId === state.activeTerminalId;
        ref.container.style.display = isActive ? 'block' : 'none';
      }
    }
  }, [state.activeTerminalId]);

  return (
    <section className="terminal-view" aria-label="Terminal workspace">
      <TerminalTabs state={state} onSelect={(terminalId) => store.setActiveTerminal(terminalId)} />
      {/* Render ALL terminal panes, but only show the active one */}
      {state.terminals.map((tab) => (
        <TerminalPane
          key={tab.terminalId}
          store={store}
          terminalId={tab.terminalId}
          isActive={tab.terminalId === state.activeTerminalId}
          theme={theme}
          ref={(container) => {
            if (container) {
              paneRefs.current.set(tab.terminalId, { container });
            } else {
              paneRefs.current.delete(tab.terminalId);
            }
          }}
        />
      ))}
    </section>
  );
}
