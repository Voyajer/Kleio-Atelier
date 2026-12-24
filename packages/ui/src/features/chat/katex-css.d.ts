/**
 * Side-effect import declaration for the KaTeX stylesheet (stage 3b item 4).
 *
 * `katex` ships its CSS as `dist/katex.min.css` with no type declarations.
 * The import is a side-effect import (the bundler inlines the stylesheet
 * into the built renderer CSS), so the module shape is declared here rather
 * than cast at the call site — strict TypeScript, no `any`.
 */
declare module 'katex/dist/katex.min.css';
