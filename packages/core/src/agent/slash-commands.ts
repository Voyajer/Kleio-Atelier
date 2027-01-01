/**
 * Stage 3b item 9: Slash commands framework.
 *
 * Per DESIGN.md section 3 and STAGE-3.md part 3b:
 * - Slash commands handled by core, not sent to the model
 * - Framework (typed `/` shows matching commands) plus:
 *   - `/help` - show available commands
 *   - `/title <text>` - sets a typed title
 *   - `/model` - show or switch the chat's model
 *   - `/context` - usage from the server's last report and the context size
 * - Other planned commands (`/recap`, `/compact`, `/agents`, `/add`, `/remove`,
 *   `/tasks`, `/timers`) answer "not available yet" with the stage they arrive in
 * - Anything starting with `/` that is not a known command is sent as normal text
 *   only after a one-line confirmation
 */

/**
 * The result of handling a slash command. A command either replies with text
 * (shown as an assistant message, never sent to the model), performs an action
 * the agent-service carries out (set a title, switch the model, show context),
 * or is "not available yet". This replaces the earlier magic-string markers
 * (`__SET_TITLE__:` etc.), which were fragile and untyped.
 */
export type SlashCommandResult =
  | { kind: 'reply'; text: string }
  | { kind: 'set-title'; title: string }
  | { kind: 'set-model'; model: string }
  | { kind: 'show-context' }
  /**
   * Fix pass item 8: `/model` with NO name shows the CURRENT model. The
   * agent-service resolves the live config (provider name + model) and stores
   * the report as the reply; the handler cannot see the config, so it only
   * signals the request.
   */
  | { kind: 'show-model' }
  /**
   * Stage 3e item 2: `/away [duration]` toggles the chat's attendance. The
   * handler cannot see the stored state, so it only signals the request: the
   * agent-service flips `attendance` between `present` and `away` (an
   * optional `30m` / `2h` duration expires on its own) and reports the new
   * state back as the reply.
   */
  | { kind: 'toggle-away'; durationMs: number | undefined }
  /**
   * Stage 3e item 2: `/readonly` and `/careful` each toggle their own
   * setting. Same seam as `toggle-away`: the handler signals, the
   * agent-service flips the stored boolean and reports the new state.
   */
  | { kind: 'toggle-read-only' }
  | { kind: 'toggle-careful' }
  /**
   * Stage 4a item 4: `/nomemory` toggles the chat's memory-off state. Same
   * seam as the other toggles: the handler signals, the agent-service flips
   * the stored boolean and reports the new state.
   */
  | { kind: 'toggle-memory-off' }
  /**
   * Stage 4b item 4: `/compact` summarises the conversation NOW, regardless
   * of the context budget. Same seam as the toggles: the handler signals,
   * the agent-service runs the compaction (store the summary beside the
   * history, leave the short note) and reports what happened.
   */
  | { kind: 'compact' }
  | { kind: 'not-available'; name: string; stage: string };

export interface SlashCommand {
  /** The command name (without the leading slash). */
  name: string;
  /** Short description shown in the autocomplete. */
  description: string;
  /** The stage this command will be implemented in (for "not available yet" messages). */
  stage: string;
  /** Whether this command is implemented. */
  implemented: boolean;
  /** Handler for implemented commands. Returns the structured result. */
  handler?: (args: string) => SlashCommandResult;
}

/**
 * The registry of slash commands.
 * Implemented commands have handlers; unimplemented ones return "not available yet".
 */
export const slashCommands: SlashCommand[] = [
  {
    name: 'help',
    description: 'Show available commands',
    stage: '3b',
    implemented: true,
    handler: () => {
      const implemented = slashCommands.filter((c) => c.implemented);
      const unimplemented = slashCommands.filter((c) => !c.implemented);

      let response = 'Available commands:\n\n';
      response += 'Implemented:\n';
      for (const cmd of implemented) {
        response += `  /${cmd.name} - ${cmd.description}\n`;
      }

      if (unimplemented.length > 0) {
        response += '\nNot available yet:\n';
        for (const cmd of unimplemented) {
          response += `  /${cmd.name} - ${cmd.description} (coming in stage ${cmd.stage})\n`;
        }
      }

      return { kind: 'reply', text: response };
    },
  },
  {
    name: 'title',
    description: 'Set a typed title for the chat',
    stage: '3b',
    implemented: true,
    handler: (args: string) => {
      const title = args.trim();
      if (title.length === 0) {
        return { kind: 'reply', text: 'Usage: /title <text>' };
      }
      return { kind: 'set-title', title };
    },
  },
  {
    name: 'model',
    description: 'Show or switch the chat model',
    stage: '3b',
    implemented: true,
    handler: (args: string) => {
      const modelName = args.trim();
      if (modelName.length === 0) {
        // Fix pass item 8: `/model` with no name SHOWS the current model
        // (provider + model), not a usage hint. The agent-service resolves the
        // current config and fills in the text; the handler only signals that
        // the reply is the current-model report.
        return { kind: 'show-model' };
      }
      return { kind: 'set-model', model: modelName };
    },
  },
  {
    name: 'context',
    description: 'Show context usage and size',
    stage: '3b',
    implemented: true,
    handler: () => {
      // The agent-service fills in the actual usage from the last report.
      return { kind: 'show-context' };
    },
  },
  {
    name: 'away',
    description: 'Toggle away (optional 30m / 2h duration)',
    stage: '3e',
    implemented: true,
    handler: (args: string) => {
      // An optional duration (`30m` / `2h`) expires on its own. The parse is
      // strict: anything else is a usage hint, never a guessed duration.
      const trimmed = args.trim();
      if (trimmed.length === 0) {
        return { kind: 'toggle-away', durationMs: undefined };
      }
      const match = /^(\d+)\s*(m|h)$/.exec(trimmed);
      if (match === null) {
        return {
          kind: 'reply',
          text: 'Usage: /away [30m|2h] — a duration the away state expires after.',
        };
      }
      const value = Number(match[1]);
      const unit = match[2] === 'h' ? 3_600_000 : 60_000;
      return { kind: 'toggle-away', durationMs: value * unit };
    },
  },
  {
    name: 'readonly',
    description: 'Toggle read-only for this chat',
    stage: '3e',
    implemented: true,
    handler: () => ({ kind: 'toggle-read-only' }),
  },
  {
    name: 'careful',
    description: 'Toggle careful mode for this chat',
    stage: '3e',
    implemented: true,
    handler: () => ({ kind: 'toggle-careful' }),
  },
  {
    name: 'nomemory',
    description: 'Toggle memory-off for this chat',
    stage: '4a',
    implemented: true,
    handler: () => ({ kind: 'toggle-memory-off' }),
  },
  {
    name: 'recap',
    description: 'Summarize the conversation so far',
    stage: '4',
    implemented: false,
  },
  {
    name: 'compact',
    description: 'Compact the conversation context',
    stage: '4',
    implemented: true,
    handler: () => ({ kind: 'compact' }),
  },
  {
    name: 'agents',
    description: 'List or manage agents',
    stage: '5',
    implemented: false,
  },
  {
    name: 'add',
    description: 'Add an agent to the chat',
    stage: '5',
    implemented: false,
  },
  {
    name: 'remove',
    description: 'Remove an agent from the chat',
    stage: '5',
    implemented: false,
  },
  {
    name: 'tasks',
    description: 'Show or manage tasks',
    // Fix pass item 8: tasks is a stage 4 feature (DESIGN.md addendum "Tasks"
    // is its own section; PROGRESS.md places it in stage 4), not 3e.
    stage: '4',
    implemented: false,
  },
  {
    name: 'timers',
    description: 'Show or manage timers',
    // Fix pass item 8: timers is a stage 4 feature (DESIGN.md addendum
    // "Timers" is its own section), not 3e.
    stage: '4',
    implemented: false,
  },
];

/**
 * Parse a slash command from text.
 * Returns the command name and arguments, or null if not a slash command.
 */
export function parseSlashCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }

  const spaceIndex = trimmed.indexOf(' ');
  if (spaceIndex === -1) {
    return { name: trimmed.slice(1), args: '' };
  }

  return {
    name: trimmed.slice(1, spaceIndex),
    args: trimmed.slice(spaceIndex + 1),
  };
}

/**
 * Find a slash command by name.
 */
export function findSlashCommand(name: string): SlashCommand | undefined {
  return slashCommands.find((c) => c.name === name);
}

/**
 * Get matching commands for autocomplete (typed `/` shows matching commands).
 */
export function getMatchingCommands(prefix: string): SlashCommand[] {
  const lower = prefix.toLowerCase();
  return slashCommands.filter((c) => c.name.toLowerCase().startsWith(lower));
}

/**
 * Check if text is a slash command that needs confirmation.
 * Returns true if the text starts with `/` but is not a known command.
 */
export function needsConfirmation(text: string): boolean {
  const parsed = parseSlashCommand(text);
  if (parsed === null) {
    return false;
  }
  return findSlashCommand(parsed.name) === undefined;
}

/**
 * The outcome of resolving a slash command, for the agent-service to act on.
 * `unknown` means the text starts with `/` but is not a known command — the
 * UI must confirm before it is sent as normal text (the spec's one-line
 * confirmation), so the core does NOT run it.
 */
export type SlashCommandDispatch =
  { kind: 'unknown' } | { kind: 'not-a-command' } | { kind: 'handled'; result: SlashCommandResult };

/**
 * Resolve the text of a `send-message` against the slash-command registry.
 * The agent-service calls this BEFORE the model sees the text: a known command
 * is handled by the core and never sent to the model; an unknown `/…` is
 * reported as `unknown` so the UI can confirm; anything else is normal text.
 */
export function dispatchSlashCommand(text: string): SlashCommandDispatch {
  const parsed = parseSlashCommand(text);
  if (parsed === null) {
    return { kind: 'not-a-command' };
  }
  const command = findSlashCommand(parsed.name);
  if (command === undefined) {
    return { kind: 'unknown' };
  }
  if (!command.implemented || command.handler === undefined) {
    return {
      kind: 'handled',
      result: { kind: 'not-available', name: command.name, stage: command.stage },
    };
  }
  return { kind: 'handled', result: command.handler(parsed.args) };
}
