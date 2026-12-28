import { describe, it, expect } from 'vitest';
import {
  createStreamingLoopState,
  checkStreamingLoops,
  checkToolCallLoops,
  updateStreamingText,
  updateStreamingReasoning,
  updateStreamingToolCall,
  hasLoopDetected,
  getLoopResult,
  createLoopDetectionConfig,
  DEFAULT_LOOP_DETECTION_CONFIG,
} from './loop-detection-integration.js';
import type { ToolCall } from '../tools/tools.js';

describe('loop-detection-integration', () => {
  describe('createStreamingLoopState', () => {
    it('creates initial state with empty text and reasoning', () => {
      const state = createStreamingLoopState();
      expect(state.text).toBe('');
      expect(state.reasoning).toBe('');
      expect(state.toolCalls).toEqual([]);
      expect(state.loopDetected).toBe(false);
      expect(state.loopResult).toBeUndefined();
    });
  });

  describe('updateStreamingText', () => {
    it('appends text to the state', () => {
      const state = createStreamingLoopState();
      updateStreamingText(state, 'hello');
      updateStreamingText(state, ' world');
      expect(state.text).toBe('hello world');
    });
  });

  describe('updateStreamingReasoning', () => {
    it('appends reasoning to the state', () => {
      const state = createStreamingLoopState();
      updateStreamingReasoning(state, 'thinking');
      updateStreamingReasoning(state, ' more');
      expect(state.reasoning).toBe('thinking more');
    });
  });

  describe('updateStreamingToolCall', () => {
    it('adds tool call to the state', () => {
      const state = createStreamingLoopState();
      const call: ToolCall = {
        id: 'call-1',
        name: 'echo',
        arguments: '{"text":"hello"}',
      };
      updateStreamingToolCall(state, call);
      expect(state.toolCalls).toHaveLength(1);
      expect(state.toolCalls[0]).toEqual(call);
    });
  });

  describe('checkStreamingLoops', () => {
    it('returns ok when no loop detected', () => {
      const state = createStreamingLoopState();
      updateStreamingText(state, 'This is normal text.');
      const result = checkStreamingLoops(state);
      expect(result.ok).toBe(true);
    });

    it('detects short repeat loop in text', () => {
      const state = createStreamingLoopState();
      // Add text with a clear repetition pattern
      updateStreamingText(state, 'this is a test. '.repeat(30));
      const result = checkStreamingLoops(state);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('short-repeat');
      }
    });

    it('respects enabled flag', () => {
      const state = createStreamingLoopState();
      updateStreamingText(state, 'this is a test. '.repeat(30));
      const config = { ...DEFAULT_LOOP_DETECTION_CONFIG, enabled: false };
      const result = checkStreamingLoops(state, config);
      expect(result.ok).toBe(true);
    });

    it('detects reasoning length exceeding cap', () => {
      const state = createStreamingLoopState();
      const longReasoning = 'a'.repeat(15000);
      updateStreamingReasoning(state, longReasoning);
      const config = { ...DEFAULT_LOOP_DETECTION_CONFIG, maxReasoningLength: 10000 };
      const result = checkStreamingLoops(state, config);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('short-repeat');
        expect(result.evidence).toContain('Reasoning exceeds maximum length');
      }
    });
  });

  describe('checkToolCallLoops', () => {
    it('returns ok when no tool calls', () => {
      const result = checkToolCallLoops([]);
      expect(result.ok).toBe(true);
    });

    it('returns ok for different tool calls', () => {
      const calls: ToolCall[] = [
        { id: 'call-1', name: 'toolA', arguments: '{"arg":"a"}' },
        { id: 'call-2', name: 'toolB', arguments: '{"arg":"b"}' },
      ];
      const result = checkToolCallLoops(calls);
      expect(result.ok).toBe(true);
    });

    it('detects repeated tool calls', () => {
      const calls: ToolCall[] = [
        { id: 'call-1', name: 'echo', arguments: '{"text":"hello"}' },
        { id: 'call-2', name: 'echo', arguments: '{"text":"hello"}' },
        { id: 'call-3', name: 'echo', arguments: '{"text":"hello"}' },
      ];
      const result = checkToolCallLoops(calls);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('tool-repeat');
      }
    });

    it('respects enabled flag', () => {
      const calls: ToolCall[] = [
        { id: 'call-1', name: 'echo', arguments: '{"text":"hello"}' },
        { id: 'call-2', name: 'echo', arguments: '{"text":"hello"}' },
        { id: 'call-3', name: 'echo', arguments: '{"text":"hello"}' },
      ];
      const config = { ...DEFAULT_LOOP_DETECTION_CONFIG, enabled: false };
      const result = checkToolCallLoops(calls, config);
      expect(result.ok).toBe(true);
    });
  });

  describe('hasLoopDetected and getLoopResult', () => {
    it('returns false and undefined when no loop detected', () => {
      const state = createStreamingLoopState();
      expect(hasLoopDetected(state)).toBe(false);
      expect(getLoopResult(state)).toBeUndefined();
    });

    it('returns true and result when loop detected', () => {
      const state = createStreamingLoopState();
      updateStreamingText(state, 'this is a test. '.repeat(30));
      checkStreamingLoops(state);
      expect(hasLoopDetected(state)).toBe(true);
      const result = getLoopResult(state);
      expect(result).toBeDefined();
      if (result && !result.ok) {
        expect(result.kind).toBe('short-repeat');
      }
    });
  });

  describe('createLoopDetectionConfig', () => {
    it('creates config with default values', () => {
      const config = createLoopDetectionConfig({
        provider: {
          id: 'default',
          name: 'Default',
          type: 'openai-compatible',
          baseUrl: 'http://localhost',
        },
        model: 'default',
      });
      expect(config.enabled).toBe(true);
      expect(config.maxReasoningLength).toBe(10000);
      expect(config.maxOutputTokens).toBe(4096);
      expect(config.looserReasoningThresholds).toBe(true);
    });

    it('uses values from persisted config when provided', () => {
      const config = createLoopDetectionConfig({
        provider: {
          id: 'default',
          name: 'Default',
          type: 'openai-compatible',
          baseUrl: 'http://localhost',
        },
        model: 'default',
        loopDetectionEnabled: false,
        maxReasoningLength: 5000,
        maxOutputTokens: 2048,
        looserReasoningThresholds: false,
      });
      expect(config.enabled).toBe(false);
      expect(config.maxReasoningLength).toBe(5000);
      expect(config.maxOutputTokens).toBe(2048);
      expect(config.looserReasoningThresholds).toBe(false);
    });
  });
});
