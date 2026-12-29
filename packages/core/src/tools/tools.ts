import { z } from 'zod';

import type { Approvals } from '../approvals/approvals.js';
import { untrustedEnvelope } from './envelope.js';
import { isMutatingAction } from './chat-state.js';

/**
 * The tool system (STAGE-2.md 2b item 1; DESIGN.md §6).
 *
 * `defineTool({ name, description, input, approval, run })` declares a tool;
 * `tools.run(call, signal)` executes one model-asked call in the order
 * DESIGN.md §6 fixes:
 *
 *  1. find the tool and validate the input with zod;
 *  2. approval — a tool that requires one goes through the REAL approvals
 *     registry and waits for the user's answer (approve / deny / defer /
 *     expire);
 *  3. the timeout and the stop signal;
 *  4. trim the output, keeping start and end;
 *  5. readable errors — every call gets a result, including "Not run: the
 *     user stopped" and invalid arguments; tool errors are returned as text
 *     to the model, never thrown;
 *  6. log every step.
 *
 * Everything tool output passes back to the model is wrapped in the
 * untrusted-data envelope (envelope.ts), with the approval-note marker
 * stripped from it first (note-marker.ts), so tool output can never imitate
 * a user note.
 *
 * No global state (DESIGN.md §5): the registry is created by `createToolRegistry`
 * with the approvals registry, chat and agent id handed IN. The production
 * path is `createAgentService` → this registry; there is no test-only or
 * dev-only bypass (see dev-approval-scenario.ts, which is window-testing
 * only and double-locked).
 */

/** Default ceiling for one tool run, in milliseconds. Documented constant: DESIGN.md gives no number. */
export const TOOL_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

/** Default output cap, in characters. DESIGN.md §6 says "trim output (keep start and end)" without a number; this is the documented constant. */
export const TOOL_OUTPUT_MAX_CHARS = 8000;

/** How much of the head/tail of an over-cap output is kept, in characters each. */
export const TOOL_TRIM_KEEP_CHARS = 2000;

/** A tool call as the model expressed it (the loop's shape, decision 010). */
export interface ToolCall {
  /** The server's call id, when it sent one. */
  id: string;
  /** The tool name the model asked for. */
  name: string;
  /** The raw arguments text. May be empty (a no-argument call) or malformed. */
  arguments: string;
  /** Set by the client when the arguments text did not parse as JSON. */
  malformedArguments?: boolean;
}

/** What a tool's `run` may return. A string is the output; an object is passed through as JSON. */
export type ToolRunResult = string | Record<string, unknown>;

/**
 * The result of a tool that returns an image (stage 3c item 4). A tool that
 * can produce image data (e.g. a file_read on an image path) returns this
 * object instead of a string. The registry detects it, wraps the text output
 * as usual, and attaches the image bytes for the loop to send on the wire.
 *
 * `name` is the SANITIZED stored file name under the chat's attachments
 * folder (the tool saves the bytes through the injected attachment writer —
 * decision 045: the bytes never ride the message, the reference does), and
 * `hash` is the sha256 of those bytes, so the stored `tool_image_ref` part
 * carries the same identity fields as a user `attachment_ref` part.
 */
export interface ToolImageResult {
  /** Discriminator so the registry can detect image results. */
  readonly __kleioImage: true;
  /** The tool that produced this image (e.g. "file_read"). */
  readonly name: string;
  /** The sanitized stored file name under `<data>/attachments/<chat id>/`. */
  readonly fileName: string;
  /** The MIME type of the image (e.g. "image/png"), sniffed from content. */
  readonly mime: string;
  /** sha256 of the stored bytes, hex-encoded. */
  readonly hash: string;
  /** The raw image bytes. */
  readonly bytes: Uint8Array;
}

/** What the tool was asked to do, and the context it may use. */
export interface ToolContext {
  /** The chat the call belongs to. */
  chatId: string;
  /** The agent that asked for the call. The tool can never be its own decider. */
  agentId: string;
  /** The call's id, so a tool can correlate its own request. */
  callId: string;
  /**
   * The approval registry, for a tool that asks. Handed in per call rather
   * than captured at definition time, so one registry serves every chat.
   */
  approvals: Approvals;
  /**
   * Wait for a promise, bounded by the run timeout and resolved early (with
   * a cancellation) when the stop signal aborts. Every wait inside `run`
   * MUST go through this — a bare `await` would ignore the stop signal.
   */
  wait<T>(promise: Promise<T>, cancellation: T): Promise<T>;
}

/**
 * What the approval box shows for ONE call, composed by the tool itself
 * (decision 012's `approvalText` seam). `exactAction` is the literal text
 * that will run — for the terminal tool's `run` it is EXACTLY the command
 * text, not a JSON wrapper around it (DESIGN.md §7: "exact action first and
 * prominent").
 */
export interface ApprovalText {
  /** One line identifying the tool and the action (the box's heading). */
  summary: string;
  /** The literal text that will run, shown first and prominently. */
  exactAction: string;
  /**
   * The agent's reason for this call (stage 2g item 8). OPTIONAL: the model
   * sends it as a `justification` argument the tool's schema accepts; the UI
   * shows it labelled "Agent's reason" and NEVER reads it for permissions.
   * The registry no longer invents one (the old placeholder — "The agent
   * asked to run ..." — is gone: a fabricated reason is worse than none).
   */
  justification?: string;
}

/**
 * The rule seam (stage 2d item 2, DESIGN.md §7). A tool with `ruleSuggestion`
 * can offer the user an "Always" rule when a call asks for approval; the
 * suggestion is the word list the UI puts in the rule field BEFORE saving
 * (DESIGN.md §7: "Show and allow editing the rule before saving"). Pure — it
 * composes a suggestion, never acts, and never decides anything.
 *
 * The suggestion is computed from the call's VALIDATED input, so what the UI
 * offers always covers what would actually run.
 */
export interface RuleSuggestion {
  /** The tool the rule applies to (rules are per tool). */
  tool: string;
  /** The command words the rule covers. Non-empty. */
  words: string[];
}

/**
 * One segment of a command line, as the per-segment rule dialog shows it
 * (stage 2g item 1). Mirrors `protocol`'s `approvalRequestedEventSchema`
 * `segments` entry, so a tool composes it, the registry carries it and the UI
 * reads it without a second shape.
 */
export interface ApprovalSegment {
  /** The segment's raw text, trimmed. Shown in the dialog. */
  text: string;
  /** The segment's words for rule creation. Undefined when unparseable. */
  words: string[] | undefined;
  /** How many words from the start the rule covers by default. */
  defaultRulePrefixLength: number | undefined;
  /** The stored rule that already covers this segment, if any. */
  coveringRule: { id: string; words: string[] } | undefined;
  /** Whether the segment's first word is a broad prefix (sudo, bash, python, …). */
  isBroadPrefix: boolean;
  /** Why the segment cannot be parsed, when it cannot be. */
  unparseableReason:
    | 'command-substitution'
    | 'writing-redirect'
    | 'unsupported-operator'
    | 'assignment-prefix'
    | 'empty'
    | 'wrapper-argument-unparseable'
    | undefined;
}

/**
 * One action's usage line for a multi-action tool (decision 026(c)): what the
 * invalid-arguments error lists so a model that sent the wrong (or no)
 * arguments can correct itself in one more try. The `requiredFields` list and
 * the `example` MUST match the tool's validation schema — a usage line that
 * lies is worse than none.
 */
export interface ActionUsage {
  /** The action's discriminator value (the `action` field's literal). */
  action: string;
  /** The fields this action REQUIRES, in order. Empty when none are required. */
  requiredFields: string[];
  /** A one-line example call, valid JSON, e.g. `{"action":"list"}`. */
  example: string;
}

/** One declared tool (DESIGN.md §6's `defineTool` shape). */
export interface ToolDefinition<I = z.ZodType> {
  /** Unique name the model calls this tool by. */
  name: string;
  /** What the tool does, advertised to the model. */
  description: string;
  /** Zod schema for the tool's input. Validated before anything else runs. */
  input: I;
  /**
   * Optional: a flat schema used for ADVERTISING to the model, while `input`
   * remains the strict discriminated union for validation. This separates
   * what the model SEES (a flat object with all possible fields) from what
   * the tool ACCEPTS (a union where each action has its required fields).
   * Used by tools with multiple actions where the model's tool grammar
   * cannot understand a top-level `oneOf`. If absent, `input` is used for
   * both advertising and validation.
   */
  advertisedSchema?: z.ZodType;
  /**
   * Optional (decision 026): the per-ACTION usage table for a multi-action
   * tool, used to build the invalid-arguments error text — one line per
   * action naming its required fields and a one-line example call. Pure
   * data; the registry composes the error from it. Absent means a
   * single-object tool, whose validation errors are already specific.
   */
  actionUsage?: ActionUsage[];
  /**
   * Whether the tool requires a user approval before running. Stage 2
   * default trust (DESIGN.md addendum): everything asks at first, so tools
   * default to asking; a tool that genuinely needs no permission sets
   * `approval: 'never'` and says why.
   */
  approval?: 'always' | 'never';
  /**
   * Optional (decision 012): compose THIS call's approval `summary` and
   * `exactAction`. Called with the VALIDATED input, before the request is
   * registered. Pure — it composes text, never acts, and cannot change
   * whether an approval is required or what runs. A tool without it keeps
   * the default: `Run tool "<name>": <description>` and the JSON of the
   * validated input.
   */
  approvalText?(input: z.infer<I>): ApprovalText;
  /**
   * Optional (stage 2d item 2, DESIGN.md §7): the rule the UI offers when the
   * user clicks "Always" on this call's approval. Composed from the VALIDATED
   * input, so the suggestion always covers what would actually run. Pure — it
   * suggests words, never acts, and never decides anything. `undefined` means
   * no rule is offered (an unparseable command, or an action rules do not
   * cover); the UI then shows no "Always" button for this call.
   */
  ruleSuggestion?(input: z.infer<I>): RuleSuggestion | undefined;
  /**
   * Optional (stage 2g item 1, DESIGN.md §7): the command split into segments
   * with the real parser, so the UI can offer a per-segment Always/Never dialog
   * instead of one "Always" button for the whole line. Pure — it describes the
   * split, never decides anything, and never creates a rule. `undefined` means
   * no segment dialog (an unparseable line, or an action rules do not cover);
   * the UI then falls back to the single `ruleSuggestion` row when present.
   *
   * Each segment carries its raw text (display), its words (rule creation),
   * the default rule prefix length, the covering rule if a stored rule already
   * covers it, whether its first word is a broad prefix, and the unparseable
   * reason — everything the dialog needs, so it never re-parses and can never
   * disagree with the parser that checks the rules.
   */
  segments?(input: z.infer<I>): ApprovalSegment[] | undefined;
  /**
   * Optional (stage 2d item 2, DESIGN.md §7): the tool's rule check, consulted
   * by `tools.run` BEFORE the approval request is registered. A call whose
   * check says "always" (every sub-command matches an Always rule) runs
   * WITHOUT asking, and the check's `note` rides the result so the user sees
   * which rule covered it and why. A check that says "blocked" (a Never rule
   * matched — stage 2d fix item 1: NEVER means REFUSED, never asked) is
   * refused WITHOUT an approval request: the registry returns the blocked
   * text with the existing `denied` status and registers nothing. A check
   * that says "ask" (including an unparseable command, DESIGN.md §7), or no
   * check at all, asks as usual. The tool only READS its rule store here;
   * creating, editing and deleting rules travel through the rule commands,
   * which no tool can reach.
   */
  ruleCheck?(
    input: z.infer<I>,
  ):
    | { outcome: 'always'; note: string }
    | { outcome: 'blocked'; note: string; words: string[] }
    | { outcome: 'ask' }
    | undefined;
  /**
   * Optional (stage 2g item 9): the per-ACTION approval policy for a
   * multi-action tool. `approval` is TOOL-level; this answers the question
   * "does THIS action need a user approval at all?" — e.g. the terminal
   * tool's `list` and `read` are observations that change nothing, so they
   * run WITHOUT asking (DESIGN.md §7's per-action trust). Pure: it reads the
   * validated input and returns a boolean; `undefined` (or absent) falls
   * back to the tool-level `approval` field, so every existing tool keeps
   * its current behaviour exactly.
   */
  approvalFor?(input: z.infer<I>): boolean;
  /**
   * Run the tool. Receives the VALIDATED input (zod's inferred type) and
   * the context. May throw; `tools.run` turns any throw into a readable
   * error result (DESIGN.md §6: tool errors are returned as text).
   */
  run(input: z.infer<I>, ctx: ToolContext): Promise<ToolRunResult>;
}

/** The outcome of one `tools.run` call. Every call gets exactly one of these. */
export interface ToolCallResult {
  /** The call id, so the loop can match results to calls. */
  callId: string;
  /** The tool name that was asked for (even when no tool was found). */
  toolName: string;
  /** How the call ended. */
  status: 'ok' | 'error' | 'invalid-arguments' | 'not-run' | 'denied' | 'deferred' | 'stopped';
  /**
   * The text that goes back to the model: the envelooped output on success,
   * a readable explanation on every other path. Always non-empty.
   *
   * On the `ok` path the text is wrapped in the untrusted-data envelope
   * (envelope.ts), with the note marker stripped first — tool output is DATA,
   * never instructions. On every other path the text is the registry's own
   * readable explanation (a denial, an invalid-arguments note, a stop); it is
   * not enveloped, because it was written by the core, not produced by a tool.
   */
  output: string;
  /**
   * The user's note, when the decision carried one. The loop delivers the note
   * as a separate marked user-role message AFTER this result (STAGE-2.md 2a
   * item 7). It is delivered ONLY for a call that RAN (`status: 'ok'`): a
   * denial never runs, so its note rides with the refusal text instead —
   * there is no action for a note to follow.
   */
  note?: string;
  /** The approval request id, when this call went through the registry. */
  requestId?: string;
  /**
   * Stage 3c item 4: when a tool returns an image, the registry carries the
   * image bytes here so the loop can send them on the wire as an OpenAI
   * `image_url` part (when vision is on). The text output still rides in
   * `output`, saying "image attached below" or similar.
   */
  images?: ToolImageResult[];
}

/** A tool registry: the tools a chat's loop may call, and the one entry point to run them. */
export interface ToolRegistry {
  /** Every declared tool, by name. A copy. */
  definitions(): ToolDefinition[];
  /**
   * The tools advertised to the model: name, description and the
   * zod-derived JSON schema (DESIGN.md §5: tools wired into the model
   * request). Pure data — it never runs anything.
   */
  advertised(): Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  /**
   * Run ONE model-asked call. Never throws: every path — unknown tool,
   * invalid arguments, denied approval, expiry, defer, stop, timeout, a
   * throwing tool — resolves with a `ToolCallResult`.
   */
  run(call: ToolCall, signal: AbortSignal): Promise<ToolCallResult>;
}
export interface ToolRegistryOptions {
  /** The tools this registry may run. Fixed per chat in stage 2b. */
  tools: ToolDefinition[];
  /** The REAL approvals registry (stage 2b carry-over 2: production path). */
  approvals: Approvals;
  /** Chat the registry serves. */
  chatId: string;
  /** The agent the registry serves. Tools can never be their own decider. */
  agentId: string;
  /** Per-run ceiling in ms. Defaults to TOOL_DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Output cap in characters. Defaults to TOOL_OUTPUT_MAX_CHARS. */
  maxOutputChars?: number;
  /** Where every step is logged (item 1 step 6). Defaults to a no-op. */
  log?: (line: string) => void;
  /**
   * Stage 3e item 3: when true, the chat is read-only and every mutating
   * tool call is refused without asking ("Not run: this chat is read-only.").
   * The per-action table (chat-state.ts) classifies each action; the refusal
   * happens BEFORE the approval flow — no approval request is created. Absent
   * (undefined) or false means the chat is not read-only.
   *
   * Stage 3e fix pass item 1: a getter is accepted so the registry reads the
   * state LIVE at every tool call — a state toggled DURING a running reply
   * (decision 048 §1: state only ever tightens mid-turn) applies from the
   * next tool call, not just the next turn.
   */
  readOnly?: boolean | (() => boolean);
  /**
   * Stage 3e item 4: when true, the chat is in careful mode. Always rules are
   * IGNORED (Never rules still block); every tool call asks for approval,
   * including the ones the action table normally lets through (list, read).
   * The approval box says why ("Careful mode: every call asks"). Absent
   * (undefined) or false means the chat is not in careful mode.
   *
   * Stage 3e fix pass item 1: a getter is accepted (live read, same as
   * `readOnly`).
   */
  careful?: boolean | (() => boolean);
  /**
   * Stage 3e item 5: when true, the user is away. A call that would ask for
   * approval does not wait: it returns immediately "Not run: needs approval
   * and the user is away; queued." and the request is kept in a queue for
   * that chat. The queue survives a restart. Absent (undefined) or false means
   * the user is present.
   *
   * Stage 3e fix pass item 1: a getter is accepted (live read, same as
   * `readOnly`).
   */
  away?: boolean | (() => boolean);
  /**
   * Stage 3e item 5: the store for the away queue. When the chat is away and
   * a call would ask, the request is stored here with status 'queued'. The
   * store is the same interface as the approvals audit (stage 3a item 4).
   */
  approvalsStore?: {
    /** Store a queued approval request. Returns the request id. */
    queueApproval(input: {
      chatId: string;
      tool: string;
      summary: string;
      exactAction: string;
      justification?: string;
      callId?: string;
      ruleSuggestion?: { tool: string; words: string[] };
      segments?: ApprovalSegment[];
    }): string;
  };
  /**
   * Stage 3e fix pass item 1 (TEST SEAM): called right before a tool call runs,
   * with the chat id and the tool name. Production never sets this. A test uses
   * it to toggle the chat state at the exact moment the tool phase is about to
   * run, proving the state applies from the NEXT tool call of a running reply
   * (decision 048 §1). Awaited, so the state flip lands before the registry
   * reads it.
   */
  onBeforeRun?: (chatId: string, toolName: string) => void | Promise<void>;
}

/**
 * Declare a tool. A pure builder — it validates nothing at definition time
 * beyond the shape, because a definition is data the registry holds.
 */
export function defineTool<I extends z.ZodType>(definition: ToolDefinition<I>): ToolDefinition<I> {
  return definition;
}

/** Parse a tool call's arguments text. Empty is `{}`; malformed is a failure with the raw text. */
function parseArguments(call: ToolCall): { ok: true; value: unknown } | { ok: false; raw: string } {
  if (call.arguments.length === 0) return { ok: true, value: {} };
  if (call.malformedArguments === true) return { ok: false, raw: call.arguments };
  try {
    return { ok: true, value: JSON.parse(call.arguments) };
  } catch {
    return { ok: false, raw: call.arguments };
  }
}

/**
 * The advertised JSON schema for one tool (decision 026). Two guarantees the
 * live-testing fix pass pinned, both test-enforced on the production registry:
 *
 *  1. top-level `type: "object"` with `properties` and `required` — the shape
 *     a chat template / llama.cpp tool grammar can enumerate. A discriminated
 *     union through `z.toJSONSchema` produces a top-level `oneOf` with
 *     neither, which is exactly why the real model sent `{}` every time;
 *  2. NO `$schema` key — llama.cpp's grammar rejects the dialect marker and
 *     the field buys nothing on the wire.
 *
 * `tool.advertisedSchema` when present (the flat schema of a multi-action
 * tool), else `tool.input` (single-object tools already flatten cleanly).
 */
function advertisedParameters(tool: ToolDefinition): Record<string, unknown> {
  const schema = z.toJSONSchema(tool.advertisedSchema ?? tool.input, { io: 'input' }) as Record<
    string,
    unknown
  >;
  const { $schema: _dropped, ...rest } = schema;
  void _dropped;
  return rest;
}

/**
 * The invalid-arguments text for a FAILED validation (decision 026(c)).
 *
 * The first attempt ended here with a stub ("see tool description for
 * available actions"), which told the model nothing it could act on. The
 * real text:
 *
 *  - `{}` (or empty arguments) says "no arguments arrived" — the live bug's
 *    exact symptom, named;
 *  - a multi-action tool (one with `actionUsage`) lists EVERY valid action
 *    with its required fields and a one-line example call each, so the model
 *    can correct itself in one more try without guessing;
 *  - a single-object tool keeps zod's own issue messages, which already name
 *    the fields that failed.
 */
function invalidArgumentsText(tool: ToolDefinition, value: unknown, issues: string): string {
  const head = `Invalid arguments for "${tool.name}"`;
  // The empty-object case, whatever the tool: the model sent nothing.
  const isEmptyObject =
    typeof value === 'object' && value !== null && Object.keys(value).length === 0;
  if (isEmptyObject) {
    return `${head}: no arguments arrived (received {}).\n${actionUsageText(tool)}`.trimEnd();
  }
  if (tool.actionUsage !== undefined && tool.actionUsage.length > 0) {
    return `${head}: ${issues}. Valid actions for "${tool.name}":\n${actionUsageText(tool)}`;
  }
  return `${head}: ${issues}`;
}

/** One line per action: the action, its required fields, its example call. */
function actionUsageText(tool: ToolDefinition): string {
  if (tool.actionUsage === undefined || tool.actionUsage.length === 0) {
    return 'See the tool description for the valid fields.';
  }
  const lines = tool.actionUsage.map((usage) => {
    const fields =
      usage.requiredFields.length > 0
        ? `required: ${usage.requiredFields.join(', ')}`
        : 'no required fields';
    return `- action "${usage.action}" (${fields}). Example: ${usage.example}`;
  });
  return lines.join('\n');
}

/** Turn whatever a tool returned into the text that goes to the model. */
function resultToText(result: ToolRunResult): string {
  return typeof result === 'string' ? result : JSON.stringify(result, null, 2);
}

/**
 * The approval box's `summary` and `exactAction` for one call
 * (decision 012's seam). A tool with `approvalText` composes them itself —
 * the terminal tool's `run` shows EXACTLY the command text, not a JSON
 * wrapper (DESIGN.md §7: the exact action first and prominent). A tool
 * without it keeps the original behaviour: the description line and the
 * JSON of the validated input. Extracted into one helper so `tools.run`
 * does not grow (its cognitive complexity is already at the pre-existing
 * warning; this call replaces two inline expressions).
 */
function approvalFieldsFor(tool: ToolDefinition, validatedInput: unknown): ApprovalText {
  if (tool.approvalText !== undefined) {
    return tool.approvalText(validatedInput as never);
  }
  return {
    summary: `Run tool "${tool.name}": ${tool.description}`,
    exactAction: resultToText(validatedInput as Record<string, unknown>),
  };
}

/**
 * Trim an over-cap output, keeping the start and the end (DESIGN.md §6).
 * The middle is replaced by one line that says what happened and how much
 * was cut, so the model knows there is more and can ask for it.
 */
function trimOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keep = Math.min(TOOL_TRIM_KEEP_CHARS, Math.floor(maxChars / 2));
  const head = text.slice(0, keep);
  const tail = text.slice(text.length - keep);
  const cut = text.length - keep * 2;
  return `${head}\n[... ${cut} characters trimmed — output exceeded ${maxChars} characters ...]\n${tail}`;
}

/** The readable "not run" text for a call the signal stopped (DESIGN.md §5). */
const STOPPED_TEXT = 'Not run: the user stopped.';

/**
 * Whether this call WOULD ask for a user approval (stage 3e item 5): the same
 * question the approval flow answers — careful mode always asks; otherwise the
 * per-action `approvalFor` table decides, falling back to the tool-level
 * `approval` field. A call covered by an Always rule does NOT ask, and a call
 * blocked by a Never rule is refused instead (the normal path denies it —
 * "Never rules beat everything"), so neither is queued. Pure: it answers the
 * question, it never asks and never queues.
 */
function wouldCallAskForApproval(
  tool: ToolDefinition<z.ZodType>,
  data: z.infer<z.ZodType>,
  careful: boolean,
): boolean {
  const covered = tool.ruleCheck?.(data);
  // A Never rule is refused instead (the normal path denies it — "Never rules
  // beat everything"), so nothing is queued.
  if (covered?.outcome === 'blocked') return false;
  // Careful mode ignores Always rules: every call asks.
  if (careful) return true;
  // An Always rule covers the call: it runs without asking, nothing queued.
  if (covered?.outcome === 'always') return false;
  return tool.approvalFor !== undefined
    ? tool.approvalFor(data)
    : (tool.approval ?? 'always') === 'always';
}

/**
 * The blocked result for a call the tool's rule check refused because a Never
 * rule matched (stage 2d fix item 1, DESIGN.md §7: "Never rules beat
 * everything"), or `undefined` when the check did not block. Extracted into
 * one helper so `run` does not grow: the text is the exact blocked line the
 * requirement fixes — the rule's words space-joined, no workaround suggested
 * — and the status reuses the existing `denied` status, so the loop delivers
 * it like any other refusal.
 */
function blockedResultFor(
  covered: { outcome: 'always' | 'blocked' | 'ask'; words?: string[] } | undefined,
  base: { callId: string; toolName: string },
): ToolCallResult | undefined {
  if (covered?.outcome !== 'blocked' || covered.words === undefined) return undefined;
  return {
    ...base,
    status: 'denied',
    output: `Not run: blocked by the user's Never rule "${covered.words.join(' ')}"`,
  };
}

/**
 * Create the tool registry. One per chat's turn; it holds the definitions
 * and the approvals registry they were built with, and runs calls through
 * the DESIGN.md §6 order.
 */
export function createToolRegistry(options: ToolRegistryOptions): ToolRegistry {
  const tools = new Map<string, ToolDefinition>();
  for (const tool of options.tools) {
    if (tools.has(tool.name)) {
      throw new Error(`duplicate tool name: ${tool.name}`);
    }
    tools.set(tool.name, tool);
  }
  const timeoutMs = options.timeoutMs ?? TOOL_DEFAULT_TIMEOUT_MS;
  const maxOutputChars = options.maxOutputChars ?? TOOL_OUTPUT_MAX_CHARS;
  const log = options.log ?? (() => undefined);

  // Stage 3e fix pass item 1: the three state flags accept a getter so the
  // registry reads them LIVE at every tool call — a state toggled DURING a
  // running reply (decision 048 §1: state only ever tightens mid-turn) applies
  // from the next tool call, not just the next turn. A plain boolean still
  // works (every existing caller passes one).
  const resolveFlag = (flag: boolean | (() => boolean) | undefined): boolean =>
    typeof flag === 'function' ? flag() : flag === true;
  const isReadOnlyNow = (): boolean => resolveFlag(options.readOnly);
  const isCarefulNow = (): boolean => resolveFlag(options.careful);
  const isAwayNow = (): boolean => resolveFlag(options.away);

  const registry: ToolRegistry = {
    definitions(): ToolDefinition[] {
      return [...tools.values()];
    },

    advertised() {
      return [...tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: advertisedParameters(tool),
      }));
    },

    async run(call: ToolCall, signal: AbortSignal): Promise<ToolCallResult> {
      const base = { callId: call.id, toolName: call.name };
      log(`tools.run: start ${call.name} (${call.id || 'no-id'})`);

      // (0) Stage 3e fix pass item 1 (TEST SEAM): let a test flip the chat
      // state at the exact moment this call is about to run, so the test can
      // prove the state applies from the NEXT tool call of a running reply.
      // Production never sets `onBeforeRun`.
      if (options.onBeforeRun !== undefined) {
        await options.onBeforeRun(options.chatId, call.name);
      }

      // (3, early) The stop signal is checked before anything else: a call
      // the user stopped must not validate, ask or run.
      if (signal.aborted) {
        log(`tools.run: ${call.name} not run — signal already aborted`);
        return { ...base, status: 'stopped', output: STOPPED_TEXT };
      }

      // (1) Find the tool.
      const tool = tools.get(call.name);
      if (tool === undefined) {
        log(`tools.run: ${call.name} not found`);
        return {
          ...base,
          status: 'error',
          output: `Tool "${call.name}" does not exist. Available tools: ${
            [...tools.keys()].join(', ') || '(none)'
          }.`,
        };
      }

      // (1) Validate the input. Malformed arguments are a result, not a throw.
      const parsedArgs = parseArguments(call);
      if (!parsedArgs.ok) {
        log(`tools.run: ${call.name} invalid arguments (malformed)`);
        return {
          ...base,
          status: 'invalid-arguments',
          output: `Invalid arguments for "${call.name}": the arguments text is not valid JSON. Raw text: ${parsedArgs.raw}`,
        };
      }

      const validated = tool.input.safeParse(parsedArgs.value);
      if (!validated.success) {
        const issues = validated.error.issues.map((issue) => issue.message).join('; ');
        log(`tools.run: ${call.name} input rejected: ${issues}`);
        // Decision 026(c): the error says what arrived, lists every valid
        // action with its required fields and a one-line example, so the
        // model can correct itself in one more try. Tested on the exact text.
        return {
          ...base,
          status: 'invalid-arguments',
          output: invalidArgumentsText(tool, parsedArgs.value, issues),
        };
      }

      // Stage 3e item 3: read-only refusal (extracted so `run` stays within
      // the complexity budget). The check happens BEFORE the approval flow so
      // a read-only chat never queues an approval.
      const readOnlyResult = readOnlyResultFor(call, base, validated.data);
      if (readOnlyResult !== undefined) {
        log(`tools.run: ${call.name} not run — chat is read-only`);
        return readOnlyResult;
      }

      // Stage 3e item 5: away queue (extracted so `run` stays within the
      // complexity budget). The check happens AFTER the read-only refusal
      // (read-only wins) and BEFORE the approval flow (away prevents the wait).
      const awayResult = awayQueueResultFor(call, base, tool, validated.data);
      if (awayResult !== undefined) {
        log(`tools.run: ${call.name} not run — user is away, queued`);
        return awayResult;
      }

      // (2) Approval — the REAL registry, waited on through the stop signal.
      // A tool that requires approval gets a request; the user's answer
      // (approve / deny / defer / expire / cancel) decides what happens next.
      // The agent can never answer its own request: the registry's `answer()`
      // refuses a decider id equal to the requesting agent, and nothing on
      // this path calls `answer()` at all — only the UI command path does.
      //
      // The approve note (when the decision carried one) is captured here and
      // rides on the result: the loop delivers it as a marked user-role
      // message AFTER the tool result (STAGE-2.md 2a item 7: "An approve note
      // is delivered after the tool result in a clearly separate user-role
      // message"). A deny note is NOT captured: the refusal carries it, and a
      // denial has no action for a note to follow.
      const approvalOutcome = await handleApprovalForTool(call, base, tool, validated.data, signal);
      if (approvalOutcome.earlyReturn !== undefined) {
        return approvalOutcome.earlyReturn;
      }
      const { approveNote, approvalRequestId, covered, coveredByRule } = approvalOutcome;

      // (3) The run itself, bounded by the timeout and the stop signal.
      return runToolWithTimeout(call, base, tool, validated.data, signal, {
        approveNote,
        approvalRequestId,
        covered,
        coveredByRule: coveredByRule ?? false,
      });
    },
  };

  /**
   * The read-only refusal for a call whose action mutates (stage 3e item 3),
   * or `undefined` when the call is allowed. Extracted into one helper so
   * `run` does not grow: the check happens BEFORE the approval flow so a
   * read-only chat never queues an approval, and the refusal is delivered
   * like any other refusal (the model gets the result).
   */
  const readOnlyResultFor = (
    call: ToolCall,
    base: { callId: string; toolName: string },
    data: z.infer<z.ZodType>,
  ): ToolCallResult | undefined => {
    if (!isReadOnlyNow()) return undefined;
    if (!isMutatingAction(call.name, data as Record<string, unknown>)) return undefined;
    return {
      ...base,
      status: 'not-run',
      output: 'Not run: this chat is read-only.',
    };
  };

  /**
   * The away-queue result for a call that would ask for approval while the
   * user is away (stage 3e item 5), or `undefined` when the call runs as
   * normal. Extracted into one helper so `run` does not grow: the request is
   * kept in the chat's queue (restart-persistent) and the call returns at
   * once — the check happens AFTER the read-only refusal (read-only wins)
   * and BEFORE the approval flow (away prevents the wait).
   */
  const awayQueueResultFor = (
    call: ToolCall,
    base: { callId: string; toolName: string },
    tool: ToolDefinition<z.ZodType>,
    data: z.infer<z.ZodType>,
  ): ToolCallResult | undefined => {
    if (!isAwayNow() || options.approvalsStore === undefined) return undefined;
    if (!wouldCallAskForApproval(tool, data, isCarefulNow())) return undefined;
    const approval = approvalFieldsFor(tool, data);
    const ruleSuggestion = tool.ruleSuggestion?.(data);
    const segments = tool.segments?.(data);
    options.approvalsStore.queueApproval({
      chatId: options.chatId,
      tool: tool.name,
      summary: approval.summary,
      exactAction: approval.exactAction,
      ...(approval.justification !== undefined ? { justification: approval.justification } : {}),
      ...(call.id.length > 0 ? { callId: call.id } : {}),
      ...(ruleSuggestion !== undefined ? { ruleSuggestion } : {}),
      ...(segments !== undefined ? { segments } : {}),
    });
    return {
      ...base,
      status: 'not-run',
      output: 'Not run: needs approval and the user is away; queued.',
    };
  };

  /**
   * Handle the approval flow for a tool call: rule check, approval request,
   * and decision handling. Returns early if the call should not run, or the
   * approval metadata if it should proceed.
   */
  const handleApprovalForTool = async (
    call: ToolCall,
    base: { callId: string; toolName: string },
    tool: ToolDefinition<z.ZodType>,
    validatedData: z.infer<typeof tool.input>,
    signal: AbortSignal,
  ): Promise<{
    earlyReturn?: ToolCallResult;
    approveNote?: string;
    approvalRequestId?: string;
    covered?: ReturnType<NonNullable<ToolDefinition<z.ZodType>['ruleCheck']>>;
    coveredByRule?: boolean;
  }> => {
    // Stage 2d item 2 (DESIGN.md §7): the tool's rule check runs BEFORE the
    // approval request — a covered call never reaches the registry. The check
    // only READS the tool's rule store; creating, editing and deleting rules
    // travel through the rule commands, which no tool can reach.
    const covered = tool.ruleCheck?.(validatedData);
    // Stage 2d fix item 1: a Never rule is REFUSED, not asked (DESIGN.md §7:
    // "Never rules beat everything"). The registry refuses WITHOUT
    // registering an approval request and returns the blocked text with the
    // existing `denied` status — the exact shape the loop already delivers
    // for any other denial, so the blocked result reaches the model and the
    // history like any other tool result. No workaround is suggested.
    const blocked = blockedResultFor(covered, base);
    if (blocked !== undefined) {
      log(`tools.run: ${call.name} blocked by a Never rule`);
      return { earlyReturn: blocked };
    }
    // Stage 3e item 4: careful mode ignores Always rules (Never rules still
    // block, handled above). Every call asks, including the ones the action
    // table normally lets through (list, read).
    const coveredByRule = isCarefulNow() ? false : covered?.outcome === 'always';
    // Stage 2g item 9: the per-action approval policy. `approvalFor` (when
    // the tool has one) answers whether THIS action asks; without it the
    // tool-level `approval` field decides, exactly as before.
    // Stage 3e item 4: in careful mode, every call asks regardless of the
    // action table (list/read normally do not ask, but careful mode does).
    const asksForThisCall = isCarefulNow()
      ? true
      : tool.approvalFor !== undefined
        ? tool.approvalFor(validatedData)
        : (tool.approval ?? 'always') === 'always';
    if (!asksForThisCall || coveredByRule) {
      return { covered, coveredByRule };
    }

    const decision = await requestApprovalDecision(call, base, tool, validatedData, signal);
    if (decision === undefined) {
      // The signal aborted while waiting: the request is cancelled by the
      // registry's own cancelAll (emergency stop) or left pending for a
      // later answer; either way the call does not run.
      return { earlyReturn: { ...base, status: 'stopped', output: STOPPED_TEXT } };
    }
    const early = resultFromDecision(base, decision);
    if (early !== undefined) {
      return { earlyReturn: early };
    }
    // approve: fall through and run, exactly as shown.
    log(`tools.run: ${call.name} approved by the user`);
    return {
      approveNote: decision.note,
      approvalRequestId: decision.requestId,
      covered,
      coveredByRule,
    };
  };

  /** Request approval and wait for the user's decision; undefined when aborted. */
  const requestApprovalDecision = async (
    call: ToolCall,
    _base: { callId: string; toolName: string },
    tool: ToolDefinition<z.ZodType>,
    validatedData: z.infer<typeof tool.input>,
    signal: AbortSignal,
  ): Promise<{ decision: string; note?: string; requestId: string } | undefined> => {
    // Decision 012's seam: the tool composes the box's text when it has
    // `approvalText` (the terminal tool's `run` shows EXACTLY the
    // command text); otherwise the original expressions apply unchanged.
    // One helper call replaces the two inline expressions, so `run` does
    // not grow.
    const approval = approvalFieldsFor(tool, validatedData);
    // Stage 2d item 2 (DESIGN.md §7): the tool's rule suggestion rides on
    // the request, so the UI can offer an editable "Always" button. Pure
    // data — it never decides anything, and absent means no button.
    const ruleSuggestion = tool.ruleSuggestion?.(validatedData);
    // Stage 2g item 1: the per-segment split rides on the request too, so
    // the UI can offer one row per segment. Absent for an unparseable line
    // or an action rules do not cover, and the UI falls back to the single
    // suggestion row when it is.
    const segments = tool.segments?.(validatedData);
    log(`tools.run: ${call.name} requesting approval`);
    // Stage 3e item 4: in careful mode, the approval box says why.
    const summary = isCarefulNow()
      ? `Careful mode: every call asks. ${approval.summary}`
      : approval.summary;
    const settled = options.approvals.request({
      chatId: options.chatId,
      agentId: options.agentId,
      tool: tool.name,
      summary,
      exactAction: approval.exactAction,
      // Stage 2g item 8: the agent's reason rides ONLY when the tool's
      // approvalText carried one (the model supplied it). The registry
      // never fabricates a justification: absent stays absent, and the
      // UI shows nothing where there is no reason.
      ...(approval.justification !== undefined ? { justification: approval.justification } : {}),
      // Stage 2g item 3: the call's id rides on the request so the UI can
      // anchor the approval card to THIS call's tool line inline. The loop
      // emitted `tool-call-started` (same id) before running the call, so
      // the started event is already on its way when the approval is
      // registered. Absent stays absent (a server that sent no call id).
      ...(call.id.length > 0 ? { callId: call.id } : {}),
      ...(ruleSuggestion !== undefined ? { ruleSuggestion } : {}),
      ...(segments !== undefined ? { segments } : {}),
    });
    return waitForSettled(settled, signal, timeoutMs, log, call.name);
  };

  /** Turn a settled approval decision into a non-approve tool result, or undefined to run. */
  const resultFromDecision = (
    base: { callId: string; toolName: string },
    decision: { decision: string; note?: string; requestId: string },
  ): ToolCallResult | undefined => {
    if (decision.decision === 'deny') {
      log(`tools.run: ${base.toolName} denied by the user`);
      // The refusal carries the note (STAGE-2.md 2a item 7: "A deny note
      // goes back with the refusal"). The result ALSO carries it as its
      // `note` (stage 2e item 6): the loop delivers a note as a marked
      // message AFTER an ACTION, and a denial has no action, so the note
      // is never queued as a message — but the finished EVENT shows it on
      // the tool line, styled as the user's denial. The loop's queueing
      // rule is unchanged (it only queues for `status: 'ok'`).
      return {
        ...base,
        status: 'denied',
        output: `The user denied this action.${
          decision.note !== undefined ? ` Their note: ${decision.note}` : ''
        }`,
        ...(decision.note !== undefined ? { note: decision.note } : {}),
        requestId: decision.requestId,
      };
    }
    if (decision.decision === 'defer') {
      // Expiry defers, never denies (DESIGN.md §7): the call reports it is
      // still pending and the loop continues with unrelated work.
      log(`tools.run: ${base.toolName} deferred (still pending)`);
      return {
        ...base,
        status: 'deferred',
        output: `This action is still waiting for the user's decision (deferred, not denied).${
          decision.note !== undefined ? ` Their note: ${decision.note}` : ''
        }`,
        ...(decision.note !== undefined ? { note: decision.note } : {}),
        requestId: decision.requestId,
      };
    }
    if (decision.decision === 'dismiss') {
      // Stage 2b fix 3 (decision 009): the request was deferred and the user
      // dismissed it. The core dropped it, so the call does NOT run — this is
      // the honest "not run" outcome the caller receives. The text says what
      // happened and what to do next, so the model can decide to ask again.
      // Stage 2e item 6: the result ALSO carries the dismissal note when the
      // user typed one, so the finished event shows it on the tool line
      // styled as the user's dismissal (the deferred/dismissed kind). The
      // loop queues NO marked note message for a dismissal — it never ran.
      log(`tools.run: ${base.toolName} dismissed (not run)`);
      return {
        ...base,
        status: 'not-run',
        output: `Not run: the user dismissed this deferred request. Ask the agent to try again if you still want this action.`,
        ...(decision.note !== undefined ? { note: decision.note } : {}),
        requestId: decision.requestId,
      };
    }
    return undefined;
  };

  /**
   * Run a tool with timeout and stop-signal handling, wrapping the result
   * in the untrusted envelope and carrying approval/rule metadata.
   */
  const runToolWithTimeout = async (
    call: ToolCall,
    base: { callId: string; toolName: string },
    tool: ToolDefinition<z.ZodType>,
    validatedData: z.infer<typeof tool.input>,
    signal: AbortSignal,
    meta: {
      approveNote?: string;
      approvalRequestId?: string;
      covered?: ReturnType<NonNullable<ToolDefinition<z.ZodType>['ruleCheck']>>;
      coveredByRule: boolean;
    },
  ): Promise<ToolCallResult> => {
    const { approveNote, approvalRequestId, covered, coveredByRule } = meta;
    // Helper to extract rule note from rule check result
    const ruleNoteFor = (
      coveredByRule: boolean,
      covered: ReturnType<NonNullable<ToolDefinition<z.ZodType>['ruleCheck']>> | undefined,
    ): string | undefined =>
      coveredByRule && covered !== undefined && 'note' in covered ? covered.note : undefined;
    // Helper to build image result
    const buildImageResult = (
      raw: unknown,
      base: { callId: string; toolName: string },
      note: string | undefined,
      requestId: string | undefined,
    ): ToolCallResult => {
      const imageResult = raw as unknown as ToolImageResult;
      const output = untrustedEnvelope(
        trimOutput(
          `Image attached (${imageResult.mime}, ${imageResult.bytes.length} bytes)`,
          maxOutputChars,
        ),
      );
      log(`tools.run: ${call.name} finished with image (${output.length} chars)`);
      return {
        ...base,
        status: 'ok',
        output,
        ...(note !== undefined ? { note } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
        images: [imageResult],
      };
    };
    // (3) The run itself, bounded by the timeout and the stop signal.
    try {
      const ctx: ToolContext = {
        chatId: options.chatId,
        agentId: options.agentId,
        callId: call.id,
        approvals: options.approvals,
        wait: <T>(promise: Promise<T>, cancellation: T): Promise<T> =>
          waitForSettled(promise, signal, timeoutMs, log, call.name).then(
            (value): T => value ?? cancellation,
          ),
      };
      log(`tools.run: ${call.name} running`);
      const raw = await waitOrAbort(tool.run(validatedData, ctx), signal);
      if (raw === undefined) {
        return { ...base, status: 'stopped', output: STOPPED_TEXT };
      }
      // Stage 3c item 4: detect image results. The note follows the text
      // path's precedence: the approve note rides when there is one, and a
      // rule note overrides it when both are present (the pre-refactor
      // behaviour: approveNote spread first, ruleNote over it). The 3575cdf
      // refactor dropped the approve note here; restored with a regression
      // test in file-tools.test.ts.
      if (typeof raw === 'object' && raw !== null && '__kleioImage' in raw) {
        const ruleNote = ruleNoteFor(coveredByRule, covered);
        return buildImageResult(raw, base, ruleNote ?? approveNote, approvalRequestId);
      }
      // (4) Trim, keeping start and end. (5) Wrap as untrusted data.
      const output = untrustedEnvelope(trimOutput(resultToText(raw), maxOutputChars));
      log(`tools.run: ${call.name} finished (${output.length} chars)`);
      return {
        ...base,
        status: 'ok',
        output,
        ...(approveNote !== undefined ? { note: approveNote } : {}),
        ...(ruleNoteFor(coveredByRule, covered) !== undefined
          ? { note: ruleNoteFor(coveredByRule, covered) }
          : {}),
        ...(approvalRequestId !== undefined ? { requestId: approvalRequestId } : {}),
      };
    } catch (error) {
      // (5) A tool error is a readable result.
      const message = error instanceof Error ? error.message : String(error);
      log(`tools.run: ${call.name} failed: ${message}`);
      return {
        ...base,
        status: 'error',
        output: `Tool "${call.name}" failed: ${message}`,
      };
    }
  };

  return registry;
}

/**
 * Wait for an approval decision, bounded by the timeout and the stop signal.
 *
 * Resolves `undefined` when the signal aborts first — the caller reports
 * "Not run: the user stopped". A timeout resolves `undefined` too: the
 * request stays pending in the registry (expiry defers, never denies) and
 * the call reports it could not wait for an answer.
 */
async function waitForSettled<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
  log: (line: string) => void,
  toolName: string,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => {
          log(`tools.run: ${toolName} approval wait timed out after ${timeoutMs}ms`);
          resolve(undefined);
        }, timeoutMs);
      }),
      new Promise<undefined>((resolve) => {
        const onAbort = (): void => resolve(undefined);
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Run a tool's `run`, resolved early when the signal aborts. `undefined`
 * means the stop signal won: the caller reports "Not run: the user stopped".
 */
async function waitOrAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      const onAbort = (): void => resolve(undefined);
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  ]);
}
