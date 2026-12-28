# 046 — Preserve-reasoning default ON, saved with the model (fix pass item 3)

## Status

Accepted — fix pass item 3, superseding the default in decision 031.

## Context

Decision 031 stored reasoning in the DB history always but sent it back only
when the per-model "preserve reasoning in history" profile setting was ON,
with the default OFF: an absent profile meant OFF (fail-closed).

That default proved wrong for the product. A model that thinks benefits from
seeing its own thinking on the next turn, and the user's expectation is that
what the model produced is available to it unless they turn it off. The
setting also had no user-facing surface: no Settings control wrote a model
profile, so the flag could only ever be set by editing the config file by
hand.

## Decision

1. **The default flips to ON.** A model with NO profile, and a profile with
   no `preserveReasoning` flag, now preserve: reasoning rides every request
   for that model. `preserveReasoningFor` and `resolveCapabilities` read the
   flag as `!== false` — only an explicit `false` turns preservation off.
2. **The setting is per-model and saved with the model.** The persisted
   config and the live `ConnectionConfig` gained
   `modelProfiles: Record<string, { preserveReasoning?: boolean }>` (optional
   on both, protocol `modelProfileSchema`). The Settings form (Models
   section) shows a "Preserve reasoning" checkbox bound to the currently
   selected model; saving writes
   `modelProfiles: { [modelId]: { preserveReasoning } }` for that model only.
   A draft with no model id carries no profile at all.
3. **The UI read is never gated.** Fix pass item 1 made `snapshotForUi`
   always carry stored reasoning; this decision does not change that. Only
   the model view (`snapshot()`) gates on the setting, through the injected
   getter at every snapshot (unchanged from 031).
4. **Fail-closed stays where the getter is absent.** The bare
   `createDbHistory` (no injected getter) still keeps no reasoning — the
   unit-level default of the getter itself is unchanged. The service-level
   default (item 1) is what the new tests exercise: an explicit off profile
   on one model never affects another model, whose reasoning is now sent.
5. **Decision 031's default-OFF text is historical.** Its sections describing
   the flag's default are superseded by this document; the rest of 031
   (typed parts, storage shape, the getter seam, the classifier) stands.

## Consequences

- A server that does not understand `reasoning_content` ignores it (the
  field is additive on the wire; decision 031's additive-field reasoning
  still holds), so the flip is invisible to old servers.
- Users who want the old behaviour check the box off in Settings; the value
  persists with the model profile and takes effect on the next request
  without a restart (the getter reads at every snapshot).
- The Settings form's save path now always writes the model profile for the
  selected model, so the toggle's state is never lost on save.

## Tests

- `packages/core/src/store/model-profiles.test.ts` — default ON, explicit
  off on one model does not touch another.
- `packages/core/src/settings/settings-store.test.ts` — the round trip of
  `modelProfiles` (carry, write, omit-when-empty).
- `packages/protocol/src/connection.ts` schema tests via the settings tests.
- `packages/ui/src/features/settings/settings.test.tsx` — the toggle
  defaults checked, writes `preserveReasoning: false`, reads back a saved
  profile, a blank model id carries no profile.
- `apps/desktop/src/core-host/db-history.test.ts` — reasoning is sent by
  default; an explicit off profile on the model stops it (HTTP body level).
- `apps/desktop/src/core-host/row-id-addressing.test.ts` — same at the
  service level, including a restart with the profile off.
