import type {
  ChatInfo,
  ChatMessage,
  ChatStateWire,
  CommandResult,
  ContextBreakdownResult,
  ContextPin,
  IncompleteCause,
  Memory,
  MemoryHit,
  QueuedApproval,
  ConnectionConfig,
  ConnectionState,
  CoreEvent,
  ErrorEvent,
  MessageCompletedEvent,
  TurnFinishedEvent,
  SearchHit,
  SwipeGroup,
  TerminalClosedEvent,
  TerminalCreatedEvent,
  TerminalOutputEvent,
  TerminalSudoPromptEvent,
} from '@kleio/protocol';

import type { Connection } from '../connection/connection.js';
import { isStateToggleCommand } from '../features/chat/slash-commands.js';
import {
  applyTerminalClosed,
  applyTerminalCreated,
  applyTerminalList,
  applyTerminalOutput,
  applyTerminalSudoPrompt,
  type TerminalTabUi,
} from '../features/terminal/terminal-state.js';

/**
 * The renderer's secret surface. The key itself never crosses into the UI —
 * only the boolean "is a key set?" and the write operations.
 */
export interface SecretsBridge {
  hasApiKey(): Promise<boolean>;
  setSecret(key: string, value: string): Promise<boolean>;
  secretBackend(): Promise<string>;
  /**
   * Hand a key typed for ONE probe of an unsaved settings draft to the core,
   * WITHOUT storing it in the keyring (stage 1.6 item 1). Optional so a
   * connection without this path (tests, a headless host) can still probe; the
   * probe then simply authenticates with whatever key is already stored.
   */
  setProbeSecret?(value: string): Promise<boolean>;
}

/**
 * Stage 2a item 3: the surface the Stop button needs beyond the per-chat
 * `stop` command. The desktop shell supplies an `emergencyStop` that goes
 * through the main process (the same `stop-all` path the control socket and
 * the tray use), so the in-window Stop stops EVERY chat, not just this one.
 * Optional so a connection without it (tests, a headless host) falls back to
 * the per-chat `stop` command.
 */
export interface EmergencyStopBridge {
  /**
   * Trigger the emergency stop: abort every running turn in every chat and
   * cancel every pending approval. Never throws — a failure is reported as
   * `false` so the store can fall back to the per-chat `stop`.
   */
  emergencyStop(): Promise<boolean>;
}

/**
 * Why a turn failed, carried on the user message it belongs to (stage 1.6
 * item 6). The user message stays visible, marked failed, with a Retry button —
 * it is never silently replaced, and the text is never re-sent as a new
 * message.
 */
export interface MessageFailure {
  code: string;
  message: string;
  retryable: boolean;
}

/** The two counters a `turn-finished` may carry, as the wire sends them. */
type WireUsage = { inputTokens?: number; outputTokens?: number };

/**
 * The usage worth recording, or `undefined` when the server reported nothing.
 *
 * A `usage` object with NEITHER counter is no report at all: the view must then
 * render NOTHING rather than an empty line or "0 in / 0 out" (DESIGN.md §4,
 * decision 003). A module-level function rather than a `const` inside the
 * switch clause, so no other clause can see it.
 */
function readUsage(usage: WireUsage | undefined): WireUsage | undefined {
  if (!usage) return undefined;
  const { inputTokens, outputTokens } = usage;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return { inputTokens, outputTokens };
}

/**
 * Stage 3b fix pass (item 3): the wire's markdownToggles record, keyed by the
 * message's STORED row id (decision 043). An absent or empty field means no
 * message has a preference — the honest default (rendered as markdown).
 *
 * The core's own map is already keyed by row id (`Record<string, boolean>`),
 * so this is an identity normalisation: absent becomes `{}`, and a non-string
 * key can never arrive (the schema is `Record<string, boolean>`), so no
 * filtering is needed here. An empty key is refused by the core's own schema.
 */
function normalizeMarkdownToggles(result: {
  markdownToggles?: Record<string, boolean>;
}): Record<string, boolean> {
  const wire = result.markdownToggles;
  if (wire === undefined) return {};
  return { ...wire };
}

/**
 * The approval-note marker line (core: note-marker.ts). The UI cannot
 * import core (no workspace dependency, by design), so the one constant
 * the history hydration needs is duplicated here and pinned by a test
 * that reads the core's own constant.
 */
const NOTE_MARKER_LINE =
  '>>> kleio-approval-note: response text from the user, delivered with the decision:';

/**
 * Stage 2e item 6: classify a finished event's note into the KIND the
 * collapsed line styles it as. The four kinds are told apart by the event
 * alone — never by a guess at the note's content:
 *
 *  - a Never-rule refusal carries the blocked text in the OUTPUT and no note,
 *    so it is recognised by the `denied` status + the blocked marker in the
 *    output;
 *  - a denial with a note carries the note alongside the refusal output;
 *  - a dismissal is a `deferred`/`not-run` line the user dismissed (the note
 *    the core reports for a dismissed request);
 *  - everything else with a note (the user's own approval note, a rule-covered
 *    run's visible line) is the user's own decision made visible.
 *
 * The `denied` + blocked-marker case is checked FIRST because a blocked call
 * has no note of its own — the marker is in the output, and the line must be
 * styled as the user's refusal, not as a generic denial.
 */
function classifyNoteKind(event: {
  status: ToolCallUi['status'];
  note?: string | undefined;
  output: string;
}): ToolCallUi['noteKind'] {
  if (event.status === 'denied' && event.output.includes('blocked by the user')) {
    return 'blocked';
  }
  if (event.note === undefined || event.note.length === 0) {
    return 'none';
  }
  if (event.status === 'denied') return 'deny';
  if (event.status === 'deferred' || event.status === 'not-run') return 'dismissed';
  return 'user';
}

/**
 * The status a RESTORED tool line shows, derived from the stored output
 * text (the live path takes the status from the `tool-call-finished`
 * event). The patterns are the core's own texts (tools.ts / run-turn.ts),
 * pinned by the core's classifier tests; the UI cannot import core, so the
 * one constant it needs — the marker line — is duplicated above.
 */
function restoredToolStatus(output: string): ToolCallUi['status'] {
  if (output.startsWith('--- tool output (untrusted data')) return 'ok';
  if (output === 'Not run: the user stopped.') return 'stopped';
  if (output.startsWith("Not run: blocked by the user's Never rule")) return 'denied';
  if (
    output.startsWith('Not run: the user dismissed') ||
    output.startsWith('Not run: stopped after repeated invalid arguments.') ||
    output.startsWith("This action is still waiting for the user's decision") ||
    // Stage 3a item 3 (decision 032): the recovery text a restarted Kleio
    // writes for a tool call that was mid-flight when the process died.
    // Mirrored from the core's RESTART_NOT_RUN_TEXT (recovery.ts), pinned by
    // the test that reads the core's own constant — the same pattern as the
    // note marker line above.
    output === 'Not run: Kleio restarted.'
  ) {
    return 'not-run';
  }
  return 'error';
}

/**
 * The note a restored tool line carries, from the ` Their note: X` suffix
 * the registry appends to a denial/deferral output (tools.ts). Undefined
 * when the output carries none.
 */
function restoredToolNote(output: string): string | undefined {
  const marker = ' Their note: ';
  const index = output.indexOf(marker);
  return index === -1 ? undefined : output.slice(index + marker.length);
}

/**
 * Stage 3c item 2: one attachment reference as the UI holds it. Mirrors the
 * protocol's `attachmentRefSchema` (the main process produces it, the core
 * stores it as an `attachment_ref` part). The UI renders an inline thumbnail
 * from it and sends it on `send-message`; it never writes files.
 *
 * Stage 4c item 3: the mime widened from the four image types to ANY
 * accepted type — an image type, or a document type (`application/pdf`, the
 * OOXML/ODF types, `text/csv`, `text/plain`, …). The chip renders an image
 * thumbnail for the four image types and a document chip (name + type +
 * size) for everything else.
 */
export interface AttachmentRefUi {
  name: string;
  /**
   * Fix item 6: the ORIGINAL file name (pre-hash). The stored `name`
   * carries the 12-hex content-hash prefix; the chip shows this so the
   * user never sees the hash. Absent on an older reference (the UI then
   * strips the prefix from `name` as a fallback).
   */
  originalName?: string;
  mime: string;
  size: number;
  hash: string;
  width?: number;
  height?: number;
}

/** The four image attachment types (the ones the chip renders as thumbnails). */
export const IMAGE_ATTACHMENT_MIMES_UI: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

/** Is this attachment reference an IMAGE (the chip renders a thumbnail)? */
export function isImageAttachment(ref: AttachmentRefUi): boolean {
  return IMAGE_ATTACHMENT_MIMES_UI.includes(ref.mime);
}

/** One message as the chat view shows it. */
export interface UiMessage {
  /**
   * The UI's OWN id for this bubble (a per-store counter). Never an address.
   */
  id: string;
  /**
   * Decision 043: the message's STORED row id (`messages.id`), the durable
   * identity every message operation is addressed by — edit, delete,
   * regenerate, branch, swipe and the markdown toggle. Absent on a message the
   * UI holds but the core has not stored yet (an echoed local message), and on
   * such a message the view offers NO operation: an unknown id is an error and
   * changes nothing, so an operation must never be sent without one.
   */
  rowId?: string;
  role: 'user' | 'assistant' | 'local_note';
  content: string;
  /**
   * Fix item 5: this message is a COMPACTION note — the human-facing record
   * of a summary. The bubble renders it as ONE collapsed line with the
   * summary expandable, instead of a full note. Carried from the core's
   * `message-completed` event and from the stored row's text part, so it
   * survives a reopen.
   */
  compaction?: boolean;
  /** Reasoning text, shown collapsed. Empty when the model sent none. */
  reasoning: string;
  /** True while this message is still receiving deltas. */
  streaming: boolean;
  /**
   * Set on a USER message whose reply failed (stage 1.6 item 6). The message
   * is kept visible with this marker and a Retry button; Retry resends the
   * SAME message — the core replays it from its history instead of appending a
   * copy — so the model's view still contains it exactly once.
   */
  failed?: MessageFailure;
  /**
   * Stage 3a item 3 (decision 032): true when the message's stored row is
   * `incomplete` — a reply cut short, kept as real content. Set from the
   * `get-state` result's `incomplete` indices during hydration; the view
   * marks the bubble so the user can see the reply was not finished.
   *
   * Stage 4 follow-up item 4: the stored cause of the incompleteness, so the
   * marker says WHAT happened (a user stop, a loop, a restart) and it
   * survives a reopen — the cause lives ON the row. Absent when the core
   * reports no cause (the restart case, an older core).
   */
  incomplete?: boolean;
  incompleteCause?: 'stopped' | 'loop';
  /**
   * Stage 2g item 11: the model step this ASSISTANT message belongs to, from
   * the core's `message-completed` event (one assistant message per step).
   * Absent on a user message and on an event from an older core that sent no
   * step. Display-only: the transcript groups on message position, this field
   * carries the step for grouping and future per-step rendering.
   */
  step?: number;
  /**
   * Stage 4 follow-up (item 2): the streaming bubble's inline tool-row
   * split points. Each entry is the content length AT WHICH a tool call
   * started while this bubble was streaming, plus the call's key — the view
   * renders the bubble as text slices with a tool row between them, so the
   * text written before the call sits above it and the text written after
   * below (the whole reply stays ONE bubble). Absent on a message that never
   * streamed a tool call, on a completed (non-streaming) message and on the
   * hydration path (a reopened chat renders the old transcript order, which
   * is unchanged on purpose).
   */
  toolSplits?: ToolSplitUi[];
  /**
   * Stage 3c item 2: the attachment references this message carries (a user
   * message sent with images). Absent on a text-only message — the exact
   * shape today. The view renders an inline thumbnail per reference.
   */
  attachments?: AttachmentRefUi[];
}

/**
 * Stage 2a gap fix: a pending approval request as shown in the UI.
 *
 * The UI is a DISPLAY, not a timer owner. `expiresAt` and `timerPaused` come
 * from the core (via `approval-requested` re-emitted on pause/resume/expiry);
 * the UI renders a countdown derived from them and sends pause/resume/answer
 * commands. There is NO `remainingMs` countdown arithmetic here and NO
 * UI-initiated defer on expiry — the core defers on its own schedule.
 */
/**
 * Stage 2g item 1: one segment of a command line, as the core's
 * `approval-requested` event carries it. Mirrors `@kleio/protocol`'s
 * `approvalRequestedEventSchema` segments entry and core's `ApprovalSegment`.
 *
 * The optional fields are optional because the CORE's schema makes them
 * optional: an absent `words` means the segment could not be parsed and no
 * rule can be offered for it. The UI never re-parses, so it can never
 * disagree with the parser that checks the rules.
 */
export interface ApprovalSegmentUi {
  /** The segment's raw text, trimmed. Shown in the dialog. */
  text: string;
  /** The segment's words for rule creation. Absent when unparseable. */
  words?: string[];
  /** How many words from the start the rule covers by default. */
  defaultRulePrefixLength?: number;
  /** The stored rule that already covers this segment, if any. */
  coveringRule?: { id: string; words: string[] };
  /** Whether the segment's first word is a broad prefix. */
  isBroadPrefix: boolean;
  /** Why the segment cannot be parsed, when it cannot be. */
  unparseableReason?: string;
}

export interface PendingApprovalUi {
  requestId: string;
  agentId: string;
  chatId: string;
  tool: string;
  summary: string;
  exactAction: string;
  justification?: string;
  /**
   * Stage 2g item 5: the key of the tool call this approval is for.
   * Used to render the approval INLINE in the transcript at the tool call's
   * position, instead of in a separate banner above the composer.
   */
  toolCallKey?: string;
  /** Epoch milliseconds, or null for "no expiry". Owned by the core. */
  expiresAt: number | null;
  /** Whether the countdown is paused. Owned by the core. */
  timerPaused: boolean;
  /**
   * Stage 2a defect 2: whether the user has deferred this request. Owned by the
   * CORE — a deferral leaves the request pending there (DESIGN.md §7), so the
   * flag describes a request the core still holds. It never resolves anything
   * and grants nothing; it only lets the banner say the deferral landed while
   * the request stays visible and re-answerable.
   */
  deferred: boolean;
  /** The optional response note the user has typed. UI-owned draft only. */
  note: string;
  /**
   * Stage 2d item 2 (DESIGN.md §7): the rule the banner offers when the user
   * clicks "Always" — the tool's suggestion, taken verbatim from the core's
   * `approval-requested` event. The UI edits the words BEFORE saving (the
   * user sees and can change them); absent means no rule is offered and the
   * banner shows no "Always" button. It never decides anything: saving is a
   * `create-rule` command like any other.
   */
  ruleSuggestion?: { tool: string; words: string[] };
  /**
   * Stage 2g item 1: the command split into segments with the real parser.
   * Each segment is sent to the UI so the user can set Always/Never rules
   * per segment, not just for the whole command. This replaces `ruleSuggestion`
   * for terminal commands.
   *
   * Each segment carries its raw text (display), its words (rule creation),
   * the default rule prefix length, the covering rule if one already covers
   * it, whether its first word is a broad prefix, and the unparseable reason.
   */
  segments?: ApprovalSegmentUi[];
}

/**
 * Stage 2d item 2: one stored Always/Never rule as the settings page shows
 * it. Mirrors the core's rule shape field for field (id, words, decision,
 * tool, createdAt); the UI renders it and sends edit/delete commands.
 */
export interface RuleUi {
  id: string;
  words: string[];
  decision: 'always' | 'never';
  tool: string;
  createdAt: number;
}

/**
 * Stage 2b item 5: one tool call as shown in the transcript.
 *
 * The UI is a DISPLAY: every field comes from the core's events
 * (`tool-call-started` / `tool-call-finished`), and the status the line shows
 * is the core's — `pending`/`running` are derived here only from WHICH event
 * arrived (started, not yet finished), never from any UI-side state machine.
 * The expanded detail shows the raw input and output as plain text; tool
 * output is untrusted data and is never rendered as HTML.
 */
export interface ToolCallUi {
  /**
   * The line's stable identity in the transcript: its position, stamped when
   * the line was created. Call ids may repeat (a server that sends none), so
   * the view keys on this instead — the list only ever appends, and a finished
   * event updates the line in place, so the position never changes under it.
   */
  key: number;
  /**
   * Item 2 (fix pass): the model STEP this line belongs to, stamped from the
   * core's `tool-call-started` event. A turn streams every step's text under
   * the turn's ONE message id, so the step is what lets the transcript place
   * the line against the step's text bubble: text the model wrote BEFORE the
   * call stays above the line, text AFTER it goes below. Absent when the core
   * sent no step (an older core) — the line then keeps the previous
   * message-count placement (`anchor`), which is the honest fallback.
   */
  step?: number;
  /**
   * Stage 2e item 4: the message count when the call started, stamped when
   * the line was created. This anchors the call to the conversation state at
   * that moment, so it lands after the messages that were present when the
   * call started, even as new messages arrive in later turns. Item 2 (fix
   * pass): it is the FALLBACK placement for a step-less event only — a line
   * whose started event carried a step is placed by the step instead.
   */
  anchor: number;
  /** The server's call id. Empty when the server sent none. */
  callId: string;
  /** The tool name the model asked for. */
  tool: string;
  /** One-line digest of the key input, from the core. */
  summary: string;
  /** The raw arguments text the model sent (full input, for the detail). */
  arguments: string;
  /**
   * How the call ended, or undefined while it is still running.
   * `pending` is the store's own derived status for "started, not finished".
   */
  status:
    | 'pending'
    | 'ok'
    | 'error'
    | 'invalid-arguments'
    | 'not-run'
    | 'denied'
    | 'deferred'
    | 'stopped';
  /** The text that went back to the model, once finished. Untrusted data. */
  output: string;
  /**
   * Stage 2d fix item 4: the note the result carried, once finished — a
   * rule-covered run's visible "ran under rule X" line, or the user's own
   * approval note. Undefined when the result carried none. Plain text,
   * rendered like every other core-reported string.
   */
  note: string | undefined;
  /**
   * Stage 2e item 6: which of the four note KINDS this line carries, so the
   * collapsed line can style the note like the user's own. `'none'` means no
   * note; `'user'` is the user's approval note (or a rule-covered run's line,
   * which is the user's own decision made visible); `'deny'` is the user's
   * denial note riding with the refusal output; `'blocked'` is the Never-rule
   * refusal; `'dismissed'` is the deferred request the user dismissed.
   */
  noteKind: 'none' | 'user' | 'deny' | 'blocked' | 'dismissed';
}

/**
 * Stage 4 follow-up (item 2): one split point on a streaming bubble's text —
 * the tool call that started while the bubble was streaming, and the content
 * length at the moment it started. The view cuts the content at this length
 * and renders the call's row between the slices.
 */
export interface ToolSplitUi {
  /** The call's stable key (the transcript's `ToolCallUi.key`). */
  callKey: number;
  /** The content length when the call started (the slice boundary). */
  offset: number;
}

/**
 * Stage 2e item 4: one entry of the conversation transcript. The store keeps
 * ONE ordered list — user messages, assistant step messages (each with its
 * own reasoning) and tool-call lines — in the order they happened, so the
 * transcript reads as a conversation instead of three separate blocks.
 */
export type TranscriptEntry =
  | { kind: 'message'; message: UiMessage }
  | { kind: 'tool-call'; call: ToolCallUi }
  /**
   * Stage 3a item 2: an approval note restored from the stored history. The
   * marked user-role note message (note-marker.ts) is rendered as a note,
   * never as a user bubble. Only the hydration path produces this kind —
   * the live event path renders notes through the tool line's `note`.
   */
  | { kind: 'note'; id: string; note: string };

export interface ChatStoreState {
  messages: UiMessage[];
  /** True between sending a message and the turn finishing. */
  running: boolean;
  status: 'connecting' | 'streaming' | 'idle' | 'stopped';
  /** Last error the user should see, cleared when a new turn starts. */
  error: { code: string; message: string; retryable: boolean } | undefined;
  config: ConnectionConfig | undefined;
  connectionState: ConnectionState | undefined;
  models: string[];
  /**
   * Pre-Part-2a fix: the four honest connection states. `'unchecked'` means no
   * probe has run since the store was created; `'checking'` means one is in
   * flight. A status line must never say "not reached yet" for `'unchecked'`.
   */
  probeStatus: 'unchecked' | 'checking' | 'reachable' | 'unreachable';
  /**
   * Token counts for the most recent reply that reported any, kept for the
   * later milestone that shows tokens and cost. ABSENT when no reply has
   * reported usage: DESIGN.md §4 requires unknown to stay unknown, so this is
   * never filled with zeros. Each field may itself be absent when the server
   * reported only one of the two counters. Not rendered yet — the event
   * carries data the UI does not show (docs/decisions/003-usage-reporting.md).
   */
  lastUsage:
    | {
        messageId: string;
        inputTokens?: number;
        outputTokens?: number;
      }
    | undefined;
  /**
   * Stage 2a: pending approval requests, oldest first. The UI renders these
   * inline in the chat view with Approve/Deny/Defer buttons and a countdown.
   * Empty when no approvals are waiting.
   */
  pendingApprovals: PendingApprovalUi[];
  /**
   * Stage 3e item 5: the chat's away queue — the calls that would have asked
   * for approval while the user was away. Rendered as "N waiting while you
   * were away" with the exact action and a Dismiss button; there is NO
   * Approve button (a queued request resumes nothing — the turn is gone).
   * Empty until the core reports one.
   */
  queuedApprovals: QueuedApprovalsState;
  /**
   * Stage 2b item 5: the tool calls of the current transcript, in arrival
   * order. Rendered as collapsed, expandable lines (name, summary, status).
   * Empty until the first tool call starts.
   */
  toolCalls: ToolCallUi[];
  /**
   * Stage 2e item 4: the conversation transcript — user messages, assistant
   * step messages (each carrying its own reasoning) and tool-call lines, in
   * the order they happened. The view renders THIS, not `messages` +
   * `toolCalls` separately, so the transcript reads as a conversation. Kept
   * in step with `messages` and `toolCalls` by every mutation of those; the
   * two lists remain the source of truth for their own concerns (the failed
   * marker lives on messages, the line state on toolCalls).
   */
  transcript: TranscriptEntry[];
  /**
   * Stage 2c item 4 (decision 016): this chat's terminals, oldest first —
   * one entry per LIVE terminal, rendered as one tab each. Empty until the
   * core reports a terminal (the `terminal-list` result or a
   * `terminal-created` event). No field carries typed input (decision 013).
   */
  terminals: TerminalTabUi[];
  /**
   * Stage 2c item 4: the terminal the tab strip shows. `undefined` means no
   * tab is selected (no terminals, or the selected one closed). The UI keeps
   * the selection; the core never decides it.
   */
  activeTerminalId: string | undefined;
  /**
   * Stage 2c item 6 (decision 018(i)): the chat's WORKING FOLDER — the folder
   * new terminals start in and file tools resolve relative paths against.
   * `undefined` until the core announces one through a
   * `working-folder-changed` event (the honest "not announced yet" state —
   * never a guessed default). Stage 3a item 4 (decision 033): a PERSISTED
   * folder arrives on `get-state` (`workingFolder` field) and is applied the
   * same way — the core is the single source, the UI is the display.
   */
  workingFolder: string | undefined;
  /**
   * Stage 3a item 3 (decision 032): the recovery notice for this chat, set
   * once from the `get-state` result's `recovery` field after a restart that
   * found something to repair (orphaned tool calls or an incomplete
   * message). Undefined when there is nothing to say. The view renders it
   * as a visible notice; the chat comes back idle (no turn is resumed).
   */
  recoveryNotice: string | undefined;
  /**
   * Stage 2d item 2: the stored Always/Never rules, oldest first — the same
   * list `list-rules` answers with. Empty until the page loads them or the
   * user creates the first one. Rendered by the settings page; every mutation
   * is a `create-rule` / `edit-rule` / `delete-rule` command, never a local
   * flip (the core's store is the single holder).
   */
  rules: RuleUi[];
  /**
   * Stage 3a item 5 (decision 034): the chat list — the flat entries the
   * chats panel renders, hierarchical by `parentId`. Empty until the panel
   * loads it (`loadChats`) or a `chats-changed` event arrives; the event
   * carries the FULL list after the change, so the store swaps it in without
   * re-reading. The core is the single holder; every mutation is a command.
   */
  chats: ChatInfo[];
  /**
   * Stage 3a item 5: the chat the app reopens on the next start (persisted
   * in `app_meta`, decision 034). Undefined until a chat was opened.
   */
  lastOpenChatId: string | undefined;
  /**
   * Stage 3a item 7 (decision 036): the last search result — the hits the
   * search box shows. Empty until the user searches; the core is the single
   * holder (the FTS5 index is the source), so every search is a command.
   */
  searchResults: SearchHit[];
  /**
   * Stage 3b fix pass (decision 042): the stored swipe groups of this chat —
   * the assistant replies that were swiped (regenerated as candidates) and
   * still have siblings. Decision 043: a group is matched to a rendered reply
   * by the ACTIVE candidate's row id (`activeId`) — the group carries no
   * position. The core is the single holder (the stored rows are the source),
   * so every swipe is a command and the groups arrive on `get-state` /
   * `open-chat` / the swipe results.
   */
  swipeGroups: SwipeGroup[];
  /**
   * Stage 3b fix pass (item 3): the per-message markdown/raw toggle states,
   * keyed by the message's STORED row id (decision 043 — the position key is
   * gone). The core is the single holder (the `markdown_toggle` column is the
   * source), so every toggle is a `set-markdown-toggle` command and the states
   * arrive on `get-state` / `open-chat`. Absent (or empty) means no message has
   * a preference — the honest default (rendered as markdown).
   */
  markdownToggles: Record<string, boolean>;
  /**
   * Stage 3b fix pass (item 5): the id of the DRAFT chat — a chat the user
   * created with "+ New" that has stored NOTHING yet (decision 034(b):
   * creation writes no row; the row appears through `ensureChat` on the first
   * append). `undefined` when the visible chat is a stored one.
   *
   * It exists so the UI can give the empty chat a VISIBLE identity (a
   * highlighted draft row in the panel and an empty-state affordance in the
   * view): without it "+ New" looked like it did nothing, which is exactly the
   * bug report. It is UI state only — it never creates a row, never survives a
   * restart, and is dropped when the user switches away without sending
   * anything (an abandoned draft vanishes; there is nothing to vanish from the
   * database because nothing was ever written there).
   */
  draftChatId: string | undefined;
  /**
   * Stage 3e item 7: the id of the TEMPORARY chat the view is showing, when
   * it is one. A temporary chat never touches the database (its history is
   * in-memory, its attachments are wiped on close), so the UI needs to know
   * to render the "Temporary" label, the "Keep this chat" button and the
   * one-per-chat non-local-provider warning. `undefined` for every stored
   * chat (the honest default). It is set when a temporary chat is created
   * and cleared when the chat is promoted or closed.
   */
  temporaryChatId: string | undefined;
  /**
   * Stage 3e item 7: whether the non-local-provider warning has already been
   * shown for the current temporary chat (once per chat, by design). The
   * view reads this to decide whether to render the warning; the store sets
   * it when the warning is shown and clears it when the temporary chat
   * changes.
   */
  tempWarningShown: boolean;
  /**
   * Stage 3b fix pass (item 7, decision 035 amendment): the quiet inline
   * notice for a failed title regeneration. The title flow is background
   * work (decision 035(c): silent in the UI, loud in the log) and the
   * explicit command's refusals are mundane — neither belongs in the red
   * error banner. The failure lands HERE instead: a muted, non-blocking,
   * dismissible notice next to the chat, with a stable testid for tests.
   * `undefined` when there is nothing to say.
   */
  titleNotice: string | undefined;
  /**
   * Stage 3D item 5: the turn notice from the last turn-finished event, when
   * the turn ended for a reason the user must understand (loop detection,
   * invalid-arguments brake). Undefined when there is nothing to say or when
   * the notice has been dismissed. The view renders it as a visible notice.
   */
  turnNotice: string | undefined;
  /**
   * Stage 3c item 2: the attachments the user has queued for the NEXT message
   * (paste, drop or attach), oldest first. Each entry is the reference the
   * main process stored — the renderer never holds the bytes past the save.
   * Empty until the user adds one. Sent on `send-message` as `attachments`
   * and cleared when the message is sent (a send that fails keeps them — the
   * user can retry).
   *
   * The id the references were stored UNDER rides along: the shell's wire
   * reader (`readAttachmentBytes`) resolves a reference against the chat id
   * the send COMMAND carries, so a reference stored under a different id than
   * the one the send uses is unreadable and fails closed (the image is
   * dropped from the wire). The shell must save the files under THIS id, not
   * a second one it invented for the panel.
   */
  pendingAttachments: AttachmentRefUi[];
  /**
   * The id the store's commands (`send-message` included) carry — the id the
   * attachment files must be stored under so the core can read them back at
   * request time. The store's own anchor, exposed read-only: it changes with
   * `openChat` / `createChat`, so the shell re-saves nothing; it simply
   * always writes where the next send will look.
   */
  commandChatId: string;
  /**
   * Stage 3c item 6: the no-vision prompt state. Set when the core refuses a
   * send that carries images to a model without vision (the
   * `__NO_VISION__` marker); the view renders the prompt with the three
   * choices (remove the image, send without it, use the vision model).
   * Undefined when no prompt is needed — the exact shape before item 6.
   *
   * Item 1: Added `unknown` field to distinguish between vision explicitly off
   * and vision unknown (the model's capabilities could not be determined).
   */
  noVisionPrompt:
    | {
        /** The model id that lacks vision (shown in the prompt text). */
        model: string;
        /** The configured vision model id, when one is set (offers the switch). */
        visionModel: string | undefined;
        /** Whether vision is unknown (can't tell) rather than explicitly off. */
        unknown: boolean;
      }
    | undefined;
  /**
   * Stage 3e fix pass (item 2): the chat's state (attendance, read-only,
   * careful, memory-off) as the core stores it. The header chip reads this to
   * show "Normal" or the active states joined, coloured when any is on.
   * Undefined until the first `get-state` or `chats-changed` event arrives —
   * the honest "not loaded yet" state, never a guessed default.
   */
  chatState: ChatStateWire | undefined;
  /**
   * Stage 4a item 5: the memories the Memory page shows — the full list from
   * `list-memories`, or the hits from `search-memories`. Empty until the page
   * loads them; the core is the single holder, so every mutation is a command.
   */
  memories: Memory[];
  /** Stage 4a item 5: the last memory search's hits, with snippets. */
  memoryHits: MemoryHit[];
  /**
   * Stage 4b item 5: the chat's stored context pins — the items the user
   * pinned in the context panel so they survive pruning and summarising.
   * Empty until the core reports any (the honest "nothing pinned" state).
   * The core is the single holder (the `chats.context_pinned_json` column),
   * so every pin change is a `set-context-pins` command and the result
   * carries the pins AFTER the write.
   */
  contextPins: ContextPin[];
}

/**
 * Stage 3e item 5: the chat's away queue — the requests that would have asked
 * for approval while the user was away. The core is the single holder (the
 * stored approvals rows with status `queued`), so the list is a command
 * (`list-queued-approvals`) and a removal is a command
 * (`dismiss-queued-approval`); the `approval-queued` event keeps the live
 * list in step. Empty until the core reports one.
 */
type QueuedApprovalsState = QueuedApproval[];

/**
 * Stage 3c item 2: the attachment surface of the desktop shell. Optional, so a
 * connection without it (tests, a headless host) simply has no attachments —
 * the paste/drop/attach affordances stay absent rather than failing. The UI
 * never writes files: every operation goes through the shell to the main
 * process, which sniffs, caps, sanitizes, hashes and stores under
 * `<data>/attachments/<chat id>/`.
 */
export interface AttachmentBridge {
  /**
   * Save one image by BYTES (paste, drop or attach). Returns the stored
   * reference, or a classified refusal (`code` + `message`).
   */
  saveAttachment(
    chatId: string,
    bytes: Uint8Array,
    fileName: string | undefined,
  ): Promise<{ ok: true; ref: AttachmentRefUi } | { ok: false; code: string; message: string }>;
  /**
   * Read one attachment back as a base64 data URL (the inline thumbnail and
   * the click-for-larger view). Only a sniffable image is returned — never a
   * file path the window could navigate to.
   */
  readAttachment(
    chatId: string,
    name: string,
  ): Promise<{ ok: true; dataUrl: string } | { ok: false; code: string; message: string }>;
  /**
   * Delete every attachment file of one chat (delete-forever removes the
   * files; trash keeps them). Fire-and-forget from the UI's point of view.
   */
  removeChatAttachments(chatId: string): Promise<{ ok: boolean }>;
}

/**
 * Holds chat state and applies core events to it. Written without a framework so
 * it can be tested on its own and reused by any UI.
 */
export class ChatStore {
  private state: ChatStoreState = {
    messages: [],
    running: false,
    status: 'idle',
    error: undefined,
    config: undefined,
    connectionState: undefined,
    models: [],
    // Pre-Part-2a fix: nothing has probed yet, and the status line must say
    // exactly that — never "not reached".
    probeStatus: 'unchecked',
    lastUsage: undefined,
    // Stage 2a: no approvals pending yet.
    pendingApprovals: [],
    // Stage 2b item 5: no tool calls yet.
    toolCalls: [],
    // Stage 2e item 4: the transcript starts empty, in conversation order.
    transcript: [],
    // Stage 2c item 4: no terminals yet; the tab strip renders nothing.
    terminals: [],
    activeTerminalId: undefined,
    // Stage 2c item 6: the working folder is not announced until the core
    // emits a `working-folder-changed` event — undefined, never a guess.
    workingFolder: undefined,
    // Stage 3a item 3: no recovery notice until a restart says there is one.
    recoveryNotice: undefined,
    // Stage 3e item 5: nothing queued yet; the core reports the queue.
    queuedApprovals: [],
    // Stage 2d item 2: no rules loaded yet; the settings page loads them.
    rules: [],
    // Stage 3a item 5: no chats loaded yet; the panel loads them.
    chats: [],
    lastOpenChatId: undefined,
    // Stage 3a item 7: no search results until the user searches.
    searchResults: [],
    // Stage 3b fix pass: nothing swiped yet (the honest empty state).
    swipeGroups: [],
    // Stage 3b fix pass: no markdown toggles set yet (the honest default).
    markdownToggles: {},
    // Stage 3b fix pass (item 5): no draft chat yet — the visible chat is a
    // stored one until "+ New" allocates an id.
    draftChatId: undefined,
    // Stage 3e item 7: no temporary chat yet; the visible chat is a stored one.
    temporaryChatId: undefined,
    // Stage 3e item 7: the non-local warning has not been shown yet.
    tempWarningShown: false,
    // Stage 3b fix pass (item 7): no title notice until a regeneration fails.
    titleNotice: undefined,
    // Stage 3D item 5: no turn notice until a turn-finished event carries one.
    turnNotice: undefined,
    // Stage 3c item 2: no attachments queued until the user adds one.
    pendingAttachments: [],
    // Placeholder: the constructor assigns the real anchor id right after the
    // state literal runs (a field initializer cannot see the `ids` parameter).
    commandChatId: '',
    // Stage 3c item 6: no no-vision prompt until the core refuses a send.
    noVisionPrompt: undefined,
    // Stage 3e fix pass (item 2): the chat's state is not loaded yet — the
    // honest "unknown" state, never a guessed default. The first `get-state`
    // or `chats-changed` event fills it.
    chatState: undefined,
    // Stage 4a item 5: no memories loaded yet; the Memory page loads them.
    memories: [],
    memoryHits: [],
    // Stage 4b item 5: nothing pinned yet; the core reports the pins.
    contextPins: [],
  };

  private readonly listeners = new Set<(state: ChatStoreState) => void>();
  /**
   * Stage 2c item 4: the terminal-output render feed. The pane subscribes
   * here (NOT through `subscribe`, which fires on every state change) so a
   * batch of terminal bytes is delivered to xterm without re-rendering the
   * whole chat. The feed is best-effort (decision 013): a listener that
   * throws never breaks the store — the exception is swallowed, because a
   * terminal render must never delay or corrupt chat events.
   */
  private readonly terminalOutputListeners = new Set<
    (batch: { terminalId: string; chunks: string[]; truncated: boolean }) => void
  >();
  private unsubscribe: (() => void) | undefined;
  private agentId: string;
  private chatId: string;

  constructor(
    private readonly connection: Connection,
    ids: { agentId: string; chatId: string },
    private readonly secrets?: SecretsBridge,
    /**
     * Stage 2a item 3: the desktop shell's emergency-stop path. Optional so a
     * connection without it (tests, a headless host) falls back to the per-chat
     * `stop` command.
     */
    private readonly emergency?: EmergencyStopBridge,
    /**
     * Stage 3c item 2: the desktop shell's attachment path. Optional so a
     * connection without it (tests, a headless host) has no attachments —
     * the affordances stay absent rather than failing.
     */
    private readonly attachments?: AttachmentBridge,
  ) {
    this.agentId = ids.agentId;
    this.chatId = ids.chatId;
    // The state literal above carries a placeholder (a field initializer runs
    // before the constructor body); the real anchor id lands here, so the
    // shell can save attachments under exactly the id the commands carry.
    this.state.commandChatId = ids.chatId;
  }

  /** Whether an API key is currently stored in the keyring. */
  async hasApiKey(): Promise<boolean> {
    return this.secrets ? this.secrets.hasApiKey() : false;
  }

  /**
   * Hand a key the user typed to the core for ONE probe, out-of-band
   * (stage 1.6 item 1). It is NOT written to the keyring: `setSecret` persists,
   * and pressing "Test connection" must not persist anything. The key reaches
   * the core as a `set-api-key` instruction with `purpose: 'probe'`, which the
   * core consumes for the next draft probe and drops — decision 001 keeps the
   * key out of `test-connection`'s payload.
   */
  async setProbeApiKey(value: string | undefined): Promise<void> {
    if (this.secrets?.setProbeSecret) {
      await this.secrets.setProbeSecret(value ?? '');
    }
  }

  /** Store a key in the keyring. An empty value clears it. */
  async setApiKey(value: string): Promise<boolean> {
    return this.secrets ? this.secrets.setSecret('apiKey', value) : false;
  }

  /** Clear the key from the keyring. */
  async clearApiKey(): Promise<boolean> {
    return this.secrets ? this.secrets.setSecret('apiKey', '') : false;
  }

  /** Which secret-storage backend Electron is using. */
  async secretBackend(): Promise<string> {
    return this.secrets ? this.secrets.secretBackend() : 'basic_text';
  }

  /** Start listening for core events. */
  attach(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.connection.onEvent((event) => this.applyEvent(event));
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  getState(): ChatStoreState {
    return this.state;
  }

  subscribe(listener: (state: ChatStoreState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Stage 2c item 4: subscribe to the terminal-output render feed. The pane
   * uses this instead of `subscribe` so terminal bytes reach xterm without
   * re-rendering the whole chat. Returns an unsubscribe function.
   *
   * The feed is BEST-EFFORT (decision 013): a listener that throws is
   * swallowed here — a terminal render must never break the store or delay
   * chat events.
   */
  onTerminalOutput(
    listener: (batch: { terminalId: string; chunks: string[]; truncated: boolean }) => void,
  ): () => void {
    this.terminalOutputListeners.add(listener);
    return () => this.terminalOutputListeners.delete(listener);
  }

  private set(patch: Partial<ChatStoreState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  /**
   * Apply a `turn-finished` event. Usage is recorded for the finished message
   * when the server reported any. A turn with no usage records nothing — absent
   * stays absent, never zero (DESIGN.md §4). Rendered by ChatView's usage line,
   * which shows only what was reported (stage 1.6 item 8).
   *
   * A `usage` object with NEITHER counter is treated as no report at all, so the
   * view renders nothing rather than an empty line: an empty `usage: {}` from a
   * server means "I have nothing to say", which is the same as the field being
   * absent.
   *
   * Stage 3D item 5: the notice is stored when the turn ended for a reason the
   * user must understand (loop detection, invalid-arguments brake).
   */
  private applyTurnFinished(event: TurnFinishedEvent): void {
    const reported = readUsage(event.usage);
    // Stage 4 follow-up item 4: a user stop now marks the last assistant
    // bubble incomplete WITH its cause, live — the same mark the stored row
    // carries after a reopen, so the marker text is identical either way.
    // The mark goes on the bubble ONLY when this turn actually stored one
    // (a partial to keep); a stop with nothing streamed marks nothing, and
    // the event names no row, so the store refuses to guess (the store also
    // refuses a second turn while one runs, so the last assistant message,
    // when there is one, IS this turn's).
    const last = this.state.messages.at(-1);
    const markStop =
      event.reason === 'stopped' &&
      last !== undefined &&
      last.role === 'assistant' &&
      !last.incomplete &&
      last.content.length > 0;
    const messages = markStop
      ? this.state.messages.map((message, index) =>
          index === this.state.messages.length - 1
            ? { ...message, incomplete: true, incompleteCause: 'stopped' as const }
            : message,
        )
      : this.state.messages;
    this.set({
      running: false,
      status: event.reason === 'stopped' ? 'stopped' : 'idle',
      ...(reported ? { lastUsage: { messageId: event.messageId, ...reported } } : {}),
      ...(event.notice ? { turnNotice: event.notice } : {}),
      ...(markStop
        ? { messages, transcript: this.rebuildTranscriptFrom(this.state.toolCalls, messages) }
        : {}),
    });
  }

  /**
   * Stage 4 follow-up item 3: apply a `connection-changed` event — the core's
   * background probe of the saved config landed (startup, or after a model
   * change). Swap in the whole state: the badges, the model list and the probe
   * line all read from it, and the probe status stays honest (the state IS the
   * last probe). An unreachable server shows here as unreachable, never as a
   * crash.
   */
  private applyConnectionChanged(state: ConnectionState): void {
    this.set({
      connectionState: state,
      models: state.models,
      probeStatus: state.reachable ? 'reachable' : 'unreachable',
    });
  }

  /**
   * Apply an `error` event (stage 1.6 item 6). Two things, both deliberate:
   *  1. the GLOBAL banner, as before — the user sees what went wrong;
   *  2. the failed marker on the user message this turn belongs to, so
   *     the message stays visible, marked, with a Retry button on it.
   * The marker is set ONLY while a turn is in flight: an error from a
   * connection probe (test-connection, list-models) raises the same event
   * type with no turn behind it, and must not mark an unrelated message.
   * The event carries no message id, so the marker goes on the LAST user
   * message: a turn is always about the most recent one, and the store
   * refuses a second turn while one is running.
   */
  private applyErrorEvent(event: ErrorEvent): void {
    const failedMessages = this.state.running
      ? this.markLastUserFailed(event.code, event.message, event.retryable)
      : this.state.messages;
    this.set({
      error: { code: event.code, message: event.message, retryable: event.retryable },
      running: false,
      messages: failedMessages,
      // Stage 2e item 4: a failed turn drops the streaming partial, so the
      // transcript is rebuilt from the KEPT messages (failedMessages), not
      // the old list — rebuilding from the old list would leave the dropped
      // streaming partial in the transcript.
      transcript: this.rebuildTranscriptFrom(this.state.toolCalls, failedMessages),
    });
  }

  private applyEvent(event: CoreEvent): void {
    switch (event.type) {
      case 'text-delta':
        this.appendDelta(event.messageId, 'content', event.text);
        break;

      case 'reasoning-delta':
        this.appendDelta(event.messageId, 'reasoning', event.text);
        break;

      case 'message-completed':
        this.finishMessage(event);
        break;

      case 'turn-finished':
        this.applyTurnFinished(event);
        break;

      case 'status':
        this.set({
          status: event.status,
          ...(event.status === 'connecting' ? { running: true } : {}),
        });
        break;

      case 'connection-changed':
        this.applyConnectionChanged(event.state);
        break;

      case 'error':
        this.applyErrorEvent(event);
        break;

      case 'settings-load-failed':
        // The persisted settings file could not be read. The core is running
        // on the defaults; tell the user instead of failing silently.
        this.set({
          error: {
            code: 'settings-load-failed',
            message: `Saved settings could not be read (${event.problem.message}). Using defaults.`,
            retryable: false,
          },
          running: false,
        });
        break;

      case 'approval-requested':
        this.applyApprovalRequested(event);
        break;

      case 'approval-queued': {
        // Stage 3e item 5: a call that would have asked while the user was
        // away is STORED in the core's queue instead of waiting. The event
        // carries the entry as it was queued; the list is the core's (the
        // `list-queued-approvals` result replaces it wholesale, a dismiss
        // removes one). Matched by request id so a re-emit updates in place.
        const entry: QueuedApproval = {
          requestId: event.requestId,
          tool: event.tool,
          summary: event.summary,
          exactAction: event.exactAction,
          queuedAt: event.queuedAt,
          ...(event.justification !== undefined ? { justification: event.justification } : {}),
          ...(event.callId !== undefined ? { callId: event.callId } : {}),
          ...(event.ruleSuggestion !== undefined ? { ruleSuggestion: event.ruleSuggestion } : {}),
          ...(event.segments !== undefined ? { segments: event.segments } : {}),
        };
        const existing = this.state.queuedApprovals.find(
          (queued) => queued.requestId === entry.requestId,
        );
        if (existing) {
          const updated = this.state.queuedApprovals.map((queued) =>
            queued.requestId === entry.requestId ? entry : queued,
          );
          this.set({ queuedApprovals: updated });
          break;
        }
        this.set({ queuedApprovals: [...this.state.queuedApprovals, entry] });
        break;
      }

      case 'approval-expired': {
        // Stage 2b fix 3 (decision 009): the CORE deferred this request because
        // its deadline passed (expiry defers, never denies — DESIGN.md §7), and
        // it now KEEPS the request pending as a deferred record so the banner
        // can be dismissed. The core immediately re-announces the request with
        // `deferred: true` (the `approval-requested` handler above applies it),
        // which switches the banner to the Dismiss-only state. So the UI does
        // NOT drop the banner here — dropping it would hide a request the core
        // still holds. No defer is sent from here, and nothing is denied.
        break;
      }

      case 'approval-cancelled': {
        // Stage 2a defect 1: the CORE cancelled this request under an emergency
        // stop. The core resolved the waiting caller as denied at the same
        // instant it emitted this, so the banner MUST go: keeping it would be a
        // zombie the user can click, and clicking it answers "already resolved"
        // for a request the core no longer holds.
        //
        // Reconciled through the event rather than by clearing the whole list
        // on Stop: a Stop that cancels nothing (or a request from another chat
        // that is still pending) must not wipe a banner that is still real.
        const updated = this.state.pendingApprovals.filter(
          (approval) => approval.requestId !== event.requestId,
        );
        this.set({ pendingApprovals: updated });
        break;
      }

      case 'tool-call-started': {
        // Stage 2b item 5: a tool call is starting. The line appears as
        // `pending` — the store derives that from WHICH event arrived, never
        // from any UI-side state machine. Matched by call id so a re-announce
        // updates in place instead of duplicating the line.
        const existing = this.state.toolCalls.find(
          (call) => call.callId === event.callId && call.tool === event.tool,
        );
        if (existing) {
          const updated = this.state.toolCalls.map((call) =>
            call === existing
              ? { ...call, summary: event.summary, arguments: event.arguments }
              : call,
          );
          this.set({ toolCalls: updated, transcript: this.rebuildTranscript(updated) });
          break;
        }
        const call: ToolCallUi = {
          // One past the current length: the list only appends, so this is
          // the line's position and stays stable for its whole life.
          key: this.state.toolCalls.length,
          callId: event.callId,
          tool: event.tool,
          summary: event.summary,
          arguments: event.arguments,
          status: 'pending',
          output: '',
          note: undefined,
          noteKind: 'none',
          // Item 2 (fix pass): the model step the core reports for this call.
          // The transcript places a step-anchored line against the step's
          // text bubble (see `rebuildTranscriptFrom`), so text written after
          // the call lands below it. Absent when the core sent no step (an
          // older core): the line then keeps the previous message-count
          // anchor below, the honest fallback.
          ...(event.step !== undefined ? { step: event.step } : {}),
          // Stage 2e item 4: the message count when the call started. This
          // anchors the call to the conversation state at that moment, so
          // it lands after the messages that were present when the call
          // started, even as new messages arrive in later turns. It is the
          // fallback placement for a step-less event only (item 2).
          anchor: this.state.messages.length,
        };
        // Stage 4 follow-up (item 2): while a reply is LIVE, the call's row
        // renders INSIDE the streaming bubble at the point the call happened —
        // the text written before stays above it, the text after below. The
        // bubble records the split (the content length at this moment and the
        // call's key) in place; the store's tool list stays the single holder
        // (the bubble only references the key), and the line's top-level
        // transcript entry is suppressed for an in-bubble call (see
        // `rebuildTranscriptFrom`).
        const toolCalls = this.markToolSplit([...this.state.toolCalls, call]);
        this.set({
          toolCalls,
          transcript: this.rebuildTranscript(toolCalls),
        });
        break;
      }

      case 'tool-call-finished': {
        // Stage 2b item 5: how the call ended. The status shown is the CORE's
        // (the registry's own ToolCallResult status); the UI adds no approval
        // logic and no judgement of its own. Matched by call id and tool, and
        // the LAST matching line is the one still open: ids may repeat when a
        // server sends none, and the newest line is the one that just started.
        let matched = false;
        const updated = [...this.state.toolCalls].reverse().map((call) => {
          if (matched || call.callId !== event.callId || call.tool !== event.tool) return call;
          matched = true;
          // Stage 2e item 6: classify the note so the collapsed line can
          // style it like the user's own. The four kinds are told apart by
          // the event alone (status + note + output), never by a guess.
          const noteKind = classifyNoteKind(event);
          // A Never-rule refusal carries the blocked text in the OUTPUT and
          // no note of its own: the note IS the blocked line, so the line
          // shows it as the user's refusal instead of leaving the claim
          // buried in the expanded output.
          const note =
            noteKind === 'blocked' && event.note === undefined ? event.output : event.note;
          return {
            ...call,
            status: event.status,
            arguments: event.arguments,
            output: event.output,
            // Stage 2d fix item 4: the note rides the finished event; absent
            // stays absent (never an empty string pretending to be one).
            note,
            noteKind,
          };
        });
        // The reverse-map walk above produced the list in REVERSE arrival
        // order; put it back ONCE so the lines keep their transcript
        // positions (reverse() mutates, so this is called exactly once).
        const ordered = updated.reverse();
        this.set({ toolCalls: ordered, transcript: this.rebuildTranscript(ordered) });
        break;
      }

      case 'terminal-output':
        this.applyTerminalOutputEvent(event);
        break;

      case 'terminal-created':
        this.applyTerminalCreatedEvent(event);
        break;

      case 'terminal-closed':
        this.applyTerminalClosedEvent(event);
        break;

      case 'terminal-sudo-prompt':
        this.applyTerminalSudoPromptEvent(event);
        break;

      case 'chats-changed': {
        // Stage 3a item 5 (decision 034): the chat list changed. The event
        // carries the FULL list after the change — the store swaps it in
        // without re-reading (the core is the single holder). The last-open
        // record is NOT carried by the event (it rides `list-chats`), so it
        // is left alone here.
        //
        // Stage 3e fix pass (item 2): when the change is about THIS chat's
        // state (`reason: 'state'`), the chat's state rides the event's chat
        // entry — the store keeps `chatState` in step without a second read.
        // The header chip reads `chatState` and updates live.
        const patch: Partial<ChatStoreState> = { chats: event.chats };
        if (event.reason === 'state' && event.changedChatId === this.chatId) {
          const entry = event.chats.find((chat) => chat.id === this.chatId);
          if (entry !== undefined) patch.chatState = entry.state;
        }
        // Stage 4 follow-up item 7: a chat the event is ABOUT left the
        // ACTIVE section — it was trashed or deleted forever (the core emits
        // `trashed`/`deleted` with the FULL list after the change). When the
        // chat that is ABOUT is the OPEN one, its transcript must leave the
        // view: the honest state of a chat that no longer lives in the active
        // section. The list itself swaps in as usual.
        this.applyChatsLeftActive(event, patch);
        this.set(patch);
        break;
      }

      case 'working-folder-changed':
        // Stage 2c item 6 (decision 018(i)): the core announced the chat's
        // working folder changed (a successful `set-working-folder`). The UI
        // is a DISPLAY: it records what the core reports and renders it; it
        // never decides the folder itself.
        this.set({ workingFolder: event.workingFolder });
        break;
    }
  }

  /**
   * Stage 4 follow-up item 7: apply the "the chat the event is ABOUT left the
   * ACTIVE section" rule to a `chats-changed` patch. The core emits
   * `trashed`/`deleted` with the FULL list after the change; when the chat it
   * is ABOUT is the OPEN one and the list no longer holds it active, its
   * transcript leaves the view (the same fields a chat switch clears), its
   * draft marker goes with it, and a deleted TEMPORARY chat's marker and
   * once-per-chat warning flag go too (the label, the Keep button and the
   * provider warning all read them).
   *
   * Returns nothing: the patch is mutated in place and the caller applies it.
   */
  private applyChatsLeftActive(
    event: Extract<CoreEvent, { type: 'chats-changed' }>,
    patch: Partial<ChatStoreState>,
  ): void {
    if (event.reason !== 'trashed' && event.reason !== 'deleted') return;
    if (event.changedChatId === undefined || event.changedChatId !== this.chatId) return;
    const stillActive = event.chats.some(
      (chat) => chat.id === this.chatId && chat.section === 'active',
    );
    if (stillActive) return;
    this.clearVisibleChat();
    // The draft marker (a visible identity the view renders) goes with it: a
    // trashed/deleted chat is no longer the draft the view shows. The store
    // never writes it — it is UI state only.
    patch.draftChatId = undefined;
    if (this.state.temporaryChatId === this.chatId) {
      patch.temporaryChatId = undefined;
      patch.tempWarningShown = false;
    }
  }

  /**
   * Stage 2c item 4 (decision 016): one coalesced batch of a terminal's raw
   * output. The chunk is appended to the tab's pending render queue (the pane
   * drains it into xterm), the cursor moves to the event's cursor, and
   * `truncated` records the ring's honest gap (decision 013: a tab whose
   * cursor fell behind the dropped region re-renders from scratch).
   *
   * DECISION 013's "never delay chat events": the batch is applied to the
   * store's terminal state only. It never touches messages, approvals or the
   * running flag, and the render is best-effort — the pane drops chunks it
   * cannot keep up with rather than blocking the event loop. The output
   * stream is a DISPLAY feed; nothing here can hold up a turn or an approval.
   */
  private applyTerminalOutputEvent(event: TerminalOutputEvent): void {
    const { tabs, chunks } = applyTerminalOutput(this.state.terminals, event);
    this.set({ terminals: tabs });
    if (chunks.length > 0) {
      for (const listener of this.terminalOutputListeners) {
        try {
          listener({ terminalId: event.terminalId, chunks, truncated: event.truncated });
        } catch {
          // Best-effort (decision 013): a pane that cannot render a batch
          // must not break the store or delay chat events.
        }
      }
    }
  }

  /**
   * Stage 2c item 4 (decision 016): a terminal appeared (the tool's `open`
   * action, or any future creator). The tab strip appends a tab; the first
   * terminal becomes the active one so a fresh chat shows a live shell
   * without a click.
   */
  private applyTerminalCreatedEvent(event: TerminalCreatedEvent): void {
    const terminals = applyTerminalCreated(this.state.terminals, event);
    const activeTerminalId =
      this.state.activeTerminalId ?? (terminals.length === 1 ? event.terminalId : undefined);
    this.set({ terminals, activeTerminalId });
  }

  /**
   * Stage 2c item 4 (decision 016): the core dropped the terminal at the same
   * instant it emitted this, so the tab MUST go (a zombie tab would be a
   * control the user can click against a terminal the core no longer holds —
   * the same construction as `approval-cancelled`). If the closed tab was
   * active, the selection moves to the first remaining tab, or nothing when
   * the last one closed.
   */
  private applyTerminalClosedEvent(event: TerminalClosedEvent): void {
    const terminals = applyTerminalClosed(this.state.terminals, event);
    const activeTerminalId =
      this.state.activeTerminalId === event.terminalId
        ? (terminals[0]?.terminalId ?? undefined)
        : this.state.activeTerminalId;
    this.set({ terminals, activeTerminalId });
  }

  /**
   * Stage 2c item 9 (bug D fix): the sudo password-prompt state of a terminal
   * changed. The tab strip shows the 🔒 marker while the prompt waits and
   * hides it when the end marker releases both (decision 014). An unknown
   * terminal id is a no-op (the tab may already be gone).
   */
  private applyTerminalSudoPromptEvent(event: TerminalSudoPromptEvent): void {
    const terminals = applyTerminalSudoPrompt(this.state.terminals, event);
    this.set({ terminals });
  }

  /**
   * Stage 2a gap fix: a tool is asking for approval. The CORE owns the
   * deadline and the pause state; the UI is a display. `expiresAt` and
   * `timerPaused` are taken verbatim from the event — the UI computes no
   * countdown arithmetic and never defers on expiry.
   *
   * The core RE-EMITS this event on pause/resume (and on expiry it emits
   * `approval-expired`), so an existing entry is updated in place rather
   * than duplicated, and the note draft the user typed is preserved.
   */
  private applyApprovalRequested(event: Extract<CoreEvent, { type: 'approval-requested' }>): void {
    const existing = this.state.pendingApprovals.find(
      (approval) => approval.requestId === event.requestId,
    );
    if (existing) {
      // A re-emit from the core (pause, resume, or a deferral): update the
      // deadline, the pause state and the deferral flag the core reports,
      // preserving the user's note draft.
      const updated = this.state.pendingApprovals.map((approval) =>
        approval.requestId === event.requestId
          ? {
              ...approval,
              expiresAt: event.expiresAt,
              timerPaused: event.timerPaused ?? false,
              deferred: event.deferred ?? false,
            }
          : approval,
      );
      this.set({ pendingApprovals: updated });
      return;
    }
    // Stage 2g item 3: anchor the approval to its tool call's line. The
    // loop emits `tool-call-started` (same callId) BEFORE the call runs,
    // so the matching line already exists when the approval arrives; the
    // key is the line's transcript position, the same identity the
    // transcript render uses. No match (a server that sent no call id, or
    // the dev scenario) stays unanchored and falls back to the banner
    // area above the composer. Pure display linkage: it never decides
    // anything and never resolves the request.
    const anchoredCall =
      event.callId !== undefined
        ? this.state.toolCalls.find(
            (call) => call.callId === event.callId && call.tool === event.tool,
          )
        : undefined;
    const approval: PendingApprovalUi = {
      requestId: event.requestId,
      agentId: event.agentId,
      chatId: event.chatId,
      tool: event.tool,
      summary: event.summary,
      exactAction: event.exactAction,
      ...(event.justification !== undefined ? { justification: event.justification } : {}),
      ...(anchoredCall !== undefined ? { toolCallKey: String(anchoredCall.key) } : {}),
      expiresAt: event.expiresAt,
      timerPaused: event.timerPaused ?? false,
      deferred: event.deferred ?? false,
      note: '',
      // Stage 2d item 2: the tool's rule suggestion rides the event; the
      // banner shows an "Always" button only when it is present.
      ...(event.ruleSuggestion !== undefined ? { ruleSuggestion: event.ruleSuggestion } : {}),
      // Stage 2g item 1: the per-segment split rides the event too, so the
      // banner's "Always" button opens the per-segment dialog. Taken
      // verbatim from the core — the UI never re-parses the command, so it
      // can never disagree with the parser that checks the rules.
      ...(event.segments !== undefined ? { segments: event.segments } : {}),
    };
    this.set({
      pendingApprovals: [...this.state.pendingApprovals, approval],
    });
  }

  /**
   * A STABLE, monotonic id scheme (stage 1.6 item 6). The old ids were
   * positional (`user-${messages.length + 1}`), so any insert or removal made
   * the next id collide with an existing one and React could reuse the wrong
   * bubble. Ids now come from a per-store counter and are never derived from
   * the list length, which also survives the failed-turn rollback below.
   */
  private nextId = 0;

  private newId(prefix: string): string {
    this.nextId += 1;
    return `${prefix}-${this.nextId}`;
  }

  /**
   * Stage 2e item 4: rebuild the conversation transcript from the two source
   * lists, in conversation order. Assistant messages are the step anchors:
   * the first assistant message is step 0, the second step 1, and so on. A
   * tool call of step N is placed AFTER the assistant message of step N (the
   * model asked, then the tools ran); a call whose step is beyond the messages
   * seen (a tool call that started before any assistant message arrived) lands
   * at the end. User messages and tool lines keep their own order. Rebuilt
   * from scratch on every mutation so the ordering rule lives in exactly one
   * place — the two lists stay the source of truth.
   */
  private rebuildTranscript(toolCalls: ToolCallUi[]): TranscriptEntry[] {
    return this.rebuildTranscriptFrom(toolCalls, this.state.messages);
  }

  /**
   * One `local_note` row of a stored history (stage 3b fix item 5, decision
   * 034): a slash-command reply like `/help` becomes a UiMessage with role
   * `local_note`, matching how the live path handles it in `finishMessage`
   * (the message-completed handler appends it to the messages list).
   * Extracted from `hydrateFromHistory` for complexity.
   */
  private hydrateLocalNote(
    message: ChatMessage,
    messages: UiMessage[],
    transcript: TranscriptEntry[],
  ): void {
    const message_: UiMessage = {
      id: this.newId('local-note'),
      ...(message.rowId !== undefined ? { rowId: message.rowId } : {}),
      role: 'local_note',
      content: message.content,
      // Fix item 5: a compaction note carries the flag on the stored row, so
      // the collapsed-with-summary rendering survives a reopen.
      ...(message.compaction === true ? { compaction: true } : {}),
      reasoning: '',
      streaming: false,
    };
    messages.push(message_);
    transcript.push({ kind: 'message', message: message_ });
  }

  /**
   * One `user` row of a stored history: an approval note becomes a note
   * entry, a real user message becomes a bubble carrying the stored row id
   * (decision 043), the incomplete mark (decision 032) and any attachments
   * (stage 3c item 2). Extracted from `hydrateFromHistory` for complexity.
   */
  private hydrateUser(
    message: ChatMessage,
    index: number,
    incomplete: Set<number>,
    messages: UiMessage[],
    transcript: TranscriptEntry[],
  ): void {
    if (message.content.startsWith(NOTE_MARKER_LINE)) {
      // An approval note: a note entry in the transcript, never a user
      // bubble. The note text is what follows the marker line.
      const markerEnd = message.content.indexOf('\n');
      const note = markerEnd === -1 ? '' : message.content.slice(markerEnd + 1);
      transcript.push({
        kind: 'note',
        note,
        id: this.newId('note'),
      });
      return;
    }
    const message_: UiMessage = {
      id: this.newId('user'),
      // Decision 043: the stored row id, so the bubble the view renders can
      // be addressed for edit/delete. Absent on a message the core sent
      // without one (an older core) — such a bubble offers no operation.
      ...(message.rowId !== undefined ? { rowId: message.rowId } : {}),
      role: 'user',
      content: message.content,
      reasoning: '',
      streaming: false,
      ...(incomplete.has(index) ? { incomplete: true } : {}),
      // Stage 3c item 2: a stored user message that carried attachments
      // restores them — the references are on the wire message, so the
      // thumbnail renders again after a restart.
      ...(message.attachments !== undefined && message.attachments.length > 0
        ? { attachments: message.attachments }
        : {}),
    };
    messages.push(message_);
    transcript.push({ kind: 'message', message: message_ });
  }

  /**
   * Stage 3a item 2: hydrate the transcript from the STORED history
   * (the `get-state` result). This replaces the stage-2e anchoring for the
   * RESTORED path: the stored order IS the conversation order (seq), so
   * messages and tool lines are rebuilt in stored order — an assistant
   * message with `tool_calls` becomes a message followed by one tool line
   * per call, a `role: "tool"` message closes the line that asked for it,
   * and a marked user note message is rendered as a note, never as a user
   * bubble. The live event path keeps the anchoring rebuild untouched.
   *
   * Honest scoping (decision 031): a restored tool line carries what the
   * STORE holds — tool name, raw arguments, the output text and a status
   * derived from it — not the live event's summary/note fields, which were
   * never persisted. The live path is unchanged.
   */
  private hydrateFromHistory(
    history: ChatMessage[],
    incompleteIndices: number[] = [],
    causes: IncompleteCause[] = [],
  ): void {
    const messages: UiMessage[] = [];
    const toolCalls: ToolCallUi[] = [];
    const transcript: TranscriptEntry[] = [];
    // The open tool line per call id: the assistant tool_calls message opens
    // the lines, the `role: "tool"` result closes them. Keyed by call id; a
    // repeated id (a server that sends none) reuses the newest open line.
    const openByCallId = new Map<string, ToolCallUi>();
    // Stage 3a item 3 (decision 032): the indices whose stored row is
    // `incomplete` (from the get-state result). A message at one of these
    // indices is a reply cut short — kept as real content and marked, never
    // dropped.
    const incomplete = new Set(incompleteIndices);
    // Stage 4 follow-up item 4: the stored cause per incomplete index, so the
    // marker can say WHAT happened and survive a reopen. Absent entries stay
    // absent (the restart case, an older core).
    const causeByIndex = new Map<number, 'stopped' | 'loop'>();
    for (const entry of causes) {
      if (entry.cause !== undefined) causeByIndex.set(entry.index, entry.cause);
    }

    history.forEach((message, index) => {
      if (message.role === 'local_note') {
        this.hydrateLocalNote(message, messages, transcript);
        return;
      }
      if (message.role === 'user') {
        this.hydrateUser(message, index, incomplete, messages, transcript);
        return;
      }
      if (message.role === 'assistant') {
        this.hydrateAssistant(
          message,
          index,
          incomplete,
          causeByIndex,
          messages,
          toolCalls,
          transcript,
          openByCallId,
        );
        return;
      }
      if (message.role === 'tool') {
        this.hydrateTool(message, openByCallId);
      }
    });

    this.set({
      messages,
      toolCalls,
      transcript,
      running: false,
      status: 'idle',
    });
  }

  /**
   * One assistant row of a stored history (stage 3a item 2): the message
   * itself — marked incomplete when its index is in the set (stage 3a item 3,
   * decision 032) — plus one open tool line per `tool_calls` entry, each
   * registered in `openByCallId` so a later `role: "tool"` result can close
   * it. Extracted from `hydrateFromHistory` (the per-role branches kept the
   * whole function under the complexity cap).
   *
   * Item 2 (fix pass): an assistant row WITH tool calls is not a reply — it
   * is the model's call record. Its tool lines are pushed into the transcript
   * FIRST, then the row's text (if any) becomes the message bubble AFTER
   * them. The stored rows carry the text on the tool_calls row, so the
   * restored order is the SAME the live path showed: the row's text lands
   * between the tool line and the next reply, never above it.
   */
  private hydrateAssistant(
    message: ChatMessage,
    index: number,
    incomplete: Set<number>,
    causeByIndex: Map<number, 'stopped' | 'loop'>,
    messages: UiMessage[],
    toolCalls: ToolCallUi[],
    transcript: TranscriptEntry[],
    openByCallId: Map<string, ToolCallUi>,
  ): void {
    const cause = causeByIndex.get(index);
    const calls = message.tool_calls ?? [];
    if (calls.length > 0) {
      // A tool-calling row: the lines go in FIRST (the row is the ask, not a
      // reply), then the row's text (if any) renders as the message below.
      for (const call of calls) {
        const line: ToolCallUi = {
          key: toolCalls.length,
          callId: call.id,
          tool: call.function.name,
          // The live summary was never stored; the restored line shows the
          // raw arguments as its digest (honest: that IS what was sent).
          summary: call.function.arguments,
          arguments: call.function.arguments,
          status: 'pending',
          output: '',
          note: undefined,
          noteKind: 'none',
          // Item 2 (fix pass): a restored line carries NO model step — the
          // stored row does not record one — so it keeps the fallback
          // message-count anchor: after the messages seen when the line
          // starts, which is the conversation order the stored rows carry.
          anchor: messages.length,
        };
        toolCalls.push(line);
        transcript.push({ kind: 'tool-call', call: line });
        openByCallId.set(call.id, line);
      }
      // The row's text (when it has one) is the model's step text; render it
      // as the message AFTER the lines, the same place the live path shows
      // it (below the step's tool row, above the next reply).
      if (message.content.length > 0) {
        const message_: UiMessage = {
          id: this.newId('assistant'),
          // Decision 043: the stored row id, so the bubble the view renders can be
          // addressed for delete/regenerate/branch/swipe and the markdown toggle.
          ...(message.rowId !== undefined ? { rowId: message.rowId } : {}),
          role: 'assistant',
          content: message.content,
          reasoning: message.reasoning ?? '',
          streaming: false,
          ...(incomplete.has(index) ? { incomplete: true } : {}),
          // Stage 4 follow-up item 4: the stored cause rides the bubble, so the
          // marker text says what happened after a reopen.
          ...(incomplete.has(index) && cause !== undefined ? { incompleteCause: cause } : {}),
        };
        messages.push(message_);
        transcript.push({ kind: 'message', message: message_ });
      }
      return;
    }
    const message_: UiMessage = {
      id: this.newId('assistant'),
      // Decision 043: the stored row id, so the bubble the view renders can be
      // addressed for delete/regenerate/branch/swipe and the markdown toggle.
      ...(message.rowId !== undefined ? { rowId: message.rowId } : {}),
      role: 'assistant',
      content: message.content,
      reasoning: message.reasoning ?? '',
      streaming: false,
      ...(incomplete.has(index) ? { incomplete: true } : {}),
      // Stage 4 follow-up item 4: the stored cause rides the bubble, so the
      // marker text says what happened after a reopen.
      ...(incomplete.has(index) && cause !== undefined ? { incompleteCause: cause } : {}),
    };
    messages.push(message_);
    transcript.push({ kind: 'message', message: message_ });
  }

  /**
   * One `role: "tool"` row of a stored history (stage 3a item 2): close the
   * open line it answers, with the status derived from the stored output text
   * (`restoredToolStatus` — the restart-repair text included, stage 3a item
   * 3). An unmatched call id (a server that sent none) closes nothing — the
   * honest nothing-to-close.
   */
  private hydrateTool(message: ChatMessage, openByCallId: Map<string, ToolCallUi>): void {
    const callId = message.tool_call_id ?? '';
    const line = openByCallId.get(callId);
    if (line === undefined) return;
    const status = restoredToolStatus(message.content);
    line.status = status;
    line.output = message.content;
    line.note = restoredToolNote(message.content);
    // The same rule the live finished path uses (classifyNoteKind): a
    // Never-rule refusal carries the blocked text in the OUTPUT and no
    // note of its own, so it is the user's refusal; a note on any other
    // non-ok line is the user's own decision made visible.
    line.noteKind =
      status === 'denied' && message.content.startsWith("Not run: blocked by the user's")
        ? 'blocked'
        : line.note !== undefined
          ? 'user'
          : 'none';
    openByCallId.delete(callId);
  }

  /**
   * The same rebuild, but over an explicit message list: the error path drops
   * the streaming partial, so it must rebuild from the KEPT messages, not the
   * old list. The two lists stay the source of truth; this is the one place
   * the ordering rule is applied to a given message list.
   *
   * Item 2 (fix pass) — the ordering rule, in one sentence: a tool line
   * appears AFTER the text that was streamed before its call and BEFORE the
   * text streamed after it, for every tool, including several calls in one
   * turn.
   *
   * The core streams every step's text under the turn's ONE message id, so a
   * line cannot be placed by message count alone: the step's text is the
   * LAST assistant message and keeps growing as the turn goes. The placement:
   *
   *  - a line whose started event carried a `step` sits AFTER the messages
   *    that existed when the call started (`anchor` — the user message and
   *    any earlier steps' bubbles) and BEFORE the streaming step's text
   *    bubble, which is the message the step's deltas are landing on. That
   *    is what keeps text written after the call below the line;
   *  - a line with no step (an older core, or a restored row) keeps the
   *    stage-2e message-count anchor: after message `anchor` (0-indexed), so
   *    it lands after the messages that were present when it started.
   *
   * Both rules agree on the live shape (the streaming bubble is last, the
   * line precedes it) and on the stored shape (the hydration path pushes the
   * message first, then the lines, so a restored line lands right after its
   * assistant message).
   */
  private rebuildTranscriptFrom(toolCalls: ToolCallUi[], messages: UiMessage[]): TranscriptEntry[] {
    const ordered = [...toolCalls].sort((a, b) => a.key - b.key);

    // Stage 4 follow-up (item 2): the calls whose row renders INSIDE a
    // streaming bubble are SUPPRESSED from the top-level transcript — the
    // bubble carries them inline at their split points, so a second
    // top-level row would duplicate them. The suppression is by the bubble's
    // split keys: every call referenced by any streaming bubble's splits is
    // in-bubble; the rest keep the placement rules below.
    const inBubbleKeys = new Set<number>();
    for (const message of messages) {
      for (const split of message.toolSplits ?? []) inBubbleKeys.add(split.callKey);
    }

    // Item 2 (fix pass): when the store is streaming text onto a bubble, a
    // STEP-anchored line goes BEFORE that bubble — the step's text is the
    // bubble, and the lines belong between the text written before the call
    // and the text written after it. The text after the call lands below the
    // line, which is the whole point of the fix. Once the bubble closes (the
    // completion arrives) the line settles after it through the anchor walk
    // below. Lines with no step (an older core, a restored row) keep the
    // stage-2e message-count placement untouched.
    const streamingTarget = this.streamingMessageId();
    const streamingIndex =
      streamingTarget === undefined
        ? -1
        : messages.findIndex((message) => message.id === streamingTarget);

    const transcript: TranscriptEntry[] = [];
    // Walk the messages, inserting tool calls after each message based on
    // their anchor. A line anchored at N is inserted after message N-1
    // (i.e., it appears in the transcript after N messages have been seen).
    // A STEP-anchored line whose anchor is PAST the streaming bubble goes
    // BEFORE that bubble instead (it belongs between the text written before
    // the call and the text written after it); every other line keeps the
    // message-count placement.
    const placed = new Set<ToolCallUi>();
    const placeBeforeStreaming = (call: ToolCallUi): void => {
      if (placed.has(call)) return;
      placed.add(call);
      transcript.push({ kind: 'tool-call', call });
    };
    for (let i = 0; i < messages.length; i += 1) {
      const message = messages[i];
      if (message === undefined) continue;
      // Before the streaming bubble: the step-anchored lines whose started
      // event saw the bubble already on screen (anchor >= bubble index + 1).
      if (i === streamingIndex && streamingIndex >= 0) {
        for (const call of ordered) {
          if (call.step === undefined || placed.has(call) || inBubbleKeys.has(call.key)) continue;
          if (call.anchor >= streamingIndex + 1) placeBeforeStreaming(call);
        }
      }
      transcript.push({ kind: 'message', message });
      // After processing message i, check for lines anchored at i+1.
      for (const call of ordered) {
        if (placed.has(call) || call.anchor !== i + 1 || inBubbleKeys.has(call.key)) continue;
        // A step-anchored line anchored at the streaming bubble itself is
        // placed BEFORE it (above), never after.
        if (call.step !== undefined && streamingIndex >= 0 && i + 1 === streamingIndex) continue;
        placeBeforeStreaming(call);
      }
    }
    // Any remaining lines (anchored beyond the current message count) land
    // at the end, in arrival order.
    for (const call of ordered) {
      if (inBubbleKeys.has(call.key)) continue;
      if (!placed.has(call)) placeBeforeStreaming(call);
    }
    return transcript;
  }

  /**
   * Item 2 (fix pass): the message id the store is currently streaming text
   * onto — the LAST message, when it is still streaming. The turn's steps
   * share one id, so this is the bubble the step's deltas land on; a
   * step-anchored line goes before it (the text after the call lands below
   * the line), and once the bubble closes (the completion arrives) the line
   * settles after it through the anchor walk above.
   */
  private streamingMessageId(): string | undefined {
    const last = this.state.messages.at(-1);
    return last?.streaming ? last.id : undefined;
  }

  /**
   * Stage 4 follow-up (item 2): record a tool call's split point on the
   * bubble the store is currently streaming text onto — the content length
   * at the moment the call started, plus the call's key. Returns the tool
   * list with the split stamped (the caller sets it), or the list untouched
   * when no bubble is streaming (a call that arrives between bubbles, or a
   * step-less event): then the line keeps the old top-level placement.
   *
   * The split stays on the bubble for the whole turn: `finishMessage` keeps
   * the streamed text (the deltas are the stream of record), so the bubble's
   * rows survive the turn ending. A bubble that closed keeps its splits but
   * the view renders them inline ONLY while it streams — a closed bubble with
   * splits still renders them (the rows live inside it for the rest of the
   * turn's life in the view, which is the "holds after the turn ends" rule).
   */
  private markToolSplit(toolCalls: ToolCallUi[]): ToolCallUi[] {
    const streamingId = this.streamingMessageId();
    if (streamingId === undefined) return toolCalls;
    const streaming = this.state.messages.find((message) => message.id === streamingId);
    if (streaming === undefined) return toolCalls;
    // The newest call (the one just started) is the split to stamp.
    const newest = toolCalls[toolCalls.length - 1];
    if (newest === undefined) return toolCalls;
    const splits = [
      ...(streaming.toolSplits ?? []),
      { callKey: newest.key, offset: streaming.content.length },
    ];
    const messages = this.state.messages.map((message) =>
      message.id === streamingId ? { ...message, toolSplits: splits } : message,
    );
    this.set({ messages });
    return toolCalls;
  }

  private appendDelta(messageId: string, field: 'content' | 'reasoning', text: string): void {
    const existing = this.state.messages.find((message) => message.id === messageId);
    if (existing) {
      const messages = this.state.messages.map((message) =>
        message.id === messageId
          ? { ...message, [field]: message[field] + text, streaming: true }
          : message,
      );
      this.set({
        messages,
        transcript: this.rebuildTranscriptFrom(this.state.toolCalls, messages),
      });
      return;
    }

    const created: UiMessage = {
      id: messageId,
      role: 'assistant',
      content: field === 'content' ? text : '',
      reasoning: field === 'reasoning' ? text : '',
      streaming: true,
    };
    const newMessages = [...this.state.messages, created];
    this.set({
      messages: newMessages,
      transcript: this.rebuildTranscriptFrom(this.state.toolCalls, newMessages),
      running: true,
    });
  }

  private finishMessage(event: MessageCompletedEvent): void {
    // Decision 043: a completion whose id IS a stored row id addresses the
    // message by its ROW, not by the store's optimistic id. The core emits the
    // user message's completion with `id = rowId` (the row was just stored),
    // and the optimistic bubble carries a store-generated id — matching by id
    // alone would append a SECOND bubble for the same message. When no message
    // carries the id but one carries the ROW id, stamp that bubble instead.
    const byId = this.state.messages.some((message) => message.id === event.message.id);
    const byRowId =
      event.message.rowId !== undefined &&
      this.state.messages.some((message) => message.rowId === event.message.rowId);
    const existing = byId || byRowId;
    // Decision 043: a USER completion carrying a rowId addresses the optimistic
    // bubble `send()` appended. The store cannot know the row id before the
    // event — that is the whole point of the event — so the optimistic bubble
    // is matched by ROLE and CONTENT (the text `send()` just put on screen),
    // not by id. Without this, the completion appends a SECOND bubble for the
    // same message.
    const optimisticUserIndex =
      !existing && event.message.role === 'user' && event.message.rowId !== undefined
        ? (() => {
            let index = -1;
            this.state.messages.forEach((message, i) => {
              if (
                message.role === 'user' &&
                message.rowId === undefined &&
                message.content === event.message.content
              ) {
                index = i;
              }
            });
            return index;
          })()
        : -1;
    if (
      optimisticUserIndex === -1 &&
      !existing &&
      (event.message.role === 'user' ||
        event.message.role === 'assistant' ||
        event.message.role === 'local_note')
    ) {
      // A completion for a message the UI never streamed (a slash-command
      // reply: the core answers it with one `message-completed`, no deltas).
      // Append it so the reply shows in the transcript. A tool/system role is
      // never appended here (the UI list only carries user, assistant and
      // local_note — the slash-command reply role).
      const appended: UiMessage = {
        id: event.message.id,
        // Decision 043: the completion carries the stored row id, so a message
        // the UI never streamed (a slash-command reply) is addressable as soon
        // as it appears. Absent stays absent (an older core sends no id).
        ...(event.message.rowId !== undefined ? { rowId: event.message.rowId } : {}),
        role: event.message.role,
        content: event.message.content,
        // Fix item 5: a compaction note carries the flag, so the bubble it
        // appends renders collapsed with the summary expandable.
        ...(event.message.compaction === true ? { compaction: true } : {}),
        reasoning: event.message.reasoning ?? '',
        streaming: false,
        ...(event.message.step !== undefined ? { step: event.message.step } : {}),
        // Stage 3c item 2: a user completion carrying the references the send
        // queued (the core echoes them) — the appended bubble renders the
        // thumbnails from them, the same as the optimistic path below.
        ...(event.message.attachments !== undefined
          ? { attachments: event.message.attachments }
          : {}),
      };
      const messages = [...this.state.messages, appended];
      this.set({
        messages,
        transcript: this.rebuildTranscriptFrom(this.state.toolCalls, messages),
      });
      return;
    }
    const messages = this.state.messages.map((message, index) =>
      message.id === event.message.id ||
      (event.message.rowId !== undefined && message.rowId === event.message.rowId) ||
      index === optimisticUserIndex
        ? {
            ...message,
            // Decision 043: the completion is the moment the row exists in the
            // database, so it is where the streamed bubble LEARNS its address.
            // Absent stays absent (an older core sends no id), and a message
            // with no id offers no operation rather than a guess.
            ...(event.message.rowId !== undefined ? { rowId: event.message.rowId } : {}),
            // Item 2 (fix pass): the bubble the store STREAMED keeps its
            // streamed text. A multi-step turn streams every step's deltas
            // under the turn's ONE message id, and the core's completion
            // carries only the LAST step's text — overwriting it here would
            // erase the text the earlier steps wrote. Deltas are the stream
            // of record: an update that matches a bubble that had content
            // keeps that content and only stamps the metadata (row id, step,
            // attachments); a bubble with no streamed content (a slash
            // reply, an older core's completion) still takes the event's
            // content. The streamed text is what the user watched arrive.
            //
            // Fix item 5: a compaction completion REPLACES the running note's
            // content — the "Summarising…" text is overwritten by the summary
            // on the SAME bubble (the core rewrote the row in place), so the
            // rule above (keep streamed content) must not keep the stale text.
            content:
              event.message.compaction === true ||
              message.content.length === 0 ||
              event.message.role === 'user'
                ? event.message.content
                : message.content,
            reasoning: event.message.reasoning ?? message.reasoning,
            streaming: false,
            // Fix item 5: the compaction flag stamps the bubble, so the UI
            // renders it collapsed with the summary expandable — both on the
            // live replacement and after a reopen (the flag rides the row).
            ...(event.message.compaction === true ? { compaction: true } : {}),
            // Stage 2g item 11: the step this message belongs to rides the
            // completion. Absent stays absent (an older core sends no step).
            ...(event.message.step !== undefined ? { step: event.message.step } : {}),
            // Stage 3c item 2: a completion carrying the attachment references
            // (the core echoes the queued ones on the user message) stamps the
            // matched bubble — the optimistic user bubble already has them, and
            // a bubble that had none gains them here. Absent stays absent.
            ...(event.message.attachments !== undefined
              ? { attachments: event.message.attachments }
              : {}),
          }
        : message,
    );
    this.set({ messages, transcript: this.rebuildTranscriptFrom(this.state.toolCalls, messages) });
  }

  /**
   * Send a user message. Resolves with the core's answer.
   *
   * Stage 3c item 2: the queued attachments (if any) ride along as
   * `attachments` on the command — the references the main process already
   * stored — and are cleared when the send succeeds. A send that fails keeps
   * them, so Retry replays the same message with the same images. An
   * attachment-only send (no text) is allowed: the core refuses a blank
   * message with no attachments, so nothing blank can ever be stored.
   */
  async send(text: string): Promise<CommandResult> {
    const trimmed = text.trim();
    const attachments = this.state.pendingAttachments;
    if (trimmed.length === 0 && attachments.length === 0) {
      return { ok: false, code: 'bad-request', message: 'Message must not be empty' };
    }
    // Stage 3e fix pass (item 8): the three chat-state toggles are commands,
    // not messages — they run even while a reply is streaming. The core
    // dispatches them BEFORE its "a reply is already running" guard and
    // suppresses the turn-closing events, so the running reply is untouched:
    // no stop, no user message, no optimistic bubble, attachments untouched.
    // (The helper lives in features/chat/slash-commands.ts — one definition
    // shared with the view's submit guard.) Any other text still hits the
    // busy guard below.
    if (this.state.running && isStateToggleCommand(trimmed)) {
      return this.sendStateToggle(trimmed);
    }
    if (this.state.running) {
      return { ok: false, code: 'bad-request', message: 'A reply is already running.' };
    }

    // A user message whose previous reply FAILED is never sent again as a new
    // message: the list keeps that message (marked failed, with Retry) and
    // re-sending the same text would produce a second copy in the UI and in
    // the core's history. Retry is the only way to replay it (stage 1.6 item 6).
    const failed = this.state.messages.find(
      (message) => message.role === 'user' && message.failed !== undefined,
    );
    if (failed !== undefined && failed.content === trimmed && attachments.length === 0) {
      return {
        ok: false,
        code: 'bad-request',
        message: 'This message already failed. Use Retry to send it again.',
      };
    }

    const userMessage: UiMessage = {
      id: this.newId('user'),
      role: 'user',
      content: trimmed,
      reasoning: '',
      streaming: false,
      // Stage 3c item 2: the queued references ride on the optimistic bubble,
      // so the thumbnail appears the moment the user hits Send.
      ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
    };

    const newMessages = [...this.state.messages, userMessage];
    this.set({
      messages: newMessages,
      transcript: this.rebuildTranscriptFrom(this.state.toolCalls, newMessages),
      running: true,
      error: undefined,
      status: 'connecting',
      // Stage 3c item 2: the queue is cleared optimistically; a failed send
      // restores it below so Retry can replay the same message with images.
      ...(attachments.length > 0 ? { pendingAttachments: [] } : {}),
    });

    const result = await this.connection.send({
      type: 'send-message',
      agentId: this.agentId,
      chatId: this.chatId,
      text: trimmed,
      // Stage 3c item 2: absent (not an empty array) on a text-only send —
      // the exact shape the protocol had before images.
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    // Surface a failed result in the UI instead of returning it silently.
    if (!result.ok) {
      // Stage 3c item 6: the no-vision marker is NOT an error — it is the
      // prompt. Set the prompt state instead of recording a failure, keep the
      // attachments queued (the user decides what to do with them), and
      // return the result so the caller sees the refusal.
      // Item 1: Handle both NO_VISION_MARKER (vision off) and NO_VISION_MARKER_UNKNOWN (vision unknown)
      // Item 2: Remove the optimistic message bubble and restore text/images to composer on refusal
      if (
        result.code === 'bad-request' &&
        (result.message === '__NO_VISION__' || result.message === '__NO_VISION_UNKNOWN__')
      ) {
        const isUnknown = result.message === '__NO_VISION_UNKNOWN__';

        // Item 2: Remove the optimistic message that was added before the send
        const messagesWithoutOptimistic = this.state.messages.filter(
          (msg) => msg.id !== userMessage.id,
        );

        this.set({
          messages: messagesWithoutOptimistic,
          transcript: this.rebuildTranscriptFrom(this.state.toolCalls, messagesWithoutOptimistic),
          noVisionPrompt: {
            model: this.state.config?.model ?? 'the current model',
            visionModel: this.state.config?.visionModel?.model,
            unknown: isUnknown,
          },
          running: false,
          status: 'idle',
          // Item 2: Restore the attachments to the composer
          ...(attachments.length > 0 ? { pendingAttachments: attachments } : {}),
          // Item 2: Restore the text to the composer (the store doesn't have a text field,
          // but the composer will pick up the last message content if needed)
        });
        return result;
      }
      this.recordFailure(result);
      // Stage 3c item 2: a failed send keeps the attachments queued, so the
      // user can retry the same message with the same images.
      if (attachments.length > 0) {
        this.set({ pendingAttachments: attachments });
      }
    }
    return result;
  }

  /**
   * Stage 3c item 6: the no-vision prompt's three choices.
   *
   * - `removeImages()` drops every queued image and dismisses the prompt.
   * - `sendWithoutImages(text)` drops the images and sends the text.
   * - `useVisionModel()` switches the chat's model to the configured vision
   *   model and dismisses the prompt (the images stay queued; the next send
   *   goes to the vision model, which can see them).
   */
  removeImages(): void {
    this.set({ pendingAttachments: [], noVisionPrompt: undefined });
  }

  dismissNoVisionPrompt(): void {
    this.set({ noVisionPrompt: undefined });
  }

  /**
   * Retry the failed message: resend the SAME user message WITHOUT appending a
   * copy to the list (stage 1.6 item 6). The core replays the message it
   * already holds in its history, so the model sees it exactly once and the
   * UI list and the core's history cannot disagree about it.
   *
   * The marker is cleared while the retry runs; a retry that fails again is
   * marked failed again, which is what makes the Retry button come back.
   */
  async retry(): Promise<CommandResult> {
    const failed = this.state.messages.find(
      (message) => message.role === 'user' && message.failed !== undefined,
    );
    if (failed === undefined) {
      return { ok: false, code: 'bad-request', message: 'No failed message to retry' };
    }
    if (this.state.running) {
      return { ok: false, code: 'bad-request', message: 'A reply is already running.' };
    }

    const messages = this.state.messages.map((message) =>
      message.id === failed.id ? { ...message, failed: undefined } : message,
    );
    this.set({
      messages,
      transcript: this.rebuildTranscriptFrom(this.state.toolCalls, messages),
      running: true,
      error: undefined,
      status: 'connecting',
    });

    const result = await this.connection.send({
      type: 'send-message',
      agentId: this.agentId,
      chatId: this.chatId,
      text: failed.content,
      // Stage 3c item 2: a failed message that carried attachments replays
      // them — the references are already stored, so the replay is exact.
      ...(failed.attachments !== undefined && failed.attachments.length > 0
        ? { attachments: failed.attachments }
        : {}),
    });
    // Surface a failed result in the UI instead of returning it silently.
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 3c item 2: queue one stored attachment reference for the NEXT
   * message. The reference came from the main process (the renderer never
   * holds the bytes past the save), so the queue is references only.
   */
  addPendingAttachment(ref: AttachmentRefUi): void {
    this.set({ pendingAttachments: [...this.state.pendingAttachments, ref] });
  }

  /** Stage 3c item 2: drop one queued reference (the chip's remove button). */
  removePendingAttachment(name: string): void {
    this.set({
      pendingAttachments: this.state.pendingAttachments.filter((ref) => ref.name !== name),
    });
  }

  /**
   * Stop everything (stage 2a item 3).
   *
   * When the shell supplies an emergency-stop path (the desktop main process),
   * this uses it: the main process posts `stop-all` to the core directly, so
   * EVERY running turn in EVERY chat is aborted and every pending approval is
   * cancelled — the same path the control socket (`kleio --stop`) and the tray
   * Stop item use. It does not need approval from any other component.
   *
   * When no such path exists (tests, a headless host), it falls back to the
   * per-chat `stop` command, which only stops this chat's reply.
   */
  async stop(): Promise<CommandResult> {
    if (this.emergency) {
      const stopped = await this.emergency.emergencyStop();
      if (stopped) {
        // The core aborted every turn; the `turn-finished` (reason `stopped`)
        // events will arrive and settle the state. Reflect the stop locally
        // right away so the UI does not stay "running" while they travel.
        this.set({ running: false, status: 'stopped' });
        return { ok: true };
      }
      // The emergency path failed: fall through to the per-chat stop so the
      // user still gets the old behaviour rather than a dead button.
    }
    const result = await this.connection.send({
      type: 'stop',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2a: answer a pending approval request. Sends the `answer-approval`
   * command with the decision and optional note.
   *
   * Stage 2a defect 2: a DEFER does NOT remove the banner. Per DESIGN.md §7 and
   * the core's `answer()`, `defer` leaves the request PENDING — it is neither
   * approved nor denied, and the user must still be able to see and re-answer
   * it. Dropping the banner on any `ok` result made a deferred request
   * invisible forever, which is worse than one the user can see: a safety-
   * relevant action the user cannot see.
   *
   * Stage 2b fix 3 (decision 009): a DEFERRED request is shown with a Dismiss
   * button only. `dismiss` DOES remove the banner: the core drops the pending
   * request at that instant (resolving its caller with a "not run" outcome), so
   * there is nothing left to show. `approve` and `deny` remove it too, because
   * the core resolves and forgets those requests at that instant; the core's own
   * events (`approval-cancelled`, `approval-expired`) remain the authoritative
   * reconciliation if it ever disagrees.
   */
  async answerApproval(
    requestId: string,
    decision: 'approve' | 'deny' | 'defer' | 'dismiss',
    note?: string,
  ): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'answer-approval',
      agentId: this.agentId,
      chatId: this.chatId,
      requestId,
      decision,
      ...(note !== undefined && note.length > 0 ? { note } : {}),
    });

    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }

    // A defer keeps the request pending in the core, so the banner stays and
    // remains re-answerable. The core re-emits `approval-requested` for it
    // (see `approvals.ts`), which this store applies in place — the deadline and
    // pause state stay the core's, and the note draft the user typed is kept.
    if (decision === 'defer') {
      return result;
    }

    const updated = this.state.pendingApprovals.filter(
      (approval) => approval.requestId !== requestId,
    );
    this.set({ pendingApprovals: updated });
    return result;
  }

  /**
   * Stage 2a: update the note draft for a pending approval. Called by the UI
   * as the user types in the response-note field.
   */
  updateApprovalNote(requestId: string, note: string): void {
    const updated = this.state.pendingApprovals.map((approval) =>
      approval.requestId === requestId ? { ...approval, note } : approval,
    );
    this.set({ pendingApprovals: updated });
  }

  /**
   * Stage 2a gap fix: ask the CORE to pause the countdown for a pending
   * approval. The UI detects focus/hover and sends this command; the core owns
   * the deadline, the pause state and the actual timer, so the UI never does
   * countdown arithmetic and never defers on expiry. The core re-emits
   * `approval-requested` with the new deadline and pause state, which this
   * store applies (see `applyEvent`).
   *
   * An unknown/already-resolved id is a returned error result from the core,
   * never a crash; it is surfaced as a failure like any other command result.
   */
  async pauseApprovalTimer(requestId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'pause-approval-timer',
      agentId: this.agentId,
      chatId: this.chatId,
      requestId,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2a gap fix: ask the CORE to resume a paused countdown. The core
   * restores the remaining budget captured at pause and re-arms the expiry
   * timer. As with pause, the UI sends the command and renders whatever the
   * core reports back — it owns no timer state.
   */
  async resumeApprovalTimer(requestId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'resume-approval-timer',
      agentId: this.agentId,
      chatId: this.chatId,
      requestId,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 3b item 6: edit a USER message in place. The core replaces the
   * message and DELETES every row after it (decision 039's group semantics,
   * superseded by decision 043 on ADDRESSING), so the local view must drop
   * everything after the edited message too.
   *
   * Decision 043: addressing is by the message's STORED row id. `rowId` is
   * `messages.id`; an unknown id is an error the core returns and this store
   * records — nothing changes. There is no position addressing left anywhere.
   *
   * Returns the command result so a caller can react to a refusal.
   */
  async editMessage(rowId: string, content: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'edit-message',
      agentId: this.agentId,
      chatId: this.chatId,
      messageId: rowId,
      content,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    await this.load();
    return result;
  }

  /**
   * Decision 044 (Part A item A1): delete ONE message. The core removes the
   * addressed message and nothing else — every message before and after it
   * stays — expanding to the whole tool step when the message is part of one
   * (no call or result orphaned) and to all candidates when it is a swiped
   * reply. The local view reloads from the core — the core is the source of
   * truth for what the deletion removed.
   *
   * Decision 043: addressed by the message's STORED row id; an unknown id is
   * an error and changes nothing.
   */
  async deleteMessage(rowId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'delete-message',
      agentId: this.agentId,
      chatId: this.chatId,
      messageId: rowId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    await this.load();
    return result;
  }

  /**
   * Decision 044 (Part A item A2): "Delete from here" — a SEPARATE action with
   * its own confirmation. The core removes the addressed message and every
   * message after it (what `delete-message` did before decision 044), expanded
   * over tool groups. Edit and regenerate keep their current behaviour.
   *
   * Decision 043: addressed by the message's STORED row id; an unknown id is
   * an error and changes nothing.
   */
  async deleteFromHere(rowId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'delete-from-here',
      agentId: this.agentId,
      chatId: this.chatId,
      messageId: rowId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    await this.load();
    return result;
  }

  /**
   * Stage 3b item 6: "Regenerate from here". Discards every message after the
   * addressed one and re-runs the turn from it. The confirmation dialog is the
   * VIEW's job (the store only performs what the user confirmed); the core
   * truncates, and this re-sends the addressed message so the model replies
   * again. Rewinding never undoes anything on the computer.
   *
   * Decision 043: addressed by the message's STORED row id; an unknown id is
   * an error and changes nothing.
   */
  async regenerateFrom(rowId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'regenerate-from',
      agentId: this.agentId,
      chatId: this.chatId,
      messageId: rowId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    await this.load();
    return result;
  }

  /**
   * Stage 3b item 7: "Branch from here". Copies every stored message up to and
   * including the addressed one into a NEW top-level chat with a "branched
   * from" note; no approvals or terminals carry over (decision 039). The new
   * chat's id is allocated by the core through `create-chat` semantics; this
   * store generates a fresh id and lets the panel list the new chat through
   * the `chats-changed` event the core emits.
   *
   * Decision 043: addressed by the message's STORED row id; an unknown id is
   * an error and changes nothing (no branch is created).
   */
  async branchFrom(rowId: string): Promise<CommandResult> {
    const newChatId = this.newId('branch');
    const result = await this.connection.send({
      type: 'branch-from',
      agentId: this.agentId,
      chatId: this.chatId,
      messageId: rowId,
      newChatId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    return result;
  }

  /**
   * Stage 3b fix pass (decision 042): regenerate the latest assistant reply
   * as a NEW swipe candidate. The core stores the old reply as an inactive
   * candidate and the new one as the active one; the groups arrive on the
   * command result and are applied to the state (the view re-renders the
   * `‹ n/m ›` arrows from them). The transcript reloads from the core so the
   * reply text matches what is stored.
   *
   * Decision 043: the reply is addressed by its STORED row id; an unknown id
   * is an error and changes nothing.
   */
  async swipeRegenerate(rowId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'swipe-regenerate',
      agentId: this.agentId,
      chatId: this.chatId,
      messageId: rowId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    if ('swipeGroups' in result) {
      this.set({ swipeGroups: result.swipeGroups });
    }
    await this.load();
    return result;
  }

  /**
   * Stage 3b fix pass (decision 042): switch the active candidate of a swipe
   * group. The target becomes active, the others inactive; the groups arrive
   * on the command result. The transcript reloads from the core so the
   * rendered reply matches the active candidate.
   */
  async swipeSwitch(groupId: string, targetId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'swipe-switch',
      agentId: this.agentId,
      chatId: this.chatId,
      groupId,
      targetId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    if ('swipeGroups' in result) {
      this.set({ swipeGroups: result.swipeGroups });
    }
    await this.load();
    return result;
  }

  /**
   * Stage 3b fix pass (item 3): set the markdown/raw toggle for a message.
   * The core is the single holder (the `markdown_toggle` column), so this
   * sends the `set-markdown-toggle` command and reloads from the core so the
   * rendered state matches what is stored.
   *
   * Decision 043: the message is addressed by its STORED row id, and the local
   * map is keyed by that same id — there is no position key anywhere. An
   * unknown id is an error the core returns and this store records; the local
   * map is left untouched.
   */
  async setMarkdownToggle(rowId: string, showRaw: boolean): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'set-markdown-toggle',
      agentId: this.agentId,
      chatId: this.chatId,
      messageId: rowId,
      showRaw,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    // Optimistically apply the toggle locally under the SAME row id the command
    // carried, then reload from the core so the state matches what is stored
    // (the core is the single source).
    this.set({ markdownToggles: { ...this.state.markdownToggles, [rowId]: showRaw } });
    await this.load();
    return result;
  }

  /** Load settings and current state from the core. */
  async load(): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'get-state',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    // Only the get-state result carries `history` and `running`.
    if (result.ok && 'history' in result) {
      // Pre-Part-2a fix: the saved model must stay selected and visible even
      // when the server's list is empty or does not contain it. The store's
      // `models` is the server's list; the form adds the saved model to the
      // dropdown when it is missing (marked "not in the server's list"). The
      // probe status is derived from what the last probe actually found — a
      // get-state with no probe yet stays 'unchecked'.
      this.set({
        config: result.config,
        connectionState: result.state,
        models: result.state.models,
        running: result.running,
        ...(result.state.reachable ? { probeStatus: 'reachable' as const } : {}),
      });
      // Stage 3a item 2: hydrate the transcript from the STORED history.
      // The stored order IS the conversation order (seq), so this replaces
      // the stage-2e anchoring for the restored path; the live event path
      // keeps its anchoring rebuild untouched. A chat that has never run a
      // turn stores an empty history, which hydrates to an empty transcript
      // — the honest "nothing yet" state.
      //
      // Stage 3a item 3 (decision 032): the `incomplete` indices (stored
      // rows a hard kill cut short) and the recovery notice travel on the
      // same result; both are optional, so an older core's result simply
      // marks nothing and says nothing.
      //
      // Stage 4 follow-up item 4: the stored causes ride the same result, so
      // the marker text says what happened and survives a reopen.
      this.hydrateFromHistory(
        result.history,
        'incomplete' in result ? result.incomplete : [],
        'incompleteCauses' in result ? result.incompleteCauses : [],
      );
      // Stage 3a item 4 (decision 033): the persisted working folder rides
      // the same result. Applied ONLY when present — an absent field means
      // the chat never set one, and the store keeps showing nothing (never a
      // guessed default). The event path keeps its own announcement.
      //
      // Stage 3b fix pass (decision 042): the stored swipe groups ride the
      // same result — the honest "nothing swiped" state when the field is
      // absent (an older core). The view renders the arrows from them.
      //
      // Stage 3b fix pass (item 3): the per-message markdown/raw toggles ride
      // the same result, keyed by 1-based position (decision 039). Absent
      // (or empty) means no message has a preference — the honest default.
      this.set({
        recoveryNotice: 'recovery' in result ? result.recovery : undefined,
        ...('workingFolder' in result ? { workingFolder: result.workingFolder } : {}),
        swipeGroups: 'swipeGroups' in result ? result.swipeGroups : [],
        markdownToggles: normalizeMarkdownToggles(result),
        // Stage 4b item 5: the stored pins ride the same result — the honest
        // "nothing pinned" state when the field is absent.
        contextPins: 'contextPins' in result ? result.contextPins : [],
      });
      // Stage 3e fix pass (item 2): the chat's state rides its own command —
      // `get-chat-state` is the single holder, so the state is read on load.
      // The header chip reads `chatState` and renders "Normal" or the active
      // states joined.
      void this.loadChatState();
      // Stage 3e item 5: the away queue rides its own command — the chat's
      // stored rows ARE the source, so the list is re-read on load.
      void this.loadQueuedApprovals();
      // Stage 4 follow-up item 3: probe the saved connection now, so the
      // capability badges fill on window open instead of staying "unknown"
      // until Settings is opened. Fire-and-forget: the window is never
      // delayed by it, and a probe of an unreachable server only sets
      // probeStatus — it never breaks the load.
      this.probeSaved();
    } else if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /** Save settings. Blank fields are already omitted by the form. */
  async saveConfig(config: ConnectionConfig): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'set-connection',
      agentId: this.agentId,
      chatId: this.chatId,
      config,
    });
    if (result.ok && 'state' in result) {
      this.set({
        config: result.config,
        connectionState: result.state,
        models: result.state.models,
      });
    } else if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 4 follow-up item 3: probe the SAVED connection without a draft, so
   * the badges (vision / audio) and the model list fill on window open and
   * after switching chats — not only when Settings is opened. The result
   * arrives through the command result AND (when the core probes in the
   * background) through the `connection-changed` event; both paths swap the
   * same state in, so neither can clobber the other.
   *
   * Never awaited by the caller: a probe that fails leaves `probeStatus` at
   * 'unreachable' and the window keeps working (the item's rule — an
   * unreachable server must not break startup).
   */
  probeSaved(): void {
    this.set({ probeStatus: 'checking' });
    void this.testConnection();
  }

  /**
   * Probe a connection. `config` is the DRAFT the settings form holds, so the
   * probe describes what the user typed rather than what was saved (stage 1.6
   * item 1). Omit it to probe the saved settings.
   *
   * The store's own `config` is deliberately NOT updated here: only Save
   * changes what chat uses. `connectionState` and `models` do move, because
   * they describe the last probe.
   */
  async testConnection(config?: ConnectionConfig): Promise<CommandResult> {
    // Pre-Part-2a fix: a probe in flight is a visible state, and the probe must
    // never clear the saved model (that is the form's job — the draft is what
    // the select holds; nothing here touches `config` or `models` on failure).
    this.set({ probeStatus: 'checking' });
    const result = await this.connection.send({
      type: 'test-connection',
      agentId: this.agentId,
      chatId: this.chatId,
      ...(config ? { config } : {}),
    });
    if (result.ok && 'state' in result) {
      this.set({
        connectionState: result.state,
        models: result.state.models,
        probeStatus: result.state.reachable ? 'reachable' : 'unreachable',
      });
    } else if (!result.ok) {
      this.recordFailure(result);
      this.set({ probeStatus: 'unreachable' });
    }
    return result;
  }

  async listModels(): Promise<string[]> {
    const result = await this.connection.send({
      type: 'list-models',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (result.ok && 'models' in result) {
      this.set({ models: result.models });
      return result.models;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return [];
  }

  /**
   * Stage 2c item 4 (decision 016): catch up on this chat's terminals — the
   * tab strip's list path. Called on mount (and after a reconnect) so a
   * window that opened AFTER the agent opened terminals still shows them.
   * The core's list REPLACES the UI's (a terminal the core no longer holds
   * is gone), and the rendered cursor is preserved per terminal.
   *
   * A failure is surfaced like any other command result; the tab strip keeps
   * whatever it had (an empty list is the honest answer for a chat with no
   * terminals, not an error).
   */
  async listTerminals(): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'terminal-list',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (result.ok && 'terminals' in result) {
      const terminals = applyTerminalList(this.state.terminals, result.terminals);
      // Keep the active tab when it still exists; otherwise select the first.
      const activeTerminalId =
        this.state.activeTerminalId !== undefined &&
        terminals.some((tab) => tab.terminalId === this.state.activeTerminalId)
          ? this.state.activeTerminalId
          : (terminals[0]?.terminalId ?? undefined);
      this.set({ terminals, activeTerminalId });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2c item 4: select a terminal tab. Pure UI state — the core never
   * decides which tab is shown.
   */
  setActiveTerminal(terminalId: string | undefined): void {
    this.set({ activeTerminalId: terminalId });
  }

  /**
   * Stage 2c item 4 (decision 013): send text the USER typed into a terminal
   * tab. The text travels as the `terminal-input` COMMAND and is written
   * straight to the pty — it is NEVER logged, NEVER put in an event and NEVER
   * stored in history. The store keeps nothing: no field, no listener, no
   * queue holds what was typed. A password typed during a sudo prompt rides
   * this path and cannot leak (decision 013/014; the sentinel test at the UI
   * level proves the store side).
   *
   * An empty string is not input and is refused locally (the protocol's
   * `text: z.string().min(1)` would refuse it anyway). An unknown or closed
   * terminal is an error result from the core, surfaced like any command.
   */
  async sendTerminalInput(terminalId: string, text: string): Promise<CommandResult> {
    if (text.length === 0) {
      return { ok: false, code: 'bad-request', message: 'Terminal input must not be empty' };
    }
    const result = await this.connection.send({
      type: 'terminal-input',
      agentId: this.agentId,
      chatId: this.chatId,
      terminalId,
      text,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2c item 4: ask the core to resize a terminal's pty to the tab's
   * new dimensions (the user resized the window or the tab strip). The core
   * owns the pty, so the resize is written there; the UI never touches a pty.
   */
  async resizeTerminal(terminalId: string, cols: number, rows: number): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'terminal-resize',
      agentId: this.agentId,
      chatId: this.chatId,
      terminalId,
      cols,
      rows,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2c item 6 (decision 018): set the chat's WORKING FOLDER — the
   * user-only `set-working-folder` command. The core VALIDATES the path
   * (exists + is a directory) before accepting it; a refusal is a returned
   * `{ok: false}` result, surfaced like any command failure, and changes
   * nothing. On success the core announces the new folder through the
   * `working-folder-changed` event (applied in `applyEvent`), so the store
   * does NOT set `workingFolder` here — the event is the single source.
   *
   * USER-ONLY (decision 018(f)): this is the UI's path to the command; the
   * model's tool calls travel through `tools.run`, a different channel with
   * no path to commands, so the agent cannot change the folder.
   */
  async setWorkingFolder(path: string): Promise<CommandResult> {
    if (path.trim().length === 0) {
      return { ok: false, code: 'bad-request', message: 'Working folder must not be empty' };
    }
    const result = await this.connection.send({
      type: 'set-working-folder',
      agentId: this.agentId,
      chatId: this.chatId,
      path: path.trim(),
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2c item 4 (decision 013/016): catch up a terminal whose tab opened
   * late — read the ring's bytes since the tab's rendered cursor and hand
   * them to the render feed (the same feed a `terminal-output` event uses),
   * so the pane renders the catch-up exactly like live output. `truncated`
   * from the result marks the honest gap: the pane re-renders from scratch.
   *
   * The store's cursor moves to the result's cursor (the position the UI has
   * now rendered), so a second catch-up asks for what comes next.
   */
  async readTerminal(terminalId: string): Promise<CommandResult> {
    const tab = this.state.terminals.find((entry) => entry.terminalId === terminalId);
    const cursor = tab?.cursor ?? 0;
    const result = await this.connection.send({
      type: 'terminal-read',
      agentId: this.agentId,
      chatId: this.chatId,
      terminalId,
      cursor,
    });
    if (result.ok && 'data' in result) {
      const terminals = this.state.terminals.map((entry) =>
        entry.terminalId === terminalId
          ? { ...entry, cursor: result.cursor, truncated: result.truncated }
          : entry,
      );
      this.set({ terminals });
      if (result.data.length > 0) {
        for (const listener of this.terminalOutputListeners) {
          try {
            listener({ terminalId, chunks: [result.data], truncated: result.truncated });
          } catch {
            // Best-effort (decision 013): see onTerminalOutput.
          }
        }
      }
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Mark the LAST user message as failed (stage 1.6 item 6). Returns the new
   * list, so the caller can set it in the same `set()` as the error banner —
   * one notification per event rather than two.
   *
   * Messages that streamed before the failure (the partial assistant reply the
   * UI was painting) are DROPPED from the list: the core does not persist them
   * either, so keeping them here would make the UI and the history disagree.
   * A stopped reply is NOT an error event, so its partial text is untouched —
   * the deliberate exception, in one place.
   */
  private markLastUserFailed(code: string, message: string, retryable: boolean): UiMessage[] {
    const kept = this.state.messages.filter((entry) => entry.role === 'user' || !entry.streaming);
    let marked = false;
    return kept.map((entry) => {
      if (marked || entry.role !== 'user') return entry;
      // Only the LAST user message can own the failure: an earlier one already
      // has its own (possibly resolved) outcome.
      marked = true;
      return { ...entry, failed: { code, message, retryable } };
    });
  }

  /**
   * Record a failed CommandResult the same way an 'error' event is applied, so
   * ChatView's error banner shows it (App.tsx discards the returned results).
   *
   * Item 4 (the real-window follow-up): a command failure does NOT replace an
   * error that is already on the banner. The database-open failure arrives as
   * an 'error' event (the REAL reason — a newer schema names ./kleio.sh
   * update); the store's own startup commands (get-state, list-chats) then
   * fail against the dead database and would otherwise replace it with the
   * generic "Chat management needs the database" notice — masking the reason
   * the user needs. An 'error' EVENT stays authoritative over the command
   * failures that follow it; a later event still replaces whatever is shown.
   */
  private recordFailure(result: { code: string; message: string }): void {
    if (this.state.error !== undefined) return;
    this.set({
      error: { code: result.code, message: result.message, retryable: false },
      // Only clear `running` when a turn was in flight; a failed settings
      // command must not fake an idle turn state.
      ...(this.state.running ? { running: false } : {}),
    });
  }

  clearError(): void {
    this.set({ error: undefined });
  }

  reset(): void {
    this.set({
      messages: [],
      running: false,
      status: 'idle',
      error: undefined,
      toolCalls: [],
      transcript: [],
      // Stage 2c item 4: a reset clears the transcript, not the terminals —
      // the shells outlive a chat reset (DESIGN.md addendum: shells stay
      // open). The tab strip keeps showing them.
      //
      // Stage 3b fix pass: a reset clears the swipe groups and markdown
      // toggles too — the honest "nothing swiped / no preference" state.
      swipeGroups: [],
      markdownToggles: {},
    });
  }

  /**
   * Stage 2d item 2: load the stored Always/Never rules from the core. The
   * result is the same list `list-rules` answers with; the settings page
   * renders it. An empty list is the honest answer for "no rules yet" — the
   * same "empty is not an error" rule as `terminal-list`.
   */
  async loadRules(): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'list-rules',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (result.ok && 'rules' in result) {
      this.set({ rules: result.rules });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2d item 2: create an Always/Never rule. The words are what the user
   * edited in the banner's "Always" dialog BEFORE saving (DESIGN.md §7: "Show
   * and allow editing the rule before saving") — the UI never saves the raw
   * suggestion untouched without showing it. The result carries the new
   * snapshot; a refusal (empty words, duplicate) is an error result.
   */
  async createRule(input: {
    words: string[];
    decision: 'always' | 'never';
    tool: string;
  }): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'create-rule',
      agentId: this.agentId,
      chatId: this.chatId,
      words: input.words,
      decision: input.decision,
      tool: input.tool,
    });
    if (result.ok && 'rules' in result) {
      this.set({ rules: result.rules });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2d item 2: edit a rule's words and/or decision. The settings page
   * shows the rule and lets the user change it before this is sent — the same
   * "show and allow editing before saving" rule as creation.
   */
  async editRule(
    id: string,
    input: { words?: string[]; decision?: 'always' | 'never' },
  ): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'edit-rule',
      agentId: this.agentId,
      chatId: this.chatId,
      id,
      ...(input.words !== undefined ? { words: input.words } : {}),
      ...(input.decision !== undefined ? { decision: input.decision } : {}),
    });
    if (result.ok && 'rules' in result) {
      this.set({ rules: result.rules });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 2d item 2: delete a rule. The settings page's "Remove" button.
   */
  async deleteRule(id: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'delete-rule',
      agentId: this.agentId,
      chatId: this.chatId,
      id,
    });
    if (result.ok && 'rules' in result) {
      this.set({ rules: result.rules });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 4a item 5: load the memories for the Memory page. The core is the
   * single holder; an empty list is the honest "no memories yet".
   */
  async loadMemories(): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'list-memories',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (result.ok && 'memories' in result) {
      this.set({ memories: result.memories });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 4a item 5: search the memories. The hits (with snippets) swap into
   * `memoryHits`; an empty result is the honest "nothing found".
   */
  async searchMemories(
    query: string,
    options: { scope?: 'global' | 'agent'; core_only?: boolean; limit?: number } = {},
  ): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'search-memories',
      agentId: this.agentId,
      chatId: this.chatId,
      query,
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      ...(options.core_only !== undefined ? { core_only: options.core_only } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    if (result.ok && 'memoryHits' in result) {
      this.set({ memoryHits: result.memoryHits });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 4a item 5: save one memory from the Memory page. The result carries
   * the stored row; the page then reloads the full list so every view shows
   * the same thing the core holds.
   */
  async saveMemory(input: {
    content: string;
    subject: string;
    scope?: 'global' | 'agent';
    core?: boolean;
  }): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'save-memory',
      agentId: this.agentId,
      chatId: this.chatId,
      content: input.content,
      subject: input.subject,
      ...(input.scope !== undefined ? { scope: input.scope } : {}),
      ...(input.core !== undefined ? { core: input.core } : {}),
    });
    if (result.ok) {
      await this.loadMemories();
    } else {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 4a item 5: edit one memory. Content and/or subject. The page reloads
   * the full list after a successful edit.
   */
  async editMemory(
    id: string,
    input: { content?: string; subject?: string; core?: boolean },
  ): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'edit-memory',
      agentId: this.agentId,
      chatId: this.chatId,
      id,
      ...(input.content !== undefined ? { content: input.content } : {}),
      ...(input.subject !== undefined ? { subject: input.subject } : {}),
      ...(input.core !== undefined ? { core: input.core } : {}),
    });
    if (result.ok) {
      await this.loadMemories();
    } else {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 4a item 5: delete one memory. The page reloads the full list after.
   */
  async deleteMemory(id: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'delete-memory',
      agentId: this.agentId,
      chatId: this.chatId,
      id,
    });
    if (result.ok) {
      await this.loadMemories();
    } else {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 4a item 5: mark one memory core (or unmark it). Rides the edit
   * command — the core flag is an editable field like content and subject.
   */
  async markMemoryCore(id: string, core: boolean): Promise<CommandResult> {
    return this.editMemory(id, { core });
  }

  /**
   * Stage 4a item 5: promote one memory to global scope.
   */
  async makeMemoryGlobal(id: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'make-memory-global',
      agentId: this.agentId,
      chatId: this.chatId,
      id,
    });
    if (result.ok) {
      await this.loadMemories();
    } else {
      this.recordFailure(result);
    }
    return result;
  }

  // ---- Stage 3a item 5 (decision 034): chat management ----

  /**
   * Load the chat list. The result carries the flat entries (the panel
   * groups by `parentId`) and the last-open chat id (the chat the app
   * reopens on the next start). An empty list is the honest "no chats yet".
   */
  async loadChats(): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'list-chats',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (result.ok && 'chats' in result) {
      this.set({
        chats: result.chats,
        ...('lastOpenChatId' in result ? { lastOpenChatId: result.lastOpenChatId } : {}),
      });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Create a chat lazily: the core allocates an id and writes NOTHING (no
   * empty chats saved — the row appears on the first stored write, decision
   * 034(b)). The returned id is the chat's identity; the panel adds it to the
   * list when the first `chats-changed` event arrives (or on the next
   * `loadChats`).
   *
   * Stage 3b fix pass (item 5): creating a chat also SWITCHES THE VIEW to it —
   * the store's anchor moves, the visible transcript/approvals/notices/tool
   * lines/swipe groups/toggles/notice are CLEARED (a brand-new chat has none
   * of them, and leaving the old chat's on screen is exactly the bug report:
   * "'+ New' appears to do nothing"), and the chat is marked as a DRAFT so the
   * panel can render a highlighted row for it.
   *
   * What it does NOT do: touch a running turn. A turn in flight belongs to its
   * own chat and keeps running (the core owns the turn, not this store); its
   * events are routed by the chat's own sink and land in that chat when it is
   * opened again.
   */
  async createChat(
    newChatId: string,
    parentId?: string,
    title?: string,
    temporary?: boolean,
  ): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'create-chat',
      agentId: this.agentId,
      chatId: this.chatId,
      newChatId,
      ...(parentId !== undefined ? { parentId } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(temporary === true ? { temporary: true } : {}),
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    // Stage 3a item 10 (bug fix): creating a chat SWITCHES to it. The core
    // allocates the id and writes nothing (lazy), but the caller's intent is
    // unambiguous — a chat was just created, and the next message belongs to
    // it. Without this the store keeps sending to the OLD chatId and the new
    // chat never receives a message (the row stays lazy and never appears).
    if (result.ok && 'chatId' in result && typeof result.chatId === 'string') {
      this.chatId = result.chatId;
      // Item 5: the view follows the anchor. A new chat shows an EMPTY
      // transcript, no approvals, no notices and no tabs of the old chat —
      // the honest state of a chat that has never run a turn.
      this.clearVisibleChat();
      // Stage 3e item 7: a TEMPORARY chat is marked so the view renders the
      // "Temporary" label, the "Keep this chat" button and the one-per-chat
      // non-local warning. The flag is the core's answer, not a guess.
      const isTemporary = temporary === true && 'temporary' in result && result.temporary === true;
      if (isTemporary) {
        this.set({ temporaryChatId: result.chatId, tempWarningShown: false });
      } else if (this.state.temporaryChatId !== undefined) {
        // Switching to a stored chat clears any temporary marker.
        this.set({ temporaryChatId: undefined, tempWarningShown: false });
      }
      // The attachment id follows the anchor too: the shell must save the new
      // chat's files under the id the next send carries (stage 3c item 2).
      this.set({ draftChatId: result.chatId, commandChatId: this.chatId });
    }
    return result;
  }

  /**
   * Stage 3e item 7: "Keep this chat" — promote the current temporary chat
   * into the database. The command copies the in-memory history into the
   * database under the same chat id; after it the chat is an ordinary stored
   * chat and the temporary marker is cleared (the label and the button go
   * with it). The queued approvals are NOT promoted (they died with the
   * chat's temporary life; the user simply asks again).
   */
  async keepChat(chatId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'keep-chat',
      agentId: this.agentId,
      chatId,
    });
    if (result.ok) {
      this.set({ temporaryChatId: undefined, tempWarningShown: false });
      // The promoted chat now has a row: refresh the list so the panel shows
      // it as a normal chat (the `chats-changed` event also does this, but a
      // direct refresh makes the button feel instant).
      void this.loadChats();
    } else {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 3e item 7: the flag that hides the non-local-provider warning for
   * the current temporary chat (once per chat, by design). Nothing sets it
   * automatically any more — the view used to call this on first render,
   * which removed the warning after one painted frame (stage 3e fix); the
   * store now records the mark only when a caller explicitly asks, so the
   * warning stays visible for the chat until something marks it shown.
   */
  markTempWarningShown(): void {
    if (this.state.tempWarningShown) return;
    this.set({ tempWarningShown: true });
  }

  /**
   * Stage 3b fix pass (item 5): the per-chat fields that belong to the
   * PREVIOUS chat and must not be shown for a chat that has none. Extracted
   * from `createChat` so the list of "what leaves the view on a switch" lives
   * in exactly one place — the same fields `hydrateFromHistory` replaces.
   *
   * `running` is deliberately NOT cleared here: a turn in another chat keeps
   * running and this chat's own state must not claim it is busy. The store's
   * `running` describes the anchored chat, and a brand-new chat is idle.
   */
  private clearVisibleChat(): void {
    this.set({
      messages: [],
      toolCalls: [],
      transcript: [],
      pendingApprovals: [],
      terminals: [],
      activeTerminalId: undefined,
      workingFolder: undefined,
      recoveryNotice: undefined,
      swipeGroups: [],
      markdownToggles: {},
      lastUsage: undefined,
      running: false,
      status: 'idle',
      error: undefined,
    });
  }

  /**
   * Open a chat: load its history (the get-state shape), record it as the
   * last-open chat, clear its unread badge, AND put that chat's transcript in
   * the store.
   *
   * Amendment (stage 3b fix pass item 5 / the carried-over UI gap, recorded in
   * docs/decisions/034-chat-management.md): the original decision said the
   * store does NOT swap the transcript here because "the caller decides when
   * to switch the visible chat". That left a real defect — `App.openChat`
   * never called `load()` after switching, so the RENDERED transcript stayed
   * on the OLD chat and a chat switch looked like it did nothing. The user's
   * item 5 requires the old chat's view to leave and come back intact, so the
   * swap now happens HERE, where the loaded state already is: the result of
   * `open-chat` IS the get-state shape for the chat being opened, so
   * hydrating from it is the same path `load()` takes.
   *
   * The caller still owns WHICH chat is visible (`App.activeChatId`); what it
   * no longer has to do is re-read the state afterwards.
   */
  async openChat(chatId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'open-chat',
      agentId: this.agentId,
      chatId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    // Stage 3a item 10 (bug fix): opening a chat SWITCHES the store's anchor
    // to it. The caller (App.openChat) sets the visible chat, but the store's
    // own `chatId` anchors every subsequent command — without this the next
    // message, stop, approval answer and terminal command would still go to
    // the OLD chat (the same bug createChat had, the same fix).
    this.chatId = chatId;
    // Item 5: opening a chat also clears the draft marker — the chat being
    // opened is a stored one (or at least not the draft the user abandoned).
    // This is what makes an abandoned draft VANISH from the UI: no phantom
    // empty chat is left selected, and there is no row to clean up because
    // nothing was ever written. The attachment id follows the anchor: the
    // shell saves this chat's files under the id its commands carry.
    this.set({ draftChatId: undefined, commandChatId: this.chatId });
    // The carried-over gap: the opened chat's transcript REPLACES the visible
    // one, exactly as `load()` does for the anchored chat. An empty history
    // (a chat that never ran a turn) hydrates to an EMPTY transcript — the
    // honest "nothing yet" state, which is also what "+ New" shows.
    if ('history' in result) {
      // Stage 4 follow-up item 4: the same cause list on the open path.
      this.hydrateFromHistory(
        result.history,
        'incomplete' in result ? result.incomplete : [],
        'incompleteCauses' in result ? result.incompleteCauses : [],
      );
      this.set({
        running: result.running,
        config: result.config,
        connectionState: result.state,
        models: result.state.models,
        ...(result.state.reachable ? { probeStatus: 'reachable' as const } : {}),
        recoveryNotice: 'recovery' in result ? result.recovery : undefined,
        ...('workingFolder' in result ? { workingFolder: result.workingFolder } : {}),
        swipeGroups: 'swipeGroups' in result ? result.swipeGroups : [],
        markdownToggles: normalizeMarkdownToggles(result),
        // Stage 4b item 5: the opened chat's pins replace the visible ones.
        contextPins: 'contextPins' in result ? result.contextPins : [],
      });
      // Stage 3e fix pass (item 2): the opened chat's state replaces the
      // visible one — the chip must show the NEW chat's state, not the old one.
      void this.loadChatState();
      // Stage 3e item 5: the opened chat's queue replaces the visible one.
      void this.loadQueuedApprovals();
      // Stage 4 follow-up item 3: the opened chat's connection state replaces
      // the visible one, so probe the saved config again — the badges must
      // describe the model in use, not the previous chat's last probe.
      this.probeSaved();
    }
    return result;
  }

  /**
   * The id of the chat the store is anchored to. Exposed read-only so the UI
   * can tell "the visible chat IS this one" without inventing a second source
   * of truth (App owns the visible chat; this is the store's anchor).
   */
  get activeChatId(): string {
    return this.chatId;
  }

  /**
   * Stage 3b fix pass (item 5): mark the DRAFT chat — the not-yet-stored chat
   * "+ New" switched to. `undefined` clears the marker (the user opened a
   * stored chat, or the draft got its first message and is no longer a draft).
   *
   * This is UI state only. It writes NOTHING: no `chats` row, no `messages`
   * row (decision 034(b) — creation writes nothing, the row appears through
   * `ensureChat` on the first append), and it is not persisted, so a restart
   * never sees it.
   */
  setDraftChat(chatId: string | undefined): void {
    if (this.state.draftChatId === chatId) return;
    this.set({ draftChatId: chatId });
  }

  /** Rename a chat in place. A typed title is never overwritten (item 6). */
  async renameChat(chatId: string, title: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'rename-chat',
      agentId: this.agentId,
      chatId,
      title,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Regenerate the title (stage 3a item 6, decision 035; fix pass item 7,
   * decision 035 amendment). The core clears the stored title and re-runs the
   * title flow; the new title arrives via the chats-changed event, so the
   * store swaps chats wholesale. Fix pass item 7: the core REPLACES a typed
   * title too (the panel confirms first), and a failure is a QUIET INLINE
   * NOTICE (`state.titleNotice`), never the red error banner — title work is
   * background work (decision 035(c)) and the log stays loud through the
   * core's `onLog`, which the store never sees.
   */
  async regenerateTitle(chatId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'regenerate-title',
      agentId: this.agentId,
      chatId,
    });
    if (!result.ok) {
      this.set({ titleNotice: result.message });
    }
    return result;
  }

  /** Dismiss the quiet title-failure notice (item 7). */
  dismissTitleNotice(): void {
    if (this.state.titleNotice === undefined) return;
    this.set({ titleNotice: undefined });
  }

  /** Dismiss the turn notice from loop detection or invalid-arguments brake (stage 3D item 5). */
  dismissTurnNotice(): void {
    if (this.state.turnNotice === undefined) return;
    this.set({ turnNotice: undefined });
  }

  /** Pin / unpin a chat. */
  async pinChat(chatId: string, pinned: boolean): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'pin-chat',
      agentId: this.agentId,
      chatId,
      pinned,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /** Archive / unarchive a chat. */
  async archiveChat(chatId: string, archived: boolean): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'archive-chat',
      agentId: this.agentId,
      chatId,
      archived,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /** Trash / restore a chat. Trash is restorable (the purge is item 8). */
  async trashChat(chatId: string, trashed: boolean): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'trash-chat',
      agentId: this.agentId,
      chatId,
      trashed,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Delete a chat forever (messages and approvals cascade). No undo.
   *
   * Stage 3c item 2: the chat's attachment FILES go too — delete-forever
   * removes them, trash keeps them. The removal goes through the shell to the
   * main process (the renderer never writes files); it runs after the core's
   * delete succeeds, and a failed removal never fails the delete (the rows
   * are gone either way — the files are the residue, logged not raised).
   */
  async deleteChat(chatId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'delete-chat',
      agentId: this.agentId,
      chatId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    if (this.attachments !== undefined) {
      try {
        await this.attachments.removeChatAttachments(chatId);
      } catch {
        // The rows are gone; a leftover file is residue, not a failure.
      }
    }
    return result;
  }

  /**
   * Stage 4 follow-up item 6: empty the WHOLE trash — every trashed chat,
   * any age. The core deletes exactly the trashed rows and answers with the
   * count; the command itself removes the chat-list rows, so this only
   * refreshes the list. The attachment files are NOT removed here: the core
   * never learns which chat a file belongs to when deleting a whole trash,
   * and `deleteChat` removes one chat's files only when that chat's own
   * delete succeeded. An orphan file is residue the user can clean up;
   * silently deleting files for chats the user may still want would be worse.
   */
  async emptyTrash(): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'empty-trash',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (result.ok) {
      void this.loadChats();
    } else {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 3a item 7 (decision 036): search the stored history. The core's
   * FTS5 index is the single source — this is a command, never a local scan.
   * The result swaps `searchResults`; an empty result is the honest "nothing
   * found" and is stored as such (never an error).
   */
  async search(
    query: string,
    options: { includeToolOutput?: boolean; includeArchived?: boolean; limit?: number } = {},
  ): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'search',
      agentId: this.agentId,
      chatId: this.chatId,
      query,
      ...(options.includeToolOutput !== undefined
        ? { includeToolOutput: options.includeToolOutput }
        : {}),
      ...(options.includeArchived !== undefined
        ? { includeArchived: options.includeArchived }
        : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    if (result.ok && 'hits' in result) {
      this.set({ searchResults: result.hits });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 3e item 5: the chat's away queue. The core is the single holder
   * (the stored approvals rows with status `queued`), so the list is a
   * command — never a local cache. Called on load and on chat open; the
   * `approval-queued` event keeps the live list in step meanwhile.
   */
  async loadQueuedApprovals(): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'list-queued-approvals',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (result.ok && 'queued' in result) {
      this.set({ queuedApprovals: result.queued });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 3e item 5: drop one queued request. The row goes in the core; the
   * entry leaves the visible list when the core confirms. An unknown id is
   * the core's error result, surfaced like any command failure — the list is
   * left alone, because the core is the single holder.
   */
  async dismissQueuedApproval(requestId: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'dismiss-queued-approval',
      agentId: this.agentId,
      chatId: this.chatId,
      requestId,
    });
    if (result.ok) {
      this.set({
        queuedApprovals: this.state.queuedApprovals.filter(
          (queued) => queued.requestId !== requestId,
        ),
      });
      return result;
    }
    this.recordFailure(result);
    return result;
  }

  /**
   * Stage 3e fix pass (item 2): the chat's state. The core is the single
   * holder (the stored `chats` row columns), so the state is a command —
   * never a local cache. Called on load and on chat open; the `chats-changed`
   * event with `reason: 'state'` keeps the live state in step meanwhile.
   *
   * The header chip reads `chatState` and renders "Normal" or the active
   * states joined, coloured when any is on. Clicking the chip toggles through
   * `setChatState` (the same command the slash commands use).
   */
  async loadChatState(): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'get-chat-state',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (result.ok && 'chatState' in result) {
      this.set({ chatState: result.chatState });
      return result;
    }
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }

  /**
   * Stage 3e fix pass (item 2): set the chat's state (the header chip's
   * toggles). The core is the single holder; the result carries the state AS
   * STORED, so the chip shows it without a second read. A temporary chat
   * toggles its in-memory state — no row is created.
   */
  async setChatState(state: ChatStateWire): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'set-chat-state',
      agentId: this.agentId,
      chatId: this.chatId,
      state,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    if ('chatState' in result) {
      this.set({ chatState: result.chatState });
    }
    return result;
  }

  /**
   * Stage 4b item 5: replace the chat's context pins — the whole list, not a
   * delta (the core is the single holder: `chats.context_pinned_json`). The
   * result carries the pins AFTER the write, so the panel shows them without
   * a second read. A failed result is surfaced like every other command.
   */
  async setContextPins(pins: ContextPin[]): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'set-context-pins',
      agentId: this.agentId,
      chatId: this.chatId,
      pins,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return result;
    }
    if ('pins' in result) {
      this.set({ contextPins: result.pins });
    }
    return result;
  }

  /**
   * Stage 4b fix pass item 4: ask the core for the breakdown of what the NEXT
   * model request will REALLY contain. The core computes it with the SAME code
   * that builds the request, so the panel's numbers and the wire never drift.
   * The result is returned (not stored): the panel holds it locally and
   * refreshes on open and on every message change.
   */
  async getContextBreakdown(): Promise<ContextBreakdownResult | undefined> {
    const result = await this.connection.send({
      type: 'get-context-breakdown',
      agentId: this.agentId,
      chatId: this.chatId,
    });
    if (!result.ok) {
      this.recordFailure(result);
      return undefined;
    }
    if ('breakdown' in result) return result;
    return undefined;
  }

  /**
   * Stage 4b fix pass item 4: the context panel's "remove from context" —
   * take ONE message out of what the NEXT request carries WITHOUT deleting it
   * from the history (the removal is a MARK the core's request builder reads;
   * a tool call goes together with its result). `undo` re-rides the message.
   */
  async removeFromContext(rowId: string, undo = false): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'remove-from-context',
      agentId: this.agentId,
      chatId: this.chatId,
      messageId: rowId,
      ...(undo ? { undo: true } : {}),
    });
    if (!result.ok) this.recordFailure(result);
    return result;
  }

  /**
   * Stage 3e fix pass (item 8): run a chat-state toggle command while a reply
   * is running. The command text goes through the SAME `send-message` path a
   * toggle typed between turns uses (the core dispatches it and never sends it
   * to the model), so the behaviour is identical mid-turn and between turns.
   *
   * Nothing about the running turn is touched: no stop command, no optimistic
   * user message, no `running`/`status` change, no attachment change. The
   * store's state only moves when the core's events arrive (the toggle note
   * and the `chats-changed` state event) — exactly as for a toggle typed while
   * idle. A failed result is surfaced as a failure, like every other command.
   */
  private async sendStateToggle(text: string): Promise<CommandResult> {
    const result = await this.connection.send({
      type: 'send-message',
      agentId: this.agentId,
      chatId: this.chatId,
      text,
    });
    if (!result.ok) {
      this.recordFailure(result);
    }
    return result;
  }
}
