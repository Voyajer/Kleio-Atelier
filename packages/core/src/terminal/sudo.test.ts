/**
 * Unit tests for the sudo prompt detector stub (stage 2c item 1).
 *
 * Item 3 owns the full behaviour (block agent input, tell the agent, pause
 * timers, the no-leak sentinel test). This item 1 stub provides the SEAM the
 * manager already calls. These tests pin the detector's narrow recognition:
 * the two shapes sudo prints and nothing else.
 */

import { describe, expect, it } from 'vitest';

import { detectSudoPrompt, noteSudoPrompt } from './sudo.js';

describe('sudo prompt detector (stage 2c item 1 stub)', () => {
  it('recognises the [sudo] password shape', () => {
    expect(detectSudoPrompt('[sudo] password for jon: ')).toBe(true);
    expect(detectSudoPrompt('[sudo] password for root:')).toBe(true);
  });

  it('recognises the "password for" shape', () => {
    expect(detectSudoPrompt('Password for jon:')).toBe(true);
    expect(detectSudoPrompt('password for user: ')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(detectSudoPrompt('[SUDO] PASSWORD for jon:')).toBe(true);
  });

  it('does not fire on ordinary output', () => {
    expect(detectSudoPrompt('hello world')).toBe(false);
    expect(detectSudoPrompt('echo done')).toBe(false);
    expect(detectSudoPrompt('ls: cannot access')).toBe(false);
  });

  it('does not fire on a password-adjacent word without the prompt shape', () => {
    // "password" alone is not a prompt; the shapes above are what sudo prints.
    expect(detectSudoPrompt('my password is here')).toBe(false);
    expect(detectSudoPrompt('set the password')).toBe(false);
  });

  it('noteSudoPrompt is the manager seam and sees only the prompt', () => {
    // The seam returns a boolean; the chunk itself is never stored.
    expect(noteSudoPrompt('[sudo] password for jon: ')).toBe(true);
    expect(noteSudoPrompt('plain output')).toBe(false);
  });
});
