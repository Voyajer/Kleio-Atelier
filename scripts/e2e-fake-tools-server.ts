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
 * The STAGE 2C scenarios drive the terminal and file tools. They are
 * STATELESS like the 2b ones: every ask is decided from the REQUEST's own
 * history (the tool-result count and, where a terminal is involved, the
 * `term-N` id read out of the last tool result), so a second run against the
 * same server behaves identically. The driver (`verify-2c-window.mjs`) runs
 * one scenario per fresh app session and per fresh server.
 *
 *   term-open-run    Turn 1 streams `terminal {action:open}`; turn 2 streams
 *                    `terminal {action:run, command: echo ...}` (the command
 *                    text comes from `--command`); turn 3 streams the
 *                    follow-up text. Drives the terminal tab + the approved
 *                    run with visible output.
 *
 *   term-timeout     Turn 1 `terminal open`; turn 2 `terminal run` with a
 *                    LONG command (`--long-command`, default `sleep 30`) and
 *                    a SHORT wait (`--timeout-ms`, default 1500) so the tool
 *                    reports "still running" with the terminal id; turn 3
 *                    `terminal read` (the driver approves it only AFTER the
 *                    long command finished, so the read returns MORE output);
 *                    turn 4 the follow-up text.
 *
 *   term-interrupt   Turn 1 `terminal open`; turn 2 `terminal run` of the
 *                    long command (default `sleep 30`) with the DEFAULT wait,
 *                    so it times out; turn 3 `terminal interrupt`; turn 4 a
 *                    SECOND `terminal run` of a SHORT command (`--second-
 *                    command`, default `echo after-interrupt`) that proves the
 *                    shell stayed open AND that the second run waits for a
 *                    NEW end marker (the stage 2c item 9 bug fix); turn 5 the
 *                    follow-up text.
 *
 *   sudo-prompt      Turn 1 `terminal open`; turn 2 `terminal run` of the
 *                    fake sudo program (`--sudo-command`, default
 *                    `fake-sudo`) with a short wait so the call reports
 *                    still-running WHILE the prompt waits; turn 3 `terminal
 *                    read` — the manager's lock makes the tool answer
 *                    "waiting for the user to enter the password"; turn 4 the
 *                    follow-up text. The fake program (written by the driver
 *                    into the temp cwd) prints a sudo-style prompt, reads the
 *                    password SILENTLY (`read -rs`, so the sentinel never
 *                    appears on screen or in a screenshot) and prints
 *                    PASSWORD-ACCEPTED. The driver types the sentinel into
 *                    the tab; every log surface is then scanned for it.
 *
 *   file-diff        Turn 1 `file_read` of a temp file (registers the
 *                    fingerprint; no approval); turn 2 `file_edit` — the
 *                    approval box shows the diff; the driver mutates the file
 *                    WHILE the edit approval is pending, so apply hits the
 *                    "changed after the diff was shown — the edit was NOT
 *                    applied" refusal; turn 3 the follow-up text.
 *
 *   deny-terminal    Turn 1 streams `terminal {action:run}`; the user DENIES.
 *                    The loop continues with the refusal text; turn 2 streams
 *                    the follow-up. Proves Deny still works for a terminal
 *                    command.
 *
 *   dismiss-terminal Turn 1 streams `terminal {action:run}`; the user DEFERS
 *                    and then DISMISSES. The loop continues with the dismiss
 *                    text; turn 2 streams the follow-up. Proves Dismiss still
 *                    works for a terminal command.
 *
 *   emergency-stop   Turn 1 `terminal open`; turn 2 `terminal run` of a LONG
 *                    command (`sleep 30`) with the DEFAULT wait. The driver
 *                    clicks Approve, waits until the command is actually
 *                    running, then sends `stop` over the REAL control socket
 *                    (scripts/send-stop.ts). The tool phase is interrupted, so
 *                    the loop finishes with the stop note; turn 3 (if the
 *                    driver sends another message) streams the follow-up. The
 *                    driver then proves the shells STAYED OPEN by typing into
 *                    the tab and reading the xterm DOM.
 *
 * The STAGE 2D scenarios drive the Always/Never rule path. Same stateless
 * rule as 2c (every ask is decided from the REQUEST's own history), with one
 * new signal: whether the history already carries the user's refusal of THIS
 * step's ask. That is what lets a scenario re-ask the SAME command on a
 * second user turn — the shape scenarios (c) and (d) need — without the
 * server keeping any state.
 *
 *   sudo-approval    Turn 1 `terminal open`; turn 2 `terminal run` of the
 *                    BROAD command (`--command`, e.g. `sudo -u root true`).
 *                    The run is ASKED (the banner's Always button is the
 *                    scenario's subject — the server only scripts the ask);
 *                    the driver saves an Always rule through the dialog and
 *                    DENIES the request, so nothing privileged ever runs.
 *
 *   always-run       Turn 1 `terminal open`; turn 2 `terminal run` (asked;
 *                    the driver saves an Always rule and DENIES — the rule is
 *                    the state that matters, not this turn); turn 3 the
 *                    driver sends a SECOND user message and the model asks
 *                    for the SAME command AGAIN — this time the app's own
 *                    Always rule covers it, so it runs with NO banner and the
 *                    "ran under rule" line is the check's subject.
 *
 *   never-block      Turn 1 `terminal open`; turn 2 `terminal run` (asked;
 *                    the driver saves a NEVER rule and DENIES); turn 3 the
 *                    driver sends a SECOND user message and the model asks
 *                    for the SAME command AGAIN — the app's Never rule
 *                    BLOCKS it: no banner, a denied line, and the command
 *                    must never run.
 *
 *   rules-manage     One `terminal run` ask (the driver denies it), so the
 *                    scenario has a turn to complete while the driver works
 *                    the Rules section in Settings: the stored rules show in
 *                    the list, one is edited, one is deleted. No second ask:
 *                    the check is the Settings UI, not the model.
 *
 * Flags (or the KLEIO_E2E_TOOLS_* env var of the same name):
 *
 *   --port <n>            listen port.                       KLEIO_E2E_TOOLS_PORT (default 8792)
 *   --delay <ms>          pause between chunks.            KLEIO_E2E_TOOLS_DELAY_MS (default 150)
 *   --scenario <name>     see the Scenario list above.       KLEIO_E2E_TOOLS_SCENARIO (default approve)
 *   --text <text>         the text the echo tool call echoes. KLEIO_E2E_TOOLS_TEXT
 *                         (default "hello from the fake model")
 *   --routes <both|v1|root>
 *                         route aliases, same meaning as the sibling server.
 *                         KLEIO_E2E_TOOLS_ROUTES (default both)
 *   --quiet               do not log requests.               KLEIO_E2E_TOOLS_QUIET=1
 *   --full-log-content    log a message's whole content, untruncated.
 *                         KLEIO_E2E_TOOLS_FULL_LOG_CONTENT=1
 *   --vision              report `modalities: { vision: true }` in /props, so
 *                         the app's probe detects a model WITH vision (stage
 *                         3c item 8: the real-window attach-image check needs
 *                         a vision-capable server; the DEFAULT stays false,
 *                         what every earlier check assumed).
 *                         KLEIO_E2E_TOOLS_VISION=1
 *   --two-calls           the `mid-text-tool` scenario's first fresh turn asks
 *                         TWO file_read calls in ONE stream (text, call 1,
 *                         text, call 2, text) — follow-up item 1's two-call
 *                         shape. The DEFAULT stays the one-call shape.
 *                         KLEIO_E2E_TOOLS_TWO_CALLS=1
 *   --markdown            the `mid-text-tool` scenario's mid-reply texts
 *                         carry MARKDOWN (bold before the call, inline code
 *                         after) — follow-up item 2's shape, whose segments
 *                         must render as markdown, not plain text. The
 *                         DEFAULT stays the plain-text shape.
 *                         KLEIO_E2E_TOOLS_MARKDOWN=1
 *   --long-reply-sentences <n>
 *                         the `long-plain` scenario's reply length: the
 *                         number of repeated sentences in its ONE assistant
 *                         text message (default 400, roughly 2400 tokens at
 *                         the 4-chars-per-token estimate the budget uses).
 *                         KLEIO_E2E_TOOLS_LONG_REPLY_SENTENCES
 *
 * Run it with `node --experimental-strip-types scripts/e2e-fake-tools-server.ts`
 * and point the app's Base URL at `http://127.0.0.1:<port>/v1` through the
 * Settings form — the same mechanism `verify-window.mjs`'s real-chat check
 * uses. No app code changes, no dev gates, no bypass.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/** Which route aliases the server answers (same semantics as the sibling). */
export type RouteMode = 'both' | 'v1' | 'root';

/** The scripted scenarios (see the header). */
export type Scenario =
  | 'approve'
  | 'deny'
  | 'stop'
  | 'term-open-run'
  | 'term-two-open'
  | 'term-timeout'
  | 'term-interrupt'
  | 'sudo-prompt'
  | 'file-diff'
  | 'deny-terminal'
  | 'dismiss-terminal'
  | 'emergency-stop'
  | 'sudo-approval'
  | 'always-run'
  | 'never-block'
  | 'rules-manage'
  | 'transcript'
  // Stage 2g item 14: the scenarios the real-window run of items 6-13 drives.
  | 'term-failed-start'
  | 'term-implicit-run'
  | 'term-justification'
  | 'term-read-no-ask'
  // Stage 3a item 10: the title-flow check. The request's FIRST message
  // carries the title system prompt ('You name chats.'), so the server can
  // tell a title call from a chat call by shape alone.
  | 'title'
  // Stage 3a item 10: a plain text reply for every request — the turn
  // completes with NO tool call, so the checks that only need a completed
  // turn run with the dev gate closed (the production shape).
  | 'plain'
  // Stage 3b item 10: a rich markdown reply (headings, list, code fence,
  // table, math, link) so the real-window driver can assert the renderer
  // renders every markdown feature in a real window.
  | 'markdown'
  // Fix B (stage 3e prep): a reply carrying the WORST-CASE content for
  // the chat wrapping — one long unbroken token run (no spaces), a long
  // unbroken code line, and an inline image — so a real-window check can
  // assert the bubbles wrap and the messages area never scrolls sideways.
  | 'overflow'
  // Stage 3d item 7: a TEXT loop — a short unit repeated back to back,
  // streamed in small fragments, so the core's short-repeat detector aborts
  // the stream mid-reply.
  | 'loop-text'
  // Stage 3d item 7: a TOOL loop — the model asks for the same tool call
  // with the same arguments on every step, so the core's tool-repeat
  // detector stops the calls from running.
  | 'loop-tool'
  // Stage 3e item 8: the FIRST user turn answers with a plain text reply
  // (no tool call — the chat's first message must complete on its own), and
  // the SECOND user turn asks `terminal open` (a mutating action the
  // read-only / careful / away checks drive). The first-turn-plain shape is
  // what a real chat looks like: a greeting, then a request.
  | 'term-after-plain'
  // Stage 3e fix pass item 1: the FIRST fresh turn asks `terminal open`
  // (the ask holds the approval banner open — a genuine mid-turn window),
  // and EVERY later fresh turn answers with a plain text reply. The
  // mid-turn-tightening check toggles read-only WHILE that first ask is
  // pending: the banner stays up (the toggle does not end the running
  // reply) and the driver then proves the tightened state is stored.
  | 'mid-ask'
  // Stage 3e fix pass item 8: the FIRST fresh turn asks `terminal open`
  // (the approval banner holds the turn open — the composer-types-`/readonly`
  // window), the SECOND step of the SAME turn asks `terminal run` of the
  // chat's open terminal. A read-only toggle made WHILE the first ask is
  // pending applies to this second call: the registry refuses it without
  // asking ("Not run: this chat is read-only."), the loop continues and the
  // turn ends with a plain reply. Every step is decided from the request's
  // own history, so a second run of the check is answered identically.
  | 'mid-two-asks'
  // Stage 4a: the memory-tool scenarios. The FIRST fresh turn asks the
  // `memory` tool to SAVE a memory (the approval banner holds the turn
  // open — the save-with-approval check's window), and EVERY later request
  // answers with a plain text reply. The memory-off check reuses this
  // scenario: with the tool not advertised the model cannot ask for it, so
  // the request carries no memory tool and the turn completes plain.
  | 'memory-save'
  // Item 2 (this fix pass): a mid-reply tool call. The FIRST fresh turn
  // streams TEXT, then an echo tool call, then MORE TEXT in ONE stream —
  // the shape that broke the transcript: the whole turn streamed under the
  // one message id, so the UI could not tell pre-call text from post-call
  // text and put it all in one bubble. The transcript must show: text
  // before the call ABOVE the row, text after it BELOW. Later requests
  // (the loop's next steps) answer with a plain reply.
  | 'mid-text-tool'
  // Stage 4b item 6: a LONG plain reply — one assistant text message made of
  // many repeated sentences, no tool call — so a real-window check can build
  // a conversation whose request overflows a tiny manual context size and
  // watch the pruning/compaction path on the wire. The FIRST fresh turn of a
  // chat answers with the long reply; every later request answers with the
  // short plain reply.
  | 'long-plain'
  // Stage 4c item 5: the FIRST fresh turn asks `file_read` of a document
  // path (`--document-path`); every later request answers with a plain
  // reply. The document read rides the production approval path exactly
  // like any other file_read, so the real-window check can attach a PDF,
  // a docx and a big xlsx and watch the read go through the wire.
  | 'doc-read';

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
  /**
   * Log a request message's WHOLE content instead of the first 197 characters
   * plus an ellipsis. The truncation keeps a long tool envelope on one line,
   * but it also makes a long system prompt unquotable from the log — the 2i
   * driver's fresh-profile check needs the DEFAULT prompt's tail, so it starts
   * the server with this on (fix pass item 5, item 2).
   */
  fullLogContent: boolean;
  /**
   * Stage 3c item 8: report `modalities: { vision: true }` in /props, so the
   * app's probe detects a vision-capable model and an image send is allowed
   * to reach the wire. The default false is what every earlier check assumed.
   */
  vision: boolean;
  /** The command the term-open-run scenario runs (turn 2). */
  command: string;
  /** The long command the timeout/interrupt/stop scenarios run. */
  longCommand: string;
  /** The short command the interrupt scenario runs AFTER the interrupt. */
  secondCommand: string;
  /** The fake sudo program the sudo-prompt scenario runs. */
  sudoCommand: string;
  /** The per-call `timeoutMs` the timeout scenario asks for. */
  timeoutMs: number;
  /** The per-call `timeoutMs` the sudo-prompt scenario asks for. */
  sudoTimeoutMs: number;
  /** The command the deny/dismiss scenarios run (defaults to `command`). */
  denyCommand: string;
  /**
   * The agent's reason the `term-justification` scenario puts on its run ask
   * (stage 2g item 8: the approval box shows it as "Agent's reason").
   */
  justification: string;
  /**
   * The working folder the `term-failed-start` scenario opens its terminal
   * in. The driver points this at a path that does not exist, so the host's
   * spawn throws and the manager's item-6 refusal path is the one under test.
   */
  badCwd: string;
  /**
   * The title answer the `title` scenario streams when the app sends a
   * title-shaped request (stage 3a item 10). The app's title flow stores
   * whatever text arrives, so the check asserts on this exact string.
   */
  titleAnswer: string;
  /**
   * Stage 3a item 10: stream the chat-shaped reply of the `title` scenario
   * SLOWLY (many small frames at the chunk delay) instead of the short
   * follow-up, so a real-window check can kill the app mid-stream. Title
   * calls are unaffected — they stay the one-frame answer.
   */
  slow: boolean;
  /**
   * Follow-up item 1: the `mid-text-tool` scenario's FIRST fresh turn asks
   * TWO tool calls in ONE stream ("First. ", call 1, "Middle. ", call 2,
   * "Second text.") instead of one — the two-call shape whose splits must
   * order text-between and text-after around their rows. Default false:
   * every earlier check drives the one-call shape.
   */
  twoCalls: boolean;
  /**
   * Follow-up item 2: the `mid-text-tool` scenario's mid-reply texts carry
   * MARKDOWN ("Before the **call**. ", "After the `code`. ") instead of
   * plain text — the shape whose segments must render as markdown like any
   * other reply, not plain text. Default false: every earlier check drives
   * the plain-text shape.
   */
  markdown: boolean;
  /**
   * Stage 4b item 6: the `long-plain` scenario's reply length — the number of
   * repeated sentences in its ONE assistant text message (default 400, roughly
   * 2400 tokens at the 4-chars-per-token estimate the budget uses). A tiny
   * manual context size then overflows on the SECOND turn, which is the
   * compaction/pruning window the item-6 check drives.
   */
  longReplySentences: number;
  /**
   * Stage 4c item 5: the `doc-read` scenario's `file_read` path — a document
   * the driver wrote into the run's temp folder (a PDF, a docx or a big xlsx).
   * Default: a path under /tmp the driver never writes, so a run without
   * `--document-path` fails the read honestly instead of reading something
   * real.
   */
  documentPath: string;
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
function propsBody(contextSize: number, vision: boolean): Record<string, unknown> {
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
    // Stage 3c item 8: `--vision` flips this so the app's probe detects a
    // vision-capable model. The default false is what every earlier check
    // assumed.
    modalities: { vision, audio: false },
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

/**
 * The repeating unit the `loop-text` scenario streams (stage 3d item 7).
 * 15 characters — inside the short-repeat detector's 1..40 unit window — and
 * long enough that the detector's scaled repeat count (floor(20 * 5/15) = 6
 * full repeats, with 0.7 window coverage) trips well before the stream ends.
 */
export const LOOP_TEXT_UNIT = 'this is a test. ';

/** How many times the `loop-text` scenario repeats the unit. */
export const LOOP_TEXT_REPEATS = 40;

const SCENARIOS: Scenario[] = [
  'approve',
  'deny',
  'stop',
  'term-open-run',
  'term-two-open',
  'term-timeout',
  'term-interrupt',
  'sudo-prompt',
  'file-diff',
  'deny-terminal',
  'dismiss-terminal',
  'emergency-stop',
  'sudo-approval',
  'always-run',
  'never-block',
  'rules-manage',
  'transcript',
  'term-failed-start',
  'term-implicit-run',
  'term-justification',
  'term-read-no-ask',
  'title',
  'plain',
  'markdown',
  // Fix B (stage 3e prep): the worst-case wrapping content scenario.
  'overflow',
  // Stage 3d item 7: the loop-detection real-window scenarios.
  'loop-text',
  'loop-tool',
  // Stage 3e item 8: first turn plain, second turn asks `terminal open`.
  'term-after-plain',
  // Stage 3e fix pass item 1: first turn asks `terminal open`, later turns plain.
  'mid-ask',
  // Stage 3e fix pass item 8: first turn asks `terminal open`, then the SAME
  // turn asks `terminal run` (the second call the read-only refusal must hit).
  'mid-two-asks',
  // Stage 4a: first fresh turn asks the `memory` tool to save; later requests plain.
  'memory-save',
  // Item 2 (this fix pass): first fresh turn streams text, a tool call,
  // then more text in one stream; later requests plain.
  'mid-text-tool',
  // Stage 4b item 6: first fresh turn streams a LONG plain reply (many
  // repeated sentences); later requests plain.
  'long-plain',
  // Stage 4c item 5: first fresh turn asks `file_read` of a document path
  // (--document-path); later requests plain. The document read rides the
  // production approval path exactly like any other file_read.
  'doc-read',
];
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

/** Parse `--timeout-ms`, a positive integer, refusing to guess. */
function parseTimeoutMs(argv: string[], env: string): number {
  const raw = flag(argv, '--timeout-ms', env);
  if (raw === undefined) return 1500;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
    throw new Error(`--timeout-ms must be a positive integer (got "${raw}"); refusing to guess`);
  }
  return parsed;
}

/** Parse `--long-reply-sentences`, a positive integer, refusing to guess. */
function parseLongReplySentences(argv: string[], env: string): number {
  const raw = flag(argv, '--long-reply-sentences', env);
  if (raw === undefined) return 400;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== raw.trim()) {
    throw new Error(
      `--long-reply-sentences must be a positive integer (got "${raw}"); refusing to guess`,
    );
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
    fullLogContent:
      argv.includes('--full-log-content') || process.env.KLEIO_E2E_TOOLS_FULL_LOG_CONTENT === '1',
    vision: argv.includes('--vision') || process.env.KLEIO_E2E_TOOLS_VISION === '1',
    command: flag(argv, '--command', 'KLEIO_E2E_TOOLS_COMMAND') ?? 'echo hello-from-terminal',
    longCommand: flag(argv, '--long-command', 'KLEIO_E2E_TOOLS_LONG_COMMAND') ?? 'sleep 30',
    secondCommand:
      flag(argv, '--second-command', 'KLEIO_E2E_TOOLS_SECOND_COMMAND') ?? 'echo after-interrupt',
    sudoCommand: flag(argv, '--sudo-command', 'KLEIO_E2E_TOOLS_SUDO_COMMAND') ?? 'fake-sudo',
    timeoutMs: parseTimeoutMs(argv, 'KLEIO_E2E_TOOLS_TIMEOUT_MS'),
    sudoTimeoutMs: parseTimeoutMs(argv, 'KLEIO_E2E_TOOLS_SUDO_TIMEOUT_MS'),
    denyCommand: flag(argv, '--deny-command', 'KLEIO_E2E_TOOLS_DENY_COMMAND') ?? 'echo deny-me',
    justification:
      flag(argv, '--justification', 'KLEIO_E2E_TOOLS_JUSTIFICATION') ??
      'I need to check what is in this folder before changing anything.',
    badCwd: flag(argv, '--bad-cwd', 'KLEIO_E2E_TOOLS_BAD_CWD') ?? '/nonexistent-kleio-e2e-cwd',
    titleAnswer: flag(argv, '--title-answer', 'KLEIO_E2E_TOOLS_TITLE_ANSWER') ?? 'Kleio Fake Title',
    slow: argv.includes('--slow') || process.env.KLEIO_E2E_TOOLS_SLOW === '1',
    twoCalls: argv.includes('--two-calls') || process.env.KLEIO_E2E_TOOLS_TWO_CALLS === '1',
    markdown: argv.includes('--markdown') || process.env.KLEIO_E2E_TOOLS_MARKDOWN === '1',
    longReplySentences: parseLongReplySentences(argv, 'KLEIO_E2E_TOOLS_LONG_REPLY_SENTENCES'),
    documentPath:
      flag(argv, '--document-path', 'KLEIO_E2E_TOOLS_DOCUMENT_PATH') ??
      '/tmp/kleio-4c-docs-missing/report.pdf',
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
  return buildToolCallFramesFor(callId, 'echo', argsPayload);
}

/**
 * The tool-call frames for ONE call of ANY tool, in the OpenAI wire shape —
 * the generalisation of `buildToolCallFrames` for the stage 2c scenarios
 * (the terminal and file tools). Same three steps: opening fragment (id +
 * name + first argument bytes), arguments-only fragments, and the closing
 * `finish_reason: 'tool_calls'` chunk.
 */
export function buildToolCallFramesFor(
  callId: string,
  toolName: string,
  argsPayload: string,
): string[] {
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
          function: { name: toolName, arguments: parts[0] ?? '' },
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

/**
 * The frames of a MID-REPLY tool call (item 2, this fix pass): TEXT first,
 * then the tool call, then MORE TEXT — all in ONE stream, in the OpenAI wire
 * shape. The content deltas land before the `tool_calls` fragments, so the
 * core's stream() emits the text deltas while the call is still being built,
 * and the post-call text is streamed after the closing `finish_reason`
 * chunk. The call frames are the exact `buildToolCallFramesFor` shape (the
 * opening fragment, the argument fragments, the closing chunk).
 *
 * The tool name is a parameter: the scenario drives a tool the PRODUCTION app
 * registers (`file_read`), because the dev-only `echo` tool is not in the
 * production registry — a scenario that scripts an unregistered tool makes
 * the real app refuse the call ("Tool does not exist"), which is exactly the
 * failure the first live run hit.
 */
export function buildMidTextToolFrames(
  callId: string,
  toolName: string,
  argsPayload: string,
  lead: string,
  tail: string,
): string[] {
  const frames: string[] = [frame({ role: 'assistant', content: null })];
  // 1. The text BEFORE the call, in small fragments (a real server streams
  //    token by token; the point of the scenario is the ORDER, not the size).
  for (const part of fragments(lead, 8)) {
    frames.push(frame({ content: part }));
  }
  // 2. The tool call: the same three-step shape as `buildToolCallFramesFor`.
  frames.push(...buildToolCallFramesFor(callId, toolName, argsPayload));
  // 3. The text AFTER the call, streamed after the call's closing chunk.
  for (const part of fragments(tail, 8)) {
    frames.push(frame({ content: part }));
  }
  // 4. The stream ends.
  frames.push(frame({}, 'stop'));
  frames.push('data: [DONE]');
  return frames;
}

/**
 * The frames of a TWO-CALL mid-reply turn (follow-up item 1): TEXT, call 1,
 * MORE TEXT, call 2, MORE TEXT — all in ONE stream, in the OpenAI wire
 * shape. The tool-call fragments carry `index: 0` and `index: 1` (the
 * OpenAI shape for parallel calls in one response), and the closing chunk
 * carries `finish_reason: 'tool_calls'` once. The core's stream parser must
 * collect BOTH calls in order; the store then stamps a split per call, and
 * the view must order: text-before-1, row 1, text-between, row 2,
 * text-after-2.
 */
export function buildTwoCallMidTextFrames(
  callId1: string,
  callId2: string,
  toolName: string,
  argsPayload1: string,
  argsPayload2: string,
  lead: string,
  middle: string,
  tail: string,
): string[] {
  const frames: string[] = [frame({ role: 'assistant', content: null })];
  // 1. The text BEFORE call 1.
  for (const part of fragments(lead, 8)) {
    frames.push(frame({ content: part }));
  }
  // 2. Call 1: the opening fragment (index 0, id + name + first bytes) and
  //    the arguments-only fragments.
  const parts1 = fragments(argsPayload1);
  frames.push(
    frame({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          index: 0,
          id: callId1,
          function: { name: toolName, arguments: parts1[0] ?? '' },
        },
      ],
    }),
  );
  for (const part of parts1.slice(1)) {
    frames.push(frame({ tool_calls: [{ index: 0, function: { arguments: part } }] }));
  }
  // 2b. Call 1 is COMPLETE: its own `finish_reason: 'tool_calls'` chunk is
  //     what the OpenAI wire uses to say the fragments of a call are done,
  //     and the client's parser flushes its buffers on it — so call 1 is
  //     emitted HERE, before the text between the calls. Without it the
  //     fragments would only flush at the stream's single closing chunk,
  //     after the trailing text, and both calls would stamp their splits
  //     past the post-call text (the ordering this scenario exists to pin).
  frames.push(frame({}, 'tool_calls'));
  // 3. The text BETWEEN the two calls.
  for (const part of fragments(middle, 8)) {
    frames.push(frame({ content: part }));
  }
  // 4. Call 2: the opening fragment (index 1) and its argument fragments.
  const parts2 = fragments(argsPayload2);
  frames.push(
    frame({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          index: 1,
          id: callId2,
          function: { name: toolName, arguments: parts2[0] ?? '' },
        },
      ],
    }),
  );
  for (const part of parts2.slice(1)) {
    frames.push(frame({ tool_calls: [{ index: 1, function: { arguments: part } }] }));
  }
  // 5. Call 2 is complete: the same closing chunk flushes it before the
  //    post-call text (same rule as 2b).
  frames.push(frame({}, 'tool_calls'));
  // 6. The text AFTER call 2, streamed after the closing chunk.
  for (const part of fragments(tail, 8)) {
    frames.push(frame({ content: part }));
  }
  // 7. The stream ends.
  frames.push(frame({}, 'stop'));
  frames.push('data: [DONE]');
  return frames;
}

/**
 * The frames of a short text follow-up with a CUSTOM lead sentence, for the
 * stage 2c scenarios (whose follow-up is not about the echo tool). Same wire
 * shape as `buildFollowUpFrames`: content fragments, `finish_reason: 'stop'`,
 * a usage chunk and `[DONE]`.
 */
function buildToolFollowUpFrames(lead: string): string[] {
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
 * Stage 4b item 6: the frames of the `long-plain` scenario's reply — ONE
 * assistant text message made of many DISTINCT sentences, streamed in
 * fragments, then `finish_reason: 'stop'`, a usage chunk and `[DONE]`. Every
 * sentence carries its own number and a distinctive word ("zebra",
 * "quokka"…), so a check can tell whether a SPECIFIC sentence rode the wire
 * after pruning. The text is deliberately plain: the point is the SIZE (a
 * tiny manual context size overflows on the request that carries it), not
 * the content. The sentence count is `--long-reply-sentences` (default 400,
 * roughly 2400 tokens at the 4-chars-per-token estimate the budget uses).
 */
function buildLongPlainFrames(sentences: number): string[] {
  // A distinct word per sentence index, so sentence #37 is never a copy of
  // sentence #38 (a wire check can read for one specific sentence).
  const words = [
    'zebra',
    'quokka',
    'axolotl',
    'narwhal',
    'platypus',
    'echidna',
    'capuchin',
    'aardvark',
    'bilby',
    'cassowary',
    'dugong',
    'ferret',
    'gerbil',
    'hyrax',
    'ibis',
    'jackal',
    'koala',
    'lemur',
    'manatee',
    'numbat',
    'otter',
    'pangolin',
    'quail',
    'egret',
    'salamander',
    'tapir',
    'urchin',
    'vicuna',
    'wallaby',
    'xerus',
    'yak',
    'zorilla',
  ];
  const text = Array.from(
    { length: sentences },
    (_, index) => `Sentence ${index + 1}: the ${words[index % words.length]} crossed the meadow. `,
  ).join('');
  const frames: string[] = [frame({ role: 'assistant', content: null })];
  // Stream in bounded fragments so the SSE body stays chunked like a real
  // server's, but the whole text is ONE assistant message on the wire.
  for (let start = 0; start < text.length; start += 512) {
    frames.push(frame({ content: text.slice(start, start + 512) }));
  }
  frames.push(frame({}, 'stop'));
  frames.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl-e2e-tools',
      object: 'chat.completion.chunk',
      model: MODELS[0],
      choices: [],
      usage: { prompt_tokens: 30, completion_tokens: sentences * 15 },
    })}`,
  );
  frames.push('data: [DONE]');
  return frames;
}

/**
 * The frames of the title flow's answer (stage 3a item 10): the configured
 * title text in one content delta, then `finish_reason: 'stop'`, a usage
 * chunk and `[DONE]` — the same wire shape as the other text replies, so
 * the core's title reader (`readTitleText`) sees exactly one text chunk.
 */
function buildTitleAnswerFrames(title: string): string[] {
  const frames: string[] = [
    frame({ role: 'assistant', content: null }),
    frame({ content: title }),
    frame({}, 'stop'),
  ];
  frames.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl-e2e-tools',
      object: 'chat.completion.chunk',
      model: MODELS[0],
      choices: [],
      usage: { prompt_tokens: 20, completion_tokens: 4 },
    })}`,
  );
  frames.push('data: [DONE]');
  return frames;
}

/**
 * The frames of a SLOW text reply (stage 3a item 10): many one-word content
 * frames so a real-window check can kill the app mid-stream and still see a
 * partial reply on screen. Same wire shape as `buildFollowUpFrames`.
 */
function buildSlowFollowUpFrames(): string[] {
  const frames: string[] = [frame({ role: 'assistant', content: null })];
  for (let index = 1; index <= 40; index += 1) {
    frames.push(frame({ content: `word${index} ` }));
  }
  frames.push(frame({}, 'stop'));
  frames.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl-e2e-tools',
      object: 'chat.completion.chunk',
      model: MODELS[0],
      choices: [],
      usage: { prompt_tokens: 30, completion_tokens: 40 },
    })}`,
  );
  frames.push('data: [DONE]');
  return frames;
}

/**
 * The frames of the TEXT loop reply (stage 3d item 7): the repeating unit
 * streamed in two small fragments per repeat, so the repeat only becomes
 * visible once several chunks have landed — exactly the arbitrary-boundary
 * case the core's short-repeat detector is checked against. The stream is
 * scripted LONG (40 repeats, 600 characters): the detector aborts it well
 * before the end, and a run with detection OFF sees every frame.
 */
export function buildLoopTextFrames(unit = LOOP_TEXT_UNIT, repeats = LOOP_TEXT_REPEATS): string[] {
  const frames: string[] = [frame({ role: 'assistant', content: null })];
  for (let index = 0; index < repeats; index += 1) {
    // Two fragments per repeat: the unit split on an arbitrary boundary, so
    // no single chunk ever carries the whole unit.
    frames.push(frame({ content: unit.slice(0, 4) }));
    frames.push(frame({ content: unit.slice(4) }));
  }
  frames.push(frame({}, 'stop'));
  frames.push(
    `data: ${JSON.stringify({
      id: 'chatcmpl-e2e-tools',
      object: 'chat.completion.chunk',
      model: MODELS[0],
      choices: [],
      usage: { prompt_tokens: 30, completion_tokens: repeats * 4 },
    })}`,
  );
  frames.push('data: [DONE]');
  return frames;
}

/**
 * The frames of the rich markdown reply (stage 3b item 10): headings, a
 * list, a fenced code block, a table, math and a link — every feature the
 * real-window driver asserts on. Streamed in content fragments so the
 * streaming-safe check has real deltas to render.
 */
function buildMarkdownReplyFrames(): string[] {
  const markdown = [
    '# Heading one',
    '',
    'A **bold** word and some *italic* text.',
    '',
    '- first item',
    '- second item',
    '',
    '| col a | col b |',
    '| ------ | ------ |',
    '| 1      | 2      |',
    '',
    '```ts',
    'const x = 1;',
    '```',
    '',
    'Inline math \\(x^2\\) and block math:',
    '',
    '$$E = mc^2$$',
    '',
    'A [link](https://example.com) to somewhere.',
  ].join('\n');
  const frames: string[] = [frame({ role: 'assistant', content: null })];
  // Stream in fragments so the streaming path is exercised.
  for (let index = 0; index < markdown.length; index += 24) {
    frames.push(frame({ content: markdown.slice(index, index + 24) }));
  }
  frames.push(frame({}, 'stop'));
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
 * The frames of the WORST-CASE wrapping reply (Fix B): one long unbroken
 * token run with no spaces, a long unbroken code line, and a wide image,
 * so a real-window check can assert the bubbles wrap (word-break /
 * overflow-wrap) and the messages area never scrolls sideways. Streamed in
 * fragments like the markdown reply.
 */
function buildOverflowReplyFrames(): string[] {
  const markdown = [
    'A long unbroken token with no spaces at all so the bubble must wrap it:',
    '',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '',
    'A long unbroken code line that must not widen the transcript:',
    '',
    '```ts',
    'const unbrokenIdentifierName = "thisIsAnVeryLongUnbrokenStringWithNoSpacesThatCouldWidenTheTranscriptIfTheBubbleDidNotWrap";',
    '```',
    '',
    'An image far wider than the pane:',
    '',
    '![wide](https://example.com/very-wide-image.png)',
    '',
    'Normal words again after the wide content.',
  ].join('\n');
  const frames: string[] = [frame({ role: 'assistant', content: null })];
  for (let index = 0; index < markdown.length; index += 24) {
    frames.push(frame({ content: markdown.slice(index, index + 24) }));
  }
  frames.push(frame({}, 'stop'));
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
  /**
   * Stage 3c item 8: a multimodal message carries an ARRAY of parts (text and
   * `image_url`); a plain one carries a string. The request log and the
   * history scan only ever read text out of it, so both shapes collapse to
   * the string form here — the log then shows the text parts joined and an
   * `[image_url]` marker per image part, which is what the driver asserts on.
   */
  content?: string | Array<{ type?: string; text?: string; image_url?: { url?: string } }>;
  tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
  tool_call_id?: string;
  name?: string;
}

/**
 * Flatten one wire message's content to the text the log shows (stage 3c
 * item 8): a string rides as-is; an array becomes its text parts joined with
 * a space plus one `[image_url]` marker per image part (the base64 data URL
 * itself is NEVER logged — it is noise, and the marker is the proof).
 */
function contentText(content: WireMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const pieces: string[] = [];
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') pieces.push(part.text);
    if (part?.type === 'image_url') pieces.push('[image_url]');
  }
  return pieces.join(' ');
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
  /**
   * The LAST `term-N` id seen inside a tool result's content (stage 2c
   * scenarios): the terminal tool's results carry `"terminalId": "term-N"`,
   * so a later ask (run/read/interrupt) can target the terminal the previous
   * step opened WITHOUT the server keeping state. The scan is a text match on
   * the tool result's content — the envelope around the JSON does not change
   * the `"terminalId": "term-N"` substring.
   */
  lastTerminalId: string | undefined;
  /**
   * Whether the LAST tool result in the request is a REFUSAL of the scenario's
   * run ask (stage 2d scenarios). The re-request scenarios (`always-run`,
   * `never-block`) must tell two histories that carry the SAME refusal
   * result apart: the loop came back MID-PHASE with the refusal (answer with
   * the follow-up text), versus the user sent a SECOND message after the
   * refusal (ask for the SAME command again). Only the last message's role
   * separates them, so the scan records it structurally: a refusal result
   * with nothing after it but the turn's own closing text.
   */
  refusalIsLastToolResult: boolean;
  /**
   * How many genuine USER messages the request carries (stage 3e item 8:
   * `term-after-plain` answers the FIRST with a plain reply and the SECOND
   * with the terminal-open ask). The approval note the loop injects is a
   * user-role message with the note marker — it is NOT counted.
   */
  userMessageCount: number;
}

/**
 * The terminal id a tool result carries. Stage 2g item 13 made the tool's
 * results plain readable text, so the id now rides a `Terminal: term-N` line;
 * the old JSON shape is still matched for histories built before that change
 * (a test or a driver may still carry one).
 */
const TERMINAL_ID_PATTERN = /Terminal:\s*(term-\d+)|"terminalId"\s*:\s*"(term-\d+)"/u;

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
  const content = contentText(message.content);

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
    // Stage 2c scenarios: remember the terminal the last step opened, so a
    // later ask can target it without any server state. Group 1 is the plain
    // `Terminal: term-N` line (stage 2g item 13), group 2 the old JSON shape.
    const terminalMatch = TERMINAL_ID_PATTERN.exec(content);
    if (terminalMatch !== null) scan.lastTerminalId = terminalMatch[1] ?? terminalMatch[2];
    recordToolMessageProblem(message, scan);
  }

  if (content.includes('The user denied this action.')) scan.sawRefusal = true;

  // Stage 3e item 8: count genuine user messages (the approval note the loop
  // injects mid-phase is a user-role message with the note marker — not one).
  if (role === 'user' && !content.startsWith(NOTE_MARKER_PREFIX)) {
    scan.userMessageCount += 1;
  }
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
 *
 * `fullLogContent` drops the truncation: a long SYSTEM prompt (the default one
 * is 1051 characters) would otherwise be cut at 197 characters, and a check
 * that asserts the whole text on the wire could not read its tail from the log
 * at all. Truncation stays the DEFAULT because that is what keeps a tool
 * envelope — which can run to thousands of characters — on one line.
 */
function describeHistory(raw: string, fullLogContent = false): string[] {
  let body: { messages?: WireMessage[] };
  try {
    body = JSON.parse(raw) as { messages?: WireMessage[] };
  } catch {
    return ['(unparseable body)'];
  }
  return (body.messages ?? []).map((message) => {
    const role = message.role ?? '?';
    const content = contentText(message.content).replace(/\s+/g, ' ').trim();
    const shown = fullLogContent || content.length <= 200 ? content : `${content.slice(0, 197)}...`;
    const calls =
      message.tool_calls !== undefined && message.tool_calls.length > 0
        ? ` tool_calls=[${message.tool_calls.map((call) => call.id ?? '?').join(', ')}]`
        : '';
    return `${role}: "${shown}"${calls}`;
  });
}

/**
 * Stage 2e item 2: the tool NAMES this request advertises, read from the
 * request body's `tools` array (the OpenAI-compatible `{type, function:{name}}`
 * shape). An unparseable body or a missing `tools` field yields the empty
 * list — the same honest "nothing was advertised" reading the echo-gate-closed
 * check asserts on.
 */
function describeAdvertisedTools(raw: string): string[] {
  let body: { tools?: Array<{ function?: { name?: string } }> };
  try {
    body = JSON.parse(raw) as { tools?: Array<{ function?: { name?: string } }> };
  } catch {
    return [];
  }
  return (body.tools ?? []).map((tool) => tool.function?.name ?? '?');
}

/**
 * Stage 3a item 10: is this request a TITLE call? The app's title flow
 * (`packages/core/src/agent/titles.ts`) sends a two-message request whose
 * FIRST message is the system prompt starting with 'You name chats.' — a
 * shape no chat turn ever has, so the request itself carries the answer
 * (decision 035(e): the fake model routes utility calls by request shape).
 */
function isTitleRequest(raw: string): boolean {
  let body: { messages?: WireMessage[] };
  try {
    body = JSON.parse(raw) as { messages?: WireMessage[] };
  } catch {
    return false;
  }
  const first = body.messages?.[0];
  return first?.role === 'system' && contentText(first.content).startsWith('You name chats.');
}

/**
 * Stage 4b fix pass item 5: is this request a SUMMARY (compaction) call? The
 * summarising path (`packages/core/src/agent/compaction.ts`
 * `summaryStreamRequest`) sends a two-message request whose FIRST message is
 * the system prompt starting with 'You summarise a conversation for context
 * compaction.' — a shape no chat turn ever has, so the request itself carries
 * the answer (the same rule decision 035(e) gives the title flow).
 */
function isSummaryRequest(raw: string): boolean {
  let body: { messages?: WireMessage[] };
  try {
    body = JSON.parse(raw) as { messages?: WireMessage[] };
  } catch {
    return false;
  }
  const first = body.messages?.[0];
  return first?.role === 'system' && contentText(first.content).startsWith('You summarise a');
}

function inspectHistory(raw: string): {
  hasToolResult: boolean;
  sawRefusal: boolean;
  toolResultCount: number;
  rejection: string | undefined;
  freshTurn: boolean;
  /** The last `term-N` id a tool result carried (stage 2c scenarios). */
  lastTerminalId: string | undefined;
  /** Whether the LAST tool result is a refusal (stage 2d scenarios). */
  refusalIsLastToolResult: boolean;
  /** How many genuine user messages the request carries (stage 3e scenarios). */
  userMessageCount: number;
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
      lastTerminalId: undefined,
      refusalIsLastToolResult: false,
      userMessageCount: 0,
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
    lastTerminalId: undefined,
    refusalIsLastToolResult: false,
    userMessageCount: 0,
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
  const lastIsNote = lastIsUser && contentText(last?.content).startsWith(NOTE_MARKER_PREFIX);
  const freshTurn = messages.length === 0 || (lastIsUser && !lastIsNote);
  // Stage 2d: the refusal signal for the re-request scenarios. The LAST tool
  // result of the request is the refusal when no later message answers or
  // supersedes it: a second user message after the refusal changes the last
  // message's role, so the scan records whether the refusal result is the
  // LAST tool result AND nothing after it is a new user message.
  let lastToolIndex = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if ((messages[index]?.role ?? '') === 'tool') lastToolIndex = index;
  }
  const refusalIsLastToolResult =
    scan.sawRefusal &&
    lastToolIndex !== -1 &&
    (messages.slice(lastToolIndex + 1).every((message) => message.role === 'assistant') ||
      messages.slice(lastToolIndex + 1).length === 0);

  return {
    hasToolResult: scan.hasToolResult,
    sawRefusal: scan.sawRefusal,
    toolResultCount: scan.toolResultCount,
    rejection: scan.rejection,
    freshTurn,
    lastTerminalId: scan.lastTerminalId,
    refusalIsLastToolResult,
    userMessageCount: scan.userMessageCount,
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

/**
 * The stage 2c scenarios, decided from the request's OWN history (stateless,
 * like the 2b scenarios): the tool-result count picks the step, and the
 * `term-N` id the previous tool result carried (scan.lastTerminalId) targets
 * the terminal the `open` step created. The driver approves each ask; the
 * server only decides WHAT the model asks for next.
 *
 * The ask shapes mirror the real tool schemas (terminal-tool.ts, file-tools.ts)
 * exactly, so the loop's validation and the approvals registry see real input.
 */
const TERMINAL_SCENARIOS: Scenario[] = [
  'term-open-run',
  'term-two-open',
  'term-timeout',
  'term-interrupt',
  'sudo-prompt',
  'emergency-stop',
  // Stage 2g item 14: the failed-start, implicit-run and read-no-ask scenarios
  // follow the same open-first shape (the driver's checks need the terminal
  // the previous step opened); `term-justification` drives the run ask alone.
  'term-failed-start',
  'term-implicit-run',
  'term-read-no-ask',
];
const FILE_SCENARIOS: Scenario[] = ['file-diff'];
const TERMINAL_SINGLE_SCENARIOS: Scenario[] = [
  'deny-terminal',
  'dismiss-terminal',
  // Stage 2g item 14: the justification scenario asks for ONE run with the
  // agent's reason on the call — no open, no terminal needed.
  'term-justification',
];

/**
 * The stage 2d scenarios (the Always/Never rule path). `sudo-approval` opens
 * a terminal and asks for the BROAD command (the driver saves the rule and
 * DENIES — nothing privileged ever runs). `always-run` and `never-block`
 * open, ask once (the driver saves the rule and DENIES), then — on the
 * driver's SECOND user message — ask for the SAME command again: the app's
 * own rule decides what happens next, which is exactly what the check
 * observes. `rules-manage` asks once (the driver denies) so the turn can
 * complete while the driver works the Rules section in Settings.
 */
const RULE_SCENARIOS: Scenario[] = ['sudo-approval', 'always-run', 'never-block', 'rules-manage'];

/** The scenarios whose SECOND user turn re-asks the SAME run command. */
const RULE_REREQUEST_SCENARIOS: Scenario[] = ['always-run', 'never-block'];

/** One scripted ask: the tool call frames to stream, or the follow-up text. */
interface StepAsk {
  /** The frames to stream (a tool call), or undefined for the follow-up text. */
  frames: string[] | undefined;
  /** The follow-up lead when this step is the text reply. */
  followUpLead: string | undefined;
  /** A short log label for this step. */
  label: string;
}

/** Build the ask for ONE step of a stage 2e transcript scenario. */
function step2eAsk(
  scenario: Scenario,
  options: Options,
  freshTurn: boolean,
  toolResultCount: number,
  lastTerminalId: string | undefined,
  refusalIsLastToolResult: boolean,
): StepAsk {
  // The transcript scenario re-uses the 2d ask shape (open, run, re-run on a
  // second user turn) — the four note kinds are the driver's subject, not the
  // server's — so the dispatch routes it there.
  if (scenario === 'transcript') {
    return step2dAsk(
      'always-run',
      options,
      freshTurn,
      toolResultCount,
      lastTerminalId,
      refusalIsLastToolResult,
    );
  }
  // Unreachable: the caller only invokes this for a 2e scenario.
  return { frames: undefined, followUpLead: 'Done. ', label: 'follow-up' };
}

/** Build the ask for ONE step of a stage 2c scenario. */
function step2cAsk(
  scenario: Scenario,
  options: Options,
  freshTurn: boolean,
  toolResultCount: number,
  lastTerminalId: string | undefined,
): StepAsk {
  const terminalId = lastTerminalId ?? 'term-1';

  if (TERMINAL_SINGLE_SCENARIOS.includes(scenario)) {
    // deny-terminal / dismiss-terminal: ONE terminal run ask, then the text.
    // Stage 2g item 14 (term-justification): the SAME one-ask shape, but the
    // run carries the agent's reason on the call itself — the approval box
    // must show it verbatim as "Agent's reason". The driver approves; the
    // follow-up completes the turn.
    if (freshTurn) {
      const justification =
        scenario === 'term-justification' ? { justification: options.justification } : {};
      return {
        frames: buildToolCallFramesFor(
          scenario === 'term-justification' ? 'call-e2e-term-just-run' : 'call-e2e-term-1',
          'terminal',
          JSON.stringify({
            action: 'run',
            terminalId: 'term-1',
            command: options.command,
            ...justification,
          }),
        ),
        followUpLead: undefined,
        label:
          scenario === 'term-justification'
            ? 'terminal run ask (with justification)'
            : 'terminal run ask',
      };
    }
    return {
      frames: undefined,
      followUpLead:
        scenario === 'deny-terminal'
          ? 'The terminal command was denied. '
          : scenario === 'term-justification'
            ? 'The terminal command ran. '
            : 'The terminal command was dismissed. ',
      label: 'follow-up',
    };
  }

  if (FILE_SCENARIOS.includes(scenario)) {
    // file-diff: read (no approval) -> edit (diff in the box) -> text.
    if (freshTurn) {
      return {
        frames: buildToolCallFramesFor(
          'call-e2e-file-read',
          'file_read',
          JSON.stringify({ path: options.echoText }),
        ),
        followUpLead: undefined,
        label: 'file_read ask',
      };
    }
    if (toolResultCount === 1) {
      return {
        frames: buildToolCallFramesFor(
          'call-e2e-file-edit',
          'file_edit',
          JSON.stringify({
            path: options.echoText,
            oldText: 'hello world',
            newText: 'hello kleio',
          }),
        ),
        followUpLead: undefined,
        label: 'file_edit ask',
      };
    }
    return {
      frames: undefined,
      followUpLead: 'The file edit was refused because the file changed on disk. ',
      label: 'follow-up',
    };
  }
  if (TERMINAL_SCENARIOS.includes(scenario)) {
    return step2cTerminalAsk(scenario, options, freshTurn, toolResultCount, terminalId);
  }

  // Unreachable: the caller only invokes this for a 2c scenario.
  return { frames: undefined, followUpLead: 'Done. ', label: 'follow-up' };
}

/** Build the ask for ONE step of a terminal scenario (step 0 open, run, read, ...). */
function step2cTerminalAsk(
  scenario: Scenario,
  options: Options,
  freshTurn: boolean,
  toolResultCount: number,
  terminalId: string,
): StepAsk {
  // Every terminal scenario opens a terminal first (step 0), then drives
  // the scenario's actions. `sudo-prompt` and `emergency-stop` run a command
  // with the DEFAULT wait; `term-timeout` runs it with a SHORT wait.
  // Stage 2g item 6 (term-failed-start): the FRESH turn's ask is the open
  // itself, carrying a cwd that does not exist. The driver approves it and
  // watches the honest failure: a refusal result, NO tab, no cap burn.
  if (scenario === 'term-failed-start') {
    if (freshTurn && toolResultCount === 0) {
      // The FIRST fresh turn of the scenario: the model asks to open a
      // terminal in the cwd that does NOT exist. The shell dies at once, the
      // manager drops the terminal and announces terminal-closed — the honest
      // failure the driver watches for.
      return {
        frames: buildToolCallFramesFor(
          'call-e2e-term-open-bad',
          'terminal',
          JSON.stringify({ action: 'open', cwd: options.badCwd }),
        ),
        followUpLead: undefined,
        label: 'terminal open (bad cwd) ask',
      };
    }
    if (freshTurn) {
      // A SECOND fresh turn after the refusal (the driver sends "open another
      // terminal"): the ask carries NO cwd, so the open lands in the chat's
      // default working folder and SUCCEEDS. This is the cap-not-burned half
      // of item 6 made observable: the failed start left no zombie AND the
      // chat can still open a terminal afterwards.
      return {
        frames: buildToolCallFramesFor(
          'call-e2e-term-open-good',
          'terminal',
          JSON.stringify({ action: 'open' }),
        ),
        followUpLead: undefined,
        label: 'terminal open (good cwd) ask',
      };
    }
    // The refusal came back (mid-turn): the follow-up text completes the turn.
    return {
      frames: undefined,
      followUpLead: 'The terminal failed to start. ',
      label: 'follow-up',
    };
  }
  if (freshTurn) {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-open',
        'terminal',
        JSON.stringify({ action: 'open' }),
      ),
      followUpLead: undefined,
      label: 'terminal open ask',
    };
  }
  if (toolResultCount === 1) {
    return step2cRunAsk(scenario, options, terminalId);
  }
  if (toolResultCount === 2) {
    return step2cReadAsk(scenario, terminalId);
  }
  if (toolResultCount === 3 && scenario === 'term-interrupt') {
    // The SECOND run: proves the shell stayed open AND that the second run
    // waits for a NEW end marker (the stage 2c item 9 bug fix).
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-run-2',
        'terminal',
        JSON.stringify({ action: 'run', terminalId, command: options.secondCommand }),
      ),
      followUpLead: undefined,
      label: 'terminal run (after interrupt) ask',
    };
  }
  if (scenario === 'term-two-open' && toolResultCount >= 2) {
    // Both opens approved: the follow-up text completes the turn.
    return {
      frames: undefined,
      followUpLead: 'Both terminals opened. ',
      label: 'follow-up',
    };
  }
  // The follow-up text for every terminal scenario's last step.
  return {
    frames: undefined,
    followUpLead: 'The terminal tool ran. ',
    label: 'follow-up',
  };
}

/** Build the run ask (toolResultCount === 1) of a terminal scenario. */
function step2cRunAsk(scenario: Scenario, options: Options, terminalId: string): StepAsk {
  // Stage 2g item 7 (term-implicit-run): the run carries NO terminalId —
  // the chat's single open terminal (from the step-0 open) is the target.
  if (scenario === 'term-implicit-run') {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-run-implicit',
        'terminal',
        JSON.stringify({ action: 'run', command: options.command }),
      ),
      followUpLead: undefined,
      label: 'terminal run (implicit id) ask',
    };
  }
  // Stage 2g item 9 (term-read-no-ask): the run ALSO carries NO terminalId
  // (the chat's single terminal), so the driver approves it, then the read
  // (toolResultCount === 2) follows with no approval of its own.
  if (scenario === 'term-read-no-ask') {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-run',
        'terminal',
        JSON.stringify({ action: 'run', command: options.command }),
      ),
      followUpLead: undefined,
      label: 'terminal run (no id) ask',
    };
  }
  if (scenario === 'term-open-run') {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-run',
        'terminal',
        JSON.stringify({ action: 'run', terminalId, command: options.command }),
      ),
      followUpLead: undefined,
      label: 'terminal run ask',
    };
  }
  if (scenario === 'term-two-open') {
    // The second open: a DIFFERENT call id, so the driver can approve both
    // opens and observe two terminals in the workspace.
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-open-2',
        'terminal',
        JSON.stringify({ action: 'open' }),
      ),
      followUpLead: undefined,
      label: 'terminal open (second) ask',
    };
  }
  if (scenario === 'term-timeout') {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-run',
        'terminal',
        JSON.stringify({
          action: 'run',
          terminalId,
          command: options.longCommand,
          timeoutMs: options.timeoutMs,
        }),
      ),
      followUpLead: undefined,
      label: 'terminal run (timeout) ask',
    };
  }
  if (scenario === 'sudo-prompt') {
    // The sudo program waits for the password: the run carries a SHORT
    // wait bound (sudoTimeoutMs) so the call reports still-running WHILE
    // the prompt waits (the driver then asks the read). The 30s default
    // would make the read banner arrive far too late for the check.
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-run',
        'terminal',
        JSON.stringify({
          action: 'run',
          terminalId,
          command: options.sudoCommand,
          timeoutMs: options.sudoTimeoutMs,
        }),
      ),
      followUpLead: undefined,
      label: 'terminal run ask',
    };
  }
  if (scenario === 'term-interrupt' || scenario === 'emergency-stop') {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-run',
        'terminal',
        JSON.stringify({ action: 'run', terminalId, command: options.longCommand }),
      ),
      followUpLead: undefined,
      label: 'terminal run ask',
    };
  }
  return { frames: undefined, followUpLead: 'The terminal tool ran. ', label: 'follow-up' };
}

/** Build the read/interrupt/stop ask (toolResultCount === 2) of a terminal scenario. */
function step2cReadAsk(scenario: Scenario, terminalId: string): StepAsk {
  // Stage 2g item 9 (term-read-no-ask): the read carries NO terminalId and
  // asks for NO approval (read is an observation, stage 2g item 9). The
  // driver watches the tool line go straight to ok with prose output.
  if (scenario === 'term-read-no-ask') {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-read-implicit',
        'terminal',
        JSON.stringify({ action: 'read' }),
      ),
      followUpLead: undefined,
      label: 'terminal read (implicit id, no ask) ask',
    };
  }
  if (scenario === 'term-timeout') {
    // The read: the driver approves it only AFTER the long command
    // finished, so the read returns MORE output.
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-read',
        'terminal',
        JSON.stringify({ action: 'read', terminalId }),
      ),
      followUpLead: undefined,
      label: 'terminal read ask',
    };
  }
  if (scenario === 'term-interrupt') {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-interrupt',
        'terminal',
        JSON.stringify({ action: 'interrupt', terminalId }),
      ),
      followUpLead: undefined,
      label: 'terminal interrupt ask',
    };
  }
  if (scenario === 'sudo-prompt') {
    // The read while the lock is held: the tool answers "waiting for the
    // user to enter the password" (the driver scans for that text).
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-read',
        'terminal',
        JSON.stringify({ action: 'read', terminalId }),
      ),
      followUpLead: undefined,
      label: 'terminal read (locked) ask',
    };
  }
  if (scenario === 'emergency-stop') {
    // The stop cut the run; if the driver sends another message the loop
    // comes back here with the stop note. Answer with the follow-up text.
    return {
      frames: undefined,
      followUpLead: 'The emergency stop interrupted the terminal run. ',
      label: 'follow-up',
    };
  }
  return { frames: undefined, followUpLead: 'The terminal tool ran. ', label: 'follow-up' };
}

/**
 * The stage 2d scenarios, decided from the request's OWN history (stateless,
 * like every other scenario): the fresh-turn rule picks the first ask, the
 * tool-result count picks the step, and the call-id list tells the
 * re-request scenarios whether the model's last ask was already answered —
 * the signal that separates "the loop came back mid-phase" from "the user
 * sent a SECOND message after the ask was refused".
 *
 * The re-ask scenarios (`always-run`, `never-block`) ask for the SAME
 * command twice: once on the first turn (the driver saves the rule and
 * denies), and again on the driver's second user message (the app's own rule
 * then decides — that is the check's subject, not the server's).
 */
function step2dAsk(
  scenario: Scenario,
  options: Options,
  freshTurn: boolean,
  toolResultCount: number,
  lastTerminalId: string | undefined,
  /**
   * Whether the request's LAST tool result is the refusal of the scenario's
   * run ask (the loop came back mid-phase after the user denied or dismissed
   * it). The re-request scenarios need this to tell "the loop came back
   * mid-phase with the refusal" (answer with the follow-up text) from "the
   * user sent a SECOND message after the refusal" (ask for the SAME command
   * again) — both histories carry the same refusal result, and only the last
   * message's role separates them.
   */
  refusalIsLastToolResult: boolean,
): StepAsk {
  const terminalId = lastTerminalId ?? 'term-1';
  // The command the scenario runs: `--command` for the re-request scenarios
  // (the rule must cover the SAME text both times), the broad sudo text for
  // `sudo-approval` (also `--command`, so the driver can pin it).
  const command = options.command;

  if (scenario === 'rules-manage') {
    // ONE run ask, then the follow-up: the check is the Settings UI, not the
    // model. The driver denies the ask so the turn completes.
    if (freshTurn) {
      return {
        frames: buildToolCallFramesFor(
          'call-e2e-rule-run',
          'terminal',
          JSON.stringify({ action: 'run', terminalId: 'term-1', command }),
        ),
        followUpLead: undefined,
        label: 'rules-manage run ask',
      };
    }
    return {
      frames: undefined,
      followUpLead: 'The rules check is done. ',
      label: 'follow-up',
    };
  }

  // sudo-approval / always-run / never-block all open a terminal first —
  // EXCEPT on a re-request turn: the driver's second user message arrives
  // with the terminal already open (the history still carries the open
  // result), so the model asks for the run directly instead of re-opening.
  const reRequestTurn = RULE_REREQUEST_SCENARIOS.includes(scenario) && toolResultCount >= 2;
  if (freshTurn && !reRequestTurn) {
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-term-open',
        'terminal',
        JSON.stringify({ action: 'open' }),
      ),
      followUpLead: undefined,
      label: 'terminal open ask',
    };
  }

  if (toolResultCount === 1) {
    // The open result is in: ask for the run (the first ask of the session).
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-rule-run',
        'terminal',
        JSON.stringify({ action: 'run', terminalId, command }),
      ),
      followUpLead: undefined,
      label: 'terminal run ask (first)',
    };
  }

  if (reRequestTurn && !refusalIsLastToolResult) {
    // The driver sent a SECOND user message after refusing the first run ask:
    // the model asks for the SAME command again. The app's own rule decides
    // what happens next (Always runs it, Never blocks it) — the scenario's
    // whole subject. A fresh id, so the loop treats it as a new call.
    return {
      frames: buildToolCallFramesFor(
        'call-e2e-rule-run-2',
        'terminal',
        JSON.stringify({ action: 'run', terminalId, command }),
      ),
      followUpLead: undefined,
      label: 'terminal run ask (second turn, same command)',
    };
  }

  // The run was refused or denied on this turn (the loop came back with the
  // refusal), or the re-ask already happened: the follow-up text.
  return {
    frames: undefined,
    followUpLead: `The terminal command was ${scenario === 'always-run' ? 'refused (the rule save path)' : 'refused'}. `,
    label: 'follow-up',
  };
}

/** Stream one scripted step: the tool-call frames, or the follow-up text. */
async function stream2cStep(
  response: ServerResponse,
  options: Options,
  ask: StepAsk,
  sawRefusal: boolean,
  log: (line: string) => void,
): Promise<void> {
  const frames =
    ask.frames !== undefined
      ? ask.frames
      : buildToolFollowUpFrames(ask.followUpLead ?? (sawRefusal ? 'The user refused. ' : 'Done. '));
  const outcome = await streamFrames(response, frames, options.delayMs);
  log(
    `2c step (${ask.label}) finished: sent=${outcome.sent} disconnected=${String(outcome.disconnected)}`,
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
  // Stage 3a item 10: unique echo call ids per fresh turn under `title`.
  let echoCallSequence = 1;
  // Stage 3d item 7: the `loop-tool` scenario asks for the SAME call on
  // every step of the turn, with a UNIQUE id per ask (call-e2e-loop-1, -2,
  // ...). The id is not the loop's subject — the detector compares on name +
  // normalised arguments — but a repeated id would collide with the stored
  // history's own ids, so every ask carries a fresh one.
  let loopToolCallSequence = 1;

  /**
   * Serve one /chat/completions request: inspect the history, log it, reject
   * malformed step-2 requests, then dispatch by scenario. Extracted from the
   * request handler so the handler stays a thin router.
   */
  const serveChatRequest = async (
    raw: string,
    response: ServerResponse,
    log: (line: string) => void,
  ): Promise<void> => {
    chatRequests += 1;
    const {
      sawRefusal,
      toolResultCount,
      rejection,
      freshTurn,
      lastTerminalId,
      refusalIsLastToolResult,
      userMessageCount,
    } = inspectHistory(raw);
    // Stage 2b fix pass 3: log the request's MESSAGE HISTORY — one line
    // per message, role + content (+ tool_call ids) — so a real-window
    // run can PROVE what the conversation carried: e.g. that the second
    // turn's request includes the first turn's final assistant answer.
    // Logged before the validation so even a rejected request shows its
    // contents. Dev-only output of a dev-only fake server; the traffic
    // is scripted and local, so there are no secrets to hide.
    const history = describeHistory(raw, options.fullLogContent);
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
    // Stage 2e item 2: log the ADVERTISED TOOLS of this request (names
    // only) so a real-window run can prove the echo gate: `tools=[echo]`
    // with the double lock open, `tools=[]` with it closed. The list is
    // read from the request body the app actually sent.
    const advertisedTools = describeAdvertisedTools(raw);
    log(
      `chat request #${chatRequests}: scenario=${options.scenario} ` +
        `freshTurn=${String(freshTurn)} toolResults=${String(toolResultCount)} ` +
        `sawRefusal=${String(sawRefusal)} tools=[${advertisedTools.join(',')}]`,
    );

    await dispatchScenario(raw, response, log, {
      sawRefusal,
      toolResultCount,
      freshTurn,
      lastTerminalId,
      refusalIsLastToolResult,
      userMessageCount,
    });
  };

  /** Dispatch one inspected chat request to its scenario handler. */
  const dispatchScenario = async (
    raw: string,
    response: ServerResponse,
    log: (line: string) => void,
    inspection: {
      sawRefusal: boolean;
      toolResultCount: number;
      freshTurn: boolean;
      lastTerminalId: string | undefined;
      refusalIsLastToolResult: boolean;
      userMessageCount: number;
    },
  ): Promise<void> => {
    const {
      sawRefusal,
      toolResultCount,
      freshTurn,
      lastTerminalId,
      refusalIsLastToolResult,
      userMessageCount,
    } = inspection;

    // Stage 4b fix pass item 5: the summarising call — the request's FIRST
    // message is the summary system prompt ('You summarise a conversation for
    // context compaction.'). It is answered as a SUMMARY (a fixed marker text
    // the real-window check reads back out of the log), so a real-window run
    // can prove a compaction happened: the marker rides the NEXT request's
    // message list, and the summary note shows in the chat. Guarded by
    // request shape, so every scenario that can reach the compaction path
    // (plain, long-plain) answers it.
    if (isSummaryRequest(raw)) {
      log(`chat request #${chatRequests}: summary call answered with the fixed marker`);
      await streamScenarioFrames(
        response,
        log,
        'summary call',
        buildToolFollowUpFrames('A summary of the earlier conversation. '),
      );
      return;
    }

    // Stage 4b item 6: the `long-plain` scenario — the FIRST fresh turn of a
    // chat answers with the LONG plain reply (many repeated sentences in one
    // assistant message: the request that carries it overflows a tiny manual
    // context size, the compaction/pruning window), and EVERY later request
    // answers with the short plain reply (the loop's next steps and later
    // turns stay small). Decided from the request's own history (the user
    // message count), so a second run of the check is answered identically.
    if (options.scenario === 'long-plain') {
      if (userMessageCount <= 1 && toolResultCount === 0) {
        await streamScenarioFrames(
          response,
          log,
          'long-plain long reply',
          buildLongPlainFrames(options.longReplySentences),
        );
        return;
      }
      await streamScenarioFrames(
        response,
        log,
        'long-plain plain reply',
        buildToolFollowUpFrames('Plain reply. '),
      );
      return;
    }

    // Stage 3e: the `term-after-plain` scenario — the FIRST fresh turn answers
    // with a plain text reply (the driver's "hello" turn must not hit an
    // approval banner), and EVERY later fresh turn asks to open a terminal,
    // after which the normal 2c ask sequence (run, read) follows.
    if (options.scenario === 'term-after-plain') {
      if (userMessageCount <= 1) {
        await streamScenarioFrames(
          response,
          log,
          'term-after-plain plain reply',
          buildToolFollowUpFrames('Plain reply. '),
        );
        return;
      }
      const ask =
        toolResultCount === 0 && freshTurn
          ? {
              frames: buildToolCallFramesFor(
                'call-e2e-term-open',
                'terminal',
                JSON.stringify({ action: 'open' }),
              ),
              followUpLead: undefined,
              label: 'terminal open ask',
            }
          : step2cTerminalAsk(
              options.scenario,
              options,
              freshTurn,
              toolResultCount,
              lastTerminalId ?? 'term-1',
            );
      await stream2cStep(response, options, ask, sawRefusal, log);
      return;
    }

    // Stage 3e fix pass item 1: the `mid-ask` scenario — the FIRST fresh turn
    // asks `terminal open` (the approval banner holds the turn open: a genuine
    // mid-turn window for the mid-turn-tightening check), and EVERY later
    // fresh turn answers with a plain text reply (the check's proof that the
    // toggle did not end the running reply is the banner staying up, not a
    // second ask).
    if (options.scenario === 'mid-ask') {
      if (toolResultCount === 0 && freshTurn) {
        await streamScenarioFrames(
          response,
          log,
          'mid-ask terminal open ask',
          buildToolCallFramesFor(
            'call-e2e-term-open',
            'terminal',
            JSON.stringify({ action: 'open' }),
          ),
        );
        return;
      }
      await streamScenarioFrames(
        response,
        log,
        'mid-ask plain reply',
        buildToolFollowUpFrames('Plain reply. '),
      );
      return;
    }

    // Stage 3e fix pass item 8: the `mid-two-asks` scenario — the FIRST fresh
    // turn asks `terminal open` (the approval banner holds the turn open: the
    // window in which the driver types `/readonly` into the composer), the
    // SECOND step of the SAME turn asks `terminal run` of the open terminal,
    // and the THIRD step answers with a plain text reply. The read-only toggle
    // made while the first ask is pending applies to this second call: the
    // registry refuses it without asking ("Not run: this chat is read-only."),
    // the loop continues and the turn ends with the plain reply. Every step is
    // decided from the request's own history (the tool-result count), so a
    // second run of the check is answered identically.
    if (options.scenario === 'mid-two-asks') {
      await streamMidTwoAsksStep(response, log, options, toolResultCount);
      return;
    }

    // Stage 4a: the `memory-save` scenario — the FIRST fresh turn asks the
    // `memory` tool to SAVE a memory (the approval banner holds the turn
    // open: the save-with-approval check's window), and EVERY later request
    // answers with a plain text reply. The memory-off check reuses this
    // scenario: with the tool not advertised the model cannot ask for it, so
    // the request carries no memory tool and the turn completes plain. Every
    // step is decided from the request's own history (the tool-result count),
    // so a second run of the check is answered identically.
    if (options.scenario === 'memory-save') {
      // Stage 3a item 10 (the same guard streamDefaultScenarioReply applies):
      // the title flow's request (system 'You name chats.') is answered with
      // the configured title answer, NOT the save ask — otherwise the memory
      // scenario's own turn would leave the chat untitled and the Memory
      // page's source line could never show a title (the real-window item 6
      // check proved this: the title call came back as tool-call frames with
      // no text, so the flow recorded a failed call and no title).
      if (isTitleRequest(raw)) {
        log(
          `chat request #${chatRequests}: title call answered with ${JSON.stringify(options.titleAnswer)}`,
        );
        await streamScenarioFrames(
          response,
          log,
          'title',
          buildTitleAnswerFrames(options.titleAnswer),
        );
        return;
      }
      if (toolResultCount === 0 && freshTurn) {
        // Stage 4a bug fix 7: the saved memory is marked CORE, so the
        // recall check can prove the NEW chat's request carries the core
        // fact content (the core facts layer), not just the tool.
        await streamScenarioFrames(
          response,
          log,
          'memory-save save ask',
          buildToolCallFramesFor(
            'call-e2e-memory-save',
            'memory',
            JSON.stringify({
              action: 'save',
              content: 'The user prefers the reply language English.',
              subject: 'language',
              core: true,
            }),
          ),
        );
        return;
      }
      await streamScenarioFrames(
        response,
        log,
        'memory-save plain reply',
        buildToolFollowUpFrames('Plain reply. '),
      );
      return;
    }

    // Stage 4c item 5: the `doc-read` scenario — the FIRST fresh turn asks
    // `file_read` of the document path (`--document-path`, default
    // /tmp/kleio-4c-docs/report.pdf); every later request answers with a
    // plain reply. The ask is a PRODUCTION tool call (file_read, approval
    // 'always'), so the real window shows the approval banner, the driver
    // approves it, and the turn completes with the plain reply — the same
    // shape the memory-save check drives.
    if (options.scenario === 'doc-read') {
      if (isTitleRequest(raw)) {
        log(
          `chat request #${chatRequests}: title call answered with ${JSON.stringify(options.titleAnswer)}`,
        );
        await streamScenarioFrames(
          response,
          log,
          'title',
          buildTitleAnswerFrames(options.titleAnswer),
        );
        return;
      }
      if (toolResultCount === 0 && freshTurn) {
        await streamScenarioFrames(
          response,
          log,
          'doc-read file_read ask',
          buildToolCallFramesFor(
            'call-e2e-doc-read',
            'file_read',
            JSON.stringify({ path: options.documentPath }),
          ),
        );
        return;
      }
      await streamScenarioFrames(
        response,
        log,
        'doc-read plain reply',
        buildToolFollowUpFrames('Plain reply. '),
      );
      return;
    }

    // The STAGE 2C scenarios: decided from the request's own history
    // (the tool-result count + the terminal id the last result carried),
    // stateless like the 2b scenarios. Every step's stream ENDS after
    // its frames: the loop only reaches the tool phase (and its approval
    // banner) once a stream has ended.
    if (
      TERMINAL_SCENARIOS.includes(options.scenario) ||
      FILE_SCENARIOS.includes(options.scenario) ||
      TERMINAL_SINGLE_SCENARIOS.includes(options.scenario)
    ) {
      const ask = step2cAsk(options.scenario, options, freshTurn, toolResultCount, lastTerminalId);
      await stream2cStep(response, options, ask, sawRefusal, log);
      return;
    }

    // The STAGE 2D scenarios: same stateless rule, plus the refusal
    // signal so the re-request scenarios can tell "the loop came back
    // with the refusal" from "the user sent a SECOND message" and
    // re-ask the SAME command only on the second user turn.
    if (RULE_SCENARIOS.includes(options.scenario)) {
      const ask = step2dAsk(
        options.scenario,
        options,
        freshTurn,
        toolResultCount,
        lastTerminalId,
        refusalIsLastToolResult,
      );
      await stream2cStep(response, options, ask, sawRefusal, log);
      return;
    }

    // The STAGE 2E transcript scenario: the 2d ask shape (open, run,
    // re-run on a second user turn) — the driver decides the four note
    // kinds, the server only scripts the ask sequence.
    if (options.scenario === 'transcript') {
      const ask = step2eAsk(
        options.scenario,
        options,
        freshTurn,
        toolResultCount,
        lastTerminalId,
        refusalIsLastToolResult,
      );
      await stream2cStep(response, options, ask, sawRefusal, log);
      return;
    }

    await streamDefaultScenarioReply(raw, response, log, {
      sawRefusal,
      toolResultCount,
      freshTurn,
    });
  };

  /**
   * Stream ONE step of the `mid-two-asks` scenario and log the outcome
   * (extracted so `dispatchScenario` stays within the complexity budget).
   * Decided from the request's own history (the tool-result count): step 0
   * asks `terminal open` (the banner the driver toggles in), step 1 asks
   * `terminal run` (the call the tightened state must refuse), step 2 the
   * plain reply that ends the turn.
   */
  const streamMidTwoAsksStep = async (
    response: ServerResponse,
    log: (line: string) => void,
    scenarioOptions: Options,
    toolResults: number,
  ): Promise<void> => {
    if (toolResults === 0) {
      await streamScenarioFrames(
        response,
        log,
        'mid-two-asks terminal open ask',
        buildToolCallFramesFor(
          'call-e2e-term-open',
          'terminal',
          JSON.stringify({ action: 'open' }),
        ),
      );
      return;
    }
    if (toolResults === 1) {
      await streamScenarioFrames(
        response,
        log,
        'mid-two-asks terminal run ask',
        buildToolCallFramesFor(
          'call-e2e-term-run',
          'terminal',
          JSON.stringify({ action: 'run', terminalId: 'term-1', command: scenarioOptions.command }),
        ),
      );
      return;
    }
    await streamScenarioFrames(
      response,
      log,
      'mid-two-asks plain reply',
      buildToolFollowUpFrames('Plain reply. '),
    );
  };

  /**
   * Stream frames for one scenario branch and log the outcome — the repeated
   * "answer this request with these frames" shape every scenario branch
   * below shares (extracted so the dispatcher stays within the complexity
   * budget; the log line keeps each branch's own label).
   */
  const streamScenarioFrames = async (
    response: ServerResponse,
    log: (line: string) => void,
    label: string,
    frames: string[],
  ): Promise<void> => {
    const outcome = await streamFrames(response, frames, options.delayMs);
    log(
      `${label} stream finished: sent=${outcome.sent} disconnected=${String(outcome.disconnected)}`,
    );
  };

  /**
   * Stream the reply for the default scenarios (title/plain/markdown echo,
   * the fresh echo tool call, the stop scenario, and the follow-up text).
   */
  /**
   * The "answer EVERY request with these frames" scenarios as a lookup
   * table (extracted so the dispatcher stays within the complexity
   * budget). Each entry streams its frames and logs its own label.
   */
  const REPLY_SCENARIO_FRAMES: Record<string, () => string[]> = {
    // Stage 3a item 10: the `plain` scenario answers EVERY request
    // with a short text reply — no tool call at all. The turn
    // completes on the first model call, so a check that only needs a
    // completed turn (chat rows, search hits, titles) runs with the
    // dev gate closed, exactly as production behaves.
    plain: () => buildToolFollowUpFrames('Plain reply. '),
    // Stage 3b item 10: the `markdown` scenario answers EVERY request
    // with the rich markdown reply — headings, list, code fence, table,
    // math and a link — streamed in fragments. No tool call, so the
    // rendering checks run with the dev gate closed.
    markdown: () => buildMarkdownReplyFrames(),
    // Fix B (stage 3e prep): the `overflow` scenario answers EVERY request
    // with the worst-case wrapping content — no tool call, so the check
    // runs with the dev gate closed.
    overflow: () => buildOverflowReplyFrames(),
    // Stage 3d item 7: the `loop-text` scenario answers EVERY request with
    // the repeating text reply — no tool call at all, so the check runs with
    // the dev gate closed (the production shape). The core's short-repeat
    // detector aborts the stream mid-reply; with detection OFF the stream
    // runs to completion. Every stream ENDS after its frames (the same rule
    // the stop scenario follows).
    'loop-text': () => buildLoopTextFrames(),
  };

  const streamDefaultScenarioReply = async (
    raw: string,
    response: ServerResponse,
    log: (line: string) => void,
    inspection: {
      sawRefusal: boolean;
      toolResultCount: number;
      freshTurn: boolean;
    },
  ): Promise<void> => {
    const { sawRefusal, toolResultCount, freshTurn } = inspection;

    // Stage 3a item 10: the `title` scenario answers a TITLE-shaped
    // request (system 'You name chats.') with the configured answer,
    // so the real-window run can prove the title flow end to end. A
    // chat-shaped request under this scenario behaves exactly like the
    // approve scenario (the turn must complete for the flow to run).
    if (isTitleRequest(raw)) {
      log(
        `chat request #${chatRequests}: title call answered with ${JSON.stringify(options.titleAnswer)}`,
      );
      await streamScenarioFrames(
        response,
        log,
        'title',
        buildTitleAnswerFrames(options.titleAnswer),
      );
      return;
    }

    // The "answer every request with these frames" scenarios (plain,
    // markdown, overflow, loop-text) are a lookup table above.
    const replyFrames = REPLY_SCENARIO_FRAMES[options.scenario];
    if (replyFrames !== undefined) {
      await streamScenarioFrames(response, log, options.scenario, replyFrames());
      return;
    }

    // Item 2 (this fix pass): the `mid-text-tool` scenario. The FIRST fresh
    // turn streams TEXT, then a `file_read` tool call, then MORE TEXT in ONE
    // stream — the shape the item-2 fix orders (text before the call stays
    // above the row, text after it below). `file_read` is a tool the
    // PRODUCTION app registers (approval: 'always'), so the real window shows
    // the approval banner, the driver approves it, and the turn completes —
    // the dev-only `echo` tool the scenario used to script is NOT registered
    // in production, and a call to it is refused ("Tool does not exist").
    // Every later request (the loop's next steps) answers with a plain reply,
    // so the turn completes.
    if (options.scenario === 'mid-text-tool') {
      if (freshTurn && toolResultCount === 0) {
        const argsPayload = JSON.stringify({ path: options.echoText });
        // Follow-up item 2: `--markdown` makes the mid-reply texts carry
        // MARKDOWN — the segments must render as markdown like any other
        // reply, not plain text. The shapes below name their markdown and
        // their plain-text variants.
        const lead = options.markdown ? 'Before the **call**. ' : 'Before the call. ';
        const tail = options.markdown ? 'After the `code`. ' : 'After the call. ';
        // Follow-up item 1: `--two-calls` drives the TWO-CALL shape — text,
        // call 1, text, call 2, text in ONE stream — so the check can read
        // both splits' DOM order (the text after the LAST split must sit
        // below its row).
        if (options.twoCalls) {
          const first = options.markdown ? 'First. **bold** ' : 'First. ';
          const middle = options.markdown ? 'Middle. *italic* ' : 'Middle. ';
          const second = options.markdown ? 'Second text. `code` ' : 'Second text. ';
          await streamScenarioFrames(
            response,
            log,
            'mid-text-tool text-then-two-calls-then-text',
            buildTwoCallMidTextFrames(
              'call-e2e-mid-text-tool-1',
              'call-e2e-mid-text-tool-2',
              'file_read',
              argsPayload,
              argsPayload,
              first,
              middle,
              second,
            ),
          );
          return;
        }
        await streamScenarioFrames(
          response,
          log,
          'mid-text-tool text-then-call-then-text',
          buildMidTextToolFrames('call-e2e-mid-text-tool', 'file_read', argsPayload, lead, tail),
        );
        return;
      }
      await streamScenarioFrames(
        response,
        log,
        'mid-text-tool plain reply',
        buildToolFollowUpFrames('Plain reply. '),
      );
      return;
    }

    // Stage 3d item 7: the `loop-tool` scenario is a TOOL loop — the model
    // asks for the SAME echo call with the SAME arguments on EVERY step, so
    // the core's tool-repeat detector (3 in a row) stops the calls from
    // running on the third ask. The call id is UNIQUE per step
    // (call-e2e-loop-1, -2, ...): a repeated id would collide with the
    // stored history's own ids, and the detector compares on name +
    // normalised arguments, never on the id — so unique ids are exactly the
    // honest "the model repeated ITSELF" shape. Every stream ends after its
    // frames: the loop only reaches the tool phase once a stream has ended.
    if (options.scenario === 'loop-tool') {
      const callId = `call-e2e-loop-${loopToolCallSequence}`;
      loopToolCallSequence += 1;
      const argsPayload = JSON.stringify({ text: options.echoText });
      const outcome = await streamFrames(
        response,
        buildToolCallFrames(callId, argsPayload),
        options.delayMs,
      );
      log(
        `loop-tool step (call ${callId}) finished: sent=${outcome.sent} ` +
          `disconnected=${String(outcome.disconnected)}`,
      );
      return;
    }

    // NOTE on `loop-tool`: the scenario's own branch ABOVE already answered
    // every request (fresh or not) with the repeating echo ask, so the
    // default branches below never see it.
    //
    // A FRESH turn: stream the echo tool call. Under the `title`
    // scenario (stage 3a item 10) the call id is UNIQUE per fresh turn
    // (call-e2e-echo-1, -2, -3, ...): a restart-recovery check kills the
    // app mid-approval, so a SECOND fresh turn's orphaned call must NOT
    // share an id with the FIRST turn's answered call — otherwise the
    // stored history would carry the same call id twice and recovery's
    // answered-call match (packages/core/src/store/recovery.ts
    // orphanedCalls) would treat the orphan as answered. The first fresh
    // turn keeps the original id so existing pinned tests still pass.
    if (freshTurn && options.scenario !== 'stop') {
      const callId =
        options.scenario === 'title' ? `call-e2e-echo-${echoCallSequence}` : 'call-e2e-echo-1';
      if (options.scenario === 'title') echoCallSequence += 1;
      const argsPayload = JSON.stringify({ text: options.echoText });
      const outcome = await streamFrames(
        response,
        buildToolCallFrames(callId, argsPayload),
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
    // Under the `title` scenario with --slow, the chat-shaped reply is
    // the SLOW one (many frames) so a real-window check can kill the app
    // mid-stream (stage 3a item 10).
    const frames =
      options.scenario === 'title' && options.slow
        ? buildSlowFollowUpFrames()
        : buildFollowUpFrames(options.echoText, sawRefusal);
    const outcome = await streamFrames(response, frames, options.delayMs);
    log(
      `follow-up stream finished: sent=${outcome.sent} disconnected=${String(outcome.disconnected)}`,
    );
  };

  return createServer((request, response) => {
    const url = request.url ?? '/';
    const method = request.method ?? 'GET';
    const log = (line: string): void => {
      if (!options.quiet) console.log(`[fake-tools] ${line}`);
    };
    log(`${method} ${url}`);

    if (method === 'GET' && routeIsServed(url, options.routes) && url.endsWith('/props')) {
      json(response, 200, propsBody(REPORTED_CONTEXT_SIZE, options.vision));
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
        .then((raw) => serveChatRequest(raw, response, log))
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
