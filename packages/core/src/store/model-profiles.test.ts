import { describe, expect, it } from 'vitest';

import { preserveReasoningFor, resolveCapabilities, type ModelProfiles } from './model-profiles.js';

describe('preserveReasoningFor (stage 3a item 2)', () => {
  it('reads false for an absent map, an unknown model and an absent field', () => {
    expect(preserveReasoningFor(undefined, 'm')).toBe(false);
    expect(preserveReasoningFor({}, 'm')).toBe(false);
    expect(preserveReasoningFor({ other: { preserveReasoning: true } }, 'm')).toBe(false);
  });

  it('reads true only when the profile says so', () => {
    expect(preserveReasoningFor({ m: { preserveReasoning: true } }, 'm')).toBe(true);
    expect(preserveReasoningFor({ m: { preserveReasoning: false } }, 'm')).toBe(false);
  });
});

describe('resolveCapabilities (stage 3c item 1)', () => {
  it('reads unknown for an absent map, an unknown model and no detection', () => {
    const resolved = resolveCapabilities(undefined, 'm', undefined);
    expect(resolved.vision).toBeUndefined();
    expect(resolved.audioInput).toBeUndefined();
    expect(resolved.thinking).toBeUndefined();
    expect(resolved.thinkingMode).toBeUndefined();
    expect(resolved.nativeToolCalls).toBeUndefined();
    expect(resolved.parallelToolCalls).toBeUndefined();
    expect(resolved.structuredOutput).toBeUndefined();
    expect(resolved.systemRole).toBeUndefined();
    // Fail-closed, like every other option in this codebase.
    expect(resolved.preserveReasoning).toBe(false);
  });

  it('the manual flag wins over detection (manual always wins)', () => {
    const profiles: ModelProfiles = { m: { vision: false } };
    const resolved = resolveCapabilities(profiles, 'm', { vision: true, audioInput: true });
    // The user turned vision OFF for this model; the server said true.
    expect(resolved.vision).toBe(false);
    // Audio: the user said nothing, so the detection fills the gap.
    expect(resolved.audioInput).toBe(true);
  });

  it('detection fills a gap the manual layer has not answered', () => {
    const profiles: ModelProfiles = { m: { thinking: true } };
    const resolved = resolveCapabilities(profiles, 'm', { vision: true });
    expect(resolved.vision).toBe(true);
    expect(resolved.audioInput).toBeUndefined();
    expect(resolved.thinking).toBe(true);
  });

  it('an unknown model reads the detection only, never a false claim', () => {
    const profiles: ModelProfiles = { other: { vision: true } };
    const resolved = resolveCapabilities(profiles, 'm', { vision: false });
    expect(resolved.vision).toBe(false);
    // The other model's flags are not this model's.
    expect(resolved.audioInput).toBeUndefined();
  });

  it('the remaining flags ride the manual profile only', () => {
    const profiles: ModelProfiles = {
      m: {
        audioInput: true,
        thinking: true,
        thinkingMode: 'chat-template',
        nativeToolCalls: true,
        parallelToolCalls: false,
        structuredOutput: true,
        systemRole: false,
        preserveReasoning: true,
      },
    };
    const resolved = resolveCapabilities(profiles, 'm', undefined);
    expect(resolved.audioInput).toBe(true);
    expect(resolved.thinking).toBe(true);
    expect(resolved.thinkingMode).toBe('chat-template');
    expect(resolved.nativeToolCalls).toBe(true);
    expect(resolved.parallelToolCalls).toBe(false);
    expect(resolved.structuredOutput).toBe(true);
    expect(resolved.systemRole).toBe(false);
    expect(resolved.preserveReasoning).toBe(true);
  });
});
