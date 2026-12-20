import { describe, expect, it } from 'vitest';

import { toolCallSummary } from './tool-summary.js';
import type { ToolCall } from './tools.js';

/**
 * Stage 2b item 5: the short summary the collapsed tool line shows. It is a
 * one-line digest of the key input — never a payload, never a re-render of
 * the full arguments — and it must survive malformed input honestly.
 */

function call(argumentsText: string, malformed = false): ToolCall {
  return {
    id: 'c1',
    name: 'echo',
    arguments: argumentsText,
    ...(malformed ? { malformedArguments: true } : {}),
  };
}

describe('toolCallSummary (stage 2b item 5)', () => {
  it('digests a JSON object into key=value pairs', () => {
    expect(toolCallSummary(call('{"text":"hi"}'))).toBe('text="hi"');
    expect(toolCallSummary(call('{"path":"/tmp/a","lines":10}'))).toBe('path="/tmp/a" lines=10');
  });

  it('keeps an empty string value visible so an empty input is not silent', () => {
    expect(toolCallSummary(call('{"text":""}'))).toBe('text=""');
  });

  it('renders non-string JSON values compactly', () => {
    expect(toolCallSummary(call('{"n":3,"ok":true,"z":null}'))).toBe('n=3 ok=true z=null');
  });

  it('gives a no-argument call an empty summary', () => {
    // `{}` and '' both mean "no input"; the tool name already carries the line.
    expect(toolCallSummary(call(''))).toBe('');
    expect(toolCallSummary(call('{}'))).toBe('');
  });

  it('marks malformed arguments without pretending to understand them', () => {
    expect(toolCallSummary(call('{not json', true))).toBe('malformed: {not json');
  });

  it('falls back to the clipped raw text when the arguments are not JSON', () => {
    expect(toolCallSummary(call('just some text'))).toBe('just some text');
  });

  it('clips a long value and a long overall digest', () => {
    const long = 'x'.repeat(500);
    const summary = toolCallSummary(call(`{"text":"${long}"}`));
    // The value is clipped to 60 chars, then the whole digest is clipped to
    // 120 with an explicit ellipsis, so the line never carries a payload.
    expect(summary.length).toBeLessThanOrEqual(121);
    expect(summary.endsWith('…')).toBe(true);
    expect(summary).not.toContain(long);
  });
});
