import { describe, expect, it } from 'vitest';

import { createRuleStore, ruleSuggestionFor, type Rule } from './rules.js';

/**
 * Stage 2d item 2: the rule store behind the "Always" button.
 *
 * The properties that matter, all asserted here:
 * - Never beats Always (DESIGN.md §7).
 * - Every command in a compound line must match (the `ls && rm x` case).
 * - Rules are per tool.
 * - An unparseable command never matches.
 * - The agent has no path to create a rule: `create` is the only entry point
 *   and the host calls it from a UI command handler (asserted by the absence
 *   of any tool-call path in this module — there is none to call).
 */

/** A rule factory for the tests. */
function rule(overrides: Partial<Rule> & { words: string[] }): Rule {
  return {
    id: overrides.id ?? `rule-${Math.random().toString(36).slice(2)}`,
    words: overrides.words,
    decision: overrides.decision ?? 'always',
    tool: overrides.tool ?? 'terminal',
    createdAt: overrides.createdAt ?? Date.now(),
  };
}

describe('the store basics', () => {
  it('starts empty and lists nothing', () => {
    const store = createRuleStore();
    expect(store.list()).toEqual([]);
  });

  it('creates a rule and lists it', () => {
    const store = createRuleStore();
    const created = store.create({
      words: ['pacman', '-Syu'],
      decision: 'always',
      tool: 'terminal',
    });
    expect(created).toBeDefined();
    expect(created?.words).toEqual(['pacman', '-Syu']);
    expect(store.list()).toHaveLength(1);
  });

  it('refuses an empty word list (it would match everything)', () => {
    const store = createRuleStore();
    expect(store.create({ words: [], decision: 'always', tool: 'terminal' })).toBeUndefined();
    expect(store.list()).toHaveLength(0);
  });

  it('refuses a duplicate rule for the same tool', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const duplicate = store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    expect(duplicate).toBeUndefined();
    expect(store.list()).toHaveLength(1);
  });

  it('allows the same words for a DIFFERENT tool (rules are per tool)', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const other = store.create({ words: ['ls'], decision: 'always', tool: 'file_read' });
    expect(other).toBeDefined();
    expect(store.list()).toHaveLength(2);
  });

  it('edits a rule words and decision', () => {
    const store = createRuleStore();
    const created = store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const edited = store.edit(created?.id ?? '', { words: ['ls', '-la'], decision: 'never' });
    expect(edited?.words).toEqual(['ls', '-la']);
    expect(edited?.decision).toBe('never');
  });

  it('removes a rule and reports whether it existed', () => {
    const store = createRuleStore();
    const created = store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    expect(store.remove(created?.id ?? '')).toBe(true);
    expect(store.remove('nope')).toBe(false);
    expect(store.list()).toHaveLength(0);
  });

  it('replaces the whole set on load and keeps ids stable', () => {
    const store = createRuleStore();
    store.replace([rule({ id: 'rule-1', words: ['ls'] })]);
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]?.id).toBe('rule-1');
    // A new rule after a load never collides with a loaded id.
    const created = store.create({ words: ['pwd'], decision: 'always', tool: 'terminal' });
    expect(created?.id).not.toBe('rule-1');
  });

  it('snapshots as plain data', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const snapshot = store.snapshot();
    expect(snapshot).toHaveLength(1);
    // A snapshot is a copy: mutating it does not change the store.
    snapshot[0]?.words.push('mutated');
    expect(store.list()[0]?.words).toEqual(['ls']);
  });

  it('notifies onChange after every mutation', () => {
    let changes = 0;
    const store = createRuleStore({
      onChange: () => {
        changes += 1;
      },
    });
    const created = store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    expect(changes).toBe(1);
    store.edit(created?.id ?? '', { decision: 'never' });
    expect(changes).toBe(2);
    store.remove(created?.id ?? '');
    expect(changes).toBe(3);
  });
});

describe('the whole-word rule, applied through the store', () => {
  it('pacman -Syu covers pacman -Syu krita', () => {
    const store = createRuleStore();
    store.create({ words: ['pacman', '-Syu'], decision: 'always', tool: 'terminal' });
    const check = store.check('pacman -Syu krita', 'terminal');
    expect(check.outcome.kind).toBe('always');
  });

  it('rm -r does NOT cover rm -rf', () => {
    const store = createRuleStore();
    store.create({ words: ['rm', '-r'], decision: 'always', tool: 'terminal' });
    const check = store.check('rm -rf', 'terminal');
    expect(check.outcome.kind).toBe('ask');
  });

  it('rm -r does NOT cover rm -d', () => {
    const store = createRuleStore();
    store.create({ words: ['rm', '-r'], decision: 'always', tool: 'terminal' });
    expect(store.check('rm -d', 'terminal').outcome.kind).toBe('ask');
  });

  it('git does NOT cover gitk', () => {
    const store = createRuleStore();
    store.create({ words: ['git'], decision: 'always', tool: 'terminal' });
    expect(store.check('gitk', 'terminal').outcome.kind).toBe('ask');
  });

  it('git DOES cover git status', () => {
    const store = createRuleStore();
    store.create({ words: ['git'], decision: 'always', tool: 'terminal' });
    expect(store.check('git status', 'terminal').outcome.kind).toBe('always');
  });
});

describe('compound lines: every command must match', () => {
  it('a rule for `ls` does NOT cover `ls && rm x`', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const check = store.check('ls && rm x', 'terminal');
    expect(check.outcome.kind).toBe('ask');
  });

  it('rules for BOTH commands cover `ls && rm x`', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    store.create({ words: ['rm', 'x'], decision: 'always', tool: 'terminal' });
    expect(store.check('ls && rm x', 'terminal').outcome.kind).toBe('always');
  });

  it('a rule for one side does NOT cover `ls; rm x`', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    expect(store.check('ls; rm x', 'terminal').outcome.kind).toBe('ask');
  });

  it('newline-separated commands both need rules', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    expect(store.check('ls\npwd', 'terminal').outcome.kind).toBe('ask');
    store.create({ words: ['pwd'], decision: 'always', tool: 'terminal' });
    expect(store.check('ls\npwd', 'terminal').outcome.kind).toBe('always');
  });
});

describe('Never rules beat Always (DESIGN.md §7)', () => {
  it('a Never rule blocks a command an Always rule would cover', () => {
    const store = createRuleStore();
    store.create({ words: ['rm'], decision: 'always', tool: 'terminal' });
    store.create({ words: ['rm', '-rf'], decision: 'never', tool: 'terminal' });
    const check = store.check('rm -rf /', 'terminal');
    expect(check.outcome.kind).toBe('never-blocked');
  });

  it('the blocking rule is named in the outcome', () => {
    const store = createRuleStore();
    const never = store.create({ words: ['rm', '-rf'], decision: 'never', tool: 'terminal' });
    store.create({ words: ['rm'], decision: 'always', tool: 'terminal' });
    const check = store.check('rm -rf /', 'terminal');
    expect(check.outcome.kind === 'never-blocked' ? check.outcome.rule.id : '').toBe(never?.id);
  });

  it('a Never rule on one side of a compound line blocks the whole line', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    store.create({ words: ['rm'], decision: 'never', tool: 'terminal' });
    const check = store.check('ls && rm x', 'terminal');
    expect(check.outcome.kind).toBe('never-blocked');
  });

  it('a compound line is blocked when ANY command matches a Never rule, whichever position', () => {
    // Never on the LEFT side: the line is still blocked (fix item 1: the
    // store blocks the whole line when ANY command matches).
    const storeLeft = createRuleStore();
    storeLeft.create({ words: ['rm'], decision: 'never', tool: 'terminal' });
    storeLeft.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    expect(storeLeft.check('rm x && ls', 'terminal').outcome.kind).toBe('never-blocked');

    // Never on the RIGHT side of a `;` separator: same rule (fix item 1).
    const storeRight = createRuleStore();
    storeRight.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    storeRight.create({ words: ['rm'], decision: 'never', tool: 'terminal' });
    expect(storeRight.check('ls; rm x', 'terminal').outcome.kind).toBe('never-blocked');

    // Never on a newline-separated line: same rule (fix item 1).
    const storeNewline = createRuleStore();
    storeNewline.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    storeNewline.create({ words: ['rm'], decision: 'never', tool: 'terminal' });
    expect(storeNewline.check('ls\nrm x', 'terminal').outcome.kind).toBe('never-blocked');
  });

  it('the blocked outcome carries the rule whose words the registry reports', () => {
    // Fix item 1's blocked text quotes the rule's words space-joined, so the
    // store must hand the rule through the outcome for the tool to name it.
    const store = createRuleStore();
    const never = store.create({ words: ['rm', '-rf'], decision: 'never', tool: 'terminal' });
    const check = store.check('rm -rf /', 'terminal');
    if (check.outcome.kind !== 'never-blocked') throw new Error('expected never-blocked');
    expect(check.outcome.rule.words).toEqual(never?.words);
    expect(check.matched.map((rule) => rule.id)).toEqual([never?.id]);
  });
});

describe('unparseable commands never match', () => {
  it('$(rm x) asks even with a rule for echo', () => {
    const store = createRuleStore();
    store.create({ words: ['echo'], decision: 'always', tool: 'terminal' });
    const check = store.check('echo $(rm x)', 'terminal');
    expect(check.outcome.kind).toBe('unparseable');
  });

  it('a writing redirect asks even with a rule for cat', () => {
    const store = createRuleStore();
    store.create({ words: ['cat'], decision: 'always', tool: 'terminal' });
    expect(store.check('cat a > b', 'terminal').outcome.kind).toBe('unparseable');
  });

  it('an assignment prefix asks', () => {
    const store = createRuleStore();
    store.create({ words: ['rm'], decision: 'always', tool: 'terminal' });
    expect(store.check('FOO=1 rm x', 'terminal').outcome.kind).toBe('unparseable');
  });
});

describe('rules are per tool', () => {
  it('a terminal rule does not cover a file_read', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    // The same command text checked against a DIFFERENT tool does not match.
    expect(store.check('ls', 'file_read').outcome.kind).toBe('ask');
  });

  it('listFor returns only that tool rules', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    store.create({ words: ['pwd'], decision: 'always', tool: 'file_read' });
    expect(store.listFor('terminal')).toHaveLength(1);
    expect(store.listFor('file_read')).toHaveLength(1);
    expect(store.listFor('nope')).toHaveLength(0);
  });
});

describe('the "ran under rule X" line', () => {
  it('names the matching rule when a command runs under one', () => {
    const store = createRuleStore();
    const created = store.create({
      words: ['pacman', '-Syu'],
      decision: 'always',
      tool: 'terminal',
    });
    const check = store.check('pacman -Syu krita', 'terminal');
    expect(check.outcome.kind).toBe('always');
    if (check.outcome.kind === 'always') {
      expect(check.outcome.rule.id).toBe(created?.id);
      expect(check.outcome.rule.words).toEqual(['pacman', '-Syu']);
    }
  });

  it('carries the parse so the UI can show what was checked', () => {
    const store = createRuleStore();
    store.create({ words: ['ls'], decision: 'always', tool: 'terminal' });
    const check = store.check('ls', 'terminal');
    expect(check.parse.ok).toBe(true);
  });
});

describe('the rule suggestion the UI offers', () => {
  it('is the first command words for a parseable line', () => {
    expect(ruleSuggestionFor('pacman -Syu krita')).toEqual(['pacman', '-Syu', 'krita']);
  });

  it('is undefined for an unparseable line (no rule offered)', () => {
    expect(ruleSuggestionFor('echo $(rm x)')).toBeUndefined();
    expect(ruleSuggestionFor('cat a > b')).toBeUndefined();
  });
});
