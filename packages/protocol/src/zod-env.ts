/**
 * Configure zod BEFORE any schema module is constructed.
 *
 * Zod 4 compiles object-schema fast paths with `new Function`, which the
 * renderer's CSP (`script-src 'self'`, no unsafe-eval) blocks. Without this,
 * EVERY schema parse inside the renderer throws "Code generation from strings
 * disallowed" — the preload bridge, the app's own validation and the UI all
 * die silently. `jitless: true` makes zod use the interpreter path everywhere.
 *
 * This must be a standalone module imported FIRST by every file that builds a
 * schema (and by the package index). ESM evaluates a module's imports
 * depth-first in declaration order, and bundlers preserve that ordering per
 * file — so a config call placed in `index.ts` runs only AFTER the re-exported
 * schema modules have already constructed their schemas (and captured the
 * jit/eager state in their constructors). Calling `z.config` here, as the
 * first import of every schema module, guarantees the flag is set before the
 * first schema exists in every bundle: preload, renderer, main and core-host.
 */
import { z } from 'zod';

z.config({ jitless: true });
