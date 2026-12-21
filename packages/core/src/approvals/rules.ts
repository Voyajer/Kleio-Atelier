/**
 * Always/Never prefix rules (stage 2d item 2, DESIGN.md §7).
 *
 * A rule is a word list plus a decision. When a terminal command's EVERY
 * sub-command matches an Always rule, the command runs WITHOUT a banner — but
 * the chat still shows a visible "ran under rule X" line, so the user can see
 * what happened and why.
 *
 * THE PRECEDENCE RULE (DESIGN.md §7: "Never rules beat everything"):
 * a Never rule always wins. A command covered by both an Always and a Never
 * rule is REFUSED with `never-blocked` — the tool registry turns that into a
 * refusal without an approval banner (stage 2d fix item 1: Never means
 * blocked, never asked), because the Never rule said no.
 *
 * THE AGENT CAN NEVER CREATE, EDIT OR APPROVE A RULE (stage 2d item 2). That
 * is enforced structurally, not by convention: this module has no "create from
 * a tool call" path. Rules are created ONLY by `createRule`, which the host
 * calls from a UI command handler — never from `tools.run`, never from a
 * model-emitted event. The protocol carries rule commands on the same channel
 * as every other UI command, and the core's handler for them is the only
 * caller of `createRule`.
 *
 * Storage is the host's job (the core has no `fs`, decision 008/011): this
 * module holds the rules in memory and exposes `snapshot()` / `replace()` so
 * the host can load at startup and persist after every change. The host writes
 * atomically at mode 0600 under the config folder (stage 2d item 2).
 */

import {
  type ParseResult,
  parseCommandLine,
  ruleMatches,
  suggestedRuleWords,
} from './command-parser.js';

/** What a rule decides. */
export type RuleDecision = 'always' | 'never';

/** A stored rule: a word list and the decision it carries. */
export interface Rule {
  /** Stable id, assigned by the store. The UI refers to rules by this. */
  id: string;
  /** The command words the rule covers, compared word-wise (never a string prefix). */
  words: string[];
  /** What happens when a command matches. */
  decision: RuleDecision;
  /**
   * The tool this rule applies to. Rules are per tool (stage 2d item 2:
   * "rules apply per tool"), so a terminal rule never covers a file edit.
   */
  tool: string;
  /** When the rule was created, for the UI's "created" column. */
  createdAt: number;
}

/** Why a command was not run under a rule, when it was not. */
export type RuleCheckOutcome =
  /** Every sub-command matched an Always rule: run without a banner. */
  | { kind: 'always'; rule: Rule }
  /**
   * A Never rule matched: the call is refused (stage 2d fix item 1), and the
   * outcome names the rule that blocked it.
   */
  | { kind: 'never-blocked'; rule: Rule }
  /** Nothing matched: ask as usual. */
  | { kind: 'ask' }
  /** The command could not be parsed: ask, and say why. */
  | { kind: 'unparseable'; detail: string };

/** The result of checking a command against the store. */
export interface RuleCheck {
  outcome: RuleCheckOutcome;
  /**
   * The rules that matched, for the UI's "ran under rule X" line and for the
   * approval box's "blocked by rule X" note. Empty when nothing matched.
   */
  matched: Rule[];
  /** The parse result, when the caller wants to offer a rule to the user. */
  parse: ParseResult;
}

/** Options for the rule store. */
export interface RuleStoreOptions {
  /** Called after every mutation so the host can persist. */
  onChange?: () => void;
  /** Initial rules (loaded from the file at startup). */
  initial?: Rule[];
}

/** The rule store. */
export interface RuleStore {
  /** Every rule, in creation order. */
  list(): Rule[];
  /** The rules for one tool. */
  listFor(tool: string): Rule[];
  /** Create a rule. Returns the stored rule, or undefined if refused. */
  create(input: { words: string[]; decision: RuleDecision; tool: string }): Rule | undefined;
  /** Edit a rule's words and/or decision. Returns the new rule or undefined. */
  edit(id: string, input: { words?: string[]; decision?: RuleDecision }): Rule | undefined;
  /** Delete a rule. Returns whether it existed. */
  remove(id: string): boolean;
  /** Check a command line against the store. */
  check(command: string, tool: string): RuleCheck;
  /** Replace the whole set (the host's load path). */
  replace(rules: Rule[]): void;
  /** A plain-data snapshot for persistence. */
  snapshot(): Rule[];
}

/** Create a rule store. */
export function createRuleStore(options: RuleStoreOptions = {}): RuleStore {
  const rules = new Map<string, Rule>(
    (options.initial ?? []).map((rule) => [rule.id, { ...rule }]),
  );
  let nextId = 0;
  const notify = options.onChange ?? (() => undefined);

  const allocId = (): string => {
    // Ids are monotonic per store. The host persists them, so a reload keeps
    // the same ids and the UI's references stay valid.
    nextId += 1;
    return `rule-${nextId}`;
  };

  const store: RuleStore = {
    list() {
      return [...rules.values()];
    },

    listFor(tool) {
      return [...rules.values()].filter((rule) => rule.tool === tool);
    },

    create(input) {
      // REFUSE an empty word list: it would match everything.
      if (input.words.length === 0) {
        return undefined;
      }
      // REFUSE a rule that duplicates an existing one for the same tool: two
      // rules for the same words would make the precedence unclear.
      const duplicate = [...rules.values()].some(
        (rule) =>
          rule.tool === input.tool &&
          rule.decision === input.decision &&
          rule.words.length === input.words.length &&
          rule.words.every((word, i) => word === input.words[i]),
      );
      if (duplicate) {
        return undefined;
      }
      const rule: Rule = {
        id: allocId(),
        words: [...input.words],
        decision: input.decision,
        tool: input.tool,
        createdAt: Date.now(),
      };
      rules.set(rule.id, rule);
      notify();
      return rule;
    },

    edit(id, input) {
      const rule = rules.get(id);
      if (rule === undefined) {
        return undefined;
      }
      if (input.words !== undefined) {
        if (input.words.length === 0) {
          return undefined;
        }
        rule.words = [...input.words];
      }
      if (input.decision !== undefined) {
        rule.decision = input.decision;
      }
      notify();
      return rule;
    },

    remove(id) {
      const existed = rules.delete(id);
      if (existed) {
        notify();
      }
      return existed;
    },

    check(command, tool) {
      const parse = parseCommandLine(command);
      if (!parse.ok) {
        // Unparseable → ask. The caller shows `detail` in the approval box so
        // the user knows WHY a rule could not be offered.
        return { outcome: { kind: 'unparseable', detail: parse.detail }, matched: [], parse };
      }

      const toolRules = [...rules.values()].filter((rule) => rule.tool === tool);
      const neverRules = toolRules.filter((rule) => rule.decision === 'never');
      const alwaysRules = toolRules.filter((rule) => rule.decision === 'always');

      // (1) NEVER rules beat everything (DESIGN.md §7). Check every command in
      // the line against every Never rule FIRST: one match means ask.
      const blocked = findBlockedRule(parse.commands, neverRules);
      if (blocked !== undefined) {
        return { outcome: { kind: 'never-blocked', rule: blocked }, matched: [blocked], parse };
      }

      // (2) EVERY command in the line must match an Always rule. One command
      // with no matching rule means the whole line asks — that is the
      // compound-line safety property (`ls && rm x` is not covered by a rule
      // for `ls`).
      const matchedAlways = findAlwaysMatches(parse.commands, alwaysRules);
      if (matchedAlways === undefined) {
        return { outcome: { kind: 'ask' }, matched: [], parse };
      }
      // The FIRST matching rule is the one the UI names ("ran under rule X").
      const first = matchedAlways[0];
      if (first === undefined) {
        return { outcome: { kind: 'ask' }, matched: [], parse };
      }
      return { outcome: { kind: 'always', rule: first }, matched: matchedAlways, parse };
    },

    replace(next) {
      rules.clear();
      for (const rule of next) {
        rules.set(rule.id, { ...rule });
      }
      // Keep id allocation past every loaded id so a new rule never collides.
      for (const rule of next) {
        const num = Number.parseInt(rule.id.replace('rule-', ''), 10);
        if (Number.isFinite(num) && num > nextId) {
          nextId = num;
        }
      }
    },

    snapshot() {
      // A DEEP copy: the words array is copied too, so a caller that mutates
      // the snapshot cannot reach into the store.
      return store.list().map((rule) => ({ ...rule, words: [...rule.words] }));
    },
  };

  return store;
}

/**
 * The first Never rule that covers any command in the line, or undefined.
 * DESIGN.md §7: "Never rules beat everything."
 */
function findBlockedRule(
  commands: Array<{ words: string[] }>,
  neverRules: Rule[],
): Rule | undefined {
  for (const command of commands) {
    for (const rule of neverRules) {
      if (ruleMatches(rule.words, command as never)) {
        return rule;
      }
    }
  }
  return undefined;
}

/**
 * The Always rules covering EVERY command in the line, or undefined when one
 * command has no matching rule (the compound-line safety property).
 */
function findAlwaysMatches(
  commands: Array<{ words: string[] }>,
  alwaysRules: Rule[],
): Rule[] | undefined {
  const matched: Rule[] = [];
  for (const command of commands) {
    let covered = false;
    for (const rule of alwaysRules) {
      if (ruleMatches(rule.words, command as never)) {
        matched.push(rule);
        covered = true;
        break;
      }
    }
    if (!covered) {
      return undefined;
    }
  }
  return matched.length > 0 ? matched : undefined;
}

/**
 * The rule the UI should offer when the user clicks "Always" on a terminal
 * approval: the first command's words, with benign prefixes dropped. Returns
 * undefined when the line cannot be parsed (the UI must not offer a rule then).
 */
export function ruleSuggestionFor(command: string): string[] | undefined {
  return suggestedRuleWords(parseCommandLine(command));
}
