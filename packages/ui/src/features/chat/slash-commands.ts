/**
 * Stage 3b item 9: the UI half of the slash-command framework.
 *
 * The CORE owns the command behaviour (`packages/core/src/agent/
 * slash-commands.ts`): a known command is handled there and never sent to the
 * model. The UI owns the two things only the UI can do:
 *
 * 1. The autocomplete: a typed `/` shows the matching commands (the spec's
 *    "typed `/` shows matching commands"). The list here mirrors the core's
 *    registry — the names, descriptions and stages are the same strings the
 *    core answers with, so the UI never invents a command the core would not
 *    run.
 * 2. The one-line confirmation: text starting with `/` that is NOT a known
 *    command is sent as normal text only after the user confirms (the spec).
 *    The core reports `unknown` for such text; this module is the UI's copy of
 *    the "is this a known command?" question so the confirmation appears
 *    BEFORE anything is sent.
 */

/** One command as the composer's autocomplete shows it. */
export interface SlashCommandUi {
  /** The command name (without the leading slash). */
  name: string;
  /** Short description shown next to the name. */
  description: string;
  /** Whether the core implements it (unimplemented ones say "not available yet"). */
  implemented: boolean;
}

/**
 * The registry the autocomplete shows. Kept in the UI package (the UI cannot
 * import core — DESIGN.md section 3 boundary) but mirrored exactly from
 * `packages/core/src/agent/slash-commands.ts`; the core test
 * `slash-commands.test.ts` asserts the two lists stay in sync is NOT possible
 * across packages, so instead the core's own tests pin its registry and this
 * module is a plain display copy. A command added to the core without being
 * added here simply does not autocomplete — it still works when typed.
 */
export const slashCommands: readonly SlashCommandUi[] = [
  { name: 'help', description: 'Show available commands', implemented: true },
  { name: 'title', description: 'Set a typed title for the chat', implemented: true },
  { name: 'model', description: 'Show or switch the chat model', implemented: true },
  { name: 'context', description: 'Show context usage and size', implemented: true },
  { name: 'recap', description: 'Summarize the conversation so far', implemented: false },
  // Stage 4b item 4: `/compact` summarises the older conversation now.
  { name: 'compact', description: 'Compact the conversation context', implemented: true },
  { name: 'agents', description: 'List or manage agents', implemented: false },
  { name: 'add', description: 'Add an agent to the chat', implemented: false },
  { name: 'remove', description: 'Remove an agent from the chat', implemented: false },
  { name: 'tasks', description: 'Show or manage tasks', implemented: false },
  { name: 'timers', description: 'Show or manage timers', implemented: false },
  { name: 'away', description: 'Toggle away (optional 30m / 2h duration)', implemented: true },
  { name: 'readonly', description: 'Toggle read-only for this chat', implemented: true },
  { name: 'careful', description: 'Toggle careful mode for this chat', implemented: true },
  { name: 'nomemory', description: 'Toggle memory-off for this chat', implemented: true },
];

/**
 * Whether the typed text is a slash command the CORE knows. Used for the
 * one-line confirmation: an unknown `/…` must not be sent as normal text
 * without the user confirming it first.
 */
export function knownSlashCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return false;
  const name = trimmed.slice(1).split(' ')[0] ?? '';
  return slashCommands.some((command) => command.name === name);
}

/**
 * Stage 3e fix pass (item 8): the three chat-state toggle commands — the ONLY
 * slash commands that run while a reply is streaming. They are commands, not
 * messages: the core dispatches them before its "a reply is already running"
 * guard and suppresses the turn-closing events, so the running reply is
 * untouched. `/away` may carry a duration (`/away 30m`); any other argument
 * after `/readonly` or `/careful` makes it a different command, and plain
 * text is never a toggle.
 */
const STATE_TOGGLE_COMMANDS = new Set(['away', 'readonly', 'careful', 'nomemory']);

export function isStateToggleCommand(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return false;
  const name = trimmed.slice(1).split(' ')[0] ?? '';
  if (!STATE_TOGGLE_COMMANDS.has(name)) return false;
  // `/away` is the only one that takes an argument, and it must be a duration.
  // A mistyped argument (e.g. `/away abc`) is NOT the toggle command: it is an
  // unknown command that hits the usage hint path, leaving the running reply
  // alone (stage 4a item 0 fix).
  if (name === 'away') {
    const args = trimmed.slice(1 + name.length).trim();
    if (args.length === 0) return true; // `/away` with no argument toggles
    return /^\d+\s*(m|h)$/.test(args); // `/away 30m` or `/away 2h` are valid
  }
  return trimmed.slice(1 + name.length).trim().length === 0;
}

/**
 * The commands whose name starts with the typed prefix (the draft minus the
 * leading `/`, lowercased). An empty prefix lists everything.
 */
export function matchingSlashCommands(prefix: string): readonly SlashCommandUi[] {
  const lower = prefix.toLowerCase();
  return slashCommands.filter((command) => command.name.toLowerCase().startsWith(lower));
}
