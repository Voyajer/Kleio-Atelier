import { describe, expect, it } from 'vitest';
import { BROAD_PREFIXES as PROTOCOL_BROAD_PREFIXES } from '@kleio/protocol';

import {
  type ParsedCommand,
  BROAD_PREFIXES,
  isBroadPrefix,
  parseCommandLine,
  ruleMatches,
  splitCommandForApproval,
  suggestedRuleWords,
} from './command-parser.js';

/**
 * Stage 2d item 2: the parser behind terminal "Always" prefix rules.
 *
 * STAGE-2.md names the cases the table must include: `pacman -Syu` vs
 * `pacman -Syu krita`, `rm -r` vs `rm -rf` / `rm -d`, `ls && rm x`,
 * `echo $(rm x)`, `cat a > b`. The task framing adds more: `FOO=1 rm x`,
 * `ls; rm x`, `ls | xargs rm`, newline-separated commands, quoted arguments
 * containing operators, and a rule that must not match a longer word
 * (`git` vs `gitk`).
 *
 * Every row is asserted against BOTH questions the module answers: can this
 * line be parsed at all, and does a given rule cover a given command.
 */

/** Parse and assert the line IS parseable, returning its commands. */
function parseOk(text: string): ParsedCommand[] {
  const result = parseCommandLine(text);
  if (!result.ok) {
    throw new Error(`expected "${text}" to parse, got: ${result.reason} — ${result.detail}`);
  }
  return result.commands;
}

/** Parse and assert the line is NOT parseable, returning the reason. */
function parseFail(text: string): string {
  const result = parseCommandLine(text);
  if (result.ok) {
    throw new Error(
      `expected "${text}" to be unparseable, got commands: ${JSON.stringify(result.commands)}`,
    );
  }
  return result.reason;
}

describe('the whole-word rule (DESIGN.md §7: "compare whole words")', () => {
  it('a rule is a word-wise PREFIX: pacman -Syu covers pacman -Syu krita', () => {
    // The design's own example: always-approving `pacman -Syu krita` offers
    // `pacman -Syu`, and that offered rule then covers the longer command.
    const rule = suggestedRuleWords(parseCommandLine('pacman -Syu krita'));
    expect(rule).toEqual(['pacman', '-Syu', 'krita']);
    // The user TRIMS it to `pacman -Syu` in the edit box; that trimmed rule
    // must cover the command it came from.
    expect(ruleMatches(['pacman', '-Syu'], parseOk('pacman -Syu krita')[0] as ParsedCommand)).toBe(
      true,
    );
  });

  it('rm -r does NOT allow rm -rf: -rf is a different WORD', () => {
    const command = parseOk('rm -rf')[0] as ParsedCommand;
    expect(ruleMatches(['rm', '-r'], command)).toBe(false);
  });

  it('rm -r does NOT allow rm -d: a different flag is a different word', () => {
    const command = parseOk('rm -d')[0] as ParsedCommand;
    expect(ruleMatches(['rm', '-r'], command)).toBe(false);
  });

  it('rm -r DOES allow rm -r (an exact match) and rm -r dir (a prefix)', () => {
    expect(ruleMatches(['rm', '-r'], parseOk('rm -r')[0] as ParsedCommand)).toBe(true);
    expect(ruleMatches(['rm', '-r'], parseOk('rm -r some-dir')[0] as ParsedCommand)).toBe(true);
  });

  it('a rule must NOT match a longer WORD: git does not cover gitk', () => {
    // The classic prefix bug: string prefix would match `gitk`. Word equality
    // does not.
    const command = parseOk('gitk')[0] as ParsedCommand;
    expect(ruleMatches(['git'], command)).toBe(false);
  });

  it('git DOES cover git status (the rule is a prefix of the words)', () => {
    expect(ruleMatches(['git'], parseOk('git status')[0] as ParsedCommand)).toBe(true);
  });

  it('a rule longer than the command never matches', () => {
    const command = parseOk('git')[0] as ParsedCommand;
    expect(ruleMatches(['git', 'status'], command)).toBe(false);
  });

  it('an empty rule never matches (it would match everything)', () => {
    const command = parseOk('ls')[0] as ParsedCommand;
    expect(ruleMatches([], command)).toBe(false);
  });

  it('the rule position matters: -Syu alone does not cover pacman -Syu', () => {
    const command = parseOk('pacman -Syu')[0] as ParsedCommand;
    expect(ruleMatches(['-Syu'], command)).toBe(false);
  });
});

describe('compound lines: every command must be checked (DESIGN.md §7)', () => {
  it('ls && rm x parses into TWO commands', () => {
    const commands = parseOk('ls && rm x');
    expect(commands).toHaveLength(2);
    expect(commands[0]?.words).toEqual(['ls']);
    expect(commands[1]?.words).toEqual(['rm', 'x']);
  });

  it('a rule covering only `ls` does NOT cover the whole `ls && rm x` line', () => {
    const commands = parseOk('ls && rm x');
    // The caller checks EVERY command; a single match is not enough. This is
    // the property that makes the compound case safe.
    const allMatched = commands.every((command) => ruleMatches(['ls'], command));
    expect(allMatched).toBe(false);
  });

  it('`;` separates commands', () => {
    const commands = parseOk('ls; rm x');
    expect(commands).toHaveLength(2);
    expect(commands[1]?.words).toEqual(['rm', 'x']);
  });

  it('`||` separates commands', () => {
    const commands = parseOk('ls || rm x');
    expect(commands).toHaveLength(2);
  });

  it('`&` (background) separates commands', () => {
    const commands = parseOk('sleep 10 & rm x');
    expect(commands).toHaveLength(2);
    expect(commands[0]?.words).toEqual(['sleep', '10']);
  });

  it('a pipe separates commands', () => {
    const commands = parseOk('ls | wc -l');
    expect(commands).toHaveLength(2);
    expect(commands[0]?.words).toEqual(['ls']);
    expect(commands[1]?.words).toEqual(['wc', '-l']);
  });

  it('newline-separated commands are separate commands', () => {
    const commands = parseOk('ls\nrm x\npwd');
    expect(commands).toHaveLength(3);
    expect(commands.map((command) => command.words[0])).toEqual(['ls', 'rm', 'pwd']);
  });

  it('a trailing separator with nothing after it is not an error', () => {
    const commands = parseOk('ls && ');
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['ls']);
  });
});

describe('unparseable input: ask (DESIGN.md §7: "Ask when unparseable")', () => {
  it('echo $(rm x) is unparseable: command substitution', () => {
    expect(parseFail('echo $(rm x)')).toBe('command-substitution');
  });

  it('a backtick is unparseable', () => {
    expect(parseFail('echo `rm x`')).toBe('command-substitution');
  });

  it('process substitution <(...) is unparseable', () => {
    expect(parseFail('cat <(rm x)')).toBe('command-substitution');
  });

  it('a substitution inside DOUBLE QUOTES is still unparseable', () => {
    // The shell expands it; the quotes do not protect anything here.
    expect(parseFail('echo "$(rm x)"')).toBe('command-substitution');
  });

  it('cat a > b is unparseable: a writing redirect', () => {
    expect(parseFail('cat a > b')).toBe('writing-redirect');
  });

  it('append redirect >> is unparseable', () => {
    expect(parseFail('echo x >> log')).toBe('writing-redirect');
  });

  it('>& and 2> are unparseable', () => {
    expect(parseFail('cmd >&2')).toBe('writing-redirect');
    expect(parseFail('cmd 2> err.log')).toBe('writing-redirect');
  });

  it('FOO=1 rm x is unparseable: an assignment prefix hides what runs', () => {
    expect(parseFail('FOO=1 rm x')).toBe('assignment-prefix');
  });

  it('an empty command is unparseable', () => {
    expect(parseFail('')).toBe('empty');
    expect(parseFail('   ')).toBe('empty');
  });

  it('a line that is only separators is unparseable', () => {
    expect(parseFail('&&')).toBe('empty');
    expect(parseFail(';;;')).toBe('empty');
  });
});

describe('quoted arguments containing operators', () => {
  it('a quoted && is ONE argument, not a separator', () => {
    const commands = parseOk('echo "a && b"');
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['echo', 'a && b']);
  });

  it('a quoted > is unparseable (conservative: the scan is strict)', () => {
    // The redirect scan is deliberately strict: it reports a `>` even inside
    // quotes, because modelling quote-aware redirect detection correctly is
    // harder than asking. `echo ">"` writes to stdout, but the parser does not
    // prove that, so it asks. A false "unparseable" only costs an approval.
    expect(parseFail('echo ">"')).toBe('writing-redirect');
  });

  it('a quoted $() is still unparseable (the shell expands it)', () => {
    expect(parseFail('echo "$(whoami)"')).toBe('command-substitution');
  });

  it('single quotes protect separators', () => {
    const commands = parseOk("echo 'a; b'");
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['echo', 'a; b']);
  });

  it('a backslash escape keeps the escaped character in the word', () => {
    const commands = parseOk('echo a\\ b');
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['echo', 'a b']);
  });
});

describe('wrappers: parsed through or asked (DESIGN.md §7)', () => {
  it('sudo is stripped and RECORDED, so the rule covers the inner command', () => {
    const commands = parseOk('sudo rm x');
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['rm', 'x']);
    expect(commands[0]?.wrappers).toEqual(['sudo']);
  });

  it('a rule over the inner command matches a sudo-wrapped command', () => {
    const commands = parseOk('sudo pacman -Syu');
    expect(ruleMatches(['pacman', '-Syu'], commands[0] as ParsedCommand)).toBe(true);
  });

  it('a rule over `sudo` does NOT match (sudo is not the command that runs)', () => {
    const commands = parseOk('sudo rm x');
    expect(ruleMatches(['sudo'], commands[0] as ParsedCommand)).toBe(false);
  });

  it('env is stripped and recorded', () => {
    const commands = parseOk('env ls -la');
    expect(commands[0]?.words).toEqual(['ls', '-la']);
    expect(commands[0]?.wrappers).toEqual(['env']);
  });

  it('env with an assignment is unparseable', () => {
    expect(parseFail('env FOO=1 rm x')).toBe('assignment-prefix');
  });

  it('bash -c parses THROUGH to the inner command', () => {
    const commands = parseOk('bash -c "rm x"');
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['rm', 'x']);
    expect(commands[0]?.wrappers).toEqual(['bash']);
  });

  it('bash -c with a substituted inner command is unparseable', () => {
    // The raw-text substitution scan catches `$(rm x)` before the wrapper is
    // even looked at, so the reason is `command-substitution`, not
    // `wrapper-argument-unparseable`. Either way: ask.
    expect(parseFail('bash -c "$(rm x)"')).toBe('command-substitution');
  });

  it('bash -c with an empty inner command is unparseable', () => {
    expect(parseFail('bash -c ""')).toBe('wrapper-argument-unparseable');
  });

  it('bash with no -c is unparseable (it runs a script, not a command)', () => {
    expect(parseFail('bash script.sh')).toBe('wrapper-argument-unparseable');
  });

  it('xargs parses through to the command it runs', () => {
    const commands = parseOk('ls | xargs rm');
    // Two commands: `ls` and `xargs rm` → the inner `rm`.
    expect(commands).toHaveLength(2);
    expect(commands[1]?.words).toEqual(['rm']);
    expect(commands[1]?.wrappers).toEqual(['xargs']);
  });

  it('find -exec parses through to the command it runs', () => {
    const commands = parseOk('find . -exec rm {} ;');
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['rm']);
    expect(commands[0]?.wrappers).toContain('find -exec');
  });

  it('a bare `find` with no -exec is an ordinary command', () => {
    const commands = parseOk('find . -name "*.txt"');
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['find', '.', '-name', '*.txt']);
    expect(commands[0]?.wrappers).toEqual([]);
  });

  it('`!` and `time` are benign prefixes and are dropped', () => {
    expect(parseOk('! ls')[0]?.words).toEqual(['ls']);
    expect(parseOk('time ls')[0]?.words).toEqual(['ls']);
  });
});

describe('the suggested rule the UI offers to edit', () => {
  it('is the first command of the line, not the raw text', () => {
    expect(suggestedRuleWords(parseCommandLine('pacman -Syu krita'))).toEqual([
      'pacman',
      '-Syu',
      'krita',
    ]);
  });

  it('is undefined for an unparseable line (the UI must not offer a rule)', () => {
    expect(suggestedRuleWords(parseCommandLine('echo $(rm x)'))).toBeUndefined();
  });

  it('drops a benign prefix so the rule is the command, not the modifier', () => {
    expect(suggestedRuleWords(parseCommandLine('time ls'))).toEqual(['ls']);
  });

  it('is undefined when only a modifier was left', () => {
    expect(suggestedRuleWords(parseCommandLine('!'))).toBeUndefined();
  });
});

describe('broad prefixes: warn before saving (DESIGN.md §7)', () => {
  it('sudo, bash, sh, python, env and friends are broad', () => {
    for (const word of ['sudo', 'bash', 'sh', 'python', 'python3', 'env', 'xargs', 'node']) {
      expect(isBroadPrefix([word]), `${word} should be broad`).toBe(true);
    }
  });

  it('an ordinary command is not broad', () => {
    expect(isBroadPrefix(['pacman', '-Syu'])).toBe(false);
    expect(isBroadPrefix(['ls'])).toBe(false);
    expect(isBroadPrefix(['git', 'status'])).toBe(false);
  });

  it('an empty rule is not broad (it is refused elsewhere)', () => {
    expect(isBroadPrefix([])).toBe(false);
  });

  it('the broad list is exported so the UI warns from one source', () => {
    expect(BROAD_PREFIXES.has('sudo')).toBe(true);
    expect(BROAD_PREFIXES.has('ls')).toBe(false);
  });

  it('the parser list equals the protocol list (the sync guarantee)', () => {
    // The UI may import only @kleio/protocol (DESIGN.md §3), so the list lives
    // there and the parser re-exports it as a Set. This test IS the sync
    // guarantee: if either side drifts, this fails.
    expect([...BROAD_PREFIXES]).toEqual([...PROTOCOL_BROAD_PREFIXES]);
  });

  it('a rule covering the command INSIDE a wrapper still warns about the wrapper', () => {
    // `sudo rm x` → the rule is ['rm'] (not broad), but the command needed
    // `sudo`. The UI shows that, so the user knows what they approved.
    const commands = parseOk('sudo rm x');
    expect(commands[0]?.wrappers).toEqual(['sudo']);
    expect(isBroadPrefix(commands[0]?.words ?? [])).toBe(false);
  });
});

describe('realistic commands parse cleanly', () => {
  it.each([
    ['ls'],
    ['ls -la'],
    ['pwd'],
    ['git status'],
    ['git commit -m "a message"'],
    ['pnpm check'],
    ['pnpm install'],
    ['pacman -Syu'],
    ['pacman -Syu krita'],
    ['cat README.md'],
    ['echo hello'],
    ['mkdir -p a/b/c'],
    ['touch file.txt'],
    ['wc -l < file.txt'],
  ])('%s parses as one command', (text) => {
    const commands = parseOk(text);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.wrappers).toEqual([]);
    expect(commands[0]?.afterPipe).toBe(false);
  });

  it('a read redirect `<` is allowed (it feeds a command, it does not write)', () => {
    const commands = parseOk('wc -l < file.txt');
    expect(commands).toHaveLength(1);
    expect(commands[0]?.words).toEqual(['wc', '-l', '<', 'file.txt']);
  });
});

describe('stage 2g item 4: splitCommandForApproval — segment splitting', () => {
  it('splits a simple command into one segment', () => {
    const segments = splitCommandForApproval('ls -la');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.text).toBe('ls -la');
    expect(segments[0]?.words).toEqual(['ls', '-la']);
    expect(segments[0]?.defaultRulePrefixLength).toBe(2);
    expect(segments[0]?.unparseableReason).toBeUndefined();
    expect(segments[0]?.isBroadPrefix).toBe(false);
  });

  it('splits cd X && find ... | head -20 into three segments', () => {
    const segments = splitCommandForApproval('cd X && find . | head -20');
    // The parser splits on | as well, so we get 3 segments: cd X, find ., head -20
    expect(segments).toHaveLength(3);
    expect(segments[0]?.text).toBe('cd X');
    expect(segments[0]?.words).toEqual(['cd', 'X']);
    expect(segments[1]?.text).toBe('find .');
    expect(segments[1]?.words).toEqual(['find', '.']);
    expect(segments[2]?.text).toBe('head -20');
    expect(segments[2]?.words).toEqual(['head', '-20']);
  });

  it('splits ls; ls into two segments', () => {
    const segments = splitCommandForApproval('ls; ls');
    expect(segments).toHaveLength(2);
    expect(segments[0]?.text).toBe('ls');
    expect(segments[1]?.text).toBe('ls');
  });

  it('splits a || b into two segments', () => {
    const segments = splitCommandForApproval('a || b');
    expect(segments).toHaveLength(2);
    expect(segments[0]?.text).toBe('a');
    expect(segments[1]?.text).toBe('b');
  });

  it('splits a & b into two segments', () => {
    const segments = splitCommandForApproval('a & b');
    expect(segments).toHaveLength(2);
    expect(segments[0]?.text).toBe('a');
    expect(segments[1]?.text).toBe('b');
  });

  it('splits newline-separated commands', () => {
    const segments = splitCommandForApproval('ls\nrm x\npwd');
    expect(segments).toHaveLength(3);
    expect(segments.map((s) => s.text)).toEqual(['ls', 'rm x', 'pwd']);
  });

  it('marks a segment unparseable when it contains $()', () => {
    const segments = splitCommandForApproval('echo $(rm x)');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.text).toBe('echo $(rm x)');
    expect(segments[0]?.unparseableReason).toBe('command-substitution');
    expect(segments[0]?.words).toBeUndefined();
    expect(segments[0]?.defaultRulePrefixLength).toBeUndefined();
  });

  it('marks a segment unparseable when it contains backticks', () => {
    const segments = splitCommandForApproval('echo `rm x`');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.unparseableReason).toBe('command-substitution');
  });

  it('marks a segment unparseable when it contains <()', () => {
    const segments = splitCommandForApproval('cat <(rm x)');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.unparseableReason).toBe('command-substitution');
  });

  it('marks a segment unparseable when it contains a writing redirect', () => {
    const segments = splitCommandForApproval('cat a > b');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.unparseableReason).toBe('writing-redirect');
  });

  it('marks a segment unparseable when it contains an assignment prefix', () => {
    const segments = splitCommandForApproval('FOO=1 rm x');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.unparseableReason).toBe('assignment-prefix');
  });

  it('handles quoted operators correctly (quoted && is one argument)', () => {
    const segments = splitCommandForApproval('echo "a && b"');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.text).toBe('echo "a && b"');
    expect(segments[0]?.words).toEqual(['echo', 'a && b']);
  });

  it('handles wrappers: sudo is stripped and recorded', () => {
    const segments = splitCommandForApproval('sudo rm x');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.words).toEqual(['rm', 'x']);
  });

  it('handles wrappers: bash -c parses through', () => {
    const segments = splitCommandForApproval('bash -c "rm x"');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.words).toEqual(['rm', 'x']);
  });

  it('handles wrappers: xargs parses through', () => {
    const segments = splitCommandForApproval('ls | xargs rm');
    expect(segments).toHaveLength(2);
    expect(segments[0]?.text).toBe('ls');
    expect(segments[1]?.text).toBe('xargs rm');
    expect(segments[1]?.words).toEqual(['rm']);
  });

  it('handles wrappers: find -exec parses through', () => {
    const segments = splitCommandForApproval('find . -exec rm {} ;');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.words).toEqual(['rm']);
  });

  it('skips empty segments (e.g. trailing separator)', () => {
    const segments = splitCommandForApproval('ls && ');
    expect(segments).toHaveLength(1);
    expect(segments[0]?.text).toBe('ls');
  });

  it('marks broad prefixes correctly (sudo is stripped, so the inner command is checked)', () => {
    // sudo is stripped by the parser, so the words are ['rm', 'x'], not ['sudo', 'rm', 'x']
    // The isBroadPrefix check is on the FIRST WORD of the words array, which is 'rm' (not broad)
    const segments = splitCommandForApproval('sudo rm x');
    expect(segments[0]?.words).toEqual(['rm', 'x']);
    expect(segments[0]?.isBroadPrefix).toBe(false); // 'rm' is not a broad prefix
  });
  
  it('marks broad prefixes correctly when the broad command is the inner command', () => {
    const segments = splitCommandForApproval('sudo bash -c "echo test"');
    // bash is stripped too, and the inner command is 'echo test'
    expect(segments[0]?.words).toEqual(['echo', 'test']);
    expect(segments[0]?.isBroadPrefix).toBe(false); // 'echo' is not broad
  });
  
  it('marks a broad prefix when the command itself is broad', () => {
    const segments = splitCommandForApproval('python script.py');
    expect(segments[0]?.words).toEqual(['python', 'script.py']);
    expect(segments[0]?.isBroadPrefix).toBe(true); // 'python' is broad
  });

  it('does not mark ordinary commands as broad', () => {
    const segments = splitCommandForApproval('ls -la');
    expect(segments[0]?.isBroadPrefix).toBe(false);
  });

  it('detects covering rules', () => {
    const storedRules = [{ id: 'rule-1', words: ['ls', '-la'] }];
    const segments = splitCommandForApproval('ls -la', storedRules);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.coveringRule).toEqual({ id: 'rule-1', words: ['ls', '-la'] });
  });

  it('does not detect a covering rule when it does not match', () => {
    const storedRules = [{ id: 'rule-1', words: ['pwd'] }];
    const segments = splitCommandForApproval('ls -la', storedRules);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.coveringRule).toBeUndefined();
  });
});
