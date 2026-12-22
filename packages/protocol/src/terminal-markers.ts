/**
 * The rcfile's prompt markers (stage 2g item 12), shared between the core's
 * model-view stripper and the UI's terminal display.
 *
 * The Kleio rcfile (core `terminal/rcfile.ts`) installs a PS1 wrapped in these
 * markers so the model-view stripper can remove the prompt by MARKER rather
 * than by shape. The markers are ASCII, so they survive every other strip
 * pass and appear in the raw pty stream the terminal tab writes. They are
 * plumbing, not content: the tab must not show them.
 *
 * They live in the protocol because BOTH the core (strip.ts) and the UI
 * (TerminalPane.tsx) need the same strings, and the UI may not import the
 * core (DESIGN.md section 3). The core re-exports them from rcfile.ts so the
 * generator and the stripper keep one source; this module is the single
 * definition both packages read.
 */
export const PROMPT_START_MARKER = 'KLEIO-PROMPT-START';
export const PROMPT_END_MARKER = 'KLEIO-PROMPT-END';
