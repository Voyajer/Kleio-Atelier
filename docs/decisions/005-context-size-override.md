# Decision 005: detected context size versus a manual override (stage 1.6 item 2)

## Context

`SettingsForm.tsx` had one context-size field and one persistence field,
`contextSize`, and this rule: fill the field from the probe's
`detectedContextSize` **only when the field is empty**, never overwrite what is
already there.

The bug follows mechanically. A settings file saved while pointing at one server
(the in-repo fake server reports `n_ctx: 16384`) carries `contextSize: 16384`.
On the next start that value is loaded into the field, so the field is **not**
empty, so the detection branch never runs. The stale number is indistinguishable
from a number the user typed, and it beats the real server forever. The only way
back was to notice, clear the field by hand and save again.

Two constraints shape the fix:

- **DESIGN.md §4** (line 82): _"llama.cpp's `/props` and `timings` may not be
  passed through. Always allow a manual context size."_ So the manual path must
  stay, and it must stay visibly manual.
- **Backwards compatibility is a hard requirement.** Files already on disk
  carry `contextSize`. Zod strips unknown keys, so a new field name cannot
  "just" be added — an old file must still load, and its value must not vanish.

A third fact about the schema: `contextSize` existed on `connectionConfigSchema`
and `persistedConfigSchema` as one flat optional positive integer, with no
per-model dimension.

## Decision

1. **Split the concept in two and name them so the difference is in the name.**
   - `detectedContextSize` stays where it already was, on `connectionStateSchema`
     (`packages/protocol/src/connection.ts`). It is **probe output**: always the
     latest reading from the server, never persisted, never a user choice.
     `contextSizeDetectionFailed` keeps meaning "the probe reached the server and
     read no usable size", which is distinct from "no probe yet".
   - `contextSizeOverride` is **new**, on `connectionConfigSchema` and
     `persistedConfigSchema`. It is present only because the user typed a value
     on purpose. Absent means "use whatever the server says".

   `contextSize` is **removed** from both schemas rather than kept as an alias.
   Keeping it would leave two fields that mean nearly the same thing, and the
   next reader would have to guess which one wins — the exact ambiguity that
   caused the bug. Removing it makes the compiler and the linter enumerate every
   reader, which is how the consumer list below was produced.

2. **One helper computes the effective size. Nothing else may.**
   `effectiveContextSize(config, detected)` in
   `packages/protocol/src/connection.ts` is exactly
   `config.contextSizeOverride ?? detected`. Both schemas live in the protocol
   package, so the helper can sit next to them and every package that is allowed
   to read either one (`core`, `ui`, `apps/desktop`) can use the same rule.
   DESIGN.md §3 keeps `protocol` importable by everyone and the core from the UI,
   so a protocol helper is the only place this rule can be written once without
   breaking an import boundary.

3. **Consumers found by grep, and how each is routed.** `contextSize` was read
   or written in exactly these places; each now names `contextSizeOverride` or
   goes through the helper:

   | Where                                                                  | Before                                           | After                                                                                                                                                      |
   | ---------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `packages/core/src/settings/settings-store.ts` `toConnectionConfig`    | spread `contextSize` into the live config        | spreads `contextSizeOverride`                                                                                                                              |
   | same file, `toPersistedConfig`                                         | wrote `contextSize`                              | writes `contextSizeOverride`; never writes anything detection-shaped                                                                                       |
   | `apps/desktop/src/main/settings-store.ts` `loadSettings`               | rebuilt the config from `contextSize`            | rebuilt from `contextSizeOverride`                                                                                                                         |
   | `apps/desktop/src/main/index.ts` `startupSettingsCommand`              | forwarded `contextSize`                          | forwards `contextSizeOverride`                                                                                                                             |
   | `packages/core/src/agent/agent-service.ts` `applySettings`             | forwarded `contextSize`                          | forwards `contextSizeOverride`                                                                                                                             |
   | `packages/ui/src/connection/fake-connection.ts` `applySettingsCommand` | forwarded `contextSize`                          | forwards `contextSizeOverride`                                                                                                                             |
   | `packages/ui/src/features/settings/SettingsForm.tsx`                   | `draft.contextSize` in, `config.contextSize` out | `draft.contextSizeOverride` in, `config.contextSizeOverride` out; the **field** shows `effectiveContextSize(...)` and the detection fill-in effect is gone |

   `detectContextSize()` in `openai-client.ts` is the producer, not a consumer,
   and is unchanged. No chat request sends a context size today, so there is no
   request-building consumer to route; when that lands it must call the helper.

4. **Old files: `contextSize` is migrated to an override, in code, in both
   stores.** `packages/protocol/src/connection.ts` gains
   `migratePersistedConfigSchema`, a Zod schema that ACCEPTS the legacy key and
   REJECTS a file that has both keys. Neither store relies on Zod to rename it:
   both call a real function, `migrateLegacyContextSize()`, that copies the value
   and deletes the legacy key, and both have tests that write an old file to disk
   and read it back. `persistedConfigSchema` itself stays strict, so the
   migration is an explicit step, not something Zod does quietly.

   The legacy value is treated as an **override**, not as something to discard,
   because we cannot know whether the user typed it or an older version filled it
   in from a probe. Discarding it would silently change the size Kleio uses;
   keeping it and labelling it manual is reversible and visible.

5. **A file with BOTH keys is corrupt, not "last one wins".** Zod would strip
   the unknown one and pick a winner by accident. `migratePersistedConfigSchema`
   rejects it, so the user hears about the bad file instead of getting a silently
   chosen number.

6. **The form shows the distinction, never the other way round.**
   - No override, a detected value: `Detected: N`.
   - An override in effect: `Using N (manual)`.
   - No override, detection failed: `Couldn't detect the context size. Enter it
     manually.` — unchanged, still not implying 0.
   - A `Use detected` button that clears the override. It is enabled whenever an
     override is in effect, so a stale manual value can be dropped even when the
     server reports nothing; the hint then says the detected value is unknown
     rather than pretending the manual one is still winning.

7. **Saving never invents an override.** An empty field produces no
   `contextSizeOverride` at all, and no code path writes a detected value into
   the persisted config. A round-trip test asserts the saved JSON has no
   context-size key when the field was never typed.

## Alternatives considered and rejected

- **Keep filling the field from detection when it is empty, and add a "reset"
  button.** Leaves one field carrying two meanings, so the bug class survives:
  any future code that writes into the field turns a detection into a fake
  user choice. Rejected.
- **Keep `contextSize` as a deprecated alias of `contextSizeOverride` on both
  schemas.** Two names for one thing, with precedence to document and no
  compiler help finding readers. The migration function handles old files, so
  the alias buys nothing. Rejected.
- **Store `detectedContextSize` in the settings file so it survives a restart.**
  It is a reading of a possibly-different server, not a preference; persisting
  it re-creates the stale value with extra steps. Rejected.
- **Make the override per-model, as DESIGN.md §4's model profile implies.**
  Out of scope for this item (see the note below). Rejected for now.

## The flat placement versus DESIGN.md §4 — recorded, not silently accepted

DESIGN.md §4 (lines 58-59) puts the context size on the **model profile**:
_"Model profile (per model per provider): context size, vision support,
sampling, thinking options, …"_. The implementation has always had it as one
flat field on the connection config, with no per-model dimension, and this item
does not change that: making it per-model means a new profile table, a UI to
edit per-model settings, and a migration that decides what a flat value means
for each model. That is a different item.

The consequence is stated here rather than left implicit: **today the manual
override applies to whichever model is selected, not to a specific model.** A
user who sets 4096 for model A and switches to model B gets 4096 on B too. The
detected value is not subject to this, because it is read from the server for
the current model on every probe. DESIGN.md is **not** amended; this decision
records the divergence and the item that would close it.

## Consequences

- `contextSize` no longer exists in the protocol. Any code still naming it fails
  to compile, which is the point.
- An existing settings file loads unchanged in behaviour for the user: the
  number they had keeps being used, now labelled `(manual)`, with a button to
  drop it.
- `detectedContextSize` on `connectionStateSchema` is unchanged in shape, so the
  probe, the events and the UI plumbing from item 1 are untouched.
- **Not verified in this environment:** a real Unsloth Studio server. The
  detection path is exercised against the in-repo `llamaCppProps` fixture
  (`n_ctx: 8192`) and the fake server's body (`n_ctx: 16384`) only.
