import type { ChatMessage, ErrorCode } from '@kleio/protocol';

import type {
  ModelClient,
  StreamChunk,
  StreamUsage,
  ToolSpec,
  WireMessage,
} from '../model/client.js';
import { isAbortError, ModelError } from '../model/client.js';
import type { History, HistoryAppendMeta } from '../history/in-memory-history.js';
import type { PartialWriter } from '../store/partial-writer.js';
import type { EventSeqSink } from './event-seq.js';
import type { Guidance } from './guidance.js';
import { toWireMessages, type ToWireMessagesOptions } from './image-parts.js';
import { isAttachmentMime, type ToolImageRefPart } from '../store/parts.js';
import { normaliseRequestMessages } from './request-shape.js';
import {
  estimateRequestTokens,
  latestTurnStart,
  matchesPin,
  pruneToFit,
  type ContextBudget,
} from './context-budget.js';
import { applySummaryToMessages, safeCutIndex, type SummaryAnswer } from './compaction.js';
import type { ToolCall, ToolCallResult, ToolRegistry } from '../tools/tools.js';
import { noteMessageBody } from '../tools/note-marker.js';
import { toolCallSummary } from '../tools/tool-summary.js';
import {
  createStreamingLoopState,
  checkStreamingLoops,
  checkToolCallLoops,
  DEFAULT_LOOP_DETECTION_CONFIG,
  type LoopDetectionConfig,
  type LoopDetectionResult,
  type StreamingLoopState,
  type ToolCallHistoryEntry,
} from './loop-detection-integration.js';
import { trimLoopTail, isLoopMarked, LOOP_TRIM_MARKER } from './loop-trim.js';

/** How a turn ended. Mirrors `turn-finished` in the protocol. */
export type TurnResult =
  | 'done'
  | 'stopped'
  | 'error'
  | 'step-limit'
  | 'invalid-arguments-brake'
  | 'tool-loop'
  | 'loop-detected';

/**
 * Stage 2e item 3: the repeated-invalid-arguments brake. A model that keeps
 * sending invalid arguments for the SAME tool is stuck; after this many
 * CONSECUTIVE invalid-arguments results for one tool ACROSS STEPS in one turn
 * the turn ends as a normal stop-with-notice (never an error event). Any other
 * result (a success, a denial, a different tool) resets the count.
 */
export const MAX_CONSECUTIVE_INVALID_ARGS = 3;

/**
 * Stage 4 follow-up item 4: the visible notice a plain user stop carries.
 * The stop is the user's own doing, but the reply still ends incomplete, so
 * the event says plainly what happened instead of leaving the UI to explain
 * it with the restart text. A stop-with-notice, like every other early end.
 */
export const USER_STOP_NOTICE = 'Stopped — you pressed Stop, so the reply was cut short.';

/** The visible notice text the brake's turn-finished carries. */
export const INVALID_ARGS_BRAKE_NOTICE =
  'Stopped after 3 consecutive invalid tool arguments. The model may be stuck; try rephrasing the request or starting a new turn.';

/** The "not run" text for a call the brake skipped (pinned by tests). */
export const BRAKE_SKIPPED_TEXT = 'Not run: stopped after repeated invalid arguments.';

/**
 * Stage 3D item 3: the "not run" text for a call the tool-loop detector
 * skipped. Pinned by tests so every skipped call reads the same.
 */
export const TOOL_LOOP_SKIPPED_TEXT = 'Not run: Kleio stopped a repeating tool call.';

/**
 * Stage 3D item 2: the visible notice a text-loop stop carries, mirroring the
 * brake's stop-with-notice path (stage 2e item 3).
 */
export const TEXT_LOOP_NOTICE = 'Stopped a repeating reply.';

/**
 * Stage 3D item 3: the visible notice a tool-loop stop carries.
 */
export const TOOL_LOOP_NOTICE = 'Stopped a repeating tool call.';

/** Default step limit (DESIGN.md §5 / STAGE-2.md item 2: `maxSteps = 50`). */
export const DEFAULT_MAX_STEPS = 50;

/**
 * Stage 4b item 4: the summary compaction for one turn. The turn asks the
 * caller for a summary of the oldest messages when the budget says the
 * request still does not fit after pruning; the caller may answer with a
 * STORED summary (no model call) or ask the model (`summarise`). The result
 * replaces the covered messages in the REQUEST copy only — the stored
 * history is never touched.
 */
export interface TurnCompaction {
  /**
   * The stored summary to reuse when it is still usable (every covered row
   * still present in the request). Absent means no stored summary.
   */
  stored?: { summary: string; coveredRowIds: readonly string[] };
  /**
   * Ask the caller's model for a summary of `covered` (the oldest messages,
   * up to the cut). Resolves `{ok: true, summary}` on success, `{ok: false}`
   * on failure — the turn then rides UNCOMPACTED and reports the failure
   * through `onCompactionFailure`. Never throws.
   *
   * `signal` is the TURN's abort signal (stage 4b fix pass item 3): the user's
   * Stop must cancel a running summarising call, so the signal rides all the
   * way down to the summarising request — not a throwaway AbortController.
   */
  summarise(covered: ChatMessage[], signal: AbortSignal): Promise<SummaryAnswer>;
  /**
   * Report that a summarising call failed (the plain "could not summarise"
   * notice). Absent means the caller reports it elsewhere (the service does).
   */
  onCompactionFailure?: (problem: string) => void;
  /**
   * Announce that a compaction happened (the stored summary was reused, or a
   * fresh one was stored). The service uses it to write the short chat note
   * where the compaction happened. Absent means no note.
   */
  onCompacted?: (info: { summary: string; reused: boolean }) => void;
}

export interface RunTurnOptions {
  client: ModelClient;
  history: History;
  /**
   * Stage 3D item 3: the tool-call history of this turn so far (earlier
   * steps first). The tool-loop detector runs on this PLUS the current
   * step's calls, so a repeating pattern that spans steps is caught. Built
   * by `runTurn`; absent means no history (a first step or a caller that
   * does not track it).
   */
  toolCallHistory?: ToolCallHistoryEntry[];
  /**
   * Stage 3D item 5: the loop detection settings for this turn. Absent
   * means the defaults (enabled, cap 10000 reasoning chars) — the exact
   * pre-3d behaviour for callers that do not pass settings.
   */
  loopConfig?: LoopDetectionConfig;
  /**
   * The chat's stored identity (stage 3a item 2): the DB history stamps it
   * on every message row's `turn_id`, and the service passes it so one
   * turn's rows are queryable as a unit. Optional — an in-memory history
   * ignores it — so every existing caller is unaffected.
   */
  turnId?: string;
  model: string;
  temperature?: number;
  /** System instructions prepended to the history for this request only. */
  instructions?: string;
  /**
   * Fix pass item 3: the ORDERED system prompt layers for this request
   * (decision 028's amendment): the global prompt (Settings, when present)
   * FIRST, then the built-in agent layer. Unshifted onto the history in the
   * given order, so messages[0] is the first layer and the conversation
   * follows. Takes precedence over `instructions` when both are present —
   * `instructions` is the legacy single-layer shape kept for direct callers.
   */
  systemLayers?: string[];
  messageId: string;
  /**
   * The ONE place that stamps this chat's identity and `seq` (stage 1.6 item 7,
   * DESIGN.md §5 "The loop only emits events. No global state."). The turn emits
   * payloads and never numbers them itself: an earlier version kept `let seq = 0`
   * in this module's closure, so a chat's stream interleaved two counters and
   * repeated `seq` values across turns. Passing the sink IN is what keeps the
   * counter per-chat and handed in rather than global.
   */
  sink: EventSeqSink;
  signal: AbortSignal;
  /**
   * The tools this turn's model request advertises and its tool phase runs
   * (stage 2b item 2). Absent means a text-only turn — the stage-1 shape,
   * unchanged.
   */
  tools?: ToolRegistry;
  /**
   * The guidance/queue hook (STAGE-2.md item 2, DESIGN.md §5 "A per-chat
   * controller handles guide / queue / interrupt"). Checked at every step
   * boundary: whatever the user queued arrives as a user-role message before
   * the next model call. Absent means no guidance — also unchanged.
   */
  takeGuidance?: Guidance['takeGuidance'];
  /** Step limit. Defaults to DEFAULT_MAX_STEPS (50). */
  maxSteps?: number;
  /**
   * Stage 3a item 3 (decision 032): the streaming partial writer. When the
   * service hands one in (the DB-backed path), the loop feeds it every
   * streamed chunk, adopts the tool_calls message before the tool phase,
   * and finalises it at the turn's end. Absent means no crash-safety
   * partials — the in-memory path, unchanged.
   */
  partial?: PartialWriter;
  /**
   * Stage 3c item 4 (decision 045): the wire-format options for image
   * parts. `vision` decides whether image attachments are sent as OpenAI
   * `image_url` parts at all; `readAttachmentBytes` + `chatId` read the
   * stored image files (injected, decision 008: the core never touches
   * Node fs). ABSENT means the turn is text-only: every message rides as
   * plain string content, the exact pre-3c shape.
   */
  wire?: ToWireMessagesOptions;
  /**
   * Stage 4b item 3: the context budget for this turn. When present, the
   * request copy is pruned to fit (old images dropped first, then old tool
   * outputs shortened) before EVERY model step — the conversation grows with
   * each tool phase, so the check re-runs per step. Absent means no budget:
   * nothing is pruned (the honest "cannot estimate against nothing" case).
   * The STORED history is never touched — only the request copy.
   */
  contextBudget?: ContextBudget;
  /**
   * Stage 4b item 4: the summary compaction for this turn. When present and
   * the budget says the request still does not fit AFTER pruning, the OLDEST
   * messages (up to the latest turn) are summarised with `client` and the
   * summary rides IN PLACE of the covered messages, after the system layers,
   * labelled as a record (compaction.ts). The STORED history is never
   * touched — only the request copy. A failed summarising call is reported
   * through `onCompactionFailure` and the request rides UNCOMPACTED (the
   * history stays as-is). Absent means no compaction: pruning alone applies.
   */
  compaction?: TurnCompaction;
  /**
   * Stage 4b fix pass item 4: the stored row ids this chat removed from the
   * context ("remove from context" — the message stays in the history, the
   * request copy leaves it out). The removal is a MARK, never a delete, and
   * undoing it re-rides the message. Absent means nothing was removed.
   */
  removedContextRowIds?: readonly string[];
  /**
   * Stage 4 item 1: the resolved preserve-reasoning setting for this turn.
   * Passed straight to the model client as `preserveThinking` /
   * `chatTemplateKwargs`. Absent means the caller has no answer — the client
   * then omits the field rather than guessing.
   */
  preserveThinking?: boolean;
  /** Extra chat-template kwargs for this turn (stage 4 item 1). */
  chatTemplateKwargs?: Record<string, unknown>;
}

/** The assistant message reported by `message-completed`. */
interface CompletedMessage {
  id: string;
  role: 'assistant';
  content: string;
  /** Only present when the model actually reasoned; absent stays absent. */
  reasoning?: string;
  /**
   * Stage 2g item 11: the model step this message belongs to (0-based). One
   * assistant message per model step is the design's shape (DESIGN.md storage
   * addendum); the field lets the UI group a step's own reasoning, text and
   * tool lines. Display-only: it never changes what is stored or sent.
   */
  step?: number;
  /**
   * Decision 043 (fix pass item 1): the STORED row id (`messages.id`) of the
   * message this event introduces, so the bubble is addressable (edit /
   * delete / regenerate / branch / swipe / markdown toggle) the moment it
   * appears, with no reload. ABSENT when the history has no row to name (the
   * in-memory history) — exactly how the UI knows the message is not yet
   * addressable.
   */
  rowId?: string;
}

/** What the model produced during one step, plus what the server said about it. */
interface TurnOutput {
  text: string;
  reasoning: string;
  /**
   * Tool calls the model asked for, in completion order (decision 010: the
   * client emits each call once, fully concatenated).
   */
  toolCalls: Extract<StreamChunk, { kind: 'tool-call' }>[];
  /** The stream's return value: `undefined` when the server reported no usage. */
  usage: StreamUsage | undefined;
}

/**
 * The events one turn can emit, one method per event shape.
 *
 * The `seq` is stamped by the SINK the turn was handed (stage 1.6 item 7), so
 * this layer cannot number its own events — which is exactly the bug the sink
 * closes. DESIGN.md section 5: "The loop only emits events. No global state."
 * One method per event is also what keeps every helper in this module down to
 * a single responsibility.
 */
interface TurnEvents {
  /** The turn is about to talk to the model. */
  streaming(): void;
  /** The turn was stopped at the user's request. */
  stopped(): void;
  /** A failure the user must see, with the code the UI special-cases on. */
  failed(code: ErrorCode, message: string, retryable: boolean): void;
  /**
   * Item 2 (fix pass): the step the deltas belong to. A turn runs the model
   * in steps and every step's text rides the turn's ONE message id, so the
   * UI cannot tell text written BEFORE a tool call from text written AFTER
   * it without the step. Absent on a caller that cannot say (an older core):
   * the UI then keeps its previous placement.
   */
  textDelta(text: string, step: number | undefined): void;
  reasoningDelta(text: string, step: number | undefined): void;
  /** The assistant reply is complete and has been stored. */
  messageCompleted(message: CompletedMessage): void;
  /** How the turn ended, with the usage report and optional notice. */
  finished(result: TurnResult, usage: StreamUsage | undefined, notice?: string): void;
  /** Ends the turn lifecycle: idle after a reply, stopped after a stop. */
  trailingStatus(result: TurnResult): void;
  /** Stage 2b item 5: a tool call is starting (the UI line goes pending). */
  toolCallStarted(call: ToolCall, step: number): void;
  /** Stage 2b item 5: how one tool call ended (the UI line shows its status). */
  toolCallFinished(call: ToolCall, result: ToolCallResult): void;
}

/**
 * Build this turn's emitters over the chat's ONE sink.
 *
 * Each method owns exactly one event and carries no `seq` of its own: the sink
 * stamps the identity and the number, so every event on this chat — including
 * the ones from inside this turn — shares a single monotonic counter (stage
 * 1.6 item 7).
 */
function createTurnEvents(options: RunTurnOptions): TurnEvents {
  const { messageId, sink } = options;

  return {
    streaming(): void {
      sink.emit({ type: 'status', status: 'streaming' });
    },
    stopped(): void {
      sink.emit({ type: 'status', status: 'stopped' });
    },
    failed(code: ErrorCode, message: string, retryable: boolean): void {
      sink.emit({ type: 'error', code, message, retryable });
    },
    // Item 2 (fix pass): the step is a parameter, never a closed-over field —
    // the turn's one events object is shared by the model phase and the tool
    // phase, and a stale step there would misplace a line. Absent stays
    // absent (an older core's event shape is the honest fallback).
    textDelta(text: string, step: number | undefined): void {
      sink.emit({
        type: 'text-delta',
        messageId,
        text,
        ...(step !== undefined ? { step } : {}),
      });
    },
    reasoningDelta(text: string, step: number | undefined): void {
      sink.emit({
        type: 'reasoning-delta',
        messageId,
        text,
        ...(step !== undefined ? { step } : {}),
      });
    },
    messageCompleted(message: CompletedMessage): void {
      sink.emit({ type: 'message-completed', message });
    },
    finished(result: TurnResult, usage: StreamUsage | undefined, notice?: string): void {
      sink.emit({
        type: 'turn-finished',
        messageId,
        reason: result,
        // Absent stays absent, never zeros (DESIGN.md section 4).
        ...(usage ? { usage } : {}),
        // Stage 2e item 3: the brake's visible notice rides the finish event.
        ...(notice !== undefined ? { notice } : {}),
      });
    },
    trailingStatus(result: TurnResult): void {
      sink.emit({ type: 'status', status: result === 'stopped' ? 'stopped' : 'idle' });
    },
    toolCallStarted(call: ToolCall, step: number): void {
      // Stage 2b item 5: the collapsed tool line appears as soon as the call
      // starts, so a slow approval wait or a long tool run is visible. The
      // summary is a short digest of the key input, never a payload.
      // Item 2 (fix pass): the step rides the event — the UI places the line
      // against the step's text bubble, so text written after the call lands
      // BELOW it even though the whole turn streams one message id.
      sink.emit({
        type: 'tool-call-started',
        callId: call.id,
        tool: call.name,
        summary: toolCallSummary(call),
        arguments: call.arguments,
        step,
      });
    },
    toolCallFinished(call: ToolCall, result: ToolCallResult): void {
      sink.emit({
        type: 'tool-call-finished',
        callId: result.callId,
        tool: result.toolName,
        status: result.status,
        // The full input and output ride the finished event for the expanded
        // detail. The UI renders them as plain text only (never HTML), which
        // is what keeps the untrusted-data framing honest. `call` is handed
        // in because the registry's result carries no arguments text.
        arguments: call.arguments,
        output: result.output,
        // Stage 2d fix item 4: the note rides the finished event so the chat
        // can SHOW what the result carried — a rule-covered run's visible
        // "ran under rule X" line (stage 2d scenario c) or the user's own
        // approval note. Without it the note only ever reached the history
        // (the marked user-role message), never the window.
        ...(result.note !== undefined ? { note: result.note } : {}),
      });
    },
  };
}

/**
 * The messages for this request: the history plus the per-request system
 * layers when there are any. The history itself is never modified — the
 * layers belong to this request only.
 *
 * Fix pass item 3: `layers` is the ordered system prompt stack (global first,
 * agent second — decision 028's amendment). Each non-empty layer becomes one
 * `system` message, unshifted in order so the FIRST layer ends up at
 * messages[0]. `instructions` is the legacy single-layer shape: when layers
 * are present they win, otherwise it behaves exactly as before.
 *
 * Part A item A3 (decision 044): the sequence is repaired with
 * {@link normaliseRequestMessages} BEFORE the layers are prepended, so a
 * deletion that left two user messages, two assistant messages, a leading
 * assistant message or an orphan tool result in the stored history produces a
 * request the server accepts. The stored rows and the UI view are NOT changed —
 * the repair works on a copy, for this request only.
 */
export function initialMessages(
  history: History,
  layers: string[],
  instructions?: string,
): ChatMessage[] {
  const messages: ChatMessage[] = normaliseRequestMessages(history.snapshot());

  // Stage 3D item 4: Trim the repeating tail from loop-marked messages before
  // sending to the model. The stored row keeps the full text; only the request
  // is trimmed, so the screen and the history keep what was shown.
  const trimmedMessages = messages.map((message) => {
    if (message.role !== 'assistant' || typeof message.content !== 'string') {
      return message;
    }
    if (!isLoopMarked(message.content)) {
      return message;
    }
    // The marker is at the end; trim the repeating tail before it.
    const markerIndex = message.content.lastIndexOf(LOOP_TRIM_MARKER);
    if (markerIndex < 0) {
      return message;
    }
    const beforeMarker = message.content.slice(0, markerIndex).trimEnd();
    const trimmed = trimLoopTail(beforeMarker);
    return { ...message, content: trimmed };
  });

  // Unshift in reverse so the first layer lands at index 0.
  for (const layer of [...layers].reverse()) {
    if (layer.length > 0) {
      trimmedMessages.unshift({ role: 'system', content: layer });
    }
  }
  if (layers.length === 0 && instructions !== undefined && instructions.length > 0) {
    trimmedMessages.unshift({ role: 'system', content: instructions });
  }
  return trimmedMessages;
}

/**
 * Stage 4b item 4: apply the summary compaction to the request copy.
 *
 * The order (DESIGN.md "Compaction"): drop old screenshots, shorten old tool
 * output (pruneToFit), THEN summarise. The covered range is everything before
 * the latest turn; the summary rides AFTER the system layers in place of the
 * covered messages, labelled as a record.
 *
 * Fix item 1: the STORED summary is tried FIRST, whatever the budget says.
 * `/compact` summarises on demand "regardless of the budget" (compaction.ts),
 * so once a summary exists it must ride the next request in place of the rows
 * it covers — a request that happens to FIT must not send the full history
 * while the context panel shows it as summarised. The reuse stays honest:
 * when the covered rows are no longer all present (a delete/edit during the
 * chat), a pinned row in the range still rides, or the stored summary does
 * not fit the budget, the caller falls through to the budget-gated paths
 * below.
 *
 * Without a stored summary the budget rules the rest: when the request does
 * not fit AFTER pruning, a fresh summary is made (the fresh-summary path);
 * when it fits, it rides uncompacted. On a failed summarising call the
 * request rides UNCOMPACTED and the failure is reported through
 * `onCompactionFailure` — the history stays as-is, exactly like the pruning
 * path.
 *
 * Returns the (possibly compaction-applied) messages. The input array is
 * never mutated.
 */
async function applyCompaction(
  messages: ChatMessage[],
  budget: ContextBudget,
  compaction: TurnCompaction,
  signal: AbortSignal,
): Promise<ChatMessage[]> {
  // Stage 4b item 6 fix: a pin is never PRUNED nor SUMMARISED (commit
  // 1c6374a). A pinned message must ride the request even when the oldest
  // messages are covered by a summary — so a stored summary never covers a
  // pinned row, and a fresh summary covers everything EXCEPT the pinned rows.
  const pins = budget.pinned;
  const limit = budget.size - budget.replyReserve - budget.largeToolResultReserve;

  // ---- Fix item 1: the stored summary rides FIRST, regardless of budget. ----
  // A stored summary: reuse it when every covered row is still present and
  // the request FITS with it. A pinned message in the covered range does NOT
  // stop the reuse (stage 4b fix pass item 2): the summary is a record of
  // the older conversation, and the pinned rows still ride — the summary
  // replaces the covered rows it can, the pinned ones stay (matchesPin skips
  // them, so a pin is never swallowed by a reused summary either).
  const stored = compaction.stored;
  if (stored !== undefined && stored.coveredRowIds.length > 0) {
    const coveredRows = messages.filter(
      (message) =>
        message.rowId !== undefined &&
        stored.coveredRowIds.includes(message.rowId) &&
        !matchesPin(message, pins),
    );
    if (coveredRows.length > 0) {
      const replaceableIds = stored.coveredRowIds.filter(
        (rowId) =>
          !messages.some((message) => message.rowId === rowId && matchesPin(message, pins)),
      );
      const replaced = applySummaryToMessages(messages, stored.summary, replaceableIds);
      if (replaced !== undefined) {
        // Stage 4b fix pass item 2: reuse ONLY when the request fits WITH
        // the stored summary. When it still does not fit, a NEW summary is
        // made that INCLUDES the newer messages (the fresh-summary path
        // below) — a chat can compact more than once.
        const fits = estimateRequestTokens(replaced) <= limit;
        if (fits) {
          // The stored summary rides — prune the RESULT so a reused summary
          // never ships an over-budget request either.
          return pruneToFit(replaced, budget).messages;
        }
        // Still over: fall through to a fresh summary INCLUDING the newer
        // messages. The caller discards the stale stored row on save.
      }
    }
    // The stored summary is stale (a covered row is gone) or unusable: fall
    // through to the budget-gated paths below.
  }

  // ---- No usable stored summary: the budget decides the rest. ----
  const pruned = pruneToFit(messages, budget);
  if (!pruned.stillOverBudget) return pruned.messages;

  // A fresh summary: the oldest messages up to the cut (never the latest
  // turn, never a pinned row). Nothing safe to cover means nothing to
  // summarise — and a covered slice with NO row ids (only system layers, or
  // only pinned rows) has nothing addressable to replace, so the summarising
  // call is NOT made: that is "nothing to cover", not a failed call, and the
  // failure notice must not fire for it.
  const coveredAt = (index: number): ChatMessage[] =>
    coveredSlice(pruned.messages, index).filter((message) => !matchesPin(message, pins));
  // Fix item 3: the previous exchange is NOT kept verbatim however large.
  // The standard cut keeps it; when the request would STILL be over budget
  // after summarising at the standard cut, the cut moves FORWARD over the
  // previous exchange (its user message and everything after it, up to the
  // latest turn) and that exchange is summarised too. A pinned row inside
  // the widened range still rides (the pin filter inside `coveredAt`).
  const cut = safeCutIndex(pruned.messages);
  if (cut === undefined) return pruned.messages;
  let covered = coveredAt(cut);
  if (covered.length === 0 || coveredRowIdsOf(covered).length === 0) {
    return pruned.messages;
  }

  // Fix item 3: the previous exchange is NOT kept verbatim however large.
  // Summarise at the standard cut; when the request STILL does not fit WITH
  // that summary, the cut widens FORWARD to the latest turn's start — the
  // previous exchange (everything between the standard cut and the latest
  // turn) is summarised TOO in one more call instead of riding verbatim. A
  // pinned row inside the widened range still rides (the pin filter inside
  // `coveredAt`).
  let answer = await compaction.summarise(covered, signal);
  if (!answer.ok) {
    // Failure: say so plainly (the caller reports it) and ride uncompacted.
    compaction.onCompactionFailure?.(
      'Could not summarise the older conversation — it is unchanged.',
    );
    return pruned.messages;
  }
  let replaced = applySummaryToMessages(pruned.messages, answer.summary, coveredRowIdsOf(covered));
  if (replaced !== undefined && estimateRequestTokens(replaced) > limit) {
    // Still over WITH the summary: widen the cut to the latest turn's start
    // and summarise the wider range (one more call — the previous exchange is
    // summarised too, never kept verbatim).
    const widened = previousExchangeCut(pruned.messages, cut);
    if (widened !== undefined && widened !== cut) {
      const widenedCovered = coveredAt(widened);
      if (widenedCovered.length > 0 && coveredRowIdsOf(widenedCovered).length > 0) {
        const widenedAnswer = await compaction.summarise(widenedCovered, signal);
        if (widenedAnswer.ok) {
          answer = widenedAnswer;
          covered = widenedCovered;
          replaced = applySummaryToMessages(
            pruned.messages,
            answer.summary,
            coveredRowIdsOf(covered),
          );
        }
      }
    }
  }
  if (replaced === undefined) return pruned.messages;
  compaction.onCompacted?.({ summary: answer.summary, reused: false });
  return replaced;
}

/**
 * The covered slice: every message strictly BEFORE the cut index (the cut is
 * exclusive — the message AT the cut is never covered).
 */
function coveredSlice(messages: readonly ChatMessage[], cut: number): ChatMessage[] {
  return messages.slice(0, cut);
}

/**
 * Fix item 3: the widened cut for the "still over budget" case — the START
 * of the LATEST TURN, so the PREVIOUS EXCHANGE (everything between the
 * standard cut and the latest turn) is summarised TOO instead of riding
 * verbatim.
 *
 * The standard cut ({@link safeCutIndex}) sits at the previous exchange's
 * user message, so that exchange rides after the summary. When the request
 * is still over budget WITH the summary, the widened cut moves FORWARD to
 * the latest turn's user message: the cut is EXCLUSIVE, so everything
 * strictly before it — the previous exchange included — becomes covered.
 * The widened cut is always STRICTLY GREATER than the standard cut and at
 * or below the latest turn's start, so the current turn is never covered.
 *
 * A tool step that opens the latest turn is dragged in whole (the same
 * never-split rule {@link safeCutIndex} uses), so a call is never separated
 * from its result. Returns undefined when there is nothing to widen over
 * (the standard cut already sits at the latest turn).
 */
function previousExchangeCut(messages: readonly ChatMessage[], cut: number): number | undefined {
  const latestStart = latestTurnStart(messages);
  // The standard cut already sits at the latest turn: nothing more to cover.
  if (latestStart <= cut) return undefined;
  // Grow the widened cut backward over any tool step that opens the latest
  // turn (a `tool` result whose `tool_call_id` answers a call on the
  // assistant message just before it drags that message in — never split a
  // call from its results).
  let widened = latestStart;
  let grew = true;
  while (grew) {
    grew = false;
    for (let index = widened - 1; index >= 1; index -= 1) {
      const message = messages[index];
      const before = messages[index - 1];
      if (message === undefined || before === undefined) break;
      const answersCall =
        message.role === 'tool' &&
        message.tool_call_id !== undefined &&
        before.role === 'assistant' &&
        before.tool_calls !== undefined &&
        before.tool_calls.some((call) => call.id === message.tool_call_id);
      if (!answersCall) break;
      widened = index - 1;
      grew = true;
    }
  }
  return widened > cut ? widened : undefined;
}

/**
 * The row ids of a covered slice. A message with no row id (the in-memory
 * path) contributes none — `applySummaryToMessages` then refuses to replace
 * anything, which is exactly the "nothing is addressable, nothing is
 * replaced" rule.
 */
function coveredRowIdsOf(covered: readonly ChatMessage[]): string[] {
  const ids: string[] = [];
  for (const message of covered) {
    if (message.rowId !== undefined) ids.push(message.rowId);
  }
  return ids;
}

/**
 * Decide how a failed turn ended and emit what the user must see.
 *
 * STAGE 1.6 ITEM 7 — the condition, stated precisely, and why:
 *
 *     `signal.aborted || isAbortError(error)`  →  STOPPED
 *     otherwise                                →  ERROR
 *
 * `signal.aborted` is the PRIMARY evidence and it wins. The abort signal is the
 * user's intent, recorded at the moment they pressed Stop; it does not depend on
 * how the client happened to reject. `isAbortError` is the SECONDARY evidence,
 * kept for a client that aborts its own request without the caller's controller
 * ever being aborted — a timeout, or a transport that rejects with an
 * `AbortError` of its own.
 *
 * THE RACE, and the decision: a GENUINE error that lands AFTER the user pressed
 * Stop is reported as `stopped`, because the user's intent wins. The abort is
 * already on record, so there is no way to tell "the abort caused this failure"
 * from "the failure coincided with the abort" — and the distinction does not
 * matter to the user, who asked for the turn to end. Reporting an error there
 * would show a failure banner and a Retry button for a turn the user chose to
 * abandon, and would drop the partial text they were allowed to keep.
 *
 * The result is also what decides history persistence (stage 1.6 item 6): a
 * STOP keeps whatever the model had produced — the user asked for the stop, so
 * the partial text is real content — while an ERROR drops it. Because a
 * post-Stop failure is now a stop, the partial is KEPT and no failure is
 * reported; `recordReply` hangs off the same value, so the two rules cannot
 * drift apart.
 *
 * Stage 2b item 4: this classifies MODEL-phase failures. The tool phase uses
 * the same rule through `classifyToolPhaseFailure` below: a failure (or a
 * throw) that lands after the user pressed Stop is a STOP, never an error.
 */
function classifyFailure(error: unknown, signal: AbortSignal, events: TurnEvents): TurnResult {
  // Order matters for readability only: both operands are side-effect free.
  if (signal.aborted || isAbortError(error)) {
    events.stopped();
    return 'stopped';
  }
  // A `ModelError` carries a code and retryability the UI can act on. Anything
  // else is `unknown` and not retryable: we cannot promise a retry will help.
  const model = error instanceof ModelError;
  events.failed(
    model ? error.kind : 'unknown',
    error instanceof Error ? error.message : String(error),
    model ? error.retryable : false,
  );
  return 'error';
}

/**
 * The tool phase's failure classification (stage 2b item 4, second half).
 *
 * Same rule as the model phase, stated for the tool phase: the abort signal is
 * the user's intent and it wins. A tool that fails or throws AFTER the user
 * pressed Stop reports `stopped` — no error banner, no Retry for a turn the
 * user abandoned. A tool failure with no abort is an error event, and the
 * `retryable: false` shape matches the model phase's non-ModelError case.
 *
 * `tools.run` never throws by contract, so this only fires on a contract
 * violation or an infrastructure failure around the registry; it exists so a
 * violation is reported honestly instead of crashing the turn.
 */
function classifyToolPhaseFailure(
  error: unknown,
  signal: AbortSignal,
  events: TurnEvents,
): TurnResult {
  if (signal.aborted || isAbortError(error)) {
    events.stopped();
    return 'stopped';
  }
  events.failed('unknown', error instanceof Error ? error.message : String(error), false);
  return 'error';
}

/**
 * Record one chunk and stream it on. Text and reasoning are accumulated
 * separately so the UI can paint while the model is still talking.
 *
 * Stage 2b: a `tool-call` chunk is NOT streamed to the UI and NOT accumulated
 * as text. The loop's tool phase owns completed calls (they arrive from the
 * client already concatenated, decision 010); accumulating one here would
 * either crash on the missing `text` field or leak raw JSON into the reply.
 * It is recorded on the output for the tool phase.
 *
 * Item 2 (fix pass): every delta carries the step it belongs to, so the UI
 * can place the step's text against the step's tool lines — the whole turn
 * streams ONE message id, and without the step the UI could not tell text
 * written before a tool call from text written after it.
 */
function applyChunk(
  chunk: StreamChunk,
  output: TurnOutput,
  events: TurnEvents,
  step: number | undefined,
): void {
  if (chunk.kind === 'text') {
    output.text += chunk.text;
    events.textDelta(chunk.text, step);
    return;
  }
  if (chunk.kind === 'tool-call') {
    // Follow-up item 1: ANNOUNCE the call NOW, the moment the stream
    // delivers it, so the UI's in-bubble row (stamped at event-receipt
    // time) lands between the text written before the call and the text
    // the same stream writes after it. Announcing at the tool phase (after
    // the whole stream drained) would put the split past the post-call
    // text; the wire shape (text, call, more text in ONE response) is
    // exactly what this fixes. The tool phase re-announces nothing: it
    // runs the calls whose started events already fired.
    output.toolCalls.push(chunk);
    const callSpec: ToolCall = {
      id: chunk.id,
      name: chunk.name,
      arguments: chunk.arguments,
      ...(chunk.malformedArguments ? { malformedArguments: true } : {}),
    };
    events.toolCallStarted(callSpec, step ?? 0);
    return;
  }
  output.reasoning += chunk.text;
  events.reasoningDelta(chunk.text, step);
}

/**
 * Drain one stream to completion: a delta per chunk, then the stream's return
 * value, which is the usage report when the server sent one.
 *
 * Stage 3D item 2: run the streaming loop detectors on the accumulated text
 * and reasoning after every chunk. On a verdict the stream is ABORTED (the
 * generator is closed, so no further chunks are delivered) and the verdict is
 * returned for the caller to act on: keep the partial as incomplete, show the
 * notice, end the turn.
 */
async function drainStream(
  stream: AsyncGenerator<StreamChunk, StreamUsage | undefined>,
  output: TurnOutput,
  events: TurnEvents,
  partial: PartialWriter | undefined,
  step: number,
  loopState: StreamingLoopState,
  loopConfig: LoopDetectionConfig,
): Promise<LoopDetectionResult | undefined> {
  for (;;) {
    const next = await stream.next();
    if (next.done) {
      output.usage = next.value;
      return undefined;
    }
    applyChunk(next.value, output, events, step);

    // Accumulate into the loop state, then run the detectors.
    if (next.value.kind === 'text') {
      loopState.text += next.value.text;
    } else if (next.value.kind === 'reasoning') {
      loopState.reasoning += next.value.text;
    }
    const loopResult = checkStreamingLoops(loopState, loopConfig);
    if (!loopResult.ok) {
      // Abort the request: closing the generator stops the client's stream
      // loop, so nothing further is delivered or stored.
      await stream.return(undefined);
      return loopResult;
    }

    // Stage 3a item 3: feed the throttled partial writer after every chunk.
    // The writer decides whether THIS chunk writes (the first one always
    // does; after that the 2 s / 2 KB gate) — never per delta.
    partial?.feed(output.text, output.reasoning, step);
  }
}

/**
 * Store the assistant reply — but only when the turn ended in a way that keeps
 * it, and only if there was one.
 *
 * Three cases, all deliberate (stage 1.6 item 6):
 * - A turn that produced nothing stores nothing: no empty assistant message.
 * - A FAILED turn (`result === 'error'`) stores nothing, even when the stream
 *   produced text before failing. A partial reply is not content the model
 *   should see next to a user message that is about to be answered again; the
 *   history keeps the user message exactly once and no assistant message.
 * - A STOPPED turn keeps whatever arrived: the user pressed stop, so the
 *   partial text is their own doing and is real content (the existing pinned
 *   behaviour, unchanged).
 *
 * `toolPhaseRan` (stage 2b fix 2): a turn that ENDED in the tool phase has
 * already recorded the step's text — it rides as the `content` of the
 * assistant tool_calls message `runToolPhase` appended. Storing it AGAIN here
 * would double the text, so the reply is NOT stored a second time; the
 * `message-completed` event still fires with the step's text (the live UI
 * bubble keeps what it streamed — `finishMessage` overwrites content from
 * this event), while the persisted history keeps the text exactly once, on
 * the tool_calls message.
 *
 * The reasoning is kept on the completed message even when the content is
 * empty, so a reasoning-only turn is not lost.
 */
function recordReply(
  history: History,
  output: TurnOutput,
  events: TurnEvents,
  messageId: string,
  result: TurnResult,
  toolPhaseRan: boolean,
  step: number,
  turnId: string | undefined,
  reasoning: string | undefined,
  usage: StreamUsage | undefined,
): void {
  // Stage 2e item 3: the brake is a NORMAL stop-with-notice, so its step's
  // text is kept like any stopped turn's partial — but the phase already
  // recorded it on the assistant tool_calls message (toolPhaseRan is true),
  // so the guard below prevents a second copy. The `error` drop stays.
  if (result === 'error') {
    return;
  }
  if (output.text.length === 0 && output.reasoning.length === 0) {
    return;
  }
  /**
   * Decision 043: the stored row id of the reply this step just appended, so
   * the completion event can carry it. Undefined when the history has no row
   * to name (the in-memory path) — the event then honestly carries none and
   * the UI offers no operations for the bubble.
   */
  let rowId: string | undefined;
  if (!toolPhaseRan) {
    // Stage 3a item 2: the append carries the metadata the wire message
    // does not — the turn id, the step, the reasoning (ALWAYS stored; the
    // per-model profile decides only whether it is SENT back) and the
    // usage the server reported. A stopped turn's partial is real content
    // but was cut short: recorded `incomplete` so a recovery layer (item 3)
    // can tell it apart from a finished reply.
    //
    // Stage 3D item 2: a loop stop records the partial `incomplete` with the
    // loop marker appended, so the trim knows which tail to cut and the
    // history shows the reply was cut short by a loop, not by a stop.
    const isLoopStop = result === 'loop-detected' || result === 'tool-loop';
    const content = isLoopStop ? `${output.text}\n${LOOP_TRIM_MARKER}` : output.text;
    // Stage 4 follow-up item 4: the incomplete CAUSE rides the append meta,
    // so the DB history stamps it on the row (migration 14's column) and the
    // marker can say what happened — a user stop, a loop, or (no cause) the
    // restart. An in-memory history ignores the field, like the rest of meta.
    const incompleteCause = isLoopStop ? 'loop' : result === 'stopped' ? 'stopped' : undefined;
    rowId = history.append(
      { role: 'assistant', content },
      {
        ...(turnId !== undefined ? { turnId } : {}),
        step,
        status: result === 'stopped' || isLoopStop ? 'incomplete' : 'complete',
        ...(incompleteCause !== undefined ? { incompleteCause } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(usage !== undefined
          ? {
              usage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
              },
            }
          : {}),
      },
    );
  }
  events.messageCompleted({
    id: messageId,
    role: 'assistant',
    content: output.text,
    ...(output.reasoning.length > 0 ? { reasoning: output.reasoning } : {}),
    // Stage 2g item 11: one assistant message per model step — the completion
    // carries the step it belongs to, so the UI groups a step's own lines.
    step,
    // Decision 043: the row the append just produced (or promoted in place),
    // absent on a history with no rows.
    ...(rowId !== undefined ? { rowId } : {}),
  });
}

/**
 * Emit the two closing events: `turn-finished`, then the status that ends the
 * turn lifecycle. An error has already spoken for itself through the error
 * event, so it gets no trailing status.
 *
 * A stop gets its trailing `stopped` status from here and ONLY from here
 * (stage 1.6 item 7): `agent-service`'s `stop` command reports the stop to the
 * user immediately, so the loop must not add a second, later one for the same
 * stop.
 */
function closeTurn(
  result: TurnResult,
  output: TurnOutput,
  events: TurnEvents,
  notice?: string,
): void {
  events.finished(result, output.usage, notice);
  if (result !== 'error') {
    events.trailingStatus(result);
  }
}

/**
 * One model request: build the messages, stream, record. Returns the step's
 * output plus how the step ended (a failure classifies through `classifyFailure`,
 * which emits the user-visible event and decides history persistence).
 */
async function runModelStep(
  options: RunTurnOptions,
  events: TurnEvents,
  messages: ChatMessage[],
  output: TurnOutput,
  step: number,
): Promise<TurnResult | undefined> {
  const { client, signal, partial } = options;
  events.streaming();

  // Stage 3D item 2: Create the per-step loop detection state. The config
  // comes from the turn's settings (stage 3d item 5); absent means defaults.
  const loopState = createStreamingLoopState();
  const loopConfig = options.loopConfig ?? DEFAULT_LOOP_DETECTION_CONFIG;

  // Stage 3c item 4 (decision 045): the wire conversion happens HERE, at the
  // one place that builds the request body — the stored history and every
  // event keep the structured KLEIO form (attachments / toolImages refs),
  // and only the bytes-to-data-URL expansion lives on the wire. No wire
  // options means the exact pre-3c shape: plain string content, 1:1.
  const wireMessages: WireMessage[] = await toWireMessages(
    messages,
    options.wire ?? { vision: false },
  );
  try {
    const stream = client.stream(
      {
        messages: wireMessages,
        model: options.model,
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.tools !== undefined ? { tools: advertisedTools(options.tools) } : {}),
        ...(options.preserveThinking !== undefined
          ? { preserveThinking: options.preserveThinking }
          : {}),
        ...(options.chatTemplateKwargs !== undefined
          ? { chatTemplateKwargs: options.chatTemplateKwargs }
          : {}),
      },
      signal,
    );
    const loopResult = await drainStream(
      stream,
      output,
      events,
      partial,
      step,
      loopState,
      loopConfig,
    );

    // Stage 3D item 2: If a loop was detected, abort and return a loop result
    if (loopResult !== undefined && !loopResult.ok) {
      // Abort the stream and return the loop detection result
      // The caller (runTurn) will handle storing the partial as incomplete
      return 'loop-detected';
    }
  } catch (error) {
    return classifyFailure(error, signal, events);
  }
  return undefined;
}

/** The advertised tools of a registry, or undefined when it has none. */
function advertisedTools(tools: ToolRegistry): ToolSpec[] {
  return tools.advertised();
}

/**
 * The assistant message a tool-asking model step must append BEFORE its tool
 * results (stage 2b fix: "tool calls are part of the conversation").
 *
 * Serialised in the real OpenAI shape: an assistant message carrying a
 * `tool_calls` array whose entries are `{ id, type: 'function',
 * function: { name, arguments } }`. `ChatMessage` IS the wire shape — the
 * OpenAI client puts `messages` straight into the POST body — so this
 * message goes out exactly as built.
 * The model's own text rides along as `content` (empty string when the step
 * was pure tool calls, which is legal on the wire). When the server sent no
 * call ids, deterministic positional ids (`call-<step>-<index>`) are
 * substituted so every result can still pair back to its call by id.
 *
 * Item 2 (fix pass): `content` is the step's PRE-CALL text — what the model
 * wrote BEFORE the first tool call. `text` carries the whole step's text
 * (pre-call + any post-call tail): a wire whose steps stream text, a tool
 * call, then MORE text in one response makes `output.text` the concatenation
 * of both, but only the pre-call text may ride the tool_calls row — the tail
 * is stored by the step's own `recordReply` append, so the row never carries
 * text that belongs to a bubble below its tool line.
 */
function buildAssistantToolCallsMessage(
  output: TurnOutput,
  step: number,
  text: string = output.text,
): ChatMessage {
  const tool_calls = output.toolCalls.map((call, index) => ({
    id: turnScopedId(step, index, call.id),
    type: 'function' as const,
    function: { name: call.name, arguments: call.arguments },
  }));
  return { role: 'assistant', content: text, tool_calls };
}

/**
 * One tool result as a `role: "tool"` message carrying `tool_call_id` (and
 * the tool `name`) — NOT as user-role text. The content stays the registry's
 * own text, which on the success path is already inside the untrusted-data
 * envelope (envelope.ts); fix 2 makes that envelope impossible to escape.
 *
 * Stage 3c item 4 (decision 045): when the tool produced images, the message
 * carries the references in `toolImages` — the STORED structured form. The
 * bytes never ride the message; the wire builder expands each ref into a
 * marked user-role image message after this text-only tool message, and only
 * when the model has the vision flag.
 */
function buildToolResultMessage(call: ToolCall, result: ToolCallResult): ChatMessage {
  const message: ChatMessage = {
    role: 'tool',
    content: result.output,
    tool_call_id: call.id,
    name: result.toolName,
  };
  if (result.images !== undefined && result.images.length > 0) {
    const refs: ToolImageRefPart[] = [];
    for (const image of result.images) {
      // Fail-closed (decision 045): only images whose MIME is a known
      // attachment type become refs; the text output still rides.
      if (isAttachmentMime(image.mime)) {
        refs.push({
          kind: 'tool_image_ref',
          name: image.fileName,
          mime: image.mime,
          size: image.bytes.length,
          hash: image.hash,
          callId: call.id,
        });
      }
    }
    if (refs.length > 0) {
      message.toolImages = refs.map((ref) => ({
        name: ref.name,
        mime: ref.mime,
        size: ref.size,
        hash: ref.hash,
        callId: ref.callId,
      }));
    }
  }
  return message;
}

/**
 * The "not run" text for a call the user stopped BEFORE it ever reached the
 * registry. It is the registry's own `STOPPED_TEXT` (tools.ts), duplicated
 * here because the loop cannot import a private constant — the strings must
 * match so every "not run" result reads the same.
 */
const STOPPED_TEXT = 'Not run: the user stopped.';

/**
 * The `role: "tool"` message for a call that never ran, with the text that
 * explains why. Stage 2e item 3: the brake's skipped calls carry
 * {@link BRAKE_SKIPPED_TEXT}; a stop's skipped calls keep the registry's own
 * stop text. EVERY id in the assistant tool_calls message gets exactly one of
 * these, so no id is orphaned in the recorded phase.
 */
function buildSkippedToolMessage(
  index: number,
  call: ToolCall,
  step: number,
  text: string = STOPPED_TEXT,
): ChatMessage {
  return {
    role: 'tool',
    content: text,
    tool_call_id: turnScopedId(step, index, call.id),
    name: call.name,
  };
}

/**
 * Build a turn-scoped message, filling in an id the server never sent.
 *
 * A real server always sends a call id; the empty-id case is the known wire
 * limitation the 2b report recorded ("parallel calls indistinguishable
 * without server call ids"). Deterministic positional ids keep that case
 * working without inventing randomness: `call-<step>-<index>` is unique
 * within the step and stable across the request, the history and the retry.
 */
function turnScopedId(step: number, index: number, serverId: string): string {
  return serverId !== '' ? serverId : `call-${step}-${index}`;
}

/**
 * Turn one model-asked tool call into the message the model sees next.
 *
 * Every call gets a result (DESIGN.md §5 / STAGE-2.md item 1): the registry's
 * own text on every path — output, error, invalid arguments, denied, deferred,
 * stopped. A result that carries a user note also queues the marked user-role
 * note message (STAGE-2.md 2a item 7 carry-over); the caller appends it AFTER
 * this result, so the note is never inside tool output.
 */
/**
 * Stage 2e item 3: the brake's per-tool consecutive-invalid-arguments counter,
 * owned by `runTurn` and handed to every tool phase so the count survives
 * ACROSS STEPS in one turn. A success (or any non-invalid result) for the
 * counted tool resets it; a different tool's result also resets it, because
 * the model moving on is evidence it is not stuck on this tool.
 */
export interface InvalidArgsBrake {
  /** Consecutive invalid-arguments count for `toolName`, 0 when unseen. */
  countFor(toolName: string): number;
  /** Record one result; returns true when the brake threshold is reached. */
  record(toolName: string, status: string): boolean;
}

function createInvalidArgsBrake(): InvalidArgsBrake {
  const counts = new Map<string, number>();
  return {
    countFor(toolName: string): number {
      return counts.get(toolName) ?? 0;
    },
    record(toolName: string, status: string): boolean {
      if (status !== 'invalid-arguments') {
        counts.clear();
        return false;
      }
      const next = (counts.get(toolName) ?? 0) + 1;
      counts.set(toolName, next);
      return next >= MAX_CONSECUTIVE_INVALID_ARGS;
    },
  };
}

async function runToolPhase(
  options: RunTurnOptions,
  output: TurnOutput,
  events: TurnEvents,
  step: number,
  brake: InvalidArgsBrake,
  preCallText: string | undefined,
): Promise<{ messages: ChatMessage[]; result: TurnResult | undefined; ran: boolean }> {
  const { tools, signal, history, partial } = options;
  const messages: ChatMessage[] = [];
  if (tools === undefined) return { messages, result: undefined, ran: false };

  // (a) The assistant message WITH its tool_calls goes in BEFORE any tool
  // result, so the model sees the calls it made in the conversation it is
  // continued in. It is the FIRST message of the buffered phase (d) — a
  // throw in the phase drops the whole buffer, assistant message included,
  // matching the model phase's "an error stores nothing" rule.
  //
  // Item 2 (fix pass): the row carries the PRE-CALL text (`preCallText`),
  // never the whole step's text — a mid-reply call's post-call tail rides
  // the step's own `recordReply` append, below the tool line.
  const assistantMessage = buildAssistantToolCallsMessage(output, step, preCallText ?? output.text);
  messages.push(assistantMessage);

  // Stage 3a item 3 (decision 032): the tool_calls message becomes the
  // in-progress row BEFORE the first tool runs, so a kill mid-tool leaves
  // the calls in the database for recovery to pair. The phase end records
  // the buffer MINUS this message (the final append promotes the row in
  // place), so the row count is unchanged.
  partial?.adopt(assistantMessage, step, options.turnId);

  // (d) History recording follows the turn's own rules: a phase that ends in
  // an error (a throw) records NOTHING for the phase (stage 1.6 item 6: an
  // error drops the partial), a stop records the calls that had already
  // completed (the same exception `recordReply` keeps for a stopped reply's
  // partial text), and a completed phase records everything in wire order.
  // The messages are buffered in `messages` and appended at the two points
  // below, never before, so an early return drops them cleanly.
  let phaseError = false;
  // Stage 3a item 2: the append metadata for this phase's rows. The turn id
  // and step ride every message; a phase that ends in a stop records its
  // rows `incomplete` (the calls after the stop never ran).
  const phaseMeta = (status: 'complete' | 'incomplete'): HistoryAppendMeta => ({
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    step,
    status,
  });

  // The call index the loop is on: either the call that is about to run, or
  // — after a stop — the first call that was NEVER reached. The stop path
  // uses it to append a "not run" result for every skipped call, so no id in
  // the assistant tool_calls message is orphaned (stage 2b fix 1).
  let index = 0;

  for (; index < output.toolCalls.length; index += 1) {
    const call = output.toolCalls[index];
    if (call === undefined) continue;
    const callId = turnScopedId(step, index, call.id);
    const callSpec: ToolCall = {
      id: callId,
      name: call.name,
      arguments: call.arguments,
      ...(call.malformedArguments ? { malformedArguments: call.malformedArguments } : {}),
    };
    // Follow-up item 1: the call was ALREADY announced by `applyChunk` when
    // the stream delivered it, so the tool phase runs the call without
    // re-announcing — a second started event would stamp a second split
    // past the post-call text.
    let result: ToolCallResult;
    try {
      result = await tools.run(callSpec, signal);
    } catch (error) {
      // `tools.run` never throws by contract; if it does anyway (stage 2b item
      // 4), a post-Stop failure is still a STOP, never an error.
      const outcome = classifyToolPhaseFailure(error, signal, createTurnEvents(options));
      // A post-Stop failure is a stop: the calls that had already completed
      // are recorded (with their "not run" results for the never-reached
      // ones), then the turn stops. The stop check below would catch this
      // too — `signal.aborted` is true on this path — but the explicit return
      // keeps the classification's decision local and readable.
      if (outcome === 'stopped') {
        // Stage 2b fix pass 3: a THROWING call never got a result — the throw
        // escaped `tools.run` before one existed — so on a stopped phase it is
        // given the same "not run" message the skipped calls get. Recording it
        // here (and starting the skipped-run at index + 1) keeps EVERY id in
        // the assistant tool_calls message paired with exactly one result, in
        // order. The no-abort branch below is untouched: an error phase
        // records nothing, pinned by its own test.
        const call = output.toolCalls[index];
        if (call !== undefined) {
          // Stage 4b item 1: the throwing call was announced too, so its row
          // gets the finished event that says it was not run — otherwise the
          // row stays pending forever.
          const throwCallSpec: ToolCall = {
            id: callId,
            name: call.name,
            arguments: call.arguments,
            ...(call.malformedArguments ? { malformedArguments: true } : {}),
          };
          events.toolCallFinished(throwCallSpec, {
            callId,
            toolName: call.name,
            status: 'not-run',
            output: STOPPED_TEXT,
          });
          messages.push(buildSkippedToolMessage(index, call, step));
        }
        recordSkippedToolCalls(messages, output, step, index + 1, events);
        recordPhaseMessages(history, messages, phaseMeta('incomplete'));
        return { messages, result: 'stopped', ran: true };
      }
      // Stage 2b fix 3: a THROW out of the tool phase (no abort) ends the
      // turn as an error, mirroring the model phase's error path: the error
      // event was already emitted by the classification, nothing is recorded
      // for the phase (the buffer is discarded — the model phase's "an error
      // stores nothing" rule), and the phase returns `'error'` so `runTurn`
      // breaks out of the loop instead of making another model call.
      //
      // Stage 4b item 1: the phase still ENDS the announced calls that never
      // ran — this one included — with a finished event saying so. The
      // history stays unrecorded (the pinned "an error stores nothing" rule
      // is about the model's view of the conversation, not the UI's rows);
      // the events close the rows so none stays pending.
      events.toolCallFinished(callSpec, {
        callId,
        toolName: call.name,
        status: 'not-run',
        output: STOPPED_TEXT,
      });
      recordSkippedToolCalls(messages, output, step, index + 1, events);
      phaseError = true;
      break;
    }
    events.toolCallFinished(callSpec, result);

    // Stage 2e item 3: the repeated-invalid-arguments brake. The count lives
    // ACROSS STEPS (the `brake` is owned by runTurn); the THIRD consecutive
    // invalid-arguments result for one tool ends the turn as a normal
    // stop-with-notice — never an error event, never a bad-request code.
    if (brake.record(call.name, result.status)) {
      // Stage 3D item 3: record the brake result so the detector's next-step
      // check pairs the call with its result (same rule as the normal path).
      return finishBrakePhase(
        messages,
        output,
        callSpec,
        result,
        step,
        index,
        history,
        events,
        phaseMeta,
      );
    }

    // (b) The tool's own text, marked as untrusted data, goes back as a
    // `role: "tool"` message carrying `tool_call_id` — the shape the model
    // pairs its call against. The envelope already stripped the note marker
    // from it (envelope.ts), so no tool output can imitate a user note.
    const resultMessage = buildToolResultMessage(callSpec, result);
    messages.push(resultMessage);
    // The user's note keeps its current delivery: a SEPARATE marked
    // user-role message AFTER the tool result (STAGE-2.md 2a item 7: "An
    // approve note is delivered after the tool result in a clearly separate
    // user-role message"). Only a call that RAN gets a note message: a denial
    // has no action, so its note rides with the refusal text instead (the
    // registry keeps `note` unset there).
    if (result.note !== undefined && result.status === 'ok') {
      messages.push({ role: 'user', content: noteMessageBody(result.note) });
    }
    if (signal.aborted) {
      // A stop that landed mid-phase: record the calls that had already
      // completed, then stop. The buffered messages hold the assistant
      // tool_calls message plus every completed result and note, in order.
      // The calls AFTER this one were never reached, so no result message
      // exists for them — append a "not run" result for each, in order, so
      // EVERY id in the assistant tool_calls message gets one (stage 2b
      // fix 1: no orphaned tool_call ids). The current call DID reach
      // `tools.run` and got the registry's own stop text, so it is not
      // skipped and gets no duplicate here.
      //
      // Stage 4b item 1: each skipped call also emits its finished event —
      // it was announced when the stream delivered it, so without this its
      // row stays pending forever.
      recordSkippedToolCalls(messages, output, step, index + 1, events);
      recordPhaseMessages(history, messages, phaseMeta('incomplete'));
      return { messages, result: 'stopped', ran: true };
    }
  }

  // Record in the persisted history (d) when the phase completed: the
  // assistant tool_calls message, the tool result messages and any approval
  // note message, in wire order — the NEXT turn's request sees them. A throw
  // in the phase (`phaseError`) records nothing: the error path drops the
  // partial, and the buffered messages are discarded with it.
  if (!phaseError) {
    recordPhaseMessages(history, messages, phaseMeta('complete'));
  }

  // Stage 2b fix 3: a throw out of the tool phase (no abort) ends the turn
  // as an error — the error event was already emitted, the buffer was not
  // recorded, and `runTurn` must not make another model call.
  if (phaseError) {
    return { messages, result: 'error', ran: true };
  }

  return { messages, result: undefined, ran: true };
}

/**
 * Stage 2e item 3: the brake's end-of-turn path. The current call's own
 * invalid-arguments result is already recorded; every call AFTER it gets the
 * brake's "not run" result, the whole phase is recorded so no tool_call id is
 * orphaned in the history, and the turn ends as a normal stop-with-notice.
 * Extracted from `runToolPhase` for cognitive complexity.
 *
 * Stage 4b item 1: the skipped calls also emit their finished events — they
 * were announced when the stream delivered them, so without this their rows
 * stay pending forever.
 */
function finishBrakePhase(
  messages: ChatMessage[],
  output: TurnOutput,
  callSpec: ToolCall,
  result: ToolCallResult,
  step: number,
  index: number,
  history: History,
  events: TurnEvents,
  phaseMeta: (status: 'complete' | 'incomplete') => HistoryAppendMeta,
): { messages: ChatMessage[]; result: TurnResult; ran: boolean } {
  messages.push(buildToolResultMessage(callSpec, result));
  recordSkippedToolCalls(messages, output, step, index + 1, events, BRAKE_SKIPPED_TEXT);
  recordPhaseMessages(history, messages, phaseMeta('complete'));
  return { messages, result: 'invalid-arguments-brake', ran: true };
}

/**
 * Append a "not run" result message for every call from `fromIndex` on — the
 * calls the loop never reached because the user stopped. The text is the
 * registry's own stop text and the message carries the call's id and name,
 * so every id in the assistant tool_calls message gets a `role: "tool"`
 * message, in order (stage 2b fix 1). The messages are pushed onto the
 * buffered phase only — the caller's `recordPhaseMessages` persists the
 * whole buffer, so appending here too would double-record them.
 *
 * Stage 4b item 1: each skipped call ALSO emits its `tool-call-finished`
 * event. The call was already announced (`tool-call-started` when the stream
 * delivered it), so without this its row stays `pending` forever on screen —
 * the row must end with a finished event saying it was not run.
 */
function recordSkippedToolCalls(
  messages: ChatMessage[],
  output: TurnOutput,
  step: number,
  fromIndex: number,
  events: TurnEvents,
  text: string = STOPPED_TEXT,
): void {
  for (let index = fromIndex; index < output.toolCalls.length; index += 1) {
    const call = output.toolCalls[index];
    if (call === undefined) continue;
    const callId = turnScopedId(step, index, call.id);
    const callSpec: ToolCall = {
      id: callId,
      name: call.name,
      arguments: call.arguments,
      ...(call.malformedArguments ? { malformedArguments: true } : {}),
    };
    events.toolCallFinished(callSpec, {
      callId,
      toolName: call.name,
      status: 'not-run',
      output: text,
    });
    messages.push(buildSkippedToolMessage(index, call, step, text));
  }
}

/**
 * Drain the queued guidance into the request and the history (STAGE-2.md
 * item 2; stage 3a item 2: the append carries the turn id and the step it was
 * drained at). Returns the request messages with the guidance appended.
 * Extracted from `runTurn` for cognitive complexity.
 */
function appendGuidance(
  history: History,
  options: RunTurnOptions,
  guidance: ChatMessage[],
  messages: ChatMessage[],
  step: number,
): ChatMessage[] {
  const guidanceMeta: HistoryAppendMeta = {
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
    step,
  };
  for (const message of guidance) {
    history.append(message, guidanceMeta);
  }
  return [...messages, ...guidance];
}

/**
 * Append a completed tool phase's messages to the history, in order. One
 * helper so the two recording points (the stop path and the completed path)
 * cannot drift apart.
 */
function recordPhaseMessages(
  history: History,
  messages: ChatMessage[],
  meta: HistoryAppendMeta,
): void {
  for (const message of messages) {
    history.append(message, meta);
  }
}

/**
 * The multi-step turn runner (STAGE-2.md 2b item 2; DESIGN.md §5): model call,
 * tool calls, results, repeat — up to `maxSteps` — returning done / stopped /
 * error / step-limit.
 *
 * The loop only emits events and mutates the history it was handed (DESIGN.md
 * §5 "The loop only emits events. No global state."). One AbortSignal reaches
 * every step: the model stream, the tool phase and the approval waits inside
 * it. Guidance is drained at every step boundary, before the next model call.
 */
export async function runTurn(options: RunTurnOptions): Promise<TurnResult> {
  const { history, signal, messageId } = options;
  const events = createTurnEvents(options);
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  // Stage 2e item 3: ONE brake per turn, owned here so the consecutive
  // invalid-arguments count survives across steps for the same tool.
  const brake = createInvalidArgsBrake();
  /** The brake's visible notice, set when the brake ends the turn. */
  let brakeNotice: string | undefined;
  /**
   * Stage 3D item 3: the tool-call history of this turn so far, so the
   * tool-loop detector sees a repeating pattern that spans steps. Built here,
   * appended after every tool phase, handed to every step's detector run.
   */
  const toolCallHistory: ToolCallHistoryEntry[] = [...(options.toolCallHistory ?? [])];
  /**
   * Stage 3D item 2: the visible notice for a loop stop, set when the loop
   * detector ends the turn. Mirrors the brake's notice path.
   */
  let loopNotice: string | undefined;

  // Same order as before the extraction: the request is built first, so a
  // failure while snapshotting the history cannot emit a streaming status.
  let messages = initialMessages(history, options.systemLayers ?? [], options.instructions);
  // Stage 4b fix pass item 4: the rows the chat removed from the context are
  // left OUT of the request copy (the history keeps them — the removal is a
  // mark, never a delete). A tool call removed with its result never rides
  // half: the whole pair is marked.
  if (options.removedContextRowIds !== undefined && options.removedContextRowIds.length > 0) {
    const removed = new Set(options.removedContextRowIds);
    messages = messages.filter(
      (message) => message.rowId === undefined || !removed.has(message.rowId),
    );
  }
  // Stage 4b item 3: prune the REQUEST copy to fit the context budget before
  // the first model step. The stored history is never touched — only this
  // request copy. A budget of undefined means no pruning (the honest
  // "cannot estimate against nothing" case).
  // Stage 4b item 4: when the budget says the request still does not fit
  // AFTER pruning and a compaction is configured, the oldest messages are
  // summarised (the request copy only — the stored history is never touched).
  if (options.contextBudget !== undefined) {
    messages =
      options.compaction !== undefined
        ? await applyCompaction(messages, options.contextBudget, options.compaction, signal)
        : pruneToFit(messages, options.contextBudget).messages;
  }
  const output: TurnOutput = {
    text: '',
    reasoning: '',
    toolCalls: [],
    usage: undefined,
  };
  // Item 2 (fix pass): the reasoning and the usage report the turn's LAST
  // model step produced, captured from that step's stream for the final
  // `recordReply`. `recordReply` runs once at the turn end with the LAST
  // step's output, so without this the final append would carry the last
  // step's reasoning/usage — a turn that ends in the tool phase would drop
  // the reasoning its text was streamed with (the pre-fix shape accumulated
  // the whole turn's output in one object; the per-step reset split them).
  let lastReasoning: string | undefined;
  let lastUsage: StreamUsage | undefined;
  let result: TurnResult = 'done';
  // Stage 2g item 11: the step index the turn ENDED on, for the completion
  // event. 0 before the loop (a turn that never made a model call stores
  // nothing anyway), and the loop variable is out of scope after it.
  let lastStep = 0;
  // Stage 2b fix 2: whether the LAST step that produced tool calls had its
  // tool phase actually run. When it did, the step's text already rides on
  // on the recorded assistant tool_calls message, so `recordReply` must not
  // append it a second time. Reset at the START of every step, so it is true
  // only when the turn actually ENDED inside a tool phase: a later step that
  // ends without one (a plain text reply, a model-phase stop or error) keeps
  // the existing "the reply is kept" behaviour.
  let toolPhaseRan = false;

  for (let step = 0; step < maxSteps; step += 1) {
    lastStep = step;
    // Stage 2b fix pass 3: the flag describes the LAST step only. Without this
    // reset, a turn that ran tools in step 1 and answered with plain text in
    // step 2 still had `toolPhaseRan === true` at the end, so `recordReply`
    // skipped the append and the final answer was never stored. Resetting at
    // the top of every iteration covers every path out of the loop (the early
    // stop, the `done` break, the step-limit exit) with one statement.
    toolPhaseRan = false;
    // The first model call always happens, even when the signal was already
    // aborted before the turn started: the client's own abort check reports
    // the stop through `classifyFailure`, which is the pinned behaviour
    // (stage 1.6: "abort before any chunk: stopped with nothing stored").
    // From the SECOND step on, a turn that is already stopped does not call
    // the model again — the stop is final and re-calling would only produce
    // a second, contradictory lifecycle. A tool result that landed AFTER the
    // stop is checked too (stage 2b item 4): the loop does not run another
    // model step on a stopped turn.
    if (step > 0 && signal.aborted) {
      result = 'stopped';
      break;
    }

    // Guidance (STAGE-2.md item 2): whatever the user queued arrives as a
    // user-role message before this step's model call. Drained exactly once
    // and stored in the history like any user message — the next turn sees it.
    // Stage 3a item 2: the append carries the turn id and the step it was
    // drained at, so the DB history stamps the row like every other message.
    const guidance = options.takeGuidance?.() ?? [];
    if (guidance.length > 0) {
      messages = appendGuidance(history, options, guidance, messages, step);
    }

    output.text = '';
    output.reasoning = '';
    output.toolCalls = [];

    // Item 2 (fix pass): the PRE-CALL text of a mid-reply tool call — the
    // text streamed BEFORE the step's first tool call (every text chunk of
    // a stream precedes its tool-call chunks on the wire; a pure-tool step
    // leaves this empty). The tool_calls row carries only this text, and the
    // step's own `recordReply` append stores the whole step's text (the
    // pre-call part plus any post-call tail) below the tool line. Reset at
    // the start of every step, like the output.
    let preCallText: string | undefined;

    // Stage 3D item 2: hand the step's loop settings and the tool-call
    // history to the model step so the detectors run with the right config.
    const stepOptions: RunTurnOptions = {
      ...options,
      toolCallHistory,
      loopConfig: options.loopConfig ?? DEFAULT_LOOP_DETECTION_CONFIG,
    };
    // Stage 4b item 3: the conversation grew since the last step (tool
    // results, guidance). Re-check the budget before EVERY model call, not
    // just the first — the request copy is the only thing pruned.
    // Stage 4b item 4: only PRUNE per step. The compaction decision (reuse a
    // stored summary or ask for a fresh one) belongs to the pre-loop call
    // above: re-running it per step would re-summarise a request that is
    // already compacted (the covered rows are gone, so the stored summary can
    // no longer be reused and a fresh call fires every step).
    if (options.contextBudget !== undefined) {
      messages = pruneToFit(messages, options.contextBudget).messages;
    }
    const stepFailure = await runModelStep(stepOptions, events, messages, output, step);
    // Item 2 (fix pass): capture the step's own reasoning and usage before
    // the next step resets the output (a pure-tool step clears them, and the
    // turn's final append must still carry what the last text-bearing step
    // streamed — the pre-fix accumulation shape).
    if (output.reasoning.length > 0) lastReasoning = output.reasoning;
    if (output.usage !== undefined) lastUsage = output.usage;
    if (stepFailure !== undefined) {
      result = stepFailure;
      // Stage 3D item 2: a text loop ends the turn with the notice and the
      // partial stored incomplete.
      if (stepFailure === 'loop-detected') {
        loopNotice = TEXT_LOOP_NOTICE;
      }
      break;
    }

    // Follow-up item 1: a step that asked for calls AND streamed text after
    // them keeps going — the loop's next step IS the continuation (the model
    // is asked again with the tool results and answers the post-call text).
    // Ending here as 'done' would drop the calls' results entirely.
    if (output.toolCalls.length === 0) {
      result = 'done';
      break;
    }
    // Item 2 (fix pass): capture the pre-call text of this step (the text
    // streamed before its first tool call) for the tool_calls row and the
    // phase's promote identity.
    preCallText = output.text;
    // Stage 3D item 3: check the tool-call history PLUS this step's calls
    // BEFORE the tool phase, so a verdict stops the calls from running at
    // all. The detector runs on the whole turn's history (earlier steps
    // first) plus this step's calls, so an A-B-A-B pattern spanning steps is
    // caught too. A VERDICT needs the model's own repetition: every call of
    // this step must match an EARLIER call in the turn's history (the
    // detector's own rule) — a single call asked once is never a loop, no
    // matter how many steps the model asks in total. On a verdict NOTHING
    // runs: every call of this step still gets a "not run" result (the
    // loop's "every call gets a result" rule), the phase is recorded so no
    // tool_call id is orphaned, and the turn ends with the tool-loop notice.
    // A tool loop is never retried.
    const earlierHistory: ToolCallHistoryEntry[] = toolCallHistory;
    // Stage 2e item 3 owns malformed arguments: three identical malformed
    // calls are the invalid-arguments brake's case, and the brake must win.
    // The tool-loop detector never sees a malformed call — a malformed call
    // has no arguments to normalise, so it has no identity the detector can
    // honestly compare (and the brake's raw-text result must never be
    // mistaken for a repeat). Well-formed repeats still fire: the detector
    // only ever compares calls that DID run.
    //
    // The detector requires identical results across the repeated positions.
    // This is the PRE-phase gate: the new calls have not run yet, so they
    // carry no result of their own and the candidate entries stay
    // result-free — the detector treats a missing result as "not yet known"
    // and the earlier positions' REAL results decide the verdict. Three
    // identical calls with three identical real results fire; a read that
    // returned different content on each call never matches, because the
    // earlier results differ and different results mean progress.
    const candidateHistory: ToolCallHistoryEntry[] = [
      ...earlierHistory,
      ...output.toolCalls
        .filter((call) => call.malformedArguments !== true)
        .map((call) => ({ name: call.name, arguments: call.arguments })),
    ];
    // A verdict fires only when the model repeated ITSELF: the candidate
    // history (earlier calls plus this step's) must be a loop, AND this
    // step must have added the repeat — the earlier history alone must not
    // be one yet. The step-limit case (the same tool asked once per step,
    // maxSteps reached) never satisfies this: its candidate check only
    // trips at the step limit, where the turn ends as step-limit anyway.
    // The detector compares on NORMALISED arguments (sorted keys, collapsed
    // whitespace), so a step whose calls differ only in raw text is still
    // the repeat the detector sees — the candidate history is what the
    // detector judges, not the raw strings.
    const candidateVerdict = checkToolCallLoops(
      candidateHistory,
      options.loopConfig ?? DEFAULT_LOOP_DETECTION_CONFIG,
    );
    const earlierVerdict = checkToolCallLoops(
      earlierHistory,
      options.loopConfig ?? DEFAULT_LOOP_DETECTION_CONFIG,
    );
    // A step that is the LAST one the turn will make (the step-limit case)
    // never ends as a tool loop: the model's repetition is the step limit's
    // business, not the loop detector's.
    const isLastStep = step === maxSteps - 1;
    const repeatedItself =
      candidateVerdict.ok === false && earlierVerdict.ok === true && !isLastStep;
    if (repeatedItself) {
      const phaseMessages: ChatMessage[] = [
        buildAssistantToolCallsMessage(output, step, preCallText),
      ];
      // Stage 4b item 1: every skipped call also emits its finished event —
      // the calls were announced when the stream delivered them, so without
      // this their rows stay pending forever.
      recordSkippedToolCalls(phaseMessages, output, step, 0, events, TOOL_LOOP_SKIPPED_TEXT);
      recordPhaseMessages(history, phaseMessages, {
        ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
        step,
        status: 'complete',
      });
      messages = [...messages, ...phaseMessages];
      // Record this step's calls (with their "not run" results) so a caller
      // that continues the turn sees the pattern in the detector history too.
      // The arguments text is the model's OWN (possibly malformed) text: the
      // detector compares on it, and a step whose arguments were malformed
      // must not look identical to a well-formed repeat of the same call.
      for (const call of output.toolCalls) {
        if (call.malformedArguments === true) continue;
        toolCallHistory.push({
          name: call.name,
          arguments: call.arguments,
          result: TOOL_LOOP_SKIPPED_TEXT,
        });
      }
      result = 'tool-loop';
      loopNotice = TOOL_LOOP_NOTICE;
      toolPhaseRan = false;
      break;
    }

    const toolPhase = await runToolPhase(stepOptions, output, events, step, brake, preCallText);
    toolPhaseRan = toolPhase.ran;
    messages = [...messages, ...toolPhase.messages];

    // Stage 3D item 3: record this step's tool calls (with their results) in
    // the turn's detector history so the next step's check sees the whole
    // pattern, including A-B-A-B cycles across steps.
    for (const [index, call] of output.toolCalls.entries()) {
      if (call.malformedArguments === true) continue;
      const resultMessage = toolPhase.messages.find(
        (message) =>
          message.role === 'tool' && message.tool_call_id === turnScopedId(step, index, call.id),
      );
      toolCallHistory.push({
        name: call.name,
        arguments: call.arguments,
        ...(resultMessage !== undefined ? { result: resultMessage.content } : {}),
      });
    }

    if (toolPhase.result !== undefined) {
      result = toolPhase.result;
      if (result === 'invalid-arguments-brake') {
        brakeNotice = INVALID_ARGS_BRAKE_NOTICE;
      }
      break;
    }
    // A stop that landed DURING the tool phase (the tool itself completed or
    // failed after the user pressed Stop) ends the turn here: no second model
    // call, and the result is the stop, never an error (stage 2b item 4).
    if (signal.aborted) {
      result = 'stopped';
      break;
    }
  }

  if (result === 'done' && output.toolCalls.length > 0 && !signal.aborted) {
    // The loop ran out of steps while the model was still asking for tools.
    result = 'step-limit';
  }
  // A turn that ended on a stop is a stop, whatever the step bookkeeping says:
  // the user's intent wins (stage 2b item 4, the model-phase rule applied to
  // the whole turn).
  if (result !== 'error' && result !== 'stopped' && signal.aborted) {
    result = 'stopped';
  }

  // Stage 3a item 3 (decision 032): end the partial writer's ownership of
  // the row. An error clears the partial (the pinned "an error stores
  // nothing" rule); any other result leaves it for the final append below
  // to promote in place.
  options.partial?.finalise(result, options.turnId, lastStep);
  // Stage 3D item 2: a loop stop keeps the partial as incomplete with a
  // `loop` marker — the same persistence rule a user stop follows, plus the
  // marker that tells the trim which tail to cut next time.
  recordReply(
    history,
    output,
    events,
    messageId,
    result,
    toolPhaseRan,
    lastStep,
    options.turnId,
    lastReasoning,
    lastUsage,
  );
  // Stage 4 follow-up item 4: a plain user stop carries its own notice, so
  // the live event says what happened instead of the UI having to explain a
  // stopped reply with the restart text. The stored cause comes from the row
  // itself (the partial writer's finalise stamps it), so it survives a
  // restart too.
  const stopNotice = result === 'stopped' ? USER_STOP_NOTICE : undefined;
  closeTurn(result, output, events, brakeNotice ?? loopNotice ?? stopNotice);
  return result;
}
