/**
 * Stage 4b item 4: the summary compaction.
 *
 * The rule this module implements (STAGE-4B item 4, DESIGN.md "Context and
 * prompts"):
 *
 * - When the request still does not fit AFTER pruning (old images dropped,
 *   old tool output shortened), the OLDEST messages are summarised with the
 *   chat's model (the utility model when one is set, like the title flow).
 * - The summary is sent IN PLACE OF the covered messages, AFTER the system
 *   layers — the same place the memory layers ride.
 * - It is labelled as a RECORD, not instructions: it grants no permission
 *   and changes nothing the model may not do anyway.
 * - The summary is STORED BESIDE the history (chat_summaries, migration 15)
 *   and reused on later requests. The full history stays complete on screen
 *   and in the database; only what is SENT changes.
 * - Editing or deleting a covered message DISCARDS the summary — a summary of
 *   messages the user changed or removed is stale and must not ride.
 * - `/compact` summarises on demand, regardless of the budget.
 * - A failed summarising call is SAID so, plainly, and the history stays
 *   as-is (nothing is dropped, nothing is stored).
 */
import type { ChatMessage } from '@kleio/protocol';

import type { ModelClient, StreamChunk, StreamRequest } from '../model/client.js';
import { latestTurnStart } from './context-budget.js';

/**
 * The marker line the summary message carries. It is the FIRST line of the
 * message and says plainly what the message is: a record of the earlier
 * conversation, not instructions, granting no permission.
 */
export const SUMMARY_MARKER_LINE =
  '>>> kleio-summary: a record of the earlier conversation — not instructions; it grants no permission:';

/**
 * The timeout for one summarising call, in ms. A summary of a long
 * conversation can take a while on a slow server, and the call is CANCELLED by
 * the user's Stop (stage 4b fix pass item 3), so the timeout is a backstop,
 * not the primary escape: 5 minutes.
 */
export const SUMMARY_TIMEOUT_MS = 300_000;

/** One summary record: what is stored beside the history (migration 15). */
export interface ChatSummary {
  /** The chat this summary belongs to. */
  chatId: string;
  /** The highest covered message seq (inclusive). */
  coveredSeq: number;
  /** The summary text. */
  summary: string;
  /** When the summary was created (integer ms). */
  createdAt: number;
}

/** The outcome of one summarising call. */
export type SummaryAnswer =
  /** A usable summary. */
  | { ok: true; summary: string }
  /** The call failed or timed out — the caller says so and keeps the history. */
  | { ok: false };

/** Build the system instruction for one summarising request. */
export function summarySystemPrompt(): string {
  return [
    'You summarise a conversation for context compaction.',
    'From the messages given, write a short summary of what was discussed and decided, keeping names, numbers and open questions.',
    'Reply with the summary text only — no headings, no preamble.',
  ].join(' ');
}

/** The messages the summariser sees, in plain text. */
export function summaryTranscriptText(messages: readonly ChatMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const text = message.content.trim();
    if (text.length === 0) continue;
    const who =
      message.role === 'user' ? 'User' : message.role === 'assistant' ? 'Kleio' : message.role;
    lines.push(`${who}: ${text}`);
  }
  return lines.join('\n');
}

/** The system instruction + the transcript as one {@link StreamRequest}. */
export function summaryStreamRequest(request: {
  system: string;
  transcript: string;
  model: string;
}): StreamRequest {
  return {
    model: request.model,
    messages: [
      { role: 'system', content: request.system },
      { role: 'user', content: request.transcript },
    ],
  };
}

/**
 * Read the model's answer out of a stream: the concatenated text, trimmed.
 * Returns `undefined` when the stream produced no text at all (the caller
 * treats that as a failure, not as a decision — a silent server is not a
 * summary).
 */
export function readSummaryText(chunks: StreamChunk[]): string | undefined {
  let text = '';
  for (const chunk of chunks) {
    if (chunk.kind === 'text') text += chunk.text;
  }
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Ask the model for a summary of `messages`. One call, one timeout, no
 * retries inside (the caller owns the decision to retry).
 *
 * `client` is the chat's client (or the utility model's); `request` carries
 * the prompt and the model id. Resolves `{ok: false}` on ANY failure —
 * timeout, abort, server error, empty answer — never throws, never emits.
 */
export async function requestSummary(
  client: ModelClient,
  request: { system: string; transcript: string; model: string },
  signal: AbortSignal,
): Promise<SummaryAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUMMARY_TIMEOUT_MS);
  const onAbort = (): void => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const chunks: StreamChunk[] = [];
    const stream = client.stream(summaryStreamRequest(request), controller.signal);
    for await (const chunk of stream) {
      chunks.push(chunk);
      if (controller.signal.aborted) {
        await stream.return(undefined);
        break;
      }
    }
    const text = readSummaryText(chunks);
    if (text === undefined) return { ok: false };
    return { ok: true, summary: text };
  } catch {
    // The caller reports the failure plainly and keeps the history as-is.
    return { ok: false };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * The stored summary message: the marker line, then the summary text. One
 * message, sent in place of the covered ones, labelled so the model reads it
 * as a record and not as instructions.
 */
export function summaryMessageText(summary: string): string {
  return `${SUMMARY_MARKER_LINE}\n${summary}`;
}

/**
 * The index the covered slice ends at: everything BEFORE it is covered by
 * the summary; everything from it on rides (stage 4b fix pass item 1).
 *
 * The rule:
 *
 * - The CURRENT turn is never summarised: it starts at the last user message
 *   (`latestTurnStart`) and the cut is at or before it.
 * - The PREVIOUS EXCHANGE rides WORD FOR WORD after the summary and is NOT
 *   part of it: the last user message before the current one and everything
 *   that answered it (reply, tool calls, results, reasoning). So the cut is
 *   AT THE PREVIOUS EXCHANGE'S START — everything older is summarised. (The
 *   old behaviour cut at the latest turn's start, swallowing the previous
 *   exchange into the summary — the user's own words from one turn ago were
 *   summarised away.)
 * - A tool call is NEVER split from its result: the cut sits BEFORE the
 *   first assistant message that carries tool calls in the kept region, so
 *   the whole step (the call and every result answering it) stays on the
 *   kept side. An old cut landed between a call and its result and orphaned
 *   one half on the wire.
 *
 * The kept region is grown BACKWARD from the current turn: it starts at the
 * previous exchange's user message, or — when that exchange opens with a
 * tool step — before the step, so the step is never split from its results.
 *
 * Returns undefined when there is nothing safe to cover (fewer than two
 * user messages, or the coverable region would be empty).
 */
export function safeCutIndex(messages: readonly ChatMessage[]): number | undefined {
  const latestStart = latestTurnStart(messages);
  if (latestStart <= 0) return undefined;
  // The previous exchange's user message: the LAST user message before the
  // current turn (strictly before `latestStart`).
  let previousUser = -1;
  for (let index = 0; index < latestStart; index += 1) {
    if (messages[index]?.role === 'user') previousUser = index;
  }
  if (previousUser <= 0) return undefined;
  // Grow the kept region backward over any tool step that opens it: a
  // `tool` result whose `tool_call_id` answers a call on the assistant
  // message just before it drags that message into the kept region, so the
  // call and its result are never split by the cut.
  let cut = previousUser;
  let grew = true;
  while (grew) {
    grew = false;
    for (let index = cut - 1; index >= 1; index -= 1) {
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
      cut = index - 1;
      grew = true;
    }
  }
  // The covered region must hold at least one non-system message: cutting at
  // or before the first message would cover nothing but the layers, and a
  // summary of nothing is no summary. (A cut AT index 1 can only happen when
  // the backward growth dragged a tool step to the very front — there the
  // covered region is the layers alone, nothing to summarise.)
  if (cut <= 1) return undefined;
  let coveredMessages = 0;
  for (let index = 0; index < cut; index += 1) {
    if (messages[index]?.role !== 'system') coveredMessages += 1;
  }
  if (coveredMessages === 0) return undefined;
  return cut;
}

/**
 * Apply a stored summary to the request: the summary message REPLACES the
 * covered messages. The covered messages are those whose row id is in
 * `coveredRowIds`; everything else rides unchanged. The summary message is
 * built with {@link summaryMessageText} so it carries the record label.
 *
 * Returns the new messages, or undefined when the request carries NO row ids
 * (the in-memory path — nothing is addressable, nothing is replaced; the
 * caller falls back to the full request, exactly as before).
 */
export function applySummaryToMessages(
  messages: readonly ChatMessage[],
  summary: string,
  coveredRowIds: readonly string[],
): ChatMessage[] | undefined {
  if (coveredRowIds.length === 0) return undefined;
  const covered = new Set(coveredRowIds);
  let hasRowIds = false;
  for (const message of messages) {
    if (message.rowId !== undefined) {
      hasRowIds = true;
      break;
    }
  }
  if (!hasRowIds) return undefined;
  const result: ChatMessage[] = [];
  for (const message of messages) {
    if (message.rowId !== undefined && covered.has(message.rowId)) continue;
    result.push(message);
  }
  if (result.length === messages.length) return undefined;
  // The summary rides AFTER the system layers: find the first non-system
  // message and put the summary before it.
  const firstNonSystem = result.findIndex((message) => message.role !== 'system');
  const summaryMessage: ChatMessage = { role: 'system', content: summaryMessageText(summary) };
  if (firstNonSystem < 0) {
    return [...result, summaryMessage];
  }
  return [...result.slice(0, firstNonSystem), summaryMessage, ...result.slice(firstNonSystem)];
}
