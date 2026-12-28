/**
 * Part A item A3 (decision 044): keep the next model request VALID after any
 * deletion.
 *
 * Deleting one message can leave a history the OpenAI wire shape does not
 * accept: two user messages in a row, two assistant messages in a row, a chat
 * that starts with an assistant message, or a `tool` result whose `tool_call`
 * was deleted. The STORED history and what the UI shows are NOT changed — this
 * module repairs ONLY the sequence built for the request, from a read-only
 * copy. The rules:
 *
 * 1. MERGE adjacent messages of the same role (user+user, assistant+assistant)
 *    into one, concatenating the text with a newline. `tool_calls`,
 *    `tool_call_id`, `name`, `reasoning` and `rowId` are taken from the FIRST
 *    message of the run (the merge keeps the first message's identity fields).
 * 2. DROP a leading assistant message (and any run of them before the first
 *    user message): an OpenAI conversation must start with a system or user
 *    message. System messages are never dropped.
 * 3. DROP a `tool` result whose `tool_call_id` is not answered by a `tool_calls`
 *    entry on the immediately preceding assistant message (a deleted call):
 *    its result would be an orphan the server rejects.
 *
 * Pure functions, no I/O — tested against the exact request the fake server
 * receives (the e2e path) and against unit fixtures here.
 */
import type { ChatMessage } from '@kleio/protocol';

/** Does this message carry a tool call? */
function hasToolCalls(message: ChatMessage): boolean {
  return message.tool_calls !== undefined && message.tool_calls.length > 0;
}

/**
 * The ids this message's `tool_calls` answer. Used to pair a `tool` result
 * with the assistant message that asked for it.
 */
function calledIds(message: ChatMessage): Set<string> {
  const ids = new Set<string>();
  if (message.tool_calls !== undefined) {
    for (const call of message.tool_calls) ids.add(call.id);
  }
  return ids;
}

/**
 * Pass 1: drop orphan tool results (a result whose call was deleted).
 * A tool result is valid only when the PRECEDING assistant message's
 * tool_calls carry its tool_call_id. Multiple results may follow one
 * assistant message (one per call), so the "preceding assistant" is the
 * last assistant message seen so far.
 */
function dropOrphanToolResults(messages: readonly ChatMessage[]): ChatMessage[] {
  const afterOrphans: ChatMessage[] = [];
  let lastAssistantIds: Set<string> | undefined;
  for (const message of messages) {
    if (message.role === 'assistant') {
      lastAssistantIds = hasToolCalls(message) ? calledIds(message) : undefined;
      afterOrphans.push(message);
      continue;
    }
    if (message.role === 'tool') {
      const callId = message.tool_call_id;
      if (callId === undefined || lastAssistantIds === undefined || !lastAssistantIds.has(callId)) {
        // Orphan: the call that would answer it is gone. Drop the result.
        continue;
      }
      afterOrphans.push(message);
      continue;
    }
    // user / system / local_note pass through untouched.
    afterOrphans.push(message);
  }
  return afterOrphans;
}

/**
 * Pass 2: drop the assistant messages that appear BEFORE the first user
 * message (a chat that starts with an assistant message after a deletion).
 * System messages are kept — they are the prompt layers and may legally
 * lead. An assistant message before any user message cannot be answered by
 * the conversation, so the server rejects it; drop the whole run.
 */
function dropLeadingAssistant(messages: readonly ChatMessage[]): ChatMessage[] {
  let firstUser = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role === 'user') {
      firstUser = index;
      break;
    }
  }
  return firstUser === -1
    ? [...messages]
    : messages.filter((message, index) => index >= firstUser || message.role !== 'assistant');
}

/**
 * Pass 3: merge adjacent same-role messages. Only user+user and
 * assistant+assistant merge (two user messages in a row, two assistant
 * messages in a row are the deletion artefacts). `tool` results never merge
 * (each answers one call); system messages never merge.
 *
 * Fix pass item 3: the merge keeps the ATTACHMENTS OF BOTH messages, in
 * order — a deletion that left two user messages in a row must not silently
 * drop the second message's images. `toolImages` and `tool_call_id`/`name`
 * ride from the first message like the other identity fields (a tool result
 * never merges, so those only matter on the first message of a run).
 */
function mergeAdjacentSameRole(messages: readonly ChatMessage[]): ChatMessage[] {
  const merged: ChatMessage[] = [];
  for (const message of messages) {
    const previous = merged[merged.length - 1];
    const mergeable =
      previous !== undefined &&
      (message.role === 'user' || message.role === 'assistant') &&
      previous.role === message.role &&
      !hasToolCalls(previous) &&
      !hasToolCalls(message);
    if (mergeable && previous !== undefined) {
      const attachments = [...(previous.attachments ?? []), ...(message.attachments ?? [])];
      merged[merged.length - 1] = {
        ...previous,
        content:
          previous.content.length > 0 ? `${previous.content}\n${message.content}` : message.content,
        ...(message.reasoning !== undefined ? { reasoning: message.reasoning } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      continue;
    }
    merged.push(message);
  }
  return merged;
}

/**
 * Repair a request's message sequence so the model server accepts it after a
 * deletion. Returns a NEW array; the input is never mutated.
 */
export function normaliseRequestMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return mergeAdjacentSameRole(dropLeadingAssistant(dropOrphanToolResults(messages)));
}
