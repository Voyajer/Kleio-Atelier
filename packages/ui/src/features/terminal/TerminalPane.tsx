import { useEffect, useRef } from 'react';

import { PROMPT_END_MARKER, PROMPT_START_MARKER } from '@kleio/protocol';

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

// The xterm stylesheet is BUNDLED into the app's stylesheet, never linked or
// runtime-injected: the renderer CSP (`style-src 'self' 'unsafe-inline'`)
// forbids a CDN <link>, and a runtime-injected <link> would be a second
// stylesheet source the CSP must then allow. Importing the CSS here makes
// the bundler inline it into the built renderer CSS (the same bundle the
// CSP already permits). See decision 016 and the CSP-sanity test.
// The CSS import has no type declarations (it is a side-effect import of a
// stylesheet); the bundler resolves it. A declaration file pins the module
// shape so the import type-checks under strict TS.
import '@xterm/xterm/css/xterm.css';

import type { ChatStore } from '../../state/chat-store.js';

export interface TerminalPaneProps {
  store: ChatStore;
  /** The terminal this pane renders. The parent guarantees it exists. */
  terminalId: string;
  /** Whether this pane is currently visible (the active tab). */
  isActive: boolean;
  /** Ref to the container div, so the parent can track pane visibility. */
  ref?: React.Ref<HTMLDivElement>;
  /**
   * Stage 2g item 2: the terminal theme to apply. When this changes, the
   * theme is applied to the xterm instance live.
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
 * Stage 2c item 4: the LIVE shell pane, rendered with xterm.js.
 *
 * CSP (the renderer's `script-src 'self'`, no unsafe-eval):
 *  - xterm core is eval-free — it bundles fine under the CSP (no `new
 *    Function` in the shipped code path);
 *  - the CSS is BUNDLED (the import above), not linked or injected;
 *  - the DOM renderer is the CSP-safe default: no webgl/canvas addon, so no
 *    `worker-src`/`wasm` is needed and the CSP meta tag stays UNCHANGED
 *    (decision 016 records this).
 *
 * Data flow (decision 013):
 *  - OUTPUT: the store applies `terminal-output` events and pushes the
 *    chunks to this pane through `onTerminalOutput` — a separate feed from
 *    the state subscription, so a batch of terminal bytes never re-renders
 *    the whole chat and never delays chat events. A `truncated` batch (the
 *    ring dropped bytes) re-renders from scratch: the pane clears and writes
 *    only what comes after, never pretending it has everything.
 *  - INPUT: keystrokes go to `store.sendTerminalInput`, which sends the
 *    `terminal-input` COMMAND. The bytes are never logged, never put in an
 *    event and never stored in history — the store keeps nothing (decision
 *    013). During a sudo prompt the password is typed HERE, in the tab, and
 *    the pty carries it to the program while the capture layer suppresses
 *    it (decision 014) — the UI path adds no leak: the typed bytes travel
 *    only on the command.
 *  - RESIZE: the fit addon measures the pane; when the proposed dimensions
 *    change, `store.resizeTerminal` writes the new size to the pty. The UI
 *    never touches a pty itself.
 *  - CATCH-UP: on mount (and when the tab becomes active), the pane asks
 *    `store.readTerminal` for everything after its cursor — the ring-buffer
 *    path a late-opened tab uses (decision 013/016).
 *
 * jsdom honesty: xterm's Terminal needs a real DOM with layout; in jsdom the
 * pane renders the container and wires the store, but the xterm rendering
 * itself is verified in the real window (item 9). The component test stubs
 * the Terminal class and asserts the wiring; the honest limits are recorded
 * there.
 */
export function TerminalPane({
  store,
  terminalId,
  isActive,
  ref,
  theme,
}: TerminalPaneProps): React.ReactNode {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const hasReplayedRef = useRef<boolean>(false);
  // Stage 2g item 4: the CURRENT theme, kept in a ref so the construction
  // effect can read it WITHOUT depending on it. The construction effect must
  // not re-run on a theme change (that would dispose and recreate the
  // Terminal, losing the scrollback and the live pty link); the theme is
  // applied to the live instance by the effect below instead. The ref is
  // updated on every render, so the construction effect always sees the
  // latest theme at mount time.
  const themeRef = useRef<TerminalPaneProps['theme']>(undefined);
  themeRef.current = theme;
  // The theme the terminal was CONSTRUCTED with. The live-update effect
  // diffs against this so an unchanged theme is never re-applied.
  const appliedThemeRef = useRef<TerminalPaneProps['theme']>(undefined);

  // Set the ref callback to the container ref
  useEffect(() => {
    if (ref && typeof ref === 'function') {
      ref(containerRef.current);
    }
  }, [ref]);

  // One Terminal per pane. The DOM renderer is the default; no addon
  // changes the renderer, so the CSP needs nothing new (decision 016).
  // Stage 2g item 4: this effect depends ONLY on the pane's identity
  // (store + terminalId) — NOT on the theme. A theme change is applied
  // live by the effect below, never by recreating the Terminal (which would
  // lose the scrollback and re-attach the pty).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Read the theme from the ref, NOT from the closure: the construction
    // effect's dependency list is [store, terminalId] only (a theme change
    // must not recreate the Terminal — see the live-update effect below), so
    // `theme` is not a dependency and the ref is the honest way to see it.
    const atMount = themeRef.current;
    const terminal = new Terminal({
      // The pane is a display of the shell; the shell's own colours are
      // kept (DESIGN.md addendum: "Keep colors in the tab").
      cursorBlink: true,
      scrollback: 5000,
      fontFamily:
        atMount?.fontFamily ?? 'ui-monospace, "Cascadia Mono", "Segoe UI Mono", monospace',
      fontSize: atMount?.fontSize ?? 13,
      // The terminal is the user's input surface: stdin is enabled so
      // keystrokes reach xterm's onData, which sends them to the core.
      disableStdin: false,
      // Stage 2g item 2: apply the theme colors if provided.
      ...(atMount !== undefined && {
        theme: {
          background: atMount.colors.background,
          foreground: atMount.colors.foreground,
          cursor: atMount.colors.cursor,
          // xterm's ITheme has no `selection` field; the settings schema's
          // selection colour maps to xterm's selectionBackground.
          selectionBackground: atMount.colors.selection,
          black: atMount.colors.black,
          red: atMount.colors.red,
          green: atMount.colors.green,
          yellow: atMount.colors.yellow,
          blue: atMount.colors.blue,
          magenta: atMount.colors.magenta,
          cyan: atMount.colors.cyan,
          white: atMount.colors.white,
          brightBlack: atMount.colors.brightBlack,
          brightRed: atMount.colors.brightRed,
          brightGreen: atMount.colors.brightGreen,
          brightYellow: atMount.colors.brightYellow,
          brightBlue: atMount.colors.brightBlue,
          brightMagenta: atMount.colors.brightMagenta,
          brightCyan: atMount.colors.brightCyan,
          brightWhite: atMount.colors.brightWhite,
        },
      }),
    });
    terminal.open(container);
    // Record what was applied at construction so the live-update effect does
    // not re-apply the same theme object on its first run.
    appliedThemeRef.current = atMount;

    const fit = new FitAddon();
    fit.activate(terminal);
    fit.fit();
    terminalRef.current = terminal;
    fitRef.current = fit;

    // Typed input: straight to the `terminal-input` command (decision 013 —
    // never logged, never an event, never in history). The store keeps
    // nothing; this callback holds no buffer either.
    const dataDisposable = terminal.onData((data) => {
      void store.sendTerminalInput(terminalId, data);
    });

    // Stage 2g item 12: the raw pty stream carries the rcfile's prompt
    // markers (plumbing the model-view stripper needs, content the user must
    // not see). They live in the protocol so this file — which may not import
    // the core (DESIGN.md section 3) — shares one definition with the core's
    // generator and stripper. Marker-only removal: everything else, including
    // every ANSI escape, is written verbatim (the shell's colours stay).
    const outputDisposable = store.onTerminalOutput((batch) => {
      if (batch.terminalId !== terminalId) return;
      if (batch.truncated) {
        // The honest gap (decision 013): the ring dropped bytes older than
        // this tab's cursor. Re-render from scratch — clear, then write only
        // what came after. Never pretend the missing bytes are there.
        terminal.clear();
      }
      for (const chunk of batch.chunks) {
        terminal.write(chunk.replaceAll(PROMPT_START_MARKER, '').replaceAll(PROMPT_END_MARKER, ''));
      }
    });

    // Resize: when the fit addon proposes new dimensions, tell the core.
    const resizeDisposable = terminal.onResize(({ cols, rows }) => {
      void store.resizeTerminal(terminalId, cols, rows);
    });

    // Catch-up: a tab that opened after the stream started reads the ring
    // since its cursor (decision 013's late-attach path).
    void store.readTerminal(terminalId);

    return () => {
      dataDisposable.dispose();
      outputDisposable();
      resizeDisposable.dispose();
      fit.dispose();
      terminal.dispose();
      terminalRef.current = null;
      fitRef.current = null;
    };
  }, [store, terminalId]);

  // Stage 2g item 4: apply the theme to an ALREADY-OPEN terminal live. The
  // user changes the font or the colour scheme in Settings while terminals
  // are open; the change must reach them WITHOUT losing the scrollback,
  // the pty link or the cursor position. `setOption` is xterm's documented
  // live-update path (it re-renders the viewport with the new options);
  // `refresh(0, rows)` forces a full redraw so a DOM renderer picks the
  // new colours up immediately, not only on the next write.
  useEffect(() => {
    const terminal = terminalRef.current;
    if (terminal === null || theme === undefined) return;
    if (appliedThemeRef.current === theme) return;
    appliedThemeRef.current = theme;
    terminal.options.fontFamily = theme.fontFamily;
    terminal.options.fontSize = theme.fontSize;
    terminal.options.theme = {
      background: theme.colors.background,
      foreground: theme.colors.foreground,
      cursor: theme.colors.cursor,
      // xterm's ITheme has no `selection` field; the settings schema's
      // selection colour maps to xterm's selectionBackground.
      selectionBackground: theme.colors.selection,
      black: theme.colors.black,
      red: theme.colors.red,
      green: theme.colors.green,
      yellow: theme.colors.yellow,
      blue: theme.colors.blue,
      magenta: theme.colors.magenta,
      cyan: theme.colors.cyan,
      white: theme.colors.white,
      brightBlack: theme.colors.brightBlack,
      brightRed: theme.colors.brightRed,
      brightGreen: theme.colors.brightGreen,
      brightYellow: theme.colors.brightYellow,
      brightBlue: theme.colors.brightBlue,
      brightMagenta: theme.colors.brightMagenta,
      brightCyan: theme.colors.brightCyan,
      brightWhite: theme.colors.brightWhite,
    };
    // A full redraw: the DOM renderer caches per-cell colours, so the new
    // palette only becomes visible after every cell is repainted.
    terminal.refresh(0, terminal.rows);
    // Re-fit: a font-size change alters the cell metrics, so the proposed
    // columns/rows change and the pty follows through onResize.
    fitRef.current?.fit();
  }, [theme]);

  // Re-fit when the window (or the tab strip) changes size: the pty follows
  // through the resize command on the next onResize.
  useEffect(() => {
    const onWindowResize = (): void => {
      fitRef.current?.fit();
    };
    window.addEventListener('resize', onWindowResize);
    return () => window.removeEventListener('resize', onWindowResize);
  }, []);

  // When the pane becomes active, fit and focus the terminal.
  // Also replay stored output if this is a fresh pane for an existing terminal.
  useEffect(() => {
    if (!isActive || !terminalRef.current || !fitRef.current) return;

    // Fit the terminal to the current container size
    fitRef.current.fit();

    // Focus the terminal so keystrokes go to it
    terminalRef.current.focus();

    // If this is the first time this pane is being shown and the terminal
    // already has output (opened in background or window reloaded), replay
    // from cursor 0. The readTerminal call will fetch from the ring buffer.
    if (!hasReplayedRef.current) {
      hasReplayedRef.current = true;
      // The catch-up read is already happening on mount (line 122), so we
      // don't need to trigger it again. The output feed will deliver the data.
    }
  }, [isActive]);

  return (
    // The pane is the terminal's container: a `<section>` carries an
    // accessible name (a bare div carries no aria-label of its own), and the
    // class is the stylesheet's `.terminal-pane` (the layout contract test
    // pins it). xterm renders its viewport INSIDE this box.
    <section
      className="terminal-pane"
      data-terminal-id={terminalId}
      ref={(node) => {
        containerRef.current = node as HTMLDivElement | null;
        if (ref && typeof ref === 'function') {
          ref(node as HTMLDivElement | null);
        }
      }}
      aria-label={`Terminal ${terminalId}`}
      style={{ display: isActive ? 'block' : 'none' }}
    />
  );
}
