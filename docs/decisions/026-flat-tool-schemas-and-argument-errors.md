# 026 — Flat advertised tool schemas and actionable argument errors

Date: 2026-12-22
Status: Accepted

## Context

During live testing, the real Studio model (`Qwen4-35B-A3B`, loaded from Unsloth Studio at `http://localhost:8888/v1`) called the `terminal` tool repeatedly with an empty JSON object (`{}`). Each call failed validation and produced an unhelpful generic stub error.

The advertised `terminal` schema came from `z.toJSONSchema(terminalInputSchema)`, where `terminalInputSchema` is a Zod discriminated union over `action`. For this schema, the generated JSON Schema had a top-level `oneOf` (one branch per action), not a flat object with `type: "object"`, `properties`, and `required`. It also contained a `$schema` dialect key.

llama.cpp's OpenAI-compatible server and the Studio model path do not reliably handle that shape. The model could not infer the action field from the `oneOf` branches and emitted `{}` instead of a valid discriminated-union payload.

The advertised schema must therefore be a flat object that llama.cpp can constrain into a grammar, while validation still uses the existing strict Zod discriminated union.

## Decision

### (a) Flat advertised schema

Every advertised tool schema is a flat JSON object with:

- top-level `type: "object"`
- `properties`
- `required`
- no `$schema`

The registry derives this from an optional explicit `advertisedSchema` when present; otherwise it derives it from the Zod input schema and removes `$schema`. The production registry test verifies that every advertised tool schema has this shape.

The terminal tool now supplies an explicit `terminalAdvertisedSchema`: one flat object with `action` as an enum and all action-specific fields as optional properties. The actual runtime validation remains the existing `terminalInputSchema` discriminated union.

This keeps the model-facing schema simple and llama.cpp-friendly without weakening validation.

### (b) Descriptions match validation

The advertised descriptions were corrected so they agree with runtime validation:

- `cwd` is optional and only used by `open`; when omitted, the chat working folder is used.
- `terminalId` is OPTIONAL for `run`, `read`, `send_input`, `interrupt`, and `close` (stage 2g item 7): when omitted, the chat's single open terminal is the target; `run` with no open terminal opens one in the working folder (DESIGN.md:348). Ambiguous states (0 or 2+ terminals for a non-run action) refuse honestly. Unused by `open` and `list`.
- `command` is required for `run`.
- `text` is required for `send_input`.

The descriptions no longer imply that fields are globally required when they are only required for a subset of actions.

### (c) Actionable invalid-argument errors

The previous generic stub error has been replaced with two concrete messages:

- For `{}`:

  `Invalid arguments for "terminal": no arguments arrived (received {}).`

  followed by one line per valid action, including required fields and an example JSON payload.

- For a wrong or missing action:

  `Invalid arguments for "terminal": {zod issue text}. Valid actions for "terminal":`

  followed by the same action listing.

Single-object tools without an action union keep their own Zod text and do not receive an action listing.

The exact strings are pinned by tests in `packages/core/src/tools/tools.test.ts`.

### (d) Real Studio probe

`scripts/probe-real-studio-schema.mjs` sends one plain, non-streaming chat completion to the real Studio endpoint with the flat terminal parameters and asks the model to call `terminal` with action `open`. It prints the raw tool call and stops; it never executes a tool.

Run with the loaded model:

```sh
KLEIO_PROBE_MODEL=Qwen4-35B-A3B node scripts/probe-real-studio-schema.mjs
```

Observed result on 2026-12-22:

```text
POST http://localhost:8888/v1/chat/completions (model: Qwen4-35B-A3B)
...
name: terminal
arguments (raw): {"action":"open"}
arguments parse as JSON: true
arguments are an empty object: false
RESULT: the model sent real arguments.
```

The flat schema fixes the empty-object behaviour for the loaded model.

### (e) Scope

This decision covers schema advertisement and argument-error text only. It does not change:

- approval behaviour,
- tool execution semantics,
- markdown rendering,
- stage 3b presentation work,
- or the underlying strict validation schema.

## Why not the alternatives

1. **Keep the Zod-derived `oneOf` schema**

   Rejected because the real Studio/llama.cpp model repeatedly emitted `{}` rather than choosing an action branch.

2. **Remove `$schema` only**

   Rejected because the top-level `oneOf` remains the main model-facing obstacle; removing the dialect marker alone does not give the model a flat grammar.

3. **Relax runtime validation to match the flat schema**

   Rejected because the strict discriminated union still prevents invalid combinations such as `run` without `command` or `send_input` without `text`.

## Consequences

- The model receives a schema shape that llama.cpp can constrain and fill reliably.
- Invalid arguments now tell the model exactly which actions are valid and what an example call looks like.
- The registry test prevents future tools from accidentally advertising `$schema` or a non-object root schema.
- Tools with multiple actions should provide `actionUsage` examples so the model can recover from malformed calls without guessing.
