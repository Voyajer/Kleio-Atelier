/**
 * Unit tests for the model-view stripper (stage 2c item 1).
 *
 * The tab keeps the RAW bytes; the model gets the CLEANED text. These tests
 * pin what is stripped (CSI, OSC, two-char escapes, control chars, the rcfile's
 * prompt markers) and what is kept (printable text, \n, \t).
 */

import { describe, expect, it } from 'vitest';

import { PROMPT_END_MARKER, PROMPT_START_MARKER } from './rcfile.js';
import { stripForModel } from './strip.js';

describe('stripForModel (stage 2c item 1)', () => {
  it('keeps plain text untouched', () => {
    expect(stripForModel('hello world\nline two\ttabbed')).toBe('hello world\nline two\ttabbed');
  });

  it('strips CSI sequences (colours, cursor movement)', () => {
    expect(stripForModel('\x1b[31mred\x1b[0m')).toBe('red');
    expect(stripForModel('\x1b[2J\x1b[Hcleared')).toBe('cleared');
  });

  it('strips OSC sequences terminated by BEL or ST', () => {
    expect(stripForModel('\x1b]0;title\x07body')).toBe('body');
    expect(stripForModel('\x1b]0;title\x1b\\body')).toBe('body');
  });

  it('strips the OSC 133 markers the rcfile installs', () => {
    expect(stripForModel('\x1b]133;A\x07prompt\x1b]133;B;0\x07')).toBe('prompt');
  });

  it('strips two-character escapes', () => {
    expect(stripForModel('a\x1bMb')).toBe('ab');
  });

  it('drops control characters but keeps \\n and \\t', () => {
    // \x00, \x07, \r dropped; \n and \t kept.
    expect(stripForModel('a\x00b\x07c\rd\ne\tf')).toBe('abcd\ne\tf');
  });

  it('removes the prompt markers and the text between them', () => {
    const prompt = `${PROMPT_START_MARKER}user@host:~${PROMPT_END_MARKER}$ `;
    expect(stripForModel(prompt + 'echo hi\n')).toBe('echo hi\n');
  });

  it('removes a stray prompt fragment with no partner', () => {
    expect(stripForModel(`before ${PROMPT_START_MARKER} after`)).toBe('before  after');
  });

  it('handles a realistic mixed chunk (the rcfile prompt shape)', () => {
    // The rcfile's PS1 puts the prompt text INSIDE the markers and appends
    // `$ ` after END — this is the shape the real bash produces.
    const chunk =
      '\x1b]133;A\x07' +
      `${PROMPT_START_MARKER}\x1b[32muser@host\x1b[0m:\x1b[34m~\x1b[0m ` +
      `${PROMPT_END_MARKER}$ echo hi\nhi\n` +
      '\x1b]133;B;0\x07';
    // The prompt markers, the prompt text and escape sequences go; the
    // command text and its output stay, with line structure.
    expect(stripForModel(chunk)).toBe('echo hi\nhi\n');
  });

  it('a command starting with $ is not eaten by the prompt pass', () => {
    // The trailing prompt char is matched atomically with its space: `$FOO`
    // (no space) survives; `$ ` (the prompt char) goes.
    const prompt = `${PROMPT_START_MARKER}user@host:~${PROMPT_END_MARKER}$ `;
    expect(stripForModel(prompt + 'echo $HOME\n')).toBe('echo $HOME\n');
  });

  it('is stateless per call (no accumulation)', () => {
    const first = stripForModel('\x1b[31mred\x1b[0m');
    const second = stripForModel('\x1b[31mred\x1b[0m');
    expect(first).toBe(second);
    expect(first).toBe('red');
  });
});
