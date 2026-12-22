/**
 * Per-model profiles (stage 3a item 2, minimal slice).
 *
 * The stage asks for a per-model preserve-reasoning setting, default OFF.
 * There is no model-profile system yet (stage 3b/3c own the full one), so
 * this is the smallest slice that carries the setting: a keyed map of
 * profiles plus one pure lookup. The DB history reads it at snapshot time
 * to decide whether a stored reasoning part rides back onto the wire; the
 * service hands the current config's model in.
 *
 * Default OFF is the design's rule (DESIGN.md storage addendum): reasoning
 * is ALWAYS stored, and sent back only when the user opted in for that
 * model. An unknown model, an absent map and an absent profile all read
 * false — the fail-closed shape of every other option in this codebase.
 */

/** One model's profile. Only the reasoning setting exists in 3a. */
export interface ModelProfile {
  /**
   * Preserve the model's reasoning in the history SENT BACK to it (the
   * stored copy is always kept). Default off.
   */
  preserveReasoning?: boolean;
}

/** Profiles keyed by model id (the exact string the config carries). */
export type ModelProfiles = Record<string, ModelProfile>;

/**
 * Whether reasoning is preserved for `model`. Absent map, unknown model and
 * absent field all read false — the setting is off until the user turns it
 * on for this model.
 */
export function preserveReasoningFor(profiles: ModelProfiles | undefined, model: string): boolean {
  return profiles?.[model]?.preserveReasoning === true;
}
