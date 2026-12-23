import type { ChatMessage } from '@kleio/protocol';

import type { ModelClient, StreamChunk, StreamRequest } from '../model/client.js';

/**
 * The title flow (stage 3a item 6, DESIGN.md §11).
 *
 * Rules, verbatim from the spec: try at the FIRST user message once the first
 * turn is finished (never during streaming — one GPU serves everything); the
 * model answers with a short title or `NONE`; on `NONE` retry after the next
 * reply; give up after three tries and show the start of the first message;
 * NEVER overwrite a title the user typed; regenerate on demand.
 *
 * The call goes through the SAME {@link ModelClient} the chat uses (the spec:
 * "the title call goes through the same model client"), at the lowest priority
 * (it runs AFTER the turn finished, never alongside it), with its own short
 * timeout (its own AbortController — the chat's stop must not be needed to
 * end it). Failures are SILENT in the UI and logged (the `onLog` hook): a
 * failed title never surfaces as an error event.
 */

/** The model's answer to a title request. */
export type TitleAnswer =
  /** A usable short title. */
  | { ok: true; title: string }
  /** The model declined (`NONE` or empty) — retry after the next reply. */
  | { ok: false; none: true }
  /** The call failed or timed out — silent in the UI, logged. */
  | { ok: false; none: false };

/** The shape of one title request the model sees (system + last user turn). */
export interface TitleRequest {
  /** The system instruction the request carries. */
  system: string;
  /** The first user message, trimmed to what the prompt can carry. */
  userText: string;
  /** The model id the request names. */
  model: string;
}

/** The timeout for one title call, in ms. Short by design (spec: "own short timeout"). */
export const TITLE_TIMEOUT_MS = 15_000;

/** The number of tries before the flow gives up and shows the message start. */
export const TITLE_MAX_TRIES = 3;

/** The fallback title: the start of the first user message (spec: "show the start"). */
export const FALLBACK_TITLE_MAX_CHARS = 40;

/** Build the system instruction for one title request. */
export function titleSystemPrompt(): string {
  return [
    'You name chats.',
    'From the first user message, write a short title: at most 6 words, no quotes, no trailing punctuation.',
    'If the message gives nothing nameable, reply with exactly NONE.',
  ].join(' ');
}

/** Build the user-turn text of the request: the first message, bounded. */
export function titleUserText(firstUserMessage: string): string {
  const trimmed = firstUserMessage.trim();
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
}

/** The system instruction + user text as one {@link StreamRequest}. */
export function titleStreamRequest(request: TitleRequest): StreamRequest {
  return {
    model: request.model,
    messages: [
      { role: 'system', content: request.system },
      { role: 'user', content: request.userText },
    ],
  };
}

/**
 * The fallback title from the first user message: the start of it, on one
 * line, bounded. Never empty when there is something to say; empty only when
 * the message itself is empty (nothing to show).
 */
export function fallbackTitle(firstUserMessage: string): string {
  const firstLine = firstUserMessage.trim().split('\n')[0] ?? '';
  return firstLine.length > FALLBACK_TITLE_MAX_CHARS
    ? `${firstLine.slice(0, FALLBACK_TITLE_MAX_CHARS).trimEnd()}…`
    : firstLine;
}

/**
 * Read the model's answer out of a stream: the concatenated text, trimmed.
 * Returns `undefined` when the stream produced no text at all (the caller
 * treats that as a failure, not as NONE — a silent server is not a decision).
 */
export function readTitleText(chunks: StreamChunk[]): string | undefined {
  let text = '';
  for (const chunk of chunks) {
    if (chunk.kind === 'text') text += chunk.text;
  }
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Classify one answer. `NONE` (case-insensitive, with or without surrounding
 * quotes/punctuation the model may add) is a DECLINATION — retry after the
 * next reply. Anything else is a title, bounded to one line and trimmed.
 */
export function classifyTitleAnswer(
  answer: string,
): { ok: true; title: string } | { ok: false; none: true } {
  const bare = answer.replace(/^["'`]+|["'`.]+$/g, '').trim();
  if (bare.length === 0) return { ok: false, none: true };
  if (bare.toUpperCase() === 'NONE') return { ok: false, none: true };
  const firstLine = bare.split('\n')[0] ?? '';
  const title = firstLine.trim();
  return title.length > 0 ? { ok: true, title } : { ok: false, none: true };
}

/**
 * Ask the model for a title. One call, one timeout, no retries inside: the
 * TRY COUNT is owned by the caller (it spans replies), the timeout by here.
 *
 * `client` is the same client the chat uses; `request` carries the prompt and
 * the model id. Resolves `{ok: false, none: false}` on ANY failure — timeout,
 * abort, server error, empty answer — never throws, never emits.
 */
export async function requestTitle(
  client: ModelClient,
  request: TitleRequest,
  signal: AbortSignal,
): Promise<TitleAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
  const onAbort = (): void => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const chunks: StreamChunk[] = [];
    const stream = client.stream(titleStreamRequest(request), controller.signal);
    for await (const chunk of stream) {
      chunks.push(chunk);
      if (controller.signal.aborted) {
        await stream.return(undefined);
        break;
      }
    }
    const text = readTitleText(chunks);
    if (text === undefined) return { ok: false, none: false };
    return classifyTitleAnswer(text);
  } catch {
    // Silent by design: a failed title is logged by the caller, never shown.
    return { ok: false, none: false };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * The per-chat title state the agent service keeps (see ChatState.titleState).
 * `tries` counts the model calls made so far; the flow gives up at
 * {@link TITLE_MAX_TRIES}. `settled` means the title is final (a real title,
 * the fallback, or a typed title) — nothing more will be asked.
 */
export interface TitleState {
  tries: number;
  settled: boolean;
}

/** Create the initial (unsettled, zero-try) title state. */
export function initialTitleState(): TitleState {
  return { tries: 0, settled: false };
}

/**
 * Should the flow try again after this turn? Yes while the title is not
 * settled and fewer than {@link TITLE_MAX_TRIES} calls have been made.
 */
export function shouldTryTitle(state: TitleState): boolean {
  return !state.settled && state.tries < TITLE_MAX_TRIES;
}

/**
 * Fold one answer into the state. Returns the new state (pure — the caller
 * stores it):
 * - a title settles the flow (`settled: true`);
 * - NONE counts a try and keeps the flow open (retry after the next reply);
 * - a failure counts a try too (the spec counts TRIES, not successes: a
 *   timeout that retried forever would starve the GPU of the chat), but a
 *   failure never settles — the next reply tries again, and the THIRD failed
 *   try ends it with the fallback like any third NONE.
 */
export function foldTitleAnswer(state: TitleState, answer: TitleAnswer): TitleState {
  const tries = state.tries + 1;
  if (answer.ok) return { tries, settled: true };
  if (tries >= TITLE_MAX_TRIES) return { tries, settled: true };
  return { tries, settled: false };
}

/** Settle the state without a title (the caller then writes the fallback). */
export function settleTitle(state: TitleState): TitleState {
  return { ...state, settled: true };
}

/**
 * The first user message of a chat's history, or undefined when the chat has
 * none (an empty chat has nothing to title — the caller does nothing).
 */
export function firstUserMessage(history: ChatMessage[]): string | undefined {
  for (const message of history) {
    if (message.role === 'user' && message.content.trim().length > 0) {
      return message.content;
    }
  }
  return undefined;
}
