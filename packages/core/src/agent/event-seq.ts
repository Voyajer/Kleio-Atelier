import { coreEventSchema, type CoreEvent } from '@kleio/protocol';

/**
 * The ONE owner of a chat's `seq` counter (stage 1.6 item 7).
 *
 * `packages/protocol/src/events.ts` documents `seq` as a "Monotonic per-chat
 * sequence number, used to drop duplicates and reorder". That promise needs one
 * owner. Before this module there were two counters on one stream: the agent
 * service stamped its own per-chat counter on the events it emitted itself,
 * while `runTurn` kept a separate per-turn counter and its events were passed
 * straight through un-restamped. One chat's stream therefore interleaved two
 * sequences and repeated `seq` values across turns. Every event for a chat now
 * goes through a sink created here, which hands out 0, 1, 2, … with no repeats
 * and no gaps for the life of that chat.
 *
 * The counter is PER CHAT and HAND IN, never a module-level variable:
 * DESIGN.md §5 requires "The loop only emits events. No global state." One sink
 * lives in the chat's own state and `runTurn` receives it as an option, so a
 * turn cannot reach a global or start a counter of its own.
 *
 * The first `seq` is 0, matching the characterisation tests that pin a chat's
 * event sequence. Monotonicity and uniqueness are what matter, not the start.
 */
export interface EventSeqSink {
  /**
   * Stamp one event payload with this chat's identity and `seq`, validate it
   * against the protocol schema, and forward it. The payload's only job is the
   * event's own fields: it never sets `agentId`, `chatId` or `seq`.
   */
  emit(payload: EventPayload): void;
}

export interface ChatEventSinkOptions {
  /** The agent id stamped on every event (DESIGN.md §5). */
  agentId: string;
  /** The chat this sink belongs to. Its counter is independent of every other. */
  chatId: string;
  /** Where stamped events go. The desktop host forwards them over IPC. */
  forward: (event: CoreEvent) => void;
}

/**
 * `Omit` does not distribute over a union, so strip the identity fields per
 * member instead. The result is an event payload without agentId/chatId/seq.
 */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event's own fields, with the identity removed. */
export type EventPayload = DistributiveOmit<CoreEvent, 'agentId' | 'chatId' | 'seq'>;

/**
 * Create the single sink for one chat.
 *
 * Validation happens here rather than at each call site, so there is exactly
 * one way an event leaves the core and exactly one place it can be malformed —
 * a bad event fails at the producer instead of crossing the IPC boundary.
 *
 * SCOPE, stated honestly (stage 1.6 item 7): this owns the counter for everything
 * the CORE emits on a chat. The desktop main process still keeps its own
 * `syntheticSeq` (apps/desktop/src/main/core-process.ts) for the one event it
 * can produce without the core — "The core is not running". That counter cannot
 * be routed through this one: it lives in a DIFFERENT PROCESS and by definition
 * fires when the core is unavailable, so there is no core sink to hand it. The
 * two are therefore not mutually exclusive, and a synthetic seq 1 can coincide
 * with the core's first event on the same chat. Nothing reads `seq` today (the
 * UI switches on `type` only), so this is a recorded limitation rather than a
 * live defect; closing it needs a scheme that spans the process boundary, which
 * is a protocol change and out of this item's scope.
 */
export function createChatEventSink(options: ChatEventSinkOptions): EventSeqSink {
  const { agentId, chatId, forward } = options;
  let seq = -1;

  return {
    emit(payload: EventPayload): void {
      seq += 1;
      // Validate on the way out: a bad event should fail here, not in the UI.
      forward(coreEventSchema.parse({ ...payload, agentId, chatId, seq }));
    },
  };
}

/**
 * Stage 2b item 4: the registry of per-chat sinks, so EVERY core-emitted event
 * is stamped through the one owner of a chat's `seq`.
 *
 * Before this, only the events the agent service emitted itself and the ones
 * `runTurn` emitted through its handed-in sink went through a counter. The
 * approvals registry built its events with a hardcoded `seq: 0` and handed
 * them straight to the service's raw `emit`, so approval-requested / expired /
 * cancelled events carried a fake number and bypassed the counter entirely —
 * approval and turn events on one chat did NOT interleave in true emission
 * order (the limitation recorded in docs/STAGE-2A-REPORT.md §7).
 *
 * The registry hands out ONE sink per chat and memoises it, so a turn's sink
 * and an approval event for the same chat are numbered by the same counter
 * and arrive in emission order. Sinks are created LAZILY: an event for a chat
 * that has no state yet (a request can precede any chat event) still gets a
 * numbered, validated event instead of bypassing the scheme.
 *
 * The counter itself still lives in exactly one place — `createChatEventSink`
 * above — and per chat; this registry only guarantees one sink per chat.
 */
export interface ChatEventSinkRegistry {
  /** The chat's sink, created on first use. */
  sinkFor(chatId: string): EventSeqSink;
}

export function createChatEventSinkRegistry(options: {
  /** The agent id stamped on every event (DESIGN.md §5). */
  agentId: string;
  /** Where stamped events go. The desktop host forwards them over IPC. */
  forward: (event: CoreEvent) => void;
}): ChatEventSinkRegistry {
  const sinks = new Map<string, EventSeqSink>();
  return {
    sinkFor(chatId: string): EventSeqSink {
      const existing = sinks.get(chatId);
      if (existing) return existing;
      const created = createChatEventSink({
        agentId: options.agentId,
        chatId,
        forward: options.forward,
      });
      sinks.set(chatId, created);
      return created;
    },
  };
}
