/**
 * A fake OpenAI-compatible server that emits TOOL CALLS, for driving the
 * stage 2b multi-step turn through the real built app over CDP.
 *
 * Why this exists: `scripts/e2e-fake-server.ts` streams plain text replies,
 * which proves the stage-1 path but nothing about a model that asks for tools.
 * Stage 2b's done-when needs a FAKE model whose tool calls drive a real
 * multi-step turn — tool-call deltas, the loop's tool phase, the real approvals
 * registry, a second model call after the result. This server is that fake
 * model. It follows the same rules as its sibling: dependency-free
 * (`node:http` only), shaped like what llama.cpp / Unsloth Studio serve,
 * NOT part of the app (nothing in `packages/` or `apps/` imports it).
 *
 * WHAT IT STREAMS
 *
 * The tool-call frames follow the OpenAI-compatible wire shape the core's
 * client parses (`packages/core/src/model/openai-client.ts`, decision 010):
 *
 *   - `delta.tool_calls` fragments with `index`, `id` (on the first fragment),
 *     `function.name` (on the first fragment) and `function.arguments`
 *     delivered as PARTIAL JSON FRAGMENTS across several chunks — the
 *     fragmented-arguments case decision 010 exists for.
 *   - `finish_reason: 'tool_calls'` on the chunk that ends the call.
 *   - A second request (the loop's next step, carrying the tool result in its
 *     messages) is answered with a short text reply, so the turn can finish.
 *
 * The scenario is chosen with `--scenario`:
 *
 *   approve   The FIRST chat request streams one echo tool call (fragmented
 *             arguments, finish_reason tool_calls). The SECOND request (after
 *             the tool result, and after the user's approval) streams a short
 *             text reply that quotes the echoed text back. This drives the
 *             approve path: call -> approval -> result -> follow-up message.
 *
 *   deny      Identical wire behaviour to `approve`. The difference is only
 *             WHAT THE USER DOES in the UI (Deny instead of Approve); the
 *             server then sees the loop's second request carrying the refusal
 *             text and answers with a text reply. Observing whether the model
 *             "sees" the refusal is the check's job, not the server's.
 *
 *   stop      A TWO-CALL multi-step turn: the FIRST request streams one echo
 *             tool call and ends its stream; the SECOND request (after the
 *             tool result and the user's approval) streams a SECOND echo tool
 *             call and ends; the THIRD request streams the follow-up text.
 *             Every stream ends after its frames, because the loop only
 *             reaches the tool phase (and its approval banner) once a stream
 *             has ended — a held-open stream would never get there. The
 *             emergency-stop check interrupts the approval wait of the SECOND
 *             call: a genuine mid-turn window of a multi-step turn.
 *
 * Flags (or the KLEIO_E2E_TOOLS_* env var of the same name):
 *
 *   --port <n>            listen port.                       KLEIO_E2E_TOOLS_PORT (default 8792)
 *   --delay <ms>          pause between chunks.            KLEIO_E2E_TOOLS_DELAY_MS (default 150)
 *   --scenario <name>     approve | deny | stop.             KLEIO_E2E_TOOLS_SCENARIO (default approve)
 *   --text <text>         the text the echo tool call echoes. KLEIO_E2E_TOOLS_TEXT
 *                         (default "hello from the fake model")
 *   --routes <both|v1|root>
 *                         route aliases, same meaning as the sibling server.
 *                         KLEIO_E2E_TOOLS_ROUTES (default both)
 *   --quiet               do not log requests.               KLEIO_E2E_TOOLS_QUIET=1
 *
 * Run it with `node --experimental-strip-types scripts/e2e-fake-tools-server.ts`
 * and point the app's Base URL at `http://127.0.0.1:<port>/v1` through the
 * Settings form — the same mechanism `verify-window.mjs`'s real-chat check
 * uses. No app code changes, no dev gates, no bypass.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/** Which route aliases the server answers (same semantics as the sibling). */
export type RouteMode = 'both' | 'v1' | 'root';

/** The three scripted scenarios (see the header). */
export type Scenario = 'approve' | 'deny' | 'stop';

/** The knobs, all settable from the command line or the environment. */
interface Options {
  port: number;
  /** Pause between streamed chunks, in milliseconds. */
  delayMs: number;
  /** Which scripted turn to drive. */
  scenario: Scenario;
  /** The text the echo tool call echoes. */
  echoText: string;
  /** Which of `/…` and `/v1/…` this server answers. */
  routes: RouteMode;
  quiet: boolean;
}

/** The routes this mode answers, as bare path suffixes. */
function routesFor(mode: RouteMode): string[] {
  if (mode === 'v1') return ['v1/models', 'v1/props', 'v1/chat/completions'];
  if (mode === 'root') return ['models', 'props', 'chat/completions'];
  return ['models', 'props', 'chat/completions', 'v1/models', 'v1/props', 'v1/chat/completions'];
}

/** A small, obviously-fake model list. */
const MODELS = ['kleio-e2e-tools-8b', 'kleio-e2e-plain-8b'] as const;

/**
 * The `/props` body this server reports. Deliberately its OWN copy rather
 * than an import of the sibling server's: this file runs under Node's type
 * stripping (`node --experimental-strip-types`), which resolves import
 * specifiers literally, so importing `./e2e-fake-server.js` would look for a
 * file that does not exist. The duplication is a few lines of static JSON,
 * and the shape it must match is pinned by the sibling's own tests.
 *
 * Kept in step with `packages/core/src/model/fixtures/props.ts` and the
 * sibling server: `n_ctx` lives in `default_generation_settings`, surrounded
 * by the same noise a real /props body carries, and `n_ctx` is deliberately
 * DIFFERENT from `n_ctx_train` so a wrong reader is visibly wrong.
 */
function propsBody(contextSize: number): Record<string, unknown> {
  return {
    build_info: 'b4580-e2efake-tools',
    model_path: '/home/user/.config/unsloth/models/kleio-e2e-tools-8b-q4_k_m.gguf',
    model_alias: 'kleio-e2e-tools',
    chat_template: 'qwen3',
    n_ctx_train: 32768,
    n_ctx_max: 32768,
    n_parallel: 1,
    n_gpu_layers: 99,
    n_threads: 8,
    total_slots: 1,
    slot: [{ id: 0, n_ctx: 0, n_sequences: 1, is_processing: false, prompt: 'hi' }],
    timing_stats: { prompt_n: 4, prompt_ms: 12.5, prompt_per_token_ms: 3.125 },
    // The real location of the context window (stage 1.5 item 3).
    default_generation_settings: {
      n_ctx: contextSize,
      n_gpu_layers: 99,
      seed: -1,
      params: { temperature: 0.7, top_k: 40, top_p: 0.95, min_p: 0.0 },
      antiprompt: ['<|user|>'],
      samplers: ['min_p', 'temperature', 'top_k', 'top_p'],
    },
    vocab: { type: 'bpe' },
    n_vocab: 151936,
    modalities: { vision: false, audio: false },
  };
}

/** The context size this server reports in /props (the sibling's default). */
const REPORTED_CONTEXT_SIZE = 16384;

/** The echo text when `--text` was not given. */
export const DEFAULT_ECHO_TEXT = 'hello from the fake model';

/**
 * The approval-note marker line's distinctive prefix (mirrors
 * `NOTE_MARKER_LINE` in `packages/core/src/tools/note-marker.ts`). The fake
 * server cannot import it — it runs under Node's type stripping, which resolves
 * import specifiers literally — so the prefix is duplicated here, the same
 * deliberate duplication the `/props` body above uses. It identifies the ONE
 * user-role message the loop injects MID-phase (the approval note), so a
 * request whose LAST message is such a note is "continue this turn", not a new
 * turn (see the fresh-turn rule in `inspectHistory`).
 */
const NOTE_MARKER_PREFIX = '>>> kleio-approval-note:';

/** Read one flag, falling back to the environment. */
function flag(argv: string[], name: string, env: string): string | undefined {
  const index = argv.indexOf(name);
  if (index !== -1) return argv[index + 1];
  const fromEnv = process.env[env];
  return fromEnv === undefined || fromEnv.length === 0 ? undefined : fromEnv;
}

const SCENARIOS: Scenario[] = ['approve', 'deny', 'stop'];
const ROUTE_MODES: RouteMode[] = ['both', 'v1', 'root'];

/**
 * Parse `--scenario`, refusing to guess. A run that meant `--scenario stop`
 * and typo'd it must not quietly drive the approve script, where the stop
 * behaviour under test is invisible.
 */
function parseScenario(argv: string[], env: string): Scenario {
  const raw = flag(argv, '--scenario', env);
  if (raw === undefined) return 'approve';
  if (!SCENARIOS.includes(raw as Scenario)) {
    throw new Error(
      `--scenario must be one of ${SCENARIOS.join(', ')} (got "${raw}"); refusing to guess`,
    );
  }
  return raw as Scenario;
}

/** Parse `--routes`, refusing to guess (same rule as the sibling server). */
function parseRoutes(argv: string[], env: string): RouteMode {
  const raw = flag(argv, '--routes', env);
  if (raw === undefined) return 'both';
  if (!ROUTE_MODES.includes(raw as RouteMode)) {
    throw new Error(
      `--routes must be one of ${ROUTE_MODES.join(', ')} (got "${raw}"); refusing to guess`,
    );
  }
  return raw as RouteMode;
}

/** Parse `--delay`, a non-negative integer, refusing to guess. */
function parseDelay(argv: string[], env: string): number {
  const raw = flag(argv, '--delay', env);
  if (raw === undefined) return 150;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== raw.trim()) {
    throw new Error(`--delay must be a non-negative integer (got "${raw}"); refusing to guess`);
  }
  return parsed;
}

function parseOptions(argv: string[]): Options {
  const portRaw = flag(argv, '--port', 'KLEIO_E2E_TOOLS_PORT');
  return {
    port: portRaw === undefined ? 8792 : Number.parseInt(portRaw, 10),
    delayMs: parseDelay(argv, 'KLEIO_E2E_TOOLS_DELAY_MS'),
    scenario: parseScenario(argv, 'KLEIO_E2E_TOOLS_SCENARIO'),
    echoText: flag(argv, '--text', 'KLEIO_E2E_TOOLS_TEXT') ?? DEFAULT_ECHO_TEXT,
    routes: parseRoutes(argv, 'KLEIO_E2E_TOOLS_ROUTES'),
    quiet: argv.includes('--quiet') || process.env.KLEIO_E2E_TOOLS_QUIET === '1',
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

/** True when `path` is one of the routes this mode answers. */
function routeIsServed(path: string, mode: RouteMode): boolean {
  const bare = path.replace(/^\/+/, '');
  return routesFor(mode).includes(bare);
}

/** One SSE data frame, in the OpenAI chat-completion chunk shape. */
function frame(delta: Record<string, unknown>, finishReason?: string): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-e2e-tools',
    object: 'chat.completion.chunk',
    model: MODELS[0],
    choices: [
      {
        index: 0,
        delta,
        ...(finishReason !== undefined ? { finish_reason: finishReason } : {}),
      },
    ],
  })}`;
}

/**
 * Split one JSON payload into FRAGMENTS, the way a real server streams
 * arguments token by token. The fragments are deliberately small (4
 * characters) and land on arbitrary byte boundaries inside the JSON, so the
 * client's concatenation is exercised the way decision 010 describes.
 */
function fragments(payload: string, size = 4): string[] {
  const out: string[] = [];
  for (let index = 0; index < payload.length; index += size) {
    out.push(payload.slice(index, index + size));
  }
  return out;
}

/**
 * The tool-call frames for ONE echo call, in the OpenAI wire shape:
 *
 * 1. first fragment: `index: 0`, `id`, `function.name`, first arguments bytes;
 * 2. following fragments: `index: 0`, arguments bytes only;
 * 3. a chunk with `finish_reason: 'tool_calls'` and an empty delta.
 *
 * `callId` is the server's call id; the client hands it to the loop unchanged.
 */
export function buildToolCallFrames(callId: string, argsPayload: string): string[] {
  const parts = fragments(argsPayload);
  const frames: string[] = [];
  // 1. The opening fragment carries id + name + the first argument bytes.
  frames.push(
    frame({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          index: 0,
          id: callId,
          function: { name: 'echo', arguments: parts[0] ?? '' },
        },
      ],
    }),
  );
  // 2. The rest are arguments-only fragments.
  for (const part of parts.slice(1)) {
    frames.push(frame({ tool_calls: [{ index: 0, function: { arguments: part } }] }));
  }
  // 3. The call is complete.
  frames.push(frame({}, 'tool_calls'));
  return frames;
}

/** The frames of the short text reply that follows a tool result. */
function buildFollowUpFrames(echoText: string, sawRefusal: boolean): string[] {
  const lead = sawRefusal
    ? 'The user refused that action. '
    : `The echo tool ran. It echoed: "${echoText}". `;
  const frames: string[] = [
    frame({ role: 'assistant', content: null }),
    frame({ content: `${lead}Here is the follow-up message. ` }),
    frame({ content: `Token 1. ` }),
    frame({ content: `Token 2. ` }),
    frame({}, 'stop'),
  ];
  frames.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl-e2e-tools',
      object: 'chat.completion.chunk',
      model: MODELS[0],
      choices: [],
      usage: { prompt_tokens: 30, completion_tokens: 12 },
    })}`,
  );
  frames.push('data: [DONE]');
  return frames;
}

/**
 * The frames of the SECOND model call in the `stop` scenario: after the first
 * echo tool ran, the model asks for a SECOND echo call. This is what makes the
 * turn genuinely MULTI-STEP — the loop finishes step 1 (tool 1 + its approval),
 * calls the model again, and the second call's approval is a real mid-turn
 * window the emergency stop can cut. The call id differs so the loop and the
 * UI treat it as a new call.
 */
function buildSecondToolCallFrames(callId: string, argsPayload: string): string[] {
  return buildToolCallFrames(callId, argsPayload);
}

/**
 * One message as the request body carries it — the subset this server reads.
 * Deliberately structural rather than string-scanning: the validation below
 * checks the WIRE SHAPE (assistant `tool_calls`, `role: "tool"` with a
 * matching `tool_call_id`), not whether some content string happens to look
 * like a tool result.
 */
interface WireMessage {
  role?: string;
  content?: string;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
  tool_call_id?: string;
  name?: string;
}

/**
 * Decide whether the request's history already carries a tool result, and
 * whether it carries the DENIAL text rather than a successful echo.
 *
 * Stage 2b fix 1: a step-2 request (one that already has a tool result, i.e.
 * NOT a fresh turn) must be VALIDATED, not guessed at. The validation rules,
 * stated precisely:
 *
 *  (i)  there MUST be an assistant message carrying a non-empty `tool_calls`
 *       array — a tool result without the assistant message that asked for
 *       the call is a malformed conversation and is rejected;
 *  (ii) every `role: "tool"` message's `tool_call_id` MUST match the `id` of
 *       an entry in a PRECEDING assistant `tool_calls` array — a result that
 *       pairs to no call is rejected;
 *  (iii) every `id` in an assistant `tool_calls` array MUST be answered by a
 *       `role: "tool"` message carrying that `tool_call_id` somewhere in the
 *       request — an orphaned call id is rejected. This is the INVERSE of
 *       (ii), added with the stage 2b fix 1 second pass: `run-turn.ts` now
 *       gives EVERY tool_call id a result before the next model call —
 *       including "Not run: the user stopped." for calls the user skipped —
 *       so an orphaned id means that invariant regressed, and a request
 *       carrying one is rejected instead of silently continued.
 *
 * A rejection is a clear NON-STREAMING error response (400 + a JSON body
 * carrying a distinct reason string the driver/tests assert on), never an
 * SSE stream. The scenario behaviour (approve / deny / stop) is unchanged:
 * a valid request is answered exactly as before.
 */
/** What one pass over the request's messages produced. */
interface HistoryScan {
  hasToolResult: boolean;
  sawRefusal: boolean;
  toolResultCount: number;
  /** True once an assistant message with a non-empty tool_calls was seen. */
  sawToolCalls: boolean;
  /** First validation failure, if any (see the rules above). */
  rejection: string | undefined;
  /** Ids from assistant tool_calls arrays seen SO FAR, for rule (ii). */
  knownCallIds: Set<string>;
  /** Ids answered by a role:"tool" message seen SO FAR, for rule (iii). */
  answeredCallIds: Set<string>;
}

/**
 * Fold one message into the scan state: collect assistant call ids, collect
 * the ids answered by tool results, count tool results, remember a refusal,
 * and apply validation rules (i) and (ii). Rule (iii) is a pass AFTER the
 * fold (see `inspectHistory`), because it compares the two collected sets.
 * Mutates `scan` in place; kept separate from `inspectHistory` so the
 * per-message logic stays readable and small.
 */
function scanMessage(message: WireMessage, scan: HistoryScan): void {
  const role = message.role ?? '';
  const content = message.content ?? '';

  if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    scan.sawToolCalls = true;
    for (const call of message.tool_calls) {
      const id = call.id;
      if (typeof id === 'string' && id.length > 0) scan.knownCallIds.add(id);
    }
  }

  if (role === 'tool') {
    scan.hasToolResult = true;
    scan.toolResultCount += 1;
    const answeredId = message.tool_call_id;
    if (typeof answeredId === 'string' && answeredId.length > 0) {
      scan.answeredCallIds.add(answeredId);
    }
    recordToolMessageProblem(message, scan);
  }

  if (content.includes('The user denied this action.')) scan.sawRefusal = true;
}

/**
 * Validation rules (i) and (ii) for one `role: "tool"` message. The FIRST
 * failure wins and is recorded once; later messages cannot overwrite it.
 */
function recordToolMessageProblem(message: WireMessage, scan: HistoryScan): void {
  if (scan.rejection !== undefined) return;
  // (i) A tool result with no assistant tool_calls message BEFORE it is a
  // malformed conversation.
  if (!scan.sawToolCalls) {
    scan.rejection = 'tool-result-without-assistant-tool-calls';
    return;
  }
  // (ii) The result's tool_call_id must match a PRECEDING assistant
  // tool_calls id.
  const callId = message.tool_call_id;
  if (typeof callId !== 'string' || callId.length === 0) {
    scan.rejection = 'tool-message-missing-tool-call-id';
    return;
  }
  if (!scan.knownCallIds.has(callId)) {
    scan.rejection = 'tool-call-id-matches-no-assistant-tool-call';
  }
}

/**
 * One line per request message for the request log: the role, the content
 * (whitespace-collapsed and truncated so a long tool envelope stays one
 * line), and — for an assistant message — the ids of its tool_calls. This is
 * what lets a real-window run PROVE what the conversation carried: e.g. that
 * the second turn's request includes the first turn's final assistant answer
 * (stage 2b fix pass 3). The log is dev-only output of a dev-only fake
 * server; the traffic is scripted and local, so there are no secrets to hide.
 */
function describeHistory(raw: string): string[] {
  let body: { messages?: WireMessage[] };
  try {
    body = JSON.parse(raw) as { messages?: WireMessage[] };
  } catch {
    return ['(unparseable body)'];
  }
  return (body.messages ?? []).map((message) => {
    const role = message.role ?? '?';
    const content = (message.content ?? '').replace(/\s+/g, ' ').trim();
    const shown = content.length > 200 ? `${content.slice(0, 197)}...` : content;
    const calls =
      message.tool_calls !== undefined && message.tool_calls.length > 0
        ? ` tool_calls=[${message.tool_calls.map((call) => call.id ?? '?').join(', ')}]`
        : '';
    return `${role}: "${shown}"${calls}`;
  });
}

function inspectHistory(raw: string): {
  hasToolResult: boolean;
  sawRefusal: boolean;
  toolResultCount: number;
  rejection: string | undefined;
  freshTurn: boolean;
} {
  let body: { messages?: WireMessage[] };
  try {
    body = JSON.parse(raw) as { messages?: WireMessage[] };
  } catch {
    return {
      hasToolResult: false,
      sawRefusal: false,
      toolResultCount: 0,
      rejection: undefined,
      freshTurn: true,
    };
  }
  const scan: HistoryScan = {
    hasToolResult: false,
    sawRefusal: false,
    toolResultCount: 0,
    sawToolCalls: false,
    rejection: undefined,
    knownCallIds: new Set<string>(),
    answeredCallIds: new Set<string>(),
  };
  for (const message of body.messages ?? []) {
    scanMessage(message, scan);
  }
  // Rule (iii), a pass AFTER the fold: every assistant tool_call id must have
  // been answered by a role:"tool" message somewhere in the request. The loop
  // (`run-turn.ts`) records a result for EVERY id before the next model call —
  // including "Not run: the user stopped." for calls the user stopped — so an
  // orphaned id means that invariant regressed and the request is rejected.
  // The comparison is over the WHOLE history, not just the last tool_calls
  // message: in a well-formed history every assistant tool_calls message is
  // answered before the next assistant message, so a whole-history check is
  // both correct and strict.
  if (scan.rejection === undefined) {
    for (const callId of scan.knownCallIds) {
      if (!scan.answeredCallIds.has(callId)) {
        scan.rejection = 'assistant-tool-call-without-result';
        break;
      }
    }
  }
  // Stage 2b fix pass 3: FRESH-TURN detection for a SECOND user message sent
  // after a completed tool turn. Fix 1 made the loop persist the whole
  // conversation (the assistant tool_calls message, the tool results, the final
  // reply), so a request for a genuinely NEW turn still carries the PREVIOUS
  // turn's tool results. The old "!hasToolResult" rule therefore answered such
  // a request with the follow-up text instead of a fresh tool call — the
  // freshTurn=false trap the second fix pass hit in the real window (§4.5).
  // The correct signal is structural: a request is FRESH when its LAST message
  // is a genuine user message. The one user-role message the loop injects
  // mid-phase is the approval note, so a trailing note means "continue this
  // turn". An empty history is a fresh turn (the scripted tests send one).
  const messages = body.messages ?? [];
  const last = messages.at(-1);
  const lastIsUser = last?.role === 'user';
  const lastIsNote = lastIsUser && (last?.content ?? '').startsWith(NOTE_MARKER_PREFIX);
  const freshTurn = messages.length === 0 || (lastIsUser && !lastIsNote);
  return {
    hasToolResult: scan.hasToolResult,
    sawRefusal: scan.sawRefusal,
    toolResultCount: scan.toolResultCount,
    rejection: scan.rejection,
    freshTurn,
  };
}

/**
 * Write SSE frames, stopping the moment the client goes away.
 *
 * `endResponse` defaults to true: the response is ended when the frames are
 * done, so a client waiting for the body to finish (a test, or the real
 * client's SSE reader) is not left hanging on an open stream. The `stop`
 * scenario passes false so it can hold the stream open itself via
 * `streamOpenTail` — ending the response here would make that tail exit
 * immediately (it checks `writableEnded`), and the "long stream" the
 * emergency stop is supposed to cut would never exist.
 */
async function streamFrames(
  response: ServerResponse,
  frames: string[],
  delayMs: number,
  endResponse = true,
): Promise<{ sent: number; disconnected: boolean }> {
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });

  let disconnected = false;
  response.on('close', () => {
    disconnected = true;
  });

  let sent = 0;
  for (const one of frames) {
    if (disconnected || response.writableEnded || response.destroyed) break;
    try {
      const ok = response.write(`${one}\n\n`);
      sent += 1;
      if (!ok) {
        await new Promise<void>((resolve) => response.once('drain', resolve));
      }
    } catch {
      disconnected = true;
      break;
    }
    await sleep(delayMs);
  }

  // End the response when the frames are done, so a client waiting for the
  // body to finish (a test, or the real client's SSE reader) is not left
  // hanging on an open stream. The `stop` scenario holds its stream open
  // separately via `streamOpenTail`, which ends the response itself.
  if (endResponse && !response.writableEnded && !response.destroyed) {
    try {
      response.end();
    } catch {
      /* already gone */
    }
  }
  return { sent, disconnected };
}

/**
 * The `stop` scenario's two-call multi-step turn, by tool-result count:
 *   0 (fresh):      the model asks for echo call #1; this stream ENDS after
 *                   the frames, because the loop must see the call complete
 *                   before it can run it.
 *   1:              the model asks for echo call #2 — the loop is now mid
 *                   multi-step turn. This stream ALSO ends after the frames:
 *                   the loop only announces a tool call once the stream that
 *                   carried it has ENDED (drainStream waits for the body), so
 *                   a held-open stream would never reach the tool phase at
 *                   all. The emergency stop cuts the APPROVAL WAIT of call #2
 *                   — a genuine mid-turn window of a multi-step turn.
 *   2 or more:      the follow-up text, if the stop never happened.
 */
async function streamStopScenario(
  response: ServerResponse,
  options: Options,
  toolResultCount: number,
  sawRefusal: boolean,
  log: (line: string) => void,
): Promise<void> {
  const argsPayload = JSON.stringify({ text: options.echoText });
  if (toolResultCount === 0) {
    const outcome = await streamFrames(
      response,
      buildToolCallFrames('call-e2e-echo-1', argsPayload),
      options.delayMs,
    );
    log(
      `stop step 1 (call #1) finished: sent=${outcome.sent} ` +
        `disconnected=${String(outcome.disconnected)}`,
    );
    return;
  }
  if (toolResultCount === 1) {
    const outcome = await streamFrames(
      response,
      buildSecondToolCallFrames('call-e2e-echo-2', argsPayload),
      options.delayMs,
    );
    log(
      `stop step 2 (call #2) finished: sent=${outcome.sent} ` +
        `disconnected=${String(outcome.disconnected)}`,
    );
    return;
  }
  const outcome = await streamFrames(
    response,
    buildFollowUpFrames(options.echoText, sawRefusal),
    options.delayMs,
  );
  log(
    `stop step 3 (follow-up) finished: sent=${outcome.sent} ` +
      `disconnected=${String(outcome.disconnected)}`,
  );
}

/** Create the server. Exported so a test or a driver can start it. */
export function createFakeToolsServer(options: Options) {
  // How many chat requests have been served, for the log only. The
  // tool-call-vs-follow-up decision is made from the REQUEST's own history
  // (see below), NOT from this counter: a server that keeps state across
  // turns would answer a SECOND run's first request with the follow-up text
  // instead of the tool call, which is exactly the mistake a fresh run must
  // not make. History-based detection is stateless, so every run behaves the
  // same whether it is the first or the tenth.
  let chatRequests = 0;

  return createServer((request, response) => {
    const url = request.url ?? '/';
    const method = request.method ?? 'GET';
    const log = (line: string): void => {
      if (!options.quiet) console.log(`[fake-tools] ${line}`);
    };
    log(`${method} ${url}`);

    if (method === 'GET' && routeIsServed(url, options.routes) && url.endsWith('/props')) {
      json(response, 200, propsBody(REPORTED_CONTEXT_SIZE));
      return;
    }

    if (method === 'GET' && routeIsServed(url, options.routes) && url.endsWith('/models')) {
      json(response, 200, {
        object: 'list',
        data: MODELS.map((id) => ({
          id,
          object: 'model',
          created: 1700000000,
          owned_by: 'kleio-e2e-tools',
        })),
      });
      return;
    }

    if (
      method === 'POST' &&
      routeIsServed(url, options.routes) &&
      url.endsWith('/chat/completions')
    ) {
      void readBody(request)
        .then(async (raw) => {
          chatRequests += 1;
          const { sawRefusal, toolResultCount, rejection, freshTurn } = inspectHistory(raw);
          // Stage 2b fix pass 3: log the request's MESSAGE HISTORY — one line
          // per message, role + content (+ tool_call ids) — so a real-window
          // run can PROVE what the conversation carried: e.g. that the second
          // turn's request includes the first turn's final assistant answer.
          // Logged before the validation so even a rejected request shows its
          // contents. Dev-only output of a dev-only fake server; the traffic
          // is scripted and local, so there are no secrets to hide.
          const history = describeHistory(raw);
          for (const [index, line] of history.entries()) {
            log(`chat request #${chatRequests} message[${index}] ${line}`);
          }
          // Stage 2b fix 1: a step-2 request (one carrying a tool result)
          // whose conversation is malformed — no assistant tool_calls, a tool
          // result pairing to no call, or an assistant tool_call id with no
          // tool result — is REJECTED with a clear non-streaming error and a
          // distinct reason string. The check runs BEFORE any stream starts,
          // so a rejected request never produces a half-written SSE body.
          if (rejection !== undefined) {
            log(`chat request #${chatRequests}: REJECTED — ${rejection}`);
            json(response, 400, {
              error: {
                message: `fake tools server rejected the request: ${rejection}`,
                type: 'invalid_request_error',
                code: rejection,
              },
            });
            return;
          }
          // A FRESH turn: the request's LAST message is a genuine user message
          // (the structural rule in `inspectHistory`), so this is the model's
          // first ask for THIS turn and it streams the tool call — including a
          // SECOND user message after a completed tool turn, whose history
          // still carries the previous turn's tool results. A LATER request
          // (the loop came back mid-phase with the tool result, the refusal or
          // the approval note) streams the follow-up text. Decided from the
          // request, never from server state, so a second run of the app
          // against the same server is answered correctly.
          log(
            `chat request #${chatRequests}: scenario=${options.scenario} ` +
              `freshTurn=${String(freshTurn)} toolResults=${String(toolResultCount)} ` +
              `sawRefusal=${String(sawRefusal)}`,
          );

          // A FRESH turn: stream the echo tool call.
          if (freshTurn && options.scenario !== 'stop') {
            const argsPayload = JSON.stringify({ text: options.echoText });
            const outcome = await streamFrames(
              response,
              buildToolCallFrames('call-e2e-echo-1', argsPayload),
              options.delayMs,
            );
            log(
              `tool-call stream finished: sent=${outcome.sent} disconnected=${String(outcome.disconnected)}`,
            );
            return;
          }

          // The `stop` scenario is a TWO-CALL multi-step turn:
          //   request 1 (fresh):  the model asks for echo call #1;
          //   request 2 (1 tool result): the model asks for echo call #2 — the
          //     loop is now mid multi-step turn, and call #2's approval is the
          //     window the emergency stop cuts;
          //   request 3 (2 tool results): the follow-up text, if the stop never
          //     happened. Both tool-call streams END after their frames: the
          //     loop only reaches the tool phase once a stream has ended.
          if (options.scenario === 'stop') {
            await streamStopScenario(response, options, toolResultCount, sawRefusal, log);
            return;
          }

          // A LATER request: the loop came back with the tool result (or the
          // refusal). Answer with a short text reply so the turn can finish.
          const outcome = await streamFrames(
            response,
            buildFollowUpFrames(options.echoText, sawRefusal),
            options.delayMs,
          );
          log(
            `follow-up stream finished: sent=${outcome.sent} disconnected=${String(outcome.disconnected)}`,
          );
        })
        .catch((error: unknown) => {
          log(`chat request failed: ${error instanceof Error ? error.message : String(error)}`);
          if (!response.headersSent) {
            json(response, 500, { error: { message: 'fake tools server error' } });
          }
        });
      return;
    }

    json(response, 404, { error: { message: `no route for ${method} ${url}` } });
  });
}

function main(): void {
  const options = parseOptions(process.argv.slice(2));
  const server = createFakeToolsServer(options);

  server.listen(options.port, '127.0.0.1', () => {
    console.log(`[fake-tools] Kleio e2e TOOLS fake server on http://127.0.0.1:${options.port}`);
    console.log(`[fake-tools]   base URL for the app:  http://127.0.0.1:${options.port}/v1`);
    console.log(`[fake-tools]   scenario: ${options.scenario}`);
    console.log(`[fake-tools]   echo text: "${options.echoText}"`);
    console.log(
      `[fake-tools]   routes served: ${options.routes}; ${options.delayMs}ms between chunks`,
    );
  });

  server.on('error', (error: Error) => {
    console.error(`[fake-tools] failed to listen: ${error.message}`);
    process.exitCode = 1;
  });

  const shutdown = (): void => {
    server.close(() => process.exit(0));
    // Do not hang on a client that is mid-stream when asked to stop.
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

// Only run as a program, so importing `createFakeToolsServer` stays side-effect free.
if (process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`) {
  main();
}
