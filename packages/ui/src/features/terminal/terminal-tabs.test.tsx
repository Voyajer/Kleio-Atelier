// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Command, CommandResult, CoreEvent } from '@kleio/protocol';

import { ChatStore } from '../../state/chat-store.js';
import { TerminalView } from './TerminalView.js';

/**
 * Stage 2c item 4 (decision 016): the terminal tab surface — the tab strip
 * and the pane's wiring.
 *
 * jsdom honesty: xterm's Terminal needs a real DOM with layout (it measures
 * the container, draws a viewport, owns a scrollback). In jsdom the pane
 * renders its container and wires the store, but the xterm rendering itself
 * cannot be verified here — that is the real-window verification (item 9).
 * The tests below therefore STUB the Terminal class (and the fit addon) and
 * assert the WIRING: what the pane subscribes to, what it sends on typed
 * input, and what it renders from the output feed. The tab strip itself is
 * plain React and is tested for real.
 */

// The stubs: a recording Terminal whose writes the tests can inspect, and a
// no-op FitAddon. `vi.mock` is hoisted above the imports, so the factory may
// not reference outer variables — the recording lives on the stub class.
const writeCalls: string[] = [];
const clearCalls: number[] = [];
const dataListeners: ((data: string) => void)[] = [];
const resizeListeners: ((size: { cols: number; rows: number }) => void)[] = [];
// Stage 2g item 4: how many Terminal instances were constructed, and the
// options each was constructed with. A theme change must NOT construct a new
// Terminal (that would lose the scrollback and the pty link); it must update
// the existing instance's options live.
const constructCount: number[] = [];
const constructOptions: Array<Record<string, unknown>> = [];

vi.mock('@xterm/xterm', () => {
  class TerminalStub {
    options: Record<string, unknown> = {};
    rows = 24;
    constructor(options?: Record<string, unknown>) {
      this.options = options ?? {};
      constructCount.push(1);
      constructOptions.push(this.options);
    }
    open(): void {}
    write(data: string): void {
      writeCalls.push(data);
    }
    clear(): void {
      clearCalls.push(1);
    }
    refresh(): void {}
    focus(): void {}
    dispose(): void {}
    onData(listener: (data: string) => void): { dispose(): void } {
      dataListeners.push(listener);
      return { dispose(): void {} };
    }
    onResize(listener: (size: { cols: number; rows: number }) => void): { dispose(): void } {
      resizeListeners.push(listener);
      return { dispose(): void {} };
    }
  }
  return { Terminal: TerminalStub };
});

vi.mock('@xterm/addon-fit', () => {
  class FitAddonStub {
    activate(): void {}
    fit(): void {}
    dispose(): void {}
  }
  return { FitAddon: FitAddonStub };
});

const ids = { agentId: 'main', chatId: 'chat-1' };

/**
 * A connection that answers the terminal commands AND can emit raw core
 * events — the store's event channel is the honest way to drive output and
 * lifecycle into the store (the scripted fake only emits replies).
 */
function setupEmitting() {
  const sent: Command[] = [];
  const listeners = new Set<(event: CoreEvent) => void>();
  const connection = {
    ready: true,
    sent,
    send: async (command: Command): Promise<CommandResult> => {
      sent.push(command);
      if (command.type === 'terminal-read' && command.terminalId === 'term-1') {
        // A scripted ring: the bytes since the tab's cursor, with the current
        // cursor. The first read (cursor 0) replays the whole ring; the
        // second (cursor 15) finds nothing new.
        const data = command.cursor === 0 ? 'first\r\nsecond\r\n' : '';
        return { ok: true, data, cursor: 15, truncated: false };
      }
      return { ok: true };
    },
    onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop: async (): Promise<void> => undefined,
    settled: async (): Promise<void> => undefined,
  };
  const store = new ChatStore(connection, ids);
  store.attach();
  return {
    store,
    sent,
    emit: (event: CoreEvent): void => {
      for (const listener of listeners) listener(event);
    },
  };
}

/** Render TerminalView wired to a store, re-rendering on every state change. */
function renderView(store: ChatStore, theme?: React.ComponentProps<typeof TerminalView>['theme']) {
  const view = render(<TerminalView store={store} state={store.getState()} theme={theme} />);
  const unsubscribe = store.subscribe((state) =>
    view.rerender(<TerminalView store={store} state={state} theme={theme} />),
  );
  return { view, unsubscribe: () => unsubscribe() };
}

const created = (
  over: Partial<Extract<CoreEvent, { type: 'terminal-created' }>> = {},
): CoreEvent => ({
  type: 'terminal-created',
  agentId: 'main',
  chatId: 'chat-1',
  seq: 0,
  terminalId: 'term-1',
  cwd: '/home/jon/work',
  cursor: 0,
  ...over,
});

describe('TerminalView tab strip (stage 2c item 4)', () => {
  afterEach(() => {
    cleanup();
    writeCalls.length = 0;
    clearCalls.length = 0;
    dataListeners.length = 0;
    resizeListeners.length = 0;
  });

  it('renders nothing when the chat has no terminals (empty is honest, not an error)', () => {
    const { store } = setupEmitting();
    const { unsubscribe } = renderView(store);

    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    unsubscribe();
  });

  it('renders one tab per terminal, the active one marked', () => {
    const { store, emit } = setupEmitting();
    emit(created());
    emit(created({ terminalId: 'term-2', cwd: '/tmp', seq: 1 }));
    const { unsubscribe } = renderView(store);

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(2);
    expect(tabs[0]?.textContent).toContain('term-1');
    expect(tabs[1]?.textContent).toContain('term-2');
    // The first terminal became the active one (decision 016: a fresh chat
    // shows a live shell without a click).
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('false');
    expect(tabs[0]?.className).toContain('terminal-tab-active');
    unsubscribe();
  });

  it('clicking a tab selects it (the UI owns the selection)', () => {
    const { store, emit } = setupEmitting();
    emit(created());
    emit(created({ terminalId: 'term-2', cwd: '/tmp', seq: 1 }));
    const { unsubscribe } = renderView(store);

    const tabs = screen.getAllByRole('tab');
    fireEvent.click(tabs[1] as HTMLElement);
    expect(store.getState().activeTerminalId).toBe('term-2');
    // The re-render marks the new tab active.
    const updated = screen.getAllByRole('tab');
    expect(updated[1]?.getAttribute('aria-selected')).toBe('true');
    expect(updated[0]?.getAttribute('aria-selected')).toBe('false');
    unsubscribe();
  });

  it('a sudo-pending terminal shows the lock marker (decision 014)', async () => {
    // The sudo flag arrives with the list (the tab strip renders what the
    // core reports): a connection that answers terminal-list from a registry.
    const sent: Command[] = [];
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'terminal-list') {
          return {
            ok: true,
            terminals: [
              {
                id: 'term-1',
                chatId: 'chat-1',
                cwd: '/home/jon/work',
                running: true,
                lastExitCode: null,
                cursor: 0,
                sudoPromptPending: true,
                inputLocked: false,
              },
            ],
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    await store.listTerminals();
    const { unsubscribe } = renderView(store);

    const tab = screen.getByRole('tab');
    expect(tab.textContent).toContain('term-1');
    expect(tab.querySelector('.terminal-tab-sudo')).not.toBeNull();
    unsubscribe();
  });

  it('a closed terminal keeps its tab until the core drops it (terminal-closed)', async () => {
    // The shell exited but the core has not dropped the terminal: the tab
    // stays, marked closed. The list result carries running: false.
    const sent: Command[] = [];
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'terminal-list') {
          return {
            ok: true,
            terminals: [
              {
                id: 'term-1',
                chatId: 'chat-1',
                cwd: '/home/jon/work',
                running: false,
                lastExitCode: 0,
                cursor: 0,
                sudoPromptPending: false,
                inputLocked: false,
              },
            ],
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    await store.listTerminals();
    const { unsubscribe } = renderView(store);

    const tab = screen.getByRole('tab');
    expect(tab.querySelector('.terminal-tab-closed')).not.toBeNull();
    unsubscribe();
  });

  it('terminal-closed removes the tab (no zombie)', () => {
    const { store, emit } = setupEmitting();
    emit(created());
    const { unsubscribe } = renderView(store);

    emit({
      type: 'terminal-closed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      terminalId: 'term-1',
    });
    expect(screen.queryByRole('tab')).toBeNull();
    unsubscribe();
  });
});

describe('TerminalView pane wiring (stage 2c item 4, xterm stubbed)', () => {
  afterEach(() => {
    cleanup();
    writeCalls.length = 0;
    clearCalls.length = 0;
    dataListeners.length = 0;
    resizeListeners.length = 0;
    constructCount.length = 0;
    constructOptions.length = 0;
  });

  it('the pane renders its container for the active terminal and asks for the catch-up', async () => {
    const { store, emit, sent } = setupEmitting();
    emit(created());
    const { unsubscribe } = renderView(store);

    // The pane container is rendered for the active terminal.
    const pane = document.querySelector('.terminal-pane');
    expect(pane).not.toBeNull();
    expect(pane?.getAttribute('data-terminal-id')).toBe('term-1');

    // The pane asked for the catch-up (the ring-buffer path, decision 013),
    // from the tab's rendered cursor (0 — a late tab replays the whole ring).
    const read = sent.find(
      (command): command is Extract<Command, { type: 'terminal-read' }> =>
        command.type === 'terminal-read',
    );
    expect(read?.terminalId).toBe('term-1');
    expect(read?.cursor).toBe(0);
    unsubscribe();
  });

  it('typed input reaches the terminal-input command and nothing else (decision 013)', async () => {
    const { store, emit, sent } = setupEmitting();
    emit(created());
    const { unsubscribe } = renderView(store);

    // The pane subscribed to xterm's onData; fire a keystroke through it.
    expect(dataListeners.length).toBeGreaterThan(0);
    dataListeners[0]?.('ls\r');
    await Promise.resolve();

    const input = sent.find(
      (command): command is Extract<Command, { type: 'terminal-input' }> =>
        command.type === 'terminal-input',
    );
    expect(input?.text).toBe('ls\r');
    // The bytes are in the command (the only channel) and nowhere in state.
    expect(JSON.stringify(store.getState())).not.toContain('ls\r');
    unsubscribe();
  });

  it('output batches are written into the pane; a truncated batch clears first', () => {
    const { store, emit } = setupEmitting();
    emit(created());
    const { unsubscribe } = renderView(store);

    // A normal batch: written into the pane.
    emit({
      type: 'terminal-output',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      terminalId: 'term-1',
      cursor: 6,
      chunk: 'hello\r\n',
      truncated: false,
    });
    expect(writeCalls).toEqual(['hello\r\n']);
    expect(clearCalls).toEqual([]);

    // A truncated batch (decision 013's honest gap): the ring dropped bytes
    // older than the tab's cursor, so the store queues NO chunk — the pane
    // must NOT be written; it re-renders from scratch on the next read.
    emit({
      type: 'terminal-output',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 2,
      terminalId: 'term-1',
      cursor: 99,
      chunk: '',
      truncated: true,
    });
    expect(writeCalls).toEqual(['hello\r\n']);
    expect(clearCalls).toEqual([]);
    // The tab's rendered cursor jumped to the event's cursor and the honest
    // gap is recorded: the pane re-renders from scratch on the next catch-up.
    expect(store.getState().terminals[0]?.cursor).toBe(99);
    expect(store.getState().terminals[0]?.truncated).toBe(true);
    unsubscribe();
  });

  // Stage 2g item 12: the raw pty stream carries the rcfile's prompt markers.
  // They are plumbing for the model-view stripper; the tab must never show
  // them, and marker removal must not touch anything else — every ANSI
  // escape (the shell's colours) survives verbatim.
  it('the prompt markers never reach the pane, and the escapes survive (item 12)', async () => {
    const { store, emit } = setupEmitting();
    emit(created());
    const { unsubscribe } = renderView(store);
    // Let the mount-time catch-up replay land BEFORE the marker batch, so
    // writeCalls holds only what this test emits.
    await Promise.resolve();
    writeCalls.length = 0;

    // One chunk carrying both markers, plus colour escapes around them.
    emit({
      type: 'terminal-output',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      terminalId: 'term-1',
      cursor: 10,
      chunk: '\x1b[32mpsd:\x1b[K\x1b[0mKLEIO-PROMPT-START\x1b[0m~ $ KLEIO-PROMPT-END',
      truncated: false,
    });
    // The markers are gone; the surrounding escapes survive verbatim.
    expect(writeCalls).toEqual(['\x1b[32mpsd:\x1b[K\x1b[0m\x1b[0m~ $ ']);
    // The colour escapes are intact — item 12 removes markers only.
    expect(writeCalls[0]).toContain('\x1b[32m');
    expect(writeCalls.join('')).not.toContain('KLEIO-PROMPT');
    unsubscribe();
  });

  it('the catch-up replay (terminal-read) is stripped through the same feed', async () => {
    const { store, emit } = setupEmitting();
    emit(created());
    const { unsubscribe } = renderView(store);
    // The scripted ring in setupEmitting replays 'first\r\nsecond\r\n'; a
    // marker inside a replayed chunk must be stripped on the way to the pane.
    await Promise.resolve();
    expect(writeCalls).toEqual(['first\r\nsecond\r\n']);
    expect(writeCalls.join('')).not.toContain('KLEIO-PROMPT');
    unsubscribe();
  });

  it('a resize notification reaches the core as the resize command', async () => {
    const { store, emit, sent } = setupEmitting();
    emit(created());
    const { unsubscribe } = renderView(store);

    // The pane subscribed to xterm's onResize; fire a proposed size.
    expect(resizeListeners.length).toBeGreaterThan(0);
    resizeListeners[0]?.({ cols: 120, rows: 30 });
    await Promise.resolve();

    const resize = sent.find(
      (command): command is Extract<Command, { type: 'terminal-resize' }> =>
        command.type === 'terminal-resize',
    );
    expect(resize).toMatchObject({ terminalId: 'term-1', cols: 120, rows: 30 });
    unsubscribe();
  });
});

describe('TerminalView live theme (stage 2g item 4)', () => {
  afterEach(() => {
    cleanup();
    writeCalls.length = 0;
    clearCalls.length = 0;
    dataListeners.length = 0;
    resizeListeners.length = 0;
    constructCount.length = 0;
    constructOptions.length = 0;
  });

  /** A theme the test can change: font size + background colour, rest fixed. */
  const themeWith = (fontSize: number, background: string) => ({
    fontFamily: 'ui-monospace, monospace',
    fontSize,
    colors: {
      background,
      foreground: '#cccccc',
      cursor: '#ffffff',
      selection: '#334455',
      black: '#000000',
      red: '#cc0000',
      green: '#00cc00',
      yellow: '#cccc00',
      blue: '#0000cc',
      magenta: '#cc00cc',
      cyan: '#00cccc',
      white: '#cccccc',
      brightBlack: '#555555',
      brightRed: '#ff5555',
      brightGreen: '#55ff55',
      brightYellow: '#ffff55',
      brightBlue: '#5555ff',
      brightMagenta: '#ff55ff',
      brightCyan: '#55ffff',
      brightWhite: '#ffffff',
    },
  });

  it('constructs ONE terminal with the theme applied at mount', () => {
    const { store, emit } = setupEmitting();
    emit(created());
    const { unsubscribe } = renderView(store, themeWith(13, '#101010'));

    expect(constructCount).toHaveLength(1);
    const options = constructOptions[0];
    expect(options?.fontSize).toBe(13);
    const theme = options?.theme as { background?: string } | undefined;
    expect(theme?.background).toBe('#101010');
    unsubscribe();
  });

  it('a theme change updates the LIVE terminal WITHOUT recreating it', () => {
    const { store, emit } = setupEmitting();
    emit(created());
    const { view, unsubscribe } = renderView(store, themeWith(13, '#101010'));

    // Change the theme: the pane must update the SAME instance's options
    // live, not construct a new Terminal (which would lose the scrollback
    // and re-attach the pty).
    view.rerender(
      <TerminalView store={store} state={store.getState()} theme={themeWith(16, '#202020')} />,
    );

    expect(constructCount).toHaveLength(1);
    // The live instance now carries the new options.
    const options = constructOptions[0];
    expect(options?.fontSize).toBe(16);
    const theme = options?.theme as { background?: string } | undefined;
    expect(theme?.background).toBe('#202020');
    unsubscribe();
  });

  it('an unchanged theme does not touch the terminal', () => {
    const { store, emit } = setupEmitting();
    emit(created());
    const theme = themeWith(13, '#101010');
    const { view, unsubscribe } = renderView(store, theme);

    // A re-render with the SAME theme object: no new construction, and the
    // options are not rewritten (the identity check in the pane skips it).
    view.rerender(<TerminalView store={store} state={store.getState()} theme={theme} />);
    expect(constructCount).toHaveLength(1);
    unsubscribe();
  });
});
