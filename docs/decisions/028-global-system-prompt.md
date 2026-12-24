# 028-global-system-prompt.md

## Context

Stage 2g item 3: the user asked for a global system prompt that is sent as the FIRST message of every model request. This is to enable request-prefix caching (the server can cache the prompt prefix across turns). The user also specified that character cards will add their own system prompt ON TOP of this global one later, and that subagents will inherit it.

This decision records the layering semantics so future work (character cards, subagents) does not accidentally replace or conflict with the global prompt.

## Decision (a): the global system prompt is the FIRST message, always

The global system prompt from `config.systemPrompt` is unshifted onto the history as a `system`-role message before every model request. It is the very first message, before any character card prompt (which will be added later) and before the user's message.

This ordering is what makes prefix caching work: the server sees the same prefix (the global prompt) on every request, so it can cache that prefix and avoid reprocessing it.

**Why not the alternatives:**

- _Appending the global prompt after character prompts_: this would break prefix caching, because the cached prefix would include the character prompt, which changes per character. The whole point is to cache the GLOBAL prompt, which never changes across characters.
- _Merging the global and character prompts into one string_: this would make it impossible to tell which part came from where, and would complicate the layering logic when characters or subagents are added. Keeping them as separate messages preserves the layering structure.

## Decision (b): character cards add ON TOP, never replace

When character cards are implemented (later stage), their system prompt will be unshifted AFTER the global prompt, so the final message order is:

1. Global system prompt (from `config.systemPrompt`)
2. Character card system prompt (if any)
3. User message
4. ... history ...

The character prompt NEVER replaces the global prompt. It is always additive.

**Why not the alternatives:**

- _Character prompt replaces global_: this would violate the user's requirement that the global prompt is always present. The user might have important instructions in the global prompt (like "you are Kleio, running on Arch Linux") that should never be lost.
- _Character prompt prepends global_: this would put the character's identity before the user's global instructions, which could cause the model to prioritize the character over the user's explicit instructions. The user's global prompt should always have the highest priority.

## Decision (c): subagents inherit the global prompt

When subagents are implemented (later stage), they will inherit the global system prompt from the parent agent. This means:

- A subagent's first message will be the global system prompt, even if the subagent has its own character card or specific instructions.
- The subagent does NOT get a copy of the parent's character card prompt (unless explicitly designed to).

**Why not the alternatives:**

- _Subagent gets no global prompt_: this would break the user's expectation that the global prompt applies everywhere. The user set the global prompt for a reason (like "you are a local assistant on my Linux machine"), and that reason applies to subagents too.
- _Subagent gets the parent's full message stack_: this would be wasteful and could cause confusion. The subagent should only inherit the global prompt, not the parent's conversation history or character card.

## What this is NOT

- This is NOT a mechanism for the user to set per-character or per-subagent system prompts. That will be a separate feature.
- This is NOT a replacement for the existing `instructions` parameter in `RunTurnOptions`. The `instructions` parameter is still used for character cards (when implemented), and the global prompt is simply unshifted BEFORE it.
- This is NOT a guarantee that prefix caching will work. It only guarantees that the MESSAGE ORDER is correct for caching to work. Whether the server actually caches is up to the server's implementation.

## Consequences

- The global system prompt is always the first message, which is what prefix caching needs.
- Character cards (later) will add their prompt after the global prompt, preserving the layering.
- Subagents (later) will inherit the global prompt, so the user's global instructions apply everywhere.
- The `instructions` parameter in `RunTurnOptions` is still the mechanism for character cards, but the global prompt is unshifted before it, so the final order is: global, character, user.
- Tests will verify that the first message is the global prompt, that an empty prompt sends no system message, and that history and approvals are unaffected.

## Amendment (fix pass item 2, 2026-12-24): the empty-prompt rule is superseded

The "empty sends nothing" rule from Decision (a) and the Consequences above is
superseded by explicit user order (fix pass item 2). The three-way semantics of
the persisted `systemPrompt` setting are now:

- never saved (`systemPrompt` absent) → the built-in DEFAULT text
  (`DEFAULT_SYSTEM_PROMPT` in `packages/protocol/src/connection.ts`) is sent;
- saved empty (`systemPrompt` === '') → NO global/system layer is sent;
- saved non-empty → the saved value, verbatim.

The default-when-never-saved text lives in the protocol so the settings form
(ui) and the core share the same string character-for-character.

## Amendment (fix pass item 3, 2026-12-24): the two-layer system prompt

A built-in default AGENT prompt now sits in the request as the character layer,
immediately AFTER the global prompt:

- The constant is `DEFAULT_AGENT_SYSTEM_PROMPT`
  (`packages/core/src/agent/agent-service.ts`), exported from core. Its value is
  exactly `You are Kleio, the user's main assistant.`
- It is NOT user-configurable: no Settings field, no UI, no storage. It moves
  into the Kleio character card in stage 5.
- The GLOBAL prompt (Settings) remains the bottom layer for every agent and
  NEVER names the agent; the built-in default text does not name it either.
  Nothing in the code path injects an agent name into the global layer — the
  agent name lives only in the agent layer.
- Request order (decision 028's original ordering, now concrete): messages[0]
  is the global prompt (when present), messages[1] is the agent prompt, then
  the conversation. Tools are advertised in the request's `tools` field, as
  before — the two system layers precede the conversation messages and the
  tools field sits alongside.
- Layering lives in ONE place: `systemPromptLayersFor(config)` in
  `packages/core/src/agent/agent-service.ts` returns the ordered list
  `[global?] then [agent]`; `runTurn`'s `systemLayers` option unshifts them in
  order. Saved-empty global semantics (item 2) are preserved: when the user
  saved an empty prompt there is no global layer, and the agent layer is sent
  as the first — and only — system layer.
- Subagents (later) inherit both layers, like the global prompt.
