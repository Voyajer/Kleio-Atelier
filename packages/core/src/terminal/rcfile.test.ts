/**
 * Unit tests for the rcfile generator (stage 2c item 1).
 *
 * The manager generates the rcfile STRING; the real host writes it. These
 * tests assert on the exact content the addendum fixes:
 *
 * - KLEIO_AGENT=1 marker;
 * - `shopt -u expand_aliases`;
 * - a separate HISTFILE under the data dir;
 * - sourcing ~/.bash_profile (fallback ~/.bashrc);
 * - the PS1 with the KLEIO-PROMPT markers;
 * - the PROMPT_COMMAND hook APPENDS, never replaces;
 * - the path and the bash argv.
 */

import { describe, expect, it } from 'vitest';

import {
  HISTORY_FILE,
  PROMPT_END_MARKER,
  PROMPT_START_MARKER,
  bashArgv,
  generateRcfile,
  rcfilePath,
} from './rcfile.js';

const OPTIONS = { dataDir: '/home/test/.local/share/kleio', terminalId: 'term-1' };

describe('rcfile generator (stage 2c item 1)', () => {
  it('exports the KLEIO_AGENT marker', () => {
    expect(generateRcfile(OPTIONS)).toContain('export KLEIO_AGENT=1');
  });

  it('turns alias expansion off', () => {
    expect(generateRcfile(OPTIONS)).toContain('shopt -u expand_aliases');
  });

  it('sets a separate HISTFILE under the data dir', () => {
    const rc = generateRcfile(OPTIONS);
    expect(rc).toContain(`HISTFILE='${OPTIONS.dataDir}/${HISTORY_FILE}'`);
    expect(HISTORY_FILE).toBe('terminal/history');
  });

  it('sources ~/.bash_profile with a ~/.bashrc fallback', () => {
    const rc = generateRcfile(OPTIONS);
    expect(rc).toContain('if [ -f "$HOME/.bash_profile" ]; then');
    expect(rc).toContain('. "$HOME/.bash_profile"');
    expect(rc).toContain('elif [ -f "$HOME/.bashrc" ]; then');
    expect(rc).toContain('. "$HOME/.bashrc"');
  });

  it('the PS1 carries the prompt markers', () => {
    const rc = generateRcfile(OPTIONS);
    expect(rc).toContain(PROMPT_START_MARKER);
    expect(rc).toContain(PROMPT_END_MARKER);
    expect(rc).toContain("PS1='");
  });

  it('the PROMPT_COMMAND hook APPENDS, never replaces', () => {
    const rc = generateRcfile(OPTIONS);
    // The hook must preserve any existing PROMPT_COMMAND.
    // Built from pieces so the literal `${` stays a STRING (the rcfile's own
    // shell expansion), not a template placeholder.
    expect(rc).toContain(['${', 'PROMPT_COMMAND:-}'].join(''));
    expect(rc).toContain("printf '\\e]133;B;%s\\a'");
  });

  it('rcfilePath is one file per terminal under the data dir', () => {
    expect(rcfilePath(OPTIONS)).toBe('/home/test/.local/share/kleio/terminal/rc-term-1.sh');
    const other = rcfilePath({ dataDir: OPTIONS.dataDir, terminalId: 'term-2' });
    expect(other).toBe('/home/test/.local/share/kleio/terminal/rc-term-2.sh');
    expect(other).not.toBe(rcfilePath(OPTIONS));
  });

  it('bashArgv starts bash INTERACTIVELY with the rcfile', () => {
    // Bash's interactive option is `-i` (there is no `--interactive`), and it
    // must come AFTER the long option: bash's parser stops at the first
    // non-option operand, so `['-i', '--rcfile', path]` makes `--rcfile` the
    // script-file operand and bash prints its usage text instead of a shell
    // (the stage 2c item 9 real-window run caught exactly this).
    expect(bashArgv(OPTIONS)).toEqual(['--rcfile', rcfilePath(OPTIONS), '-i']);
  });

  it('the generated rcfile is valid bash syntax (no stray quotes)', () => {
    // A smoke assertion: the hook line's quoting is balanced. The real proof
    // is the desktop integration test (real bash parses this file).
    const rc = generateRcfile(OPTIONS);
    const hookLine = rc.split('\n').find((line) => line.startsWith('PROMPT_COMMAND='));
    expect(hookLine).toBeDefined();
    expect(hookLine).toContain('"__kleio_exit_code=\\$?');
  });
});
