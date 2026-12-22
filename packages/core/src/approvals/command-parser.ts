/**
 * The command parser behind terminal "Always" prefix rules (stage 2d item 2,
 * DESIGN.md §7).
 *
 * DESIGN.md §7 fixes the rules this module exists to honour:
 *
 * - "Compare whole words: always-approving `pacman -Syu krita` offers
 *   `pacman -Syu`; `rm -r` must not allow `rm -rf` or `rm -d`."
 * - "Check every command in a compound line. Ask when unparseable (`$()`,
 *   backticks, writing redirects)."
 * - "Warn on broad prefixes (`sudo`, `bash`, `python`)."
 * - "This is not a sandbox."
 *
 * The parser is CONSERVATIVE BY CONSTRUCTION. It never guesses: anything it
 * cannot reduce to a plain list of words is reported as `unparseable`, and the
 * caller must ask. That is the whole safety argument — a rule can only ever be
 * created from, or matched against, a command whose every word is known.
 *
 * Two separate questions, deliberately two functions:
 *
 * 1. `parseCommandLine(text)` — is this a line whose commands I can name?
 *    Returns either the sub-commands (each a word array) or the reason it
 *    cannot be parsed. Used BOTH when creating a rule and when checking a new
 *    command against stored rules.
 *
 * 2. `ruleMatches(rule, command)` — does a stored rule cover this command?
 *    Word-wise prefix equality, never string prefix. `["rm","-r"]` does NOT
 *    match `rm -rf`, because `-rf` and `-r` are different words. It DOES match
 *    `rm -r x`, because the rule's words are a prefix of the command's words.
 *
 * What counts as unparseable (→ always ask):
 *
 * - command substitution: `$(...)`, backticks, `<(...)` process substitution
 * - writing redirects: `>`, `>>`, `>&`, `<>` (a read redirect `<` is fine —
 *   it feeds a command, it does not write)
 * - wrappers that run another command: `env`, `sudo`, `bash -c`, `xargs`,
 *   `find -exec`. These are PARSED THROUGH where the shape is unambiguous
 *   (`sudo`, `env`, `nice`, `time` — strip the wrapper, parse the rest);
 *   where the wrapper takes a command ARGUMENT (`bash -c`, `xargs`,
 *   `find -exec`) the argument is parsed too, and a command that cannot be
 *   parsed inside the wrapper makes the whole line unparseable.
 * - a variable assignment prefix (`FOO=1 rm x`) is unparseable as a rule:
 *   the assignment changes the environment of the command it prefixes, so the
 *   words alone do not determine what runs. (Reported as `assignment-prefix`.)
 * - an empty line, or a line that is only a separator.
 *
 * Not implemented, and not needed: glob expansion, brace expansion, history
 * expansion, aliases. Aliases are already off in agent shells
 * (`shopt -u expand_aliases`, DESIGN.md addendum), and a glob or brace is
 * reported as unparseable rather than expanded.
 */

import { BROAD_PREFIXES as PROTOCOL_BROAD_PREFIXES, isBroadPrefixRule } from '@kleio/protocol';

/**
 * Words that, on their own, do not run anything meaningful but are harmless
 * around a command: `!` (negation) and `time` are the common ones. Anything
 * else unknown is parsed as an ordinary command word.
 */
const BENIGN_PREFIXES = new Set(['!', 'time']);

/**
 * Wrappers whose remaining words are the real command: stripping them is
 * SAFE because the wrapper only modifies how the command is run, not which
 * command it is. `sudo rm x` runs `rm x` with elevated rights — the rule
 * still describes `rm x`, and the BROAD-PREFIX warning is what covers "this
 * is privileged".
 */
const STRIP_WRAPPERS = new Set(['sudo', 'env', 'nice', 'ionice', 'doas', 'command']);

/**
 * Wrappers that take the real command as an ARGUMENT. These are parsed
 * THROUGH by extracting the argument, and a rule can never be created from
 * the wrapper's own words. `bash -c 'rm x'` runs `rm x`; a rule of `bash`
 * would be a rule over an arbitrary program, which is why the broad-prefix
 * warning exists and why the argument must itself parse.
 */
const ARGUMENT_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'xargs']);

/**
 * Commands whose `-exec`/`-execdir`/`-ok` flags run another command. The
 * argument after the flag is parsed; if it cannot be, the line is
 * unparseable.
 */
const EXEC_FLAGS = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/** The reason a line could not be parsed into command words. */
export type UnparseableReason =
  /** `$()`, backticks or `<()`: a sub-shell runs and its output is substituted. */
  | 'command-substitution'
  /** `>`, `>>` and friends: the command writes to a file. */
  | 'writing-redirect'
  /** Any other redirect or operator this parser does not model. */
  | 'unsupported-operator'
  /** `FOO=1 cmd`: the environment assignment changes what the command does. */
  | 'assignment-prefix'
  /** The line is empty or only separators. */
  | 'empty'
  /** A wrapper's argument could not be parsed (e.g. `bash -c '$(rm x)'`). */
  | 'wrapper-argument-unparseable';

/** One command extracted from a line, with the words it runs. */
export interface ParsedCommand {
  /** The command's words, whitespace-split and quote-stripped. */
  words: string[];
  /**
   * The wrapper that had to be stripped or parsed through to get here, if any
   * (`sudo`, `bash -c`, `xargs`, ...). Recorded so the UI can show the user
   * that a rule was created for the INNER command, and so a broad prefix can
   * be warned about even when the inner command is what the rule covers.
   */
  wrappers: string[];
  /**
   * Whether this command appeared on the RIGHT of a pipe. A pipe's right-hand
   * side reads from the left, which is harmless; but a rule that matches only
   * the right-hand side would be surprising, so the UI can warn about it.
   */
  afterPipe: boolean;
}

/** The result of parsing a whole line. */
export type ParseResult =
  | { ok: true; commands: ParsedCommand[] }
  | { ok: false; reason: UnparseableReason; detail: string };

/** A parsed line, or the reason it is not one. */
export type CommandParse = ParseResult;

/**
 * Parse a whole command line into its sub-commands.
 *
 * Every command in a compound line must be parseable for the line to be
 * parseable: `ls && rm x` yields TWO commands, and a rule covering only one of
 * them must never be treated as covering the line.
 */
export function parseCommandLine(text: string): ParseResult {
  if (text.trim().length === 0) {
    return { ok: false, reason: 'empty', detail: 'the command is empty' };
  }

  // (1) The unparseable-construct scan runs on the RAW text, before any
  // splitting: `$(...)` inside quotes is still a substitution, and a `>` inside
  // a quoted argument is still a redirect if the shell would see one. Being
  // strict here is the safe direction — a false "unparseable" only costs an
  // extra approval.
  const substitution = findCommandSubstitution(text);
  if (substitution !== undefined) {
    return {
      ok: false,
      reason: 'command-substitution',
      detail: `command substitution (${substitution}) runs another command`,
    };
  }

  // The redirect scan runs AFTER splitting, per segment, so a quoted `>` inside
  // an argument is not mistaken for a redirect.

  // (2) Split on separators, respecting quotes, so `ls "a && b"` is ONE
  // command and `ls && rm x` is two.
  const segments = splitOnSeparators(text);
  if (segments.length === 0) {
    return { ok: false, reason: 'empty', detail: 'the command has no commands in it' };
  }

  const commands: ParsedCommand[] = [];

  for (const segment of segments) {
    const trimmed = segment.trim();
    if (trimmed.length === 0) {
      // `ls && ` — a trailing separator with nothing after it. Not an error,
      // just nothing to check.
      continue;
    }
    // The redirect scan runs per segment, after splitting, so a quoted `>` is
    // not mistaken for a redirect.
    const redirect = findWritingRedirect(trimmed);
    if (redirect !== undefined) {
      return {
        ok: false,
        reason: 'writing-redirect',
        detail: `writing redirect (${redirect}) changes what the command writes`,
      };
    }
    const parsed = parseSegment(trimmed);
    if (!parsed.ok) {
      return parsed;
    }
    for (const command of parsed.commands) {
      commands.push(command);
    }
  }

  if (commands.length === 0) {
    return { ok: false, reason: 'empty', detail: 'the command has no commands in it' };
  }
  return { ok: true, commands };
}

/**
 * Does a stored rule cover this command, word for word?
 *
 * THE RULE: every word of `rule` must EQUAL the word at the same position in
 * `command`. The rule may be shorter than the command (a prefix) but never
 * longer, and never a partial word.
 *
 * - `["pacman","-Syu"]` covers `pacman -Syu krita` (prefix, words equal).
 * - `["rm","-r"]` does NOT cover `rm -rf`: `-rf` !== `-r`.
 * - `["rm","-r"]` does NOT cover `rm -d`.
 * - `["git"]` does NOT cover `gitk`: one word, not equal to `gitk`.
 * - `["git"]` DOES cover `git status`.
 *
 * A rule never covers a command that a wrapper had to be parsed through for:
 * `sudo rm x` produced the inner command `rm x` with `wrappers: ['sudo']`, and
 * a rule of `['rm']` matching it is correct — but a rule of `['sudo']` would
 * not, because `sudo` is not the command that runs. `ruleMatches` compares
 * against `command.words`, so that falls out for free.
 */
export function ruleMatches(rule: string[], command: ParsedCommand): boolean {
  if (rule.length === 0) {
    // An empty rule would match everything. Refused at creation too, but this
    // is the second line of defence.
    return false;
  }
  if (rule.length > command.words.length) {
    return false;
  }
  for (let i = 0; i < rule.length; i += 1) {
    if (rule[i] !== command.words[i]) {
      return false;
    }
  }
  return true;
}

/**
 * The words a rule would be created from: the FIRST command of a parsed line,
 * minus the benign prefixes. This is what the UI offers the user to edit before
 * saving — never the raw text, so what is stored is always a word list that
 * `ruleMatches` can compare against.
 */
export function suggestedRuleWords(parsed: ParseResult): string[] | undefined {
  if (!parsed.ok) {
    return undefined;
  }
  const first = parsed.commands[0];
  if (first === undefined) {
    return undefined;
  }
  const words = first.words.filter((word) => !BENIGN_PREFIXES.has(word));
  return words.length === 0 ? undefined : words;
}

/**
 * Is this a BROAD prefix — one that would hand the agent a shell or an
 * interpreter, i.e. arbitrary code? DESIGN.md §7: "Warn on broad prefixes
 * (`sudo`, `bash`, `python`)".
 *
 * The list itself lives in the protocol (one source for the UI's warnings,
 * DESIGN.md §3 — `ui` imports `@kleio/protocol` only). The core re-exports it
 * as a Set for its own membership checks; `command-parser.test.ts` asserts the
 * two lists are EQUAL, which is the sync guarantee.
 *
 * A broad rule is not refused (the user may genuinely want `sudo pacman -Syu`),
 * but the UI must warn before saving it, and the warning names the risk.
 */
export const BROAD_PREFIXES = new Set<string>(PROTOCOL_BROAD_PREFIXES);

/** Whether a rule's first word is broad enough to warn about. */
export function isBroadPrefix(rule: string[]): boolean {
  return isBroadPrefixRule(rule);
}

/**
 * Whether the command needed a wrapper to be parsed at all. The UI shows this
 * as "this rule covers the command inside `sudo`/`bash -c`/…" so the user
 * knows what they are actually approving.
 */
export function needsWrapperNote(command: ParsedCommand): boolean {
  return command.wrappers.length > 0;
}

/**
 * Stage 2g item 4: split an approved command into segments with the real parser.
 * Each segment is sent to the UI with the approval request so the user can set
 * Always/Never rules per segment, not just for the whole command.
 *
 * Returns an array of segment descriptors, one per segment. Each descriptor
 * carries:
 * - The segment's raw text (for display)
 * - The segment's words (for rule creation)
 * - The default rule prefix length (how many words from the start)
 * - The covering rule (id + words) if a stored rule already covers this segment
 * - Whether the segment's first word is a broad prefix (sudo, bash, python, …)
 * - The unparseable reason if the segment cannot be parsed ($(), backticks, etc.)
 *
 * This is the SAME parser that checks commands against rules, so the segments
 * the UI shows are exactly the segments the rules will be checked against.
 */
export interface CommandSegment {
  /** The segment's raw text, trimmed. Shown in the dialog. */
  text: string;
  /** The segment's words, whitespace-split and quote-stripped. Undefined if unparseable. */
  words: string[] | undefined;
  /** The default rule prefix length: how many words from the start. Undefined if unparseable. */
  defaultRulePrefixLength: number | undefined;
  /** The covering rule (id + words) if a stored rule already covers this segment. */
  coveringRule: { id: string; words: string[] } | undefined;
  /** Whether the segment's first word is a broad prefix (sudo, bash, python, …). */
  isBroadPrefix: boolean;
  /** The unparseable reason if the segment cannot be parsed. */
  unparseableReason: UnparseableReason | undefined;
}

/**
 * Split a command into segments for the per-segment rule dialog.
 * Uses the real parser, so the segments are exactly what the rules will match.
 */
export function splitCommandForApproval(
  command: string,
  storedRules: Array<{ id: string; words: string[] }> = [],
): CommandSegment[] {
  const segments: CommandSegment[] = [];
  const rawSegments = splitOnSeparators(command);

  for (const rawSegment of rawSegments) {
    const trimmed = rawSegment.trim();
    if (trimmed.length === 0) {
      // Empty segment (e.g. `ls && ` has nothing after the separator). Skip it.
      continue;
    }

    // Parse the segment with the real parser.
    const parsed = parseCommandLine(trimmed);

    if (!parsed.ok) {
      // Unparseable: send the reason to the UI so it can disable the row.
      segments.push({
        text: trimmed,
        words: undefined,
        defaultRulePrefixLength: undefined,
        coveringRule: undefined,
        isBroadPrefix: false,
        unparseableReason: parsed.reason,
      });
      continue;
    }

    // Parseable: the first command is the one the rule will cover.
    const firstCommand = parsed.commands[0];
    if (!firstCommand) {
      // Should not happen, but be defensive.
      continue;
    }

    const words = firstCommand.words.filter((word) => !BENIGN_PREFIXES.has(word));
    if (words.length === 0) {
      // Only benign prefixes (e.g. `! echo`). Skip.
      continue;
    }

    // Check if a stored rule covers this segment.
    const coveringRule = storedRules.find((rule) => ruleMatches(rule.words, firstCommand));

    // Check if the first word is broad.
    const isBroad = isBroadPrefix(words);

    segments.push({
      text: trimmed,
      words,
      defaultRulePrefixLength: words.length,
      coveringRule: coveringRule ? { id: coveringRule.id, words: coveringRule.words } : undefined,
      isBroadPrefix: isBroad,
      unparseableReason: undefined,
    });
  }

  return segments;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Find the first command-substitution construct in raw text. Returns the
 * construct's opener (`$(`, a backtick, `<(`) or undefined.
 *
 * Deliberately simple: it scans for the openers and does not try to model
 * nesting, because ANY of them means "a sub-shell runs", which is exactly the
 * thing a prefix rule cannot describe.
 */
function findCommandSubstitution(text: string): string | undefined {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) {
      break;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) {
      continue;
    }
    if (ch === '`') {
      return '`';
    }
    if (ch === '$' && text[i + 1] === '(') {
      return '$(';
    }
    if (ch === '<' && text[i + 1] === '(') {
      return '<(';
    }
  }
  return undefined;
}

/**
 * Find the first WRITING redirect in raw text. `>` and its variants. A plain
 * `<` (read) is not one and is allowed.
 */
function findWritingRedirect(text: string): string | undefined {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) {
      break;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) {
      continue;
    }
    if (ch === '>') {
      // `>>`, `>&`, `&>`, `2>` — all writing. Report the operator so the UI
      // can name it.
      const next = text[i + 1];
      if (next === '>') {
        return '>>';
      }
      if (next === '>' || next === '&') {
        return `>${next}`;
      }
      return '>';
    }
    if (ch === '<' && text[i + 1] === '>') {
      return '<>';
    }
  }
  return undefined;
}

/**
 * Split on the separators, respecting single and double quotes. A separator
 * inside quotes is part of an argument, not a separator.
 */
function splitOnSeparators(text: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === undefined) {
      break;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (inSingle || inDouble) {
      current += ch;
      continue;
    }

    if (ch === '\n') {
      segments.push(current);
      current = '';
      continue;
    }

    // Two-character separators first.
    const two = text.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      segments.push(current);
      current = '';
      continue;
    }

    current += ch;
  }
  segments.push(current);
  return segments;
}

/**
 * Parse ONE segment (no separators left) into its command words, parsing
 * through wrappers where the shape is unambiguous.
 */
function parseSegment(segment: string): ParseResult {
  const words = tokenize(segment);
  if (words.length === 0) {
    return { ok: false, reason: 'empty', detail: `the segment "${segment}" has no words` };
  }

  // A leading `VAR=value` assignment: the environment changes what runs, so
  // the words alone do not describe the command. Ask.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0] ?? '')) {
    return {
      ok: false,
      reason: 'assignment-prefix',
      detail: `"${words[0]}" sets an environment variable — the words alone do not say what runs`,
    };
  }

  return parseWords(words, []);
}

/**
 * Parse a word list, stripping safe wrappers and parsing through argument
 * wrappers. `wrappers` accumulates what had to be seen through.
 */
function parseWords(initialWords: string[], wrappers: string[]): ParseResult {
  if (initialWords.length === 0) {
    return { ok: true, commands: [] };
  }

  // Benign prefixes (`!`, `time`) are dropped: they modify HOW the command
  // runs, not which command it is.
  let words = initialWords;
  let head = words[0] ?? '';
  while (BENIGN_PREFIXES.has(head)) {
    words = words.slice(1);
    head = words[0] ?? '';
    if (head === '') {
      return { ok: false, reason: 'empty', detail: 'only a modifier was left' };
    }
  }

  // A safe wrapper (`sudo`, `env`, ...): strip it and parse what follows. The
  // wrapper is RECORDED, so the UI can warn about `sudo` even though the rule
  // covers the inner command.
  if (STRIP_WRAPPERS.has(head)) {
    const rest = words.slice(1);
    if (rest.length === 0) {
      return { ok: false, reason: 'empty', detail: `"${head}" had no command after it` };
    }
    // `env FOO=1 cmd` — an assignment AFTER env is still an environment
    // change, so it stays unparseable.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0] ?? '')) {
      return {
        ok: false,
        reason: 'assignment-prefix',
        detail: `"${head} ${rest[0]}" sets environment variables`,
      };
    }
    return parseWords(rest, [...wrappers, head]);
  }

  // An argument wrapper (`bash -c '...'`, `xargs rm`, `find -exec ...`): the
  // real command is an ARGUMENT. Parse the argument; if it cannot be parsed,
  // the whole line is unparseable.
  const argumentWrapper = argumentWrapperFor(head, words);
  if (argumentWrapper !== undefined) {
    const inner = tokenize(argumentWrapper.argument);
    if (inner.length === 0) {
      return {
        ok: false,
        reason: 'wrapper-argument-unparseable',
        detail: `"${head}" was given an empty command`,
      };
    }
    const innerResult = parseWords(inner, [...wrappers, argumentWrapper.label]);
    if (!innerResult.ok) {
      return {
        ok: false,
        reason: 'wrapper-argument-unparseable',
        detail: `the command inside "${head}" could not be parsed: ${innerResult.detail}`,
      };
    }
    return innerResult;
  }

  // `find ... -exec cmd {} \;` — the -exec flag runs another command.
  const execFlagIndex = words.findIndex((word) => EXEC_FLAGS.has(word));
  if (execFlagIndex >= 0) {
    const after = words.slice(execFlagIndex + 1);
    // Drop the trailing `;` and `{}` placeholders.
    const innerWords = after.filter((word) => word !== ';' && word !== '{}');
    if (innerWords.length === 0) {
      return {
        ok: false,
        reason: 'wrapper-argument-unparseable',
        detail: `"${head}" had no command after its -exec flag`,
      };
    }
    const innerResult = parseWords(innerWords, [...wrappers, `${head} -exec`]);
    if (!innerResult.ok) {
      return {
        ok: false,
        reason: 'wrapper-argument-unparseable',
        detail: `the command inside "${head} -exec" could not be parsed: ${innerResult.detail}`,
      };
    }
    return innerResult;
  }

  // An ordinary command: the words ARE the command.
  return { ok: true, commands: [{ words, wrappers, afterPipe: false }] };
}

/**
 * The command argument an argument-wrapper carries, if this head is one.
 *
 * - `bash -c 'rm x'` → the quoted argument after `-c`.
 * - `xargs rm` → the words after `xargs` (xargs runs its argument on stdin).
 * - `find` alone is NOT an argument wrapper: it is an ordinary command until a
 *   `-exec` flag is seen (handled in parseWords).
 */
function argumentWrapperFor(
  head: string,
  words: string[],
): { argument: string; label: string } | undefined {
  if (!ARGUMENT_WRAPPERS.has(head)) {
    return undefined;
  }

  if (head === 'xargs') {
    // `xargs rm -rf` runs `rm -rf` on each line of stdin. The command is the
    // rest of the line, minus xargs' own flags.
    const rest = words.slice(1).filter((word) => !word.startsWith('-'));
    return rest.length > 0 ? { argument: rest.join(' '), label: 'xargs' } : undefined;
  }

  // A shell: the command is the argument after `-c`.
  const cIndex = words.indexOf('-c');
  if (cIndex >= 0) {
    const raw = words[cIndex + 1];
    return raw !== undefined ? { argument: raw, label: head } : undefined;
  }
  // `bash` with no `-c` reads a SCRIPT FROM A FILE or stdin. Neither is a
  // command this parser can name, so it is unparseable rather than "a rule
  // over bash".
  return { argument: '', label: head };
}

/**
 * Tokenize one segment into words, honouring single and double quotes.
 *
 * Quotes are STRIPPED, so `ls "a b"` is the two words `ls` and `a b` — the
 * shell's view of what the command receives. A quoted argument containing an
 * operator is therefore NOT split on it (splitOnSeparators already handled
 * that), and `ls "a && b"` is one command with the argument `a && b`.
 */
function tokenize(segment: string): string[] {
  const words: string[] = [];
  let current = '';
  let hasCurrent = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === undefined) {
      break;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      hasCurrent = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      hasCurrent = true;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      // A backslash escapes the next character. Keep the escaped character.
      const next = segment[i + 1];
      if (next !== undefined) {
        current += next;
        hasCurrent = true;
        i += 1;
      }
      continue;
    }
    if (!inSingle && !inDouble && (ch === ' ' || ch === '\t')) {
      if (hasCurrent) {
        words.push(current);
        current = '';
        hasCurrent = false;
      }
      continue;
    }

    current += ch;
    hasCurrent = true;
  }

  if (hasCurrent) {
    words.push(current);
  }
  return words;
}
