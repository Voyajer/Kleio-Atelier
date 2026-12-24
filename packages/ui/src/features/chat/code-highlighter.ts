/**
 * Stage 3b item 3: lazy syntax highlighting with Shiki.
 *
 * DESIGN.md (Rendering, stage 3b): "Shiki highlighting with copy and collapse".
 * The full Shiki bundle is large, so this module creates the highlighter with
 * NO grammars up front and dynamically loads a grammar ONLY the first time a
 * code block with that language is highlighted (via Shiki's own lazy
 * `bundledLanguagesInfo` loader). Anything that fails to load (unknown
 * language, bundle error) falls back to plain text — a code block is never
 * lost. The language set is "sensible": what an assistant reply actually uses.
 */
import { bundledLanguages, createHighlighter, type Highlighter } from 'shiki';

/** Languages we allow, mapped fence alias -> Shiki bundled language id. */
const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  js: 'javascript',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  py: 'python',
  md: 'markdown',
  yml: 'yaml',
  rs: 'rust',
  golang: 'go',
  htm: 'html',
};

/** The curated set, normalised to bundled ids. */
const SENSIBLE_LANGUAGES = [
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'json',
  'bash',
  'python',
  'html',
  'css',
  'markdown',
  'sql',
  'rust',
  'go',
  'yaml',
  'toml',
] as const;

const THEME = 'github-dark';

let highlighterPromise: Promise<Highlighter> | null = null;
const loaded = new Set<string>();

function normalizeLang(lang: string | undefined): string {
  const l = (lang ?? '').trim().toLowerCase();
  return LANGUAGE_ALIASES[l] ?? l;
}

async function getHighlighter(): Promise<Highlighter> {
  if (highlighterPromise === null) {
    // Empty langs/themes: grammars are loaded on demand below, so the initial
    // highlighter creation pulls no grammar bundles.
    highlighterPromise = createHighlighter({ langs: [], themes: [] });
  }
  return highlighterPromise;
}

/**
 * Load a grammar (and the theme) on demand. Returns true on success.
 * Uses Shiki's bundled-language lazy loader (`bundledLanguages`), keyed by
 * language id, so no grammar bundle is fetched until first use.
 */
async function ensureLang(highlighter: Highlighter, lang: string): Promise<boolean> {
  const key = `${lang}:${THEME}`;
  if (loaded.has(key)) return true;
  const registration = (
    bundledLanguages as Record<string, (() => Promise<{ default: unknown }>) | undefined>
  )[lang];
  if (registration === undefined) return false;
  try {
    const mod = await registration();
    await highlighter.loadLanguage(mod.default as never, THEME as never);
    loaded.add(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * Highlight a code block to HTML, or return null when the language cannot be
 * loaded (the caller then renders plain escaped text).
 */
export async function highlightCode(
  code: string,
  lang: string | undefined,
): Promise<string | null> {
  const normalized = normalizeLang(lang);
  if (normalized === '') return null;
  try {
    const highlighter = await getHighlighter();
    const ok = await ensureLang(highlighter, normalized);
    if (!ok) return null;
    const { codeToHtml } = await import('shiki');
    return codeToHtml(code, { lang: normalized as never, theme: THEME });
  } catch {
    return null;
  }
}

/** Exposed for tests: the curated language list. */
export function sensibleLanguages(): readonly string[] {
  return SENSIBLE_LANGUAGES;
}
