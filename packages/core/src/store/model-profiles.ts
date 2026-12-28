import type { DetectedCapabilities } from '@kleio/protocol';

/**
 * Per-model profiles (stage 3a item 2, extended by stage 3c item 1).
 *
 * The stage asks for a per-model preserve-reasoning setting and (3c item 1)
 * the full capability flag set: vision, audio input, thinking / reasoning
 * (and how it is switched), native tool calling, parallel tool calls,
 * structured output, system role supported, preserve reasoning in history.
 * The flags are the MANUAL layer — the user's per-model switches — and they
 * always win over detection. Detection (the server's own report, e.g.
 * llama.cpp `/props` `modalities`) is probe output carried on the connection
 * state; `resolveCapabilities` merges the two.
 *
 * Fix pass item 3: the preserve-reasoning toggle is saved WITH the model
 * profile (the persisted connection config carries `modelProfiles`, keyed by
 * model id) and defaults ON — a model that has not said anything preserves
 * its own reasoning back to it, and the user turns it OFF per model when
 * they do not want that. The other capability flags stay fail-closed: an
 * unknown model, an absent map and an absent profile read false, because
 * those flags describe what a model CAN do and a false claim is worse than
 * an honest unknown.
 *
 * Reasoning is ALWAYS stored (DESIGN.md storage addendum); this setting
 * decides only whether the stored copy rides back onto the wire.
 */

/** How a model's thinking / reasoning is switched on, when it can be at all. */
export type ThinkingMode =
  /** The server switches reasoning itself; nothing for the user to do. */
  | 'auto'
  /** A chat-template argument (Qwen style: `enable_thinking` on the request). */
  | 'chat-template'
  /** The model has no reasoning switch at all. */
  | 'none';

/**
 * One model's profile. Every field is optional: absent means "the user has
 * not said", which `resolveCapabilities` reads as unknown (never as false —
 * the manual layer only ever ADDS an answer, it never contradicts one).
 *
 * Fix pass item 3: the one flag the settings form edits (`preserveReasoning`)
 * is persisted WITH the model on the connection config, so the protocol owns
 * that shape (`modelProfileSchema`) and both readers share it. The rest of
 * the flags stay core-internal: their manual layer arrives with the
 * model-profile editor.
 */
export interface ModelProfile {
  /** Image input supported (stage 3c item 1). */
  vision?: boolean;
  /** Audio input supported (stage 3c item 1). */
  audioInput?: boolean;
  /** The model reasons / thinks (stage 3c item 1). */
  thinking?: boolean;
  /** How thinking is switched on when the model supports it (stage 3c item 1). */
  thinkingMode?: ThinkingMode;
  /** Native tool calling (the model emits tool_calls itself). */
  nativeToolCalls?: boolean;
  /** The model emits MULTIPLE tool calls in one reply. */
  parallelToolCalls?: boolean;
  /** Structured output (JSON mode / response_format) supported. */
  structuredOutput?: boolean;
  /** The server accepts a `system` role message. */
  systemRole?: boolean;
  /**
   * Preserve the model's reasoning in the history SENT BACK to it (the
   * stored copy is always kept). Default ON (fix pass item 3): absent means
   * "the user has not said", which reads as on; `false` turns it off for
   * this model.
   */
  preserveReasoning?: boolean;
}

/** Profiles keyed by model id (the exact string the config carries). */
export type ModelProfiles = Record<string, ModelProfile>;

/**
 * Whether reasoning is preserved for `model`. Default ON (fix pass item 3):
 * an absent map, an unknown model and an absent field all read true — the
 * user turns it OFF per model with `preserveReasoning: false` when they do
 * not want a model to see its own thinking again. The stored copy is always
 * kept; this decides only what rides back onto the wire.
 */
export function preserveReasoningFor(profiles: ModelProfiles | undefined, model: string): boolean {
  return profiles?.[model]?.preserveReasoning !== false;
}

/**
 * The capabilities for ONE model, after merging the manual profile over the
 * server's detection. Every field is `boolean | undefined`: `undefined` means
 * NEITHER layer said anything, which is the honest "unknown" — a consumer
 * that needs a flag warns instead of failing (stage 3c item 1's rule).
 *
 * Merge rule: the MANUAL flag wins whenever it is set (`manual ?? detected`);
 * detection only fills a gap the user has not answered. This is the item's
 * "manual always wins" in one pure function.
 */
export interface ResolvedCapabilities {
  vision: boolean | undefined;
  audioInput: boolean | undefined;
  thinking: boolean | undefined;
  thinkingMode: ThinkingMode | undefined;
  nativeToolCalls: boolean | undefined;
  parallelToolCalls: boolean | undefined;
  structuredOutput: boolean | undefined;
  systemRole: boolean | undefined;
  preserveReasoning: boolean;
}

/**
 * Resolve one model's capabilities from the profile map and the probe's
 * detection. Pure: no I/O, no state — the tests read the merge directly.
 */
export function resolveCapabilities(
  profiles: ModelProfiles | undefined,
  model: string,
  detected: DetectedCapabilities | undefined,
): ResolvedCapabilities {
  const profile = profiles?.[model];
  return {
    vision: profile?.vision ?? detected?.vision,
    audioInput: profile?.audioInput ?? detected?.audioInput,
    thinking: profile?.thinking,
    thinkingMode: profile?.thinkingMode,
    nativeToolCalls: profile?.nativeToolCalls,
    parallelToolCalls: profile?.parallelToolCalls,
    structuredOutput: profile?.structuredOutput,
    systemRole: profile?.systemRole,
    // Fix pass item 3: default ON, like `preserveReasoningFor`.
    preserveReasoning: profile?.preserveReasoning !== false,
  };
}
