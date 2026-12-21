# Decision 013: terminal output is a normal protocol event; typed input is a separate never-logged command (stage 2c item 1)

## Context

STAGE-2.md Part 2c item 1 requires the terminal tab to see the shell's output
and the agent to be able to type into it. DESIGN.md's addendum fixes the
shape of the problem:

- "Coalesce by time (~30 ms) and by size, cap each batch, keep a BOUNDED RING
  BUFFER per terminal so a tab opened later can catch up from a cursor, and
  never let this stream delay chat events or the emergency stop."
- "Strip ANSI codes and prompt text from what the model sees. Keep colors in
  the tab."
- "Sudo is allowed but always asks… The password never appears in model-visible
  output, events or logs."

Three questions follow, and each has a wrong answer that looks reasonable:

1. **Where does the output stream travel?** A dedicated terminal channel would
   be "cleaner", but then the terminal stream would have its own ordering,
   its own drop policy, and its own path past the event sink — exactly the
   parallel path the addendum forbids ("never let this stream delay chat
   events"). The chat's event sink already guarantees one monotonic `seq`
   per chat and validates every payload; a second channel would duplicate
   that machinery and could interleave wrongly.
2. **How does a tab opened LATE catch up?** Replaying the whole ring on open
   is unbounded and racy; replaying nothing loses history. The addendum's own
   answer is a cursor: the ring keeps the raw bytes, the client holds a
   position, and "give me everything after N" is the only question asked.
3. **Where does typed input travel?** If input were an EVENT (or part of the
   output stream), a password typed during a sudo prompt would ride a channel
   that is logged, replayed and model-visible by construction. The addendum
   says the password must never appear in "model-visible output, events or
   logs" — so input cannot be an event at all.

## Decision

**Terminal output is a normal protocol event; typed input is a separate
command that is never logged, never an event, and never in history.**

- Output: the `terminal-output` event
  ([`events.ts`](../../packages/protocol/src/events.ts)) — `{ type,
  terminalId, cursor, chunk, truncated }` — travels through the chat's ONE
  event sink (`createChatEventSink`, event-seq.ts), stamped with the chat's
  single monotonic `seq` and validated there. It interleaves with turn and
  approval events on the same counter; the coalescer bounds how often it
  fires. Nothing about it is special-cased in the transport.
- The `cursor` is a per-terminal BYTE-sequence number owned by the bounded
  ring buffer ([`output-ring.ts`](../../packages/core/src/terminal/output-ring.ts)):
  `written()` is monotonic and never decreases, so a tab holding it can always
  ask for "everything after this". When the ring overflows it drops the
  OLDEST bytes and reports `truncated: true` for a read that falls behind the
  dropped region — an honest gap, never a silent partial replay. The newest
  chunk is never dropped (a single huge write stays held intact rather than
  being discarded while the ring reports an empty, un-truncated read).
- Coalescing ([`coalesce.ts`](../../packages/core/src/terminal/coalesce.ts)):
  batches flush on the TIME bound (~30 ms, `COALESCE_INTERVAL_MS`, through the
  injected scheduler — core never names `setTimeout`) or the SIZE bound
  (`COALESCE_MAX_BATCH_BYTES`, 64 KiB — a huge write flushes immediately).
  Empty batches never travel (the protocol requires a non-empty chunk).
- Input: the `terminal-input` command
  ([`commands.ts`](../../packages/protocol/src/commands.ts)) — `{ type,
  terminalId, text }` — written straight to the pty and recorded NOWHERE. No
  log, no event, no history. The command carries no `agentId`-relative
  semantics beyond the base envelope; the host writes it and forgets it. The
  no-leak property is structural, not a filter: the bytes never reach a
  channel that stores or replays them.
- The model's view is a SEPARATE read: `readForModel` returns the STRIPPED
  text (strip.ts — no ANSI, no OSC 133 markers, no prompt text). The raw
  bytes are kept for the tab; the stripped text is what the terminal tool
  (item 2) will return. The two views are derived from the same ring, so they
  cannot disagree about what the shell produced.

## Why not the alternatives

1. **A dedicated terminal event channel / separate seq.** Rejected above:
   duplicate ordering machinery, a path past the sink, and interleaving
   questions the addendum already answered ("never delay chat events" — the
   same sink, the same counter, is the answer).
2. **Replay the ring on tab open, no cursor.** Rejected: unbounded (a chatty
   shell's ring is 256 KiB per terminal) and racy (two opens race the ring's
   trim). The cursor is the addendum's own mechanism.
3. **Send input as an event with a "sensitive" flag.** Rejected: a flag is a
   filter, and filters fail (the sentinel test would catch it, but the right
   fix is never to put it on that channel). Input as a command keeps the
   property structural.
4. **Log input for debugging.** Rejected: the addendum's sudo rule makes any
   logging of input a leak vector. Debugging a terminal does not require
   keeping what the user typed.

## What this is NOT

- Not item 2 (the terminal tool): this decision covers the PROTOCOL shapes
  and the manager's emit path. The tool's waiting-on-marker behaviour is
  item 2.
- Not item 3 (sudo): the sudo seam (sudo.ts) is called on every chunk and the
  manager records the flag; the full behaviour (block agent input, tell the
  agent, pause timers, the sentinel test) is item 3. The input-lock API
  (`lockInput`/`unlockInput`, `TerminalInfo.inputLocked`) exists so item 3
  can act without touching the manager.
- Not a decision about the ring's SIZE (256 KiB) or the coalescer's numbers
  (30 ms / 64 KiB) beyond what the addendum fixes: those are documented
  constants, adjustable without a protocol change.

## Consequences

- The protocol gains one event and one command, both pinned by tests
  (protocol.test.ts: key-pinning, no stray keys, non-empty chunk/text, and a
  test that typed input stays OUT of the event channel).
- The manager emits through the chat's sink, so a terminal-output event
  carries the chat's `seq` and is validated by the same schema path as every
  other event (event-seq.ts).
- A tab that opens late calls `readSince(terminalId, cursor)` and gets the
  honest answer: the bytes, the current cursor, and `truncated` when the ring
  dropped something older.
- The stripped model view is a pure function of the ring's bytes
  (stripForModel), so item 2's tool can reuse it without new state.
- The desktop host writes typed input straight to the pty and never stores it
  (node-pty-host.ts), and the core-host bundle keeps node-pty external
  (vite.config.core-host.ts) so the addon is required at runtime, not bundled.
