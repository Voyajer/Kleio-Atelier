import { describe, expect, it } from 'vitest';

import { preserveReasoningFor, resolveCapabilities, type ModelProfiles } from './model-profiles.js';

describe('preserveReasoningFor (stage 3a item 2, default ON since fix pass item 3)', () => {
  it('reads true by default: absent map, unknown model and absent field all mean ON', () => {
    // Fix pass item 3: the toggle defaults ON. Absence is "the user has not
    // said", which reads as on — never as off.
    expect(preserveReasoningFor(undefined, 'm')).toBe(true);
    expect(preserveReasoningFor({}, 'm')).toBe(true);
    expect(preserveReasoningFor({ other: { preserveReasoning: false } }, 'm')).toBe(true);
  });

  it("reads false only when this model's profile turns it OFF", () => {
    expect(preserveReasoningFor({ m: { preserveReasoning: false } }, 'm')).toBe(false);
    // Another model's profile is never this model's answer.
    expect(preserveReasoningFor({ other: { preserveReasoning: false } }, 'm')).toBe(true);
  });

  it('an explicit true stays true', () => {
    expect(preserveReasoningFor({ m: { preserveReasoning: true } }, 'm')).toBe(true);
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
    // The capability flags are fail-closed (an honest unknown); the
    // preserve-reasoning toggle is NOT a capability — fix pass item 3 made
    // it default ON, so absence reads as on.
    expect(resolved.preserveReasoning).toBe(true);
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
