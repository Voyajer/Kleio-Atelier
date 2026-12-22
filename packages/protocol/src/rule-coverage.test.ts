import { describe, expect, it } from 'vitest';

import {
  createSegmentCoverageFromProtocol,
  describeRuleDialogOutcome,
  isCommandFullyCovered,
  type SegmentCoverage,
} from './rule-coverage.js';

describe('stage 2g item 1: shared yes/no predicate for rule dialog', () => {
  describe('isCommandFullyCovered', () => {
    it('returns true when every segment has an Always rule', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: true, hasCoveringRule: false },
        { text: 'pwd', words: ['pwd'], alwaysSelected: true, hasCoveringRule: false },
      ];
      expect(isCommandFullyCovered(segments)).toBe(true);
    });

    it('returns false when any segment has no rule', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: true, hasCoveringRule: false },
        { text: 'pwd', words: ['pwd'], alwaysSelected: false, hasCoveringRule: false },
      ];
      expect(isCommandFullyCovered(segments)).toBe(false);
    });

    it('returns false when any segment is unparseable', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: true, hasCoveringRule: false },
        { text: 'echo $(rm x)', words: undefined, alwaysSelected: false, hasCoveringRule: false },
      ];
      expect(isCommandFullyCovered(segments)).toBe(false);
    });

    it('returns true when a segment has a covering rule (even without Always selected)', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: true, hasCoveringRule: false },
        { text: 'pwd', words: ['pwd'], alwaysSelected: false, hasCoveringRule: true },
      ];
      expect(isCommandFullyCovered(segments)).toBe(true);
    });

    it('returns true for an empty command list (nothing to run)', () => {
      expect(isCommandFullyCovered([])).toBe(true);
    });

    it('returns false when all segments are unparseable', () => {
      const segments: SegmentCoverage[] = [
        { text: 'echo $(rm x)', words: undefined, alwaysSelected: false, hasCoveringRule: false },
        { text: 'cat a > b', words: undefined, alwaysSelected: false, hasCoveringRule: false },
      ];
      expect(isCommandFullyCovered(segments)).toBe(false);
    });
  });

  describe('describeRuleDialogOutcome', () => {
    it('describes no segments', () => {
      const outcome = describeRuleDialogOutcome([]);
      expect(outcome).toBe('No segments to configure.');
    });

    it('describes no Always rules selected', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: false, hasCoveringRule: false },
        { text: 'pwd', words: ['pwd'], alwaysSelected: false, hasCoveringRule: false },
      ];
      const outcome = describeRuleDialogOutcome(segments);
      expect(outcome).toContain('No Always rules will be saved');
      expect(outcome).toContain('2 segments');
    });

    it('describes one Always rule for one segment', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: true, hasCoveringRule: false },
      ];
      const outcome = describeRuleDialogOutcome(segments);
      expect(outcome).toContain('1 Always rule will be saved');
      expect(outcome).toContain('1 of 1 segment');
      expect(outcome).toContain('This whole command will run without asking next time: yes');
    });

    it('describes multiple Always rules for a fully covered command', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: true, hasCoveringRule: false },
        { text: 'pwd', words: ['pwd'], alwaysSelected: true, hasCoveringRule: false },
      ];
      const outcome = describeRuleDialogOutcome(segments);
      expect(outcome).toContain('2 Always rules will be saved');
      expect(outcome).toContain('2 of 2 segments');
      expect(outcome).toContain('This whole command will run without asking next time: yes');
    });

    it('describes partial coverage (not fully covered)', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: true, hasCoveringRule: false },
        { text: 'pwd', words: ['pwd'], alwaysSelected: false, hasCoveringRule: false },
      ];
      const outcome = describeRuleDialogOutcome(segments);
      expect(outcome).toContain('1 Always rule will be saved');
      expect(outcome).toContain('1 of 2 segments');
      expect(outcome).toContain('This whole command will run without asking next time: no');
    });

    it('uses singular form for one segment', () => {
      const segments: SegmentCoverage[] = [
        { text: 'ls', words: ['ls'], alwaysSelected: true, hasCoveringRule: false },
      ];
      const outcome = describeRuleDialogOutcome(segments);
      expect(outcome).toContain('1 segment');
      expect(outcome).not.toContain('1 segments');
    });
  });

  describe('createSegmentCoverageFromProtocol', () => {
    it('creates SegmentCoverage from protocol segments', () => {
      const protocolSegments = [
        {
          text: 'ls',
          words: ['ls'],
          coveringRule: undefined,
          isBroadPrefix: false,
          unparseableReason: undefined,
        },
        {
          text: 'pwd',
          words: ['pwd'],
          coveringRule: { id: 'rule-1', words: ['pwd'] },
          isBroadPrefix: false,
          unparseableReason: undefined,
        },
      ];
      const coverage = createSegmentCoverageFromProtocol(protocolSegments);
      expect(coverage).toHaveLength(2);
      expect(coverage[0]).toEqual({
        text: 'ls',
        words: ['ls'],
        alwaysSelected: false,
        hasCoveringRule: false,
      });
      expect(coverage[1]).toEqual({
        text: 'pwd',
        words: ['pwd'],
        alwaysSelected: false,
        hasCoveringRule: true,
      });
    });

    it('handles unparseable segments', () => {
      const protocolSegments = [
        {
          text: 'echo $(rm x)',
          words: undefined,
          coveringRule: undefined,
          isBroadPrefix: false,
          unparseableReason: 'command-substitution',
        },
      ];
      const coverage = createSegmentCoverageFromProtocol(protocolSegments);
      expect(coverage).toHaveLength(1);
      expect(coverage[0]).toEqual({
        text: 'echo $(rm x)',
        words: undefined,
        alwaysSelected: false,
        hasCoveringRule: false,
      });
    });

    it('always starts with alwaysSelected: false (UI state)', () => {
      const protocolSegments = [
        {
          text: 'ls',
          words: ['ls'],
          coveringRule: undefined,
          isBroadPrefix: false,
          unparseableReason: undefined,
        },
      ];
      const coverage = createSegmentCoverageFromProtocol(protocolSegments);
      expect(coverage[0]?.alwaysSelected).toBe(false);
    });
  });
});
