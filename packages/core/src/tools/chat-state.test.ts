import { describe, expect, it } from 'vitest';

import { classifyAction, isMutatingAction } from './chat-state.js';

/**
 * Stage 3e item 3: the per-action table that classifies every tool action as
 * mutating or non-mutating. These tests pin the table against the spec
 * (STAGE-3.md part 3e item 3): terminal open/run/send_input/interrupt/close
 * are mutating; terminal list/read and file_read are not; file_edit is
 * mutating; a tool with no declared answer counts as mutating (fail-closed).
 */

describe('tools/chat-state: the per-action table (stage 3e item 3)', () => {
  describe('terminal tool', () => {
    it('open is mutating', () => {
      expect(classifyAction('terminal', { action: 'open' })).toEqual({ mutating: true });
    });

    it('run is mutating', () => {
      expect(classifyAction('terminal', { action: 'run', command: 'ls' })).toEqual({
        mutating: true,
      });
    });

    it('send_input is mutating', () => {
      expect(classifyAction('terminal', { action: 'send_input', text: 'y\n' })).toEqual({
        mutating: true,
      });
    });

    it('interrupt is mutating', () => {
      expect(classifyAction('terminal', { action: 'interrupt' })).toEqual({ mutating: true });
    });

    it('close is mutating', () => {
      expect(classifyAction('terminal', { action: 'close' })).toEqual({ mutating: true });
    });

    it('list is NOT mutating (it only observes)', () => {
      expect(classifyAction('terminal', { action: 'list' })).toEqual({ mutating: false });
    });

    it('read is NOT mutating (it only observes)', () => {
      expect(classifyAction('terminal', { action: 'read' })).toEqual({ mutating: false });
    });

    it('an unknown action is treated as mutating (fail-closed)', () => {
      expect(classifyAction('terminal', { action: 'unknown_action' })).toEqual({
        mutating: true,
      });
    });

    it('a missing action field is treated as mutating (fail-closed)', () => {
      expect(classifyAction('terminal', {})).toBeUndefined();
      // And the caller treats undefined as mutating.
      expect(isMutatingAction('terminal', {})).toBe(true);
    });
  });

  describe('file tools', () => {
    it('file_edit is mutating', () => {
      expect(classifyAction('file_edit', { path: '/tmp/test.txt' })).toEqual({ mutating: true });
    });

    it('file_read is NOT mutating (it only observes)', () => {
      expect(classifyAction('file_read', { path: '/tmp/test.txt' })).toEqual({ mutating: false });
    });
  });

  describe('memory tool (stage 4a bug fix 5)', () => {
    it('search is NOT mutating (it only observes)', () => {
      expect(classifyAction('memory', { action: 'search', query: 'dark mode' })).toEqual({
        mutating: false,
      });
    });

    it('save is mutating', () => {
      expect(classifyAction('memory', { action: 'save', content: 'x', subject: 'y' })).toEqual({
        mutating: true,
      });
    });

    it('update is mutating', () => {
      expect(classifyAction('memory', { action: 'update', id: 'mem-1' })).toEqual({
        mutating: true,
      });
    });

    it('delete is mutating', () => {
      expect(classifyAction('memory', { action: 'delete', id: 'mem-1' })).toEqual({
        mutating: true,
      });
    });

    it('an unknown action is treated as mutating (fail-closed)', () => {
      expect(classifyAction('memory', { action: 'purge', id: 'mem-1' })).toEqual({
        mutating: true,
      });
    });

    it('a missing action field is treated as mutating (fail-closed)', () => {
      // The table answers mutating for a missing action: the caller never
      // sees a "not mutating" answer for an input it cannot classify.
      expect(classifyAction('memory', {})).toEqual({ mutating: true });
      expect(isMutatingAction('memory', {})).toBe(true);
    });
  });

  describe('tools with no table entry', () => {
    it('an unknown tool is treated as mutating (fail-closed)', () => {
      expect(classifyAction('echo', { text: 'hello' })).toBeUndefined();
      // And the caller treats undefined as mutating.
      expect(isMutatingAction('echo', { text: 'hello' })).toBe(true);
    });
  });

  describe('isMutatingAction (the one question the read-only path asks)', () => {
    it('returns true for a mutating terminal action', () => {
      expect(isMutatingAction('terminal', { action: 'run', command: 'ls' })).toBe(true);
    });

    it('returns false for a non-mutating terminal action', () => {
      expect(isMutatingAction('terminal', { action: 'list' })).toBe(false);
    });

    it('returns true for file_edit', () => {
      expect(isMutatingAction('file_edit', { path: '/tmp/test.txt' })).toBe(true);
    });

    it('returns false for file_read', () => {
      expect(isMutatingAction('file_read', { path: '/tmp/test.txt' })).toBe(false);
    });

    it('returns true for a tool with no table entry (fail-closed)', () => {
      expect(isMutatingAction('some_unknown_tool', {})).toBe(true);
    });
  });
});
