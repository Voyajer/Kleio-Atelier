import type { DetectedCapabilities } from '@kleio/protocol';

import type {
  ModelClient,
  StreamChunk,
  StreamRequest,
  StreamUsage,
  WireMessage,
} from '../model/client.js';
import type { ModelError } from '../model/client.js';

/** One scripted model response step (stage 2b item 2). */
export interface FakeModelStep {
  /** Text chunks to emit in this step, in order. */
  textChunks?: string[];
  /** Reasoning chunks to emit before the text. */
  reasoningChunks?: string[];
  /** Tool calls this step asks for, in completion order (decision 010 shape). */
  toolCalls?: Array<{
    id?: string;
    name: string;
    arguments?: string;
    malformedArguments?: boolean;
  }>;
  /**
   * Follow-up item 1: text chunks emitted AFTER this step's tool calls, in
   * the SAME stream — the real wire shape (text, call, more text in one
   * response). Absent, the step ends after its calls.
   */
  postCallTextChunks?: string[];
  /** Fail with this after this step's chunks instead of finishing it. */
  failWith?: ModelError;
}

/**
 * A model that answers from a script instead of a server, so the turn runner can be
 * tested for streaming, stopping and errors without a network.
 */
export interface FakeModelOptions {
  /**
   * Scripted steps, one per `stream()` call (stage 2b item 2). A multi-step
   * turn calls `stream` once per model step; the fake replays one step per
   * call, in order. The LAST step repeats forever once the script runs out,
   * so a turn that keeps asking for tools still gets an answer.
   */
  steps?: FakeModelStep[];
  /**
   * Stage 3a item 6: the scripted answers for UTILITY calls (the title flow),
   * one per such call, in order. A utility call is one whose request carries
   * the title system prompt (see titles.ts `titleSystemPrompt`); the fake
   * routes it here instead of `steps`, so a test can script the reply and the
   * chat turns independently. Falls back to `steps` when a utility call has
   * no scripted answer left (the title flow then answers like the chat does).
   */
  utilitySteps?: FakeModelStep[];
  /** Text chunks to emit, in order. */
  textChunks?: string[];
  /** Reasoning chunks to emit before the text. */
  reasoningChunks?: string[];
  /** Delay in ms between chunks; 0 by default so tests stay fast. */
  chunkDelayMs?: number;
  /** Fail with this on any call: listModels, detectContextSize and stream. */
  failWith?: ModelError;
  /**
   * Emit this many text chunks in `stream()` and THEN fail with `failWith`
   * (stage 1.6 item 6): a stream that broke mid-reply, the case a failed turn
   * must handle by dropping the partial text instead of persisting it. Without
   * it a `failWith` throws before the first chunk, which cannot tell "dropped a
   * partial reply" apart from "stored nothing because nothing arrived".
   */
  failAfterChunks?: number;
  /** Emit this many text chunks then hang until aborted. */
  hangAfterChunks?: number;
  /**
   * Stage 3e fix pass item 1: emit the scripted tool calls of this step and
   * THEN hang until aborted — the model step's stream stays open after the
   * tool calls were delivered, so a turn is mid-flight WHEN the tool phase
   * would run. A test toggles the chat state in that window and asserts the
   * tool call enforces the NEW state (the state applies from the next tool
   * call of a running reply, decision 048 §1).
   */
  hangAfterToolCalls?: boolean;
  usage?: StreamUsage;
  models?: string[];
  contextSize?: number;
  /**
   * Stage 3c item 1: what `detectCapabilities()` reports. A test that wants
   * the probe to carry a vision (or audio) detection sets this; left out,
   * the fake reports nothing, exactly as a server that says nothing about
   * modalities. The method is present on the fake so the real probe path can
   * be exercised without a network.
   */
  capabilities?: DetectedCapabilities;
  /**
   * What `resolvedBaseUrl()` reports (stage 1.6 item 3). A test that wants to
   * see the "Using <url>" path set this to the address the fake "answered" at;
   * left out, the fake reports none, exactly as a client that has not probed.
   */
  resolvedBaseUrl?: string;
}

/** One request recorded by the fake (stage 3c item 4: the wire shape). */
export interface RecordedRequest {
  /** The messages AS SENT on the wire (content may be string | ContentPart[]). */
  readonly messages: WireMessage[];
  readonly model: string;
  readonly temperature?: number;
  readonly tools?: StreamRequest['tools'];
  /**
   * Fix (swipe regenerate drift): the preserve-reasoning setting the turn
   * carried. The fake spreads the whole request, so the field is visible here
   * too — a test that asserts a flag rode a request can read it off the record.
   */
  readonly preserveThinking?: boolean;
}

export interface FakeModel extends ModelClient {
  /**
   * Requests the fake was asked with, oldest first. `messages` is the EXACT
   * wire shape (stage 3c item 4): multimodal content stays `ContentPart[]`,
   * and the Kleio fields (`reasoning`, `attachments`, `toolImages`, `rowId`)
   * that ride at runtime are preserved by {@link wireToChatMessage}.
   */
  readonly requests: RecordedRequest[];
  /** How many chunks were actually delivered before a stop. */
  deliveredChunks: number;
}

export function createFakeModel(options: FakeModelOptions = {}): FakeModel {
  const requests: RecordedRequest[] = [];
  let deliveredChunks = 0;
  let stepIndex = 0;
  let utilityStepIndex = 0;

  /**
   * The scripted step for THIS `stream()` call: one step per call while the
   * script lasts, the last one afterwards (STAGE-2.md done-when: a script can
   * ask for a tool, get a result back, and ask again).
   */
  const nextStep = (): FakeModelStep => {
    const steps = options.steps ?? [];
    if (steps.length === 0) return {};
    const step = steps[Math.min(stepIndex, steps.length - 1)] ?? {};
    stepIndex += 1;
    return step;
  };

  /**
   * Stage 3a item 6: is this request a UTILITY call? The title flow is the
   * only utility caller today; its system prompt is the marker (the fake must
   * not need to know the prompt's wording — it recognises its OWN caller by
   * the request shape the flow builds: a system message followed by exactly
   * one user message and no tools).
   */
  const isUtilityRequest = (req: StreamRequest): boolean =>
    req.messages.length === 2 &&
    req.messages[0]?.role === 'system' &&
    req.messages[1]?.role === 'user' &&
    req.tools === undefined;

  /** The step for THIS stream call: utility calls route to `utilitySteps`. */
  const nextScriptedStep = (req: StreamRequest): FakeModelStep => {
    if (!isUtilityRequest(req)) return nextStep();
    const utility = options.utilitySteps;
    if (utility === undefined || utility.length === 0) return nextStep();
    const step = utility[Math.min(utilityStepIndex, utility.length - 1)] ?? {};
    utilityStepIndex += 1;
    return step;
  };

  const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

  /**
   * Yield chunks one at a time, honouring the delay and the abort signal, and
   * stop after `limit`. ONE helper for both loops — the normal reply and the
   * stream that breaks mid-reply (stage 1.6 item 6) — so the delay/abort
   * handling cannot drift between them and `stream` stays readable.
   *
   * A closure over `deliveredChunks` rather than a return value because that
   * count is what the tests assert about a stop. Declared after `sleep`, which
   * it calls, so the reading order matches the call order.
   */
  const yieldChunks = async function* (
    chunks: StreamChunk[],
    limit: number,
    signal: AbortSignal,
  ): AsyncGenerator<StreamChunk, void> {
    for (const [index, chunk] of chunks.entries()) {
      if (index >= limit) return;
      const delay = options.chunkDelayMs ?? 0;
      if (delay > 0) await sleep(delay, signal);
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      deliveredChunks += 1;
      yield chunk;
    }
  };

  return {
    requests,
    get deliveredChunks(): number {
      return deliveredChunks;
    },

    resolvedBaseUrl: (): string | undefined => options.resolvedBaseUrl,

    async listModels(signal: AbortSignal): Promise<string[]> {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (options.failWith) throw options.failWith;
      return options.models ?? ['fake-model'];
    },

    async detectContextSize(): Promise<number | undefined> {
      if (options.failWith) throw options.failWith;
      return options.contextSize;
    },

    async detectCapabilities(): Promise<DetectedCapabilities | undefined> {
      if (options.failWith) throw options.failWith;
      return options.capabilities;
    },

    async *stream(
      req: StreamRequest,
      signal: AbortSignal,
    ): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
      // Record the EXACT wire shape (stage 3c item 4): multimodal content
      // stays ContentPart[] so tests can assert on image_url parts, and the
      // Kleio fields that ride at runtime are preserved verbatim.
      requests.push({
        ...req,
        ...(req.tools !== undefined ? { tools: req.tools } : {}),
      });

      // With a script, the STEP owns the content (and its own failure); the
      // top-level failWith/hang knobs stay the single-step shape. Utility
      // calls (the title flow) route to their own script (stage 3a item 6).
      const step = nextScriptedStep(req);
      const chunks: StreamChunk[] = [
        ...(step.reasoningChunks ?? options.reasoningChunks ?? []).map((text) => ({
          kind: 'reasoning' as const,
          text,
        })),
        ...(step.textChunks ?? options.textChunks ?? []).map((text) => ({
          kind: 'text' as const,
          text,
        })),
        ...(step.toolCalls ?? []).map((call) => ({
          kind: 'tool-call' as const,
          id: call.id ?? '',
          name: call.name,
          arguments: call.arguments ?? '',
          malformedArguments: call.malformedArguments ?? false,
        })),
        // Follow-up item 1: the post-call text rides the SAME stream, after
        // the calls — the real wire shape (text, call, more text in one
        // response) the started-event timing fix is pinned against.
        ...(step.postCallTextChunks ?? []).map((text) => ({
          kind: 'text' as const,
          text,
        })),
      ];

      // A stream that breaks MID-REPLY (stage 1.6 item 6) delivers some chunks
      // and then fails. That is a different shape from a connection that never
      // answered, so it is handled before the fail-before-first-chunk path
      // below rather than sharing it.
      if (options.failWith && options.failAfterChunks !== undefined) {
        yield* yieldChunks(chunks, options.failAfterChunks, signal);
        // Let the caller see the attempt before the failure lands.
        await sleep(0, signal);
        throw options.failWith;
      }

      if (step.failWith) {
        await sleep(0, signal);
        throw step.failWith;
      }

      if (options.failWith) {
        // Let the caller see the connection attempt before the failure lands.
        await sleep(0, signal);
        throw options.failWith;
      }

      yield* yieldChunks(chunks, options.hangAfterChunks ?? chunks.length, signal);

      // Stage 3e fix pass item 1: the tool calls were delivered above; now the
      // stream stays open so the turn is mid-flight when the tool phase runs.
      if (
        options.hangAfterToolCalls === true &&
        chunks.some((chunk) => chunk.kind === 'tool-call')
      ) {
        await new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        });
      }

      if (options.hangAfterChunks !== undefined) {
        // Never finishes on its own; only the abort signal ends it.
        await new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => reject(new DOMException('Aborted', 'AbortError'));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        });
      }

      return options.usage;
    },
  };
}
