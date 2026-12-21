/**
 * Side-effect import declaration for the xterm stylesheet (stage 2c item 4).
 *
 * `@xterm/xterm` ships its CSS as `css/xterm.css` with no type declarations.
 * The import is a side-effect import (the bundler inlines the stylesheet
 * into the built renderer CSS), so the module shape is declared here rather
 * than cast at the call site — strict TypeScript, no `any`.
 */
declare module '@xterm/xterm/css/xterm.css';
