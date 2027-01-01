/**
 * Stage 4b item 3: the context budget and the pruning that keeps a request
 * inside it.
 *
 * The rule this module implements (STAGE-4B item 3):
 *
 * - The context size is the EFFECTIVE size (decision 005): a manual
 *   `contextSizeOverride` when the user typed one, otherwise the detected
 *   size. When NEITHER is known, the caller passes no budget and NOTHING is
 *   pruned — an honest "cannot estimate against nothing".
 * - The request must leave room for the reply AND for one large tool result
 *   that arrives during the turn. Those reserves are computed here and handed
 *   to the caller, which subtracts them from the size.
 * - When the request does not fit: FIRST drop OLD images, THEN shorten OLD
 *   tool output. In that order, oldest first.
 * - NEVER split a call from its result: a tool result is never removed while
 *   its assistant `tool_calls` message stays, and the assistant message is
 *   never removed alone. Images only are dropped (and the tool message
 *   survives with its text) — the pairing on the wire stays intact.
 * - NEVER touch: the system layers (messages[0..] with role 'system'), the
 *   core facts (a system layer), pinned items, or the latest turn (the last
 *   user message and everything after it).
 *
 * Pure functions, no I/O — tested here and end-to-end against the fake
 * server (item 6).
 */
import type { ChatMessage } from '@kleio/protocol';

/**
 * A crude token estimate: ~4 characters per token, the rule of thumb the
 * OpenAI tokenizer lands near for English text. Images are a flat constant
 * (see `IMAGE_TOKEN_ESTIMATE`) because the real cost depends on resolution
 * and the server's tiling — an estimate is all the budget needs.
 */
/**
 * The characters-per-token rule of thumb. Exported so the document reader
 * (stage 4c) can derive its result cap from the SAME constant the budget
 * uses — one rule, no drift.
 */
export const CHARS_PER_TOKEN = 4;

/**
 * The flat token estimate for ONE image (attachment or tool image). A
 * conservative middle-of-the-road figure for a 1024px image: OpenAI's vision
 * API charges ~170 for a low-res tile and up to ~765 for high detail; local
 * servers vary. Over-estimating is safe for a budget (it prunes a little
 * early); under-estimating risks a 400 from the server.
 */
const IMAGE_TOKEN_ESTIMATE = 765;

/**
 * The marker text that replaces the tail of a shortened tool output. It says
 * plainly that the output was trimmed, so the model knows it is not reading
 * the whole thing.
 */
export const TRIMMED_TOOL_OUTPUT_MARKER =
  '\n[… trimmed to fit the context window — older output was shortened …]';

/**
 * The token reserve for ONE large tool result. A tool can return a lot; the
 * budget must assume the next tool result is big, or the turn would be cut
 * mid-tool-phase. 8192 is generous for a typical terminal/file result and
 * keeps the reserve honest without eating the whole window.
 */
export const LARGE_TOOL_RESULT_RESERVE = 8192;

/** The default reply reserve when the config carries no `maxOutputTokens`. */
export const DEFAULT_REPLY_RESERVE = 4096;

/** One pinned item: a message row id, a tool-call id, or an attachment name. */
export interface ContextPin {
  /** The message row id this pin protects. */
  rowId?: string;
  /** A tool-call id this pin protects (its result rides with it). */
  callId?: string;
  /** An attachment file name this pin protects. */
  attachmentName?: string;
}

/** The budget for one request. */
export interface ContextBudget {
  /** The effective context size in tokens (manual override wins, decision 005). */
  size: number;
  /** Room kept back for the reply. */
  replyReserve: number;
  /** Room kept back for one large tool result arriving mid-turn. */
  largeToolResultReserve: number;
  /** Items the user pinned (item 5's panel). Never pruned or summarised. */
  pinned?: readonly ContextPin[];
}

/** What `pruneToFit` changed — for the context panel and the tests. */
export interface PruneResult {
  /** The messages to send (a NEW array; the input is never mutated). */
  messages: ChatMessage[];
  /** True when at least one image was dropped. */
  droppedImages: number;
  /** True when at least one tool output was shortened. */
  shortenedToolOutputs: number;
  /** The estimated token count of `messages` after pruning. */
  estimatedTokens: number;
  /** Whether the result still exceeds the budget (pruning exhausted). */
  stillOverBudget: boolean;
}

/** Does this message carry a tool call? */
function hasToolCalls(message: ChatMessage): boolean {
  return message.tool_calls !== undefined && message.tool_calls.length > 0;
}

/** The call ids this message asked for. */
function calledIds(message: ChatMessage): Set<string> {
  const ids = new Set<string>();
  if (message.tool_calls !== undefined) {
    for (const call of message.tool_calls) ids.add(call.id);
  }
  return ids;
}

/**
 * The index of the first message of the LATEST turn: the last user message.
 * Everything from there on is protected (the latest turn is never touched).
 * `system` messages before it are protected too (the layers).
 *
 * Exported for the compaction module (stage 4b item 4), which covers the
 * same "never touch the latest turn" rule when it summarises.
 */
export function latestTurnStart(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && message.role === 'user') return index;
  }
  // No user message at all: everything is "the latest" (nothing to prune).
  return 0;
}

/** Is this message protected by the system layers? */
function isSystemLayer(message: ChatMessage): boolean {
  return message.role === 'system';
}

/** Is this message inside the latest turn (protected)? */
function isLatestTurn(index: number, latestStart: number): boolean {
  return index >= latestStart;
}

/**
 * Does this message match a pin?
 *
 * Exported for the compaction module (stage 4b item 4 / item 6 fix): the
 * summarising path uses the same pin rule as the pruning path, so a pinned
 * message is never covered by a summary either (commit 1c6374a: "a pin is
 * never pruned OR SUMMARISED").
 */
export function matchesPin(message: ChatMessage, pins: readonly ContextPin[] | undefined): boolean {
  if (pins === undefined || pins.length === 0) return false;
  for (const pin of pins) {
    if (pin.rowId !== undefined && message.rowId === pin.rowId) return true;
    if (
      pin.callId !== undefined &&
      message.tool_call_id === pin.callId &&
      message.role === 'tool'
    ) {
      return true;
    }
    if (
      pin.callId !== undefined &&
      message.role === 'assistant' &&
      message.tool_calls !== undefined &&
      message.tool_calls.some((call) => call.id === pin.callId)
    ) {
      return true;
    }
    if (
      pin.attachmentName !== undefined &&
      message.attachments !== undefined &&
      message.attachments.some((ref) => ref.name === pin.attachmentName)
    ) {
      return true;
    }
    if (
      pin.attachmentName !== undefined &&
      message.toolImages !== undefined &&
      message.toolImages.some((ref) => ref.name === pin.attachmentName)
    ) {
      return true;
    }
  }
  return false;
}

/** The estimated tokens of one message's text content. */
function messageTextTokens(message: ChatMessage): number {
  return Math.ceil(message.content.length / CHARS_PER_TOKEN);
}

/** The estimated tokens of the images this message carries. */
function messageImageTokens(message: ChatMessage): number {
  const images = (message.attachments?.length ?? 0) + (message.toolImages?.length ?? 0);
  return images * IMAGE_TOKEN_ESTIMATE;
}

/** The estimated tokens of one message (text + images). */
export function estimateMessageTokens(message: ChatMessage): number {
  return messageTextTokens(message) + messageImageTokens(message);
}

/** The estimated tokens of a whole request. */
export function estimateRequestTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/**
 * The token estimate of one wire image (the base64 data URL). A real image
 * costs far more than its base64 text suggests; the flat constant is the
 * honest budget figure.
 */
export function estimateImageTokens(_dataUrl: string): number {
  return IMAGE_TOKEN_ESTIMATE;
}

/**
 * Build the budget the caller hands to `pruneToFit`, from the effective
 * context size and the config's reply reserve. Returns undefined when there
 * is no size to estimate against (no override, no detection) — the honest
 * "cannot prune against nothing".
 */
export function contextBudgetFor(
  size: number | undefined,
  maxOutputTokens: number | undefined,
  pinned?: readonly ContextPin[] | undefined,
): ContextBudget | undefined {
  if (size === undefined) return undefined;
  return {
    size,
    replyReserve: maxOutputTokens ?? DEFAULT_REPLY_RESERVE,
    largeToolResultReserve: LARGE_TOOL_RESULT_RESERVE,
    ...(pinned !== undefined && pinned.length > 0 ? { pinned } : {}),
  };
}

/**
 * Prune a request so it fits inside `budget.size - replyReserve -
 * largeToolResultReserve`, in the pinned order: drop OLD images first, then
 * shorten OLD tool outputs. Returns a NEW array; the input is never mutated.
 *
 * NEVER splits a call from its result: a whole tool step (the assistant
 * `tool_calls` message plus EVERY result that answers it) is dropped together
 * or kept together — never one alone. The only partial edit is shortening an
 * old tool output's TEXT, which keeps `tool_call_id` and the message.
 *
 * Never touches: system layers (role 'system'), pinned items, or the latest
 * turn (the last user message and everything after it).
 */
export function pruneToFit(messages: readonly ChatMessage[], budget: ContextBudget): PruneResult {
  const limit = budget.size - budget.replyReserve - budget.largeToolResultReserve;
  const latestStart = latestTurnStart(messages);

  // A working copy the pruning mutates. The input array is never touched.
  const working = messages.map((message) => ({ ...message }));

  /** Is this message's whole step (or the message itself) droppable? */
  const droppable = (index: number): boolean => {
    const message = working[index];
    if (message === undefined) return false;
    if (isSystemLayer(message) || isLatestTurn(index, latestStart)) return false;
    if (matchesPin(message, budget.pinned)) return false;
    return true;
  };

  // ---- Step 1: drop OLD images, oldest first. ----
  const droppedImages = dropOldImages(working, droppable, limit);

  // ---- Step 2: drop WHOLE old tool steps, oldest step first. ----
  // A step = the assistant message carrying `tool_calls` plus every `tool`
  // result that answers one of its calls. The whole step is dropped together
  // (never one half alone), so no call is ever split from its result.
  dropOldToolSteps(working, droppable, limit);

  // ---- Step 3: shorten OLD tool outputs, oldest first. ----
  const shortenedToolOutputs = shortenOldToolOutputs(working, droppable, limit);

  const estimatedTokens = estimateRequestTokens(working);
  return {
    messages: working,
    droppedImages,
    shortenedToolOutputs,
    estimatedTokens,
    stillOverBudget: estimatedTokens > limit,
  };
}

/**
 * Step 1: drop OLD images, oldest first. The message survives (text +
 * identity intact); only the image refs go. A tool message keeps its
 * `tool_call_id`, so its result is never orphaned — the pairing on the wire
 * stays intact.
 */
function dropOldImages(
  working: ChatMessage[],
  droppable: (index: number) => boolean,
  limit: number,
): number {
  let droppedImages = 0;
  let progress = true;
  while (progress && estimateRequestTokens(working) > limit) {
    progress = false;
    for (let index = 0; index < working.length; index += 1) {
      if (estimateRequestTokens(working) <= limit) break;
      const message = working[index];
      if (message === undefined) break;
      if (!droppable(index)) continue;
      const count = (message.attachments?.length ?? 0) + (message.toolImages?.length ?? 0);
      if (count === 0) continue;
      working[index] = {
        ...message,
        ...(message.attachments !== undefined ? { attachments: undefined } : {}),
        ...(message.toolImages !== undefined ? { toolImages: undefined } : {}),
      };
      droppedImages += count;
      progress = true;
    }
  }
  return droppedImages;
}

/**
 * Step 2: drop WHOLE old tool steps, oldest step first. A step is the
 * assistant message carrying `tool_calls` plus every `tool` result that
 * answers one of its calls; the whole step is dropped together (never one
 * half alone), so no call is ever split from its result.
 */
function dropOldToolSteps(
  working: ChatMessage[],
  droppable: (index: number) => boolean,
  limit: number,
): void {
  let progress = true;
  while (progress && estimateRequestTokens(working) > limit) {
    progress = false;
    for (let index = 0; index < working.length; index += 1) {
      if (estimateRequestTokens(working) <= limit) break;
      const message = working[index];
      if (message === undefined) break;
      if (!hasToolCalls(message) || message.role !== 'assistant') continue;
      if (!droppable(index)) continue;
      // Gather the step: this message plus every following `tool` result
      // whose `tool_call_id` answers one of its calls.
      const ids = calledIds(message);
      const stepIndexes: number[] = [index];
      for (let next = index + 1; next < working.length; next += 1) {
        const candidate = working[next];
        if (candidate === undefined) break;
        if (
          candidate.role === 'tool' &&
          candidate.tool_call_id !== undefined &&
          ids.has(candidate.tool_call_id)
        ) {
          // A result of THIS step: it must be droppable too, or the step is
          // never split (the whole step stays).
          if (!droppable(next)) {
            stepIndexes.length = 0;
            break;
          }
          stepIndexes.push(next);
          continue;
        }
        break; // A non-result message ends the step's run.
      }
      if (stepIndexes.length === 0) continue; // The step could not be dropped whole.
      // Drop the step's indexes, highest first so the indexes stay valid.
      const sorted = [...stepIndexes].sort((a, b) => b - a);
      for (const drop of sorted) {
        working.splice(drop, 1);
      }
      progress = true;
    }
  }
}

/**
 * Step 3: shorten OLD tool outputs, oldest first. Each pass trims EVERY old
 * tool output by half (floor 256 chars), until the request fits or the
 * outputs are tiny. One pass per output would not be enough: a 1000-token
 * output needs several halvings to reach a small budget, and a single
 * "prefix + marker" trim leaves the marker behind a prefix that can still be
 * most of the output.
 */
function shortenOldToolOutputs(
  working: ChatMessage[],
  droppable: (index: number) => boolean,
  limit: number,
): number {
  let shortenedToolOutputs = 0;
  let trimmedAgain = true;
  while (trimmedAgain && estimateRequestTokens(working) > limit) {
    trimmedAgain = false;
    for (let index = 0; index < working.length; index += 1) {
      if (estimateRequestTokens(working) <= limit) break;
      const message = working[index];
      if (message === undefined) break;
      if (message.role !== 'tool') continue;
      if (!droppable(index)) continue;
      if (message.content.length <= 256) continue;
      // Halve the output, keeping the marker as the tail. The message keeps
      // its `tool_call_id` and `name`, so its result is never orphaned.
      const keep = Math.max(256, Math.floor(message.content.length / 2));
      working[index] = {
        ...message,
        content: `${message.content.slice(0, keep)}${TRIMMED_TOOL_OUTPUT_MARKER}`,
      };
      shortenedToolOutputs += 1;
      trimmedAgain = true;
    }
  }
  return shortenedToolOutputs;
}
