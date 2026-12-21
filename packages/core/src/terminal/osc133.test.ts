/**
 * Unit tests for the OSC 133 marker parser (stage 2c item 1).
 *
 * The parser turns the raw byte stream into marker events: `A` is a command
 * start, `B;<code>` is a command end with the exit code. These tests pin the
 * parsing rules stated in the module header:
 *
 * - BEL and ST terminators both work;
 * - the payload is split on `;`, unknown letters are ignored;
 * - a missing or non-numeric exit code defaults to 0;
 * - partial markers at a chunk boundary are held, never emitted early;
 * - a lone trailing ESC is held for the next chunk.
 */

import { describe, expect, it } from 'vitest';

import { createOsc133Parser } from './osc133.js';

const ESC = '\x1b';
const BEL = '\x07';

describe('osc133 parser (stage 2c item 1)', () => {
  it('parses a start marker (A) with a BEL terminator', () => {
    const parser = createOsc133Parser();
    expect(parser.feed(`${ESC}]133;A${BEL}`)).toEqual([{ kind: 'start' }]);
  });

  it('parses an end marker (B;code) with a BEL terminator', () => {
    const parser = createOsc133Parser();
    expect(parser.feed(`${ESC}]133;B;3${BEL}`)).toEqual([{ kind: 'end', exitCode: 3 }]);
  });

  it('accepts the ST terminator variant', () => {
    const parser = createOsc133Parser();
    expect(parser.feed(`${ESC}]133;B;0${ESC}\\`)).toEqual([{ kind: 'end', exitCode: 0 }]);
  });

  it('defaults a missing or non-numeric exit code to 0', () => {
    const parser = createOsc133Parser();
    expect(parser.feed(`${ESC}]133;B${BEL}`)).toEqual([{ kind: 'end', exitCode: 0 }]);
    expect(parser.feed(`${ESC}]133;B;abc${BEL}`)).toEqual([{ kind: 'end', exitCode: 0 }]);
  });

  it('ignores unknown payload letters (C, D, ...)', () => {
    const parser = createOsc133Parser();
    expect(parser.feed(`${ESC}]133;C${BEL}`)).toEqual([]);
    expect(parser.feed(`${ESC}]133;D;2${BEL}`)).toEqual([]);
  });

  it('parses several markers in one chunk, in order', () => {
    const parser = createOsc133Parser();
    const chunk = `output${ESC}]133;A${BEL}more${ESC}]133;B;0${BEL}end`;
    expect(parser.feed(chunk)).toEqual([{ kind: 'start' }, { kind: 'end', exitCode: 0 }]);
  });

  it('holds a partial marker at a chunk boundary', () => {
    const parser = createOsc133Parser();
    // The marker straddles two chunks.
    expect(parser.feed(`${ESC}]133;B;`)).toEqual([]);
    expect(parser.feed(`3${BEL}`)).toEqual([{ kind: 'end', exitCode: 3 }]);
  });

  it('holds a lone trailing ESC for the next chunk', () => {
    const parser = createOsc133Parser();
    expect(parser.feed(`text${ESC}`)).toEqual([]);
    expect(parser.feed(`]133;A${BEL}`)).toEqual([{ kind: 'start' }]);
  });

  it('drops plain text and non-133 OSC sequences', () => {
    const parser = createOsc133Parser();
    expect(parser.feed(`hello${ESC}]0;title${BEL}world`)).toEqual([]);
  });

  it('reset drops a held partial marker', () => {
    const parser = createOsc133Parser();
    parser.feed(`${ESC}]133;B;`);
    parser.reset();
    // After reset the held partial is gone; a fresh marker parses normally.
    expect(parser.feed(`${ESC}]133;A${BEL}`)).toEqual([{ kind: 'start' }]);
  });

  it('does not accumulate a lone ESC forever', () => {
    const parser = createOsc133Parser();
    // Many lone ESCs in a row: the parser holds at most one partial and the
    // stream keeps moving. No crash, no unbounded growth.
    for (let i = 0; i < 100; i += 1) {
      expect(parser.feed(ESC)).toEqual([]);
    }
    expect(parser.feed(`${ESC}]133;A${BEL}`)).toEqual([{ kind: 'start' }]);
  });
});
