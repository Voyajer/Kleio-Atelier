import './zod-env.js';

import { z } from 'zod';

import { connectionConfigSchema, connectionStateSchema } from './connection.js';
import {
  chatInfoSchema,
  chatStateSchema,
  commandSchema,
  queuedApprovalSchema,
  ruleSchema,
  searchHitSchema,
  swipeGroupSchema,
} from './commands.js';
import { memoryHitSchema, memorySchema } from './memory.js';
import { coreEventSchema } from './events.js';
import { chatMessageSchema, contextPinSchema } from './messages.js';

/**
 * Result envelopes. Commands are fire-and-forget for streaming (the reply arrives
 * as events); these are the synchronous answers to queries.
 */
export const okResultSchema = z.object({ ok: z.literal(true) });

/**
 * Stage 4 follow-up item 6: the answer to `empty-trash` — how many chats the
 * core deleted. Carries a `removed` key, so it must precede `okResultSchema`
 * in the command result union (the bugfix-5 lesson — most-specific-first, zod
 * unions strip unmatched keys).
 */
export const emptyTrashResultSchema = z.object({
  ok: z.literal(true),
  removed: z.number().int().min(0),
});
export type EmptyTrashResult = z.infer<typeof emptyTrashResultSchema>;

/**
 * Stage 4 follow-up item 4: one incomplete marker's stored cause. The index
 * addresses a message in the history; the cause says WHY the row is
 * incomplete — `stopped` (the user pressed Stop), `loop` (loop detection cut
 * it short) or absent when the writer never knew (the restart case, and
 * every row written before the cause column existed). Read from the stored
 * rows, so the UI's marker text survives a restart.
 */
export const incompleteCauseSchema = z.object({
  index: z.number().int().min(0),
  cause: z.enum(['stopped', 'loop']).optional(),
});

export type IncompleteCause = z.infer<typeof incompleteCauseSchema>;

export const settingsResultSchema = z.object({
  ok: z.literal(true),
  config: connectionConfigSchema,
  state: connectionStateSchema,
});

/**
 * The answer to `list-models`: the model ids, and nothing else.
 *
 * Stage 1.6 item 8 removed a `detectedContextSize` field that lived here. It was
 * dead — the only producer (`agent-service`'s `list-models` handler) returned
 * `{ok: true, models}`, and the detected size the UI reads comes from
 * `connectionStateSchema.detectedContextSize` on the connection STATE, a
 * different field on a different schema. A context size is probe output, so it
 * belongs on the state (decision 005), never on this result.
 */
/**
 * The answer to `list-models`: the model ids, and nothing else.
 *
 * Stage 1.6 item 8 removed a `detectedContextSize` field that lived here. It was
 * dead — the only producer (`agent-service`'s `list-models` handler) returned
 * `{ok: true, models}`, and the detected size the UI reads comes from
 * `connectionStateSchema.detectedContextSize` on the connection STATE, a
 * different field on a different schema. A context size is probe output, so it
 * belongs on the state (decision 005), never on this result.
 */
export const modelsResultSchema = z.object({
  ok: z.literal(true),
  models: z.array(z.string()),
});

/**
 * Stage 2c item 4 (decision 016): one terminal as the tab strip sees it.
 * Mirrors the core manager's `TerminalInfo` (packages/core/src/terminal/
 * manager.ts) field for field: id, cwd, running, lastExitCode, cursor,
 * sudoPromptPending, inputLocked. No typed input and no output text — those
 * travel on their own channels (decision 013).
 */
export const terminalInfoSchema = z.object({
  /** The terminal's id (the manager's `TerminalInfo.id`). */
  id: z.string().min(1),
  /** The chat this terminal belongs to. */
  chatId: z.string().min(1),
  /** The working folder the terminal was opened in. */
  cwd: z.string().min(1),
  /** True while the shell is running (not killed, not exited). */
  running: z.boolean(),
  /** The last exit code, when the shell ended. Null while running. */
  lastExitCode: z.number().nullable(),
  /** The ring's byte count (bytes produced so far). */
  cursor: z.number().int().nonnegative(),
  /** True while a sudo password prompt is pending (decision 014). */
  sudoPromptPending: z.boolean(),
  /** True while agent input is blocked (input lock). */
  inputLocked: z.boolean(),
});

/**
 * The answer to `terminal-list`: this chat's terminals, oldest first. An
 * empty array is the honest answer for a chat with no terminals (the same
 * "empty is not an error" rule as `list-models`).
 */
export const terminalListResultSchema = z.object({
  ok: z.literal(true),
  terminals: z.array(terminalInfoSchema),
});

/**
 * The answer to `terminal-read` (decision 016): the raw bytes since a
 * cursor, the current cursor, and whether the ring dropped anything older.
 * `truncated: true` means the client must re-render from scratch — the
 * bytes it asked for are gone (decision 013's honest gap).
 */
export const terminalReadResultSchema = z.object({
  ok: z.literal(true),
  /** The raw bytes (the tab's view — colours and all), since the cursor. */
  data: z.string(),
  /** The terminal's current cursor after this read. */
  cursor: z.number().int().nonnegative(),
  /** True when the ring dropped bytes older than the requested cursor. */
  truncated: z.boolean(),
});

/**
 * The answer to `list-rules`: the stored rules, in creation order. An empty
 * array is the honest answer for "no rules yet" (the same "empty is not an
 * error" rule as `terminal-list`).
 */
export const listRulesResultSchema = z.object({
  ok: z.literal(true),
  rules: z.array(ruleSchema),
});

/**
 * Stage 4a item 5: the answer to `list-memories` — every memory, newest first.
 * An empty array is the honest "no memories yet" (the same "empty is not an
 * error" rule as `list-rules`). The `memories` key discriminates it from
 * `okResult` (the bugfix-5 lesson: most-specific-first).
 */
export const listMemoriesResultSchema = z.object({
  ok: z.literal(true),
  memories: z.array(memorySchema),
});

/**
 * Stage 4a item 5: the answer to `search-memories` — the hits in rank order.
 * An empty array is the honest "nothing found". The `memoryHits` key
 * discriminates it from `okResult` and `searchResultSchema` (both carry
 * `hits`-like keys the union would otherwise squeeze).
 */
export const searchMemoriesResultSchema = z.object({
  ok: z.literal(true),
  memoryHits: z.array(memoryHitSchema),
});

/**
 * Stage 4a item 5: the answer to `save-memory`, `edit-memory` and
 * `make-memory-global` — the stored row after the operation, so the caller
 * shows it without a second read.
 */
export const memoryResultSchema = z.object({
  ok: z.literal(true),
  memory: memorySchema,
});

/**
 * Stage 3a item 5 (decision 034): the answer to `list-chats` — the flat chat
 * list (the panel groups by `parentId` itself). An empty array is the honest
 * answer for "no chats yet" (the same "empty is not an error" rule as
 * `list-rules` and `terminal-list`). `lastOpenChatId` rides along: the chat
 * the app reopens on the next start (persisted in `app_meta`, decision 034),
 * or undefined when nothing was ever opened.
 */
export const chatListResultSchema = z.object({
  ok: z.literal(true),
  chats: z.array(chatInfoSchema),
  lastOpenChatId: z.string().min(1).optional(),
});

/**
 * Stage 3a item 5: the answer to `create-chat` — the allocated id, and
 * nothing else. No row is written (lazy creation: no empty chats saved).
 * Stage 3e item 7: a temporary chat carries `temporary: true` so the UI can
 * label it immediately, without a second read.
 */
export const createChatResultSchema = z.object({
  ok: z.literal(true),
  chatId: z.string().min(1),
  /** Stage 3e item 7: true when the created chat is temporary. */
  temporary: z.boolean().optional(),
});

/**
 * Stage 3e item 7: the answer to `keep-chat` ("Keep this chat") — the STORED
 * chat id the temporary chat was promoted into. The promoted chat is a normal
 * chat now; the UI switches its anchor to the new id.
 */
export const keepChatResultSchema = z.object({
  ok: z.literal(true),
  chatId: z.string().min(1),
});

/**
 * Stage 3e item 1: the answer to `set-chat-state` and `get-chat-state` — the
 * chat's state AS STORED, so the caller shows it without a second read. The
 * `chatState` key discriminates it from `okResult` (the bugfix-5 lesson:
 * most-specific-first).
 */
export const chatStateResultSchema = z.object({
  ok: z.literal(true),
  chatState: chatStateSchema,
});

/**
 * Stage 3e item 5: the answer to `list-queued-approvals` — this chat's away
 * queue, oldest first. An empty array is the honest "nothing is waiting" (the
 * same "empty is not an error" rule as `list-chats` and `list-rules`). The
 * `queued` key discriminates it from `okResult` (the bugfix-5 lesson:
 * most-specific-first).
 */
export const listQueuedApprovalsResultSchema = z.object({
  ok: z.literal(true),
  queued: z.array(queuedApprovalSchema),
});

/**
 * Stage 3a item 7: the answer to `search` — the hits, in rank order. An empty
 * array is the honest "nothing found" (the same "empty is not an error" rule
 * as `list-chats` and `list-rules`).
 */
export const searchResultSchema = z.object({
  ok: z.literal(true),
  hits: z.array(searchHitSchema),
});

/**
 * Stage 3b fix pass (decision 042): the answer to a swipe command — the
 * stored swipe groups after the operation. The UI re-renders the `‹ n/m ›`
 * arrows from this. An empty list is the honest "nothing swiped".
 */
export const swipeStateResultSchema = z.object({
  ok: z.literal(true),
  swipeGroups: z.array(swipeGroupSchema),
});

/**
 * Stage 4b item 5: the answer to `set-context-pins` — the pins AFTER the
 * write, so the panel shows them without a second read. The `pins` key
 * discriminates it from `okResult` (the bugfix-5 lesson: most-specific-first).
 */
export const contextPinsResultSchema = z.object({
  ok: z.literal(true),
  pins: z.array(contextPinSchema),
});
export type ContextPinsResult = z.infer<typeof contextPinsResultSchema>;

/**
 * Stage 4b fix pass item 4: ONE part of the next request's breakdown — a
 * section of what the core will really send (a system layer, the core facts,
 * the summary, a message, a tool result, an attachment). `tokens` is the
 * core's own estimate (the same rule the budget uses), so the panel's numbers
 * and the pruning decisions never disagree. `rowId` is present for a stored
 * message (the panel addresses it); absent for the layers, the summary and
 * the not-yet-stored parts.
 */
export const contextBreakdownPartSchema = z.object({
  /** What this part is, for the panel's label (e.g. "System prompt"). */
  kind: z.enum(['system-layer', 'core-fact', 'summary', 'message', 'tool-result', 'attachment']),
  /** The human label the panel shows. */
  label: z.string(),
  /** The core's token estimate for this part. */
  tokens: z.number().int().min(0),
  /** The stored row id when this part is a stored message; absent otherwise. */
  rowId: z.string().optional(),
  /** The role of the message this part carries (when it is a message). */
  role: z.string().optional(),
  /** Whether this part is currently covered by a summary (not on the wire). */
  summarised: z.boolean().optional(),
  /**
   * Fix item 4: whether this part is a message the user REMOVED from the
   * context. A removed row is still LISTED (it stays in the history and the
   * panel shows it, marked, with a Restore button) but its `tokens` are 0 —
   * it is NOT counted in the total and does not ride the next request.
   */
  removed: z.boolean().optional(),
});
export type ContextBreakdownPart = z.infer<typeof contextBreakdownPartSchema>;

/**
 * Stage 4b fix pass item 4: the answer to `get-context-breakdown` — what the
 * NEXT model request will REALLY contain, computed by the core with the same
 * code that builds the request. The `breakdown` key discriminates it from
 * `okResult` (the bugfix-5 lesson: most-specific-first).
 */
export const contextBreakdownResultSchema = z.object({
  ok: z.literal(true),
  /** The effective context size, when known (override ?? detection). */
  size: z.number().int().positive().optional(),
  /** The parts of the next request, in the order the core will send them. */
  breakdown: z.array(contextBreakdownPartSchema),
  /** The core's total token estimate for the whole next request. */
  totalTokens: z.number().int().min(0),
});
export type ContextBreakdownResult = z.infer<typeof contextBreakdownResultSchema>;

/**
 * Stage 3a item 5: the answer to `open-chat` — the FULL get-state shape for
 * the opened chat (opening a chat IS loading it). Distinct from
 * `stateResultSchema` only by name at the wire level; the discriminating
 * `chatId` field tells them apart, and this one must precede it in the
 * union (most-specific-first, the bugfix-5 lesson).
 */
export const openChatResultSchema = z.object({
  ok: z.literal(true),
  chatId: z.string().min(1),
  history: z.array(chatMessageSchema),
  running: z.boolean(),
  config: connectionConfigSchema,
  state: connectionStateSchema,
  incomplete: z.array(z.number().int().min(0)).optional(),
  /**
   * Stage 4 follow-up item 4: the incomplete-cause list — the same indices
   * as `incomplete`, each carrying the stored WHY (`stopped` / `loop`, or
   * absent for a cause the writer never knew — the restart case). Read from
   * the rows themselves, so the marker text survives a restart. Absent when
   * nothing is incomplete or the core is too old to report causes.
   */
  incompleteCauses: incompleteCauseSchema.array().optional(),
  recovery: z.string().optional(),
  workingFolder: z.string().min(1).optional(),
  /**
   * Stage 3b fix pass (decision 042): the stored swipe groups — the replies
   * that were swiped (regenerated as candidates) and still have siblings.
   * Absent (or empty) means nothing is swiped. Decision 043: the UI renders
   * `‹ n/m ›` from the group whose `activeId` (the active candidate's STORED
   * row id) matches a message's `rowId`, and sends `swipe-switch` with the
   * group's ids. A group carries NO position any more.
   */
  swipeGroups: z.array(swipeGroupSchema).optional(),
  /**
   * Stage 3b fix pass (item 3): the per-message markdown/raw toggle states.
   * Decision 043: keyed by the message's STORED row id (`messages.id`), NOT
   * by a position — the UI reads `toggles[message.rowId]`. Absent (or empty)
   * means no message has a preference, the honest default. The UI applies
   * them on hydration so a restarted app shows the same rendering the user
   * left it with.
   */
  markdownToggles: z.record(z.string(), z.boolean()).optional(),
  /**
   * Stage 4b item 5: the chat's stored context pins, when any. Absent (or
   * empty) means nothing is pinned — the honest default. The context panel
   * renders them on a reload without a second read.
   */
  contextPins: z.array(contextPinSchema).optional(),
});

export const stateResultSchema = z.object({
  ok: z.literal(true),
  history: z.array(chatMessageSchema),
  /** True while a turn is running, so the UI can show stop immediately. */
  running: z.boolean(),
  config: connectionConfigSchema,
  state: connectionStateSchema,
  /**
   * Stage 3a item 3 (decision 032): the indices into `history` of the
   * messages whose stored row is `incomplete` — a reply a hard kill cut
   * short, kept as real content and marked in the UI. Read from the stored
   * rows, never from events. Absent (or empty) means nothing is incomplete.
   */
  incomplete: z.array(z.number().int().min(0)).optional(),
  /**
   * Stage 4 follow-up item 4: the incomplete-cause list — the same indices
   * as `incomplete`, each carrying the stored WHY (`stopped` / `loop`, or
   * absent for a cause the writer never knew — the restart case). The UI
   * reads the marker text from it, so the cause survives a restart. Absent
   * when nothing is incomplete or the core is too old to report causes.
   */
  incompleteCauses: incompleteCauseSchema.array().optional(),
  /**
   * Stage 3a item 3 (decision 032): the per-chat recovery notice, present
   * once after a restart that found something to repair (orphaned tool
   * calls or an incomplete message). The chat comes back idle; the notice
   * says so in the user's terms. Absent when there is nothing to say.
   */
  recovery: z.string().optional(),
  /**
   * Stage 3a item 4 (decision 033): the chat's PERSISTED working folder,
   * when the chat set one (decision 018(g): the folder survives a restart).
   * Absent when the chat never set one — the UI shows nothing then, exactly
   * as before a folder was announced (never a guessed default).
   */
  workingFolder: z.string().min(1).optional(),
  /**
   /**
    * Stage 3b fix pass (decision 042): the stored swipe groups, same shape as
    * `openChatResultSchema.swipeGroups`. Absent (or empty) means nothing is
    * swiped — the honest "no candidates yet" state. Decision 043: a group is
    * matched to a rendered reply by `activeId` (a row id), never a position.
    */
  swipeGroups: z.array(swipeGroupSchema).optional(),
  /**
   * Stage 3b fix pass (item 3): the per-message markdown/raw toggle states.
   * Decision 043: keyed by the message's STORED row id (`messages.id`), NOT
   * by a position. Absent (or empty) means no message has a preference — the
   * honest default.
   */
  markdownToggles: z.record(z.string(), z.boolean()).optional(),
  /**
   * Stage 4b item 5: the chat's stored context pins, when any. Absent (or
   * empty) means nothing is pinned — the honest default. The context panel
   * renders them on a reload without a second read.
   */
  contextPins: z.array(contextPinSchema).optional(),
});
export const failureResultSchema = z.object({
  ok: z.literal(false),
  code: z.enum([
    'server-unreachable',
    'server-slow',
    'model-loading',
    'model-not-found',
    'unauthorized',
    'bad-request',
    'aborted',
    'invalid-command',
    'unknown',
  ]),
  message: z.string(),
});

/**
 * Zod unions parse left-to-right and STRIP keys that did not match, so a
 * `{ok: true, config, state}` result would be squeezed into `okResultSchema`
 * and the payload silently dropped (the UI then saw an empty result). Order
 * the schemas most-specific-first: the discriminating keys differ, so each
 * result shape still matches exactly one branch.
 */
export const commandResultSchema = z.union([
  openChatResultSchema,
  stateResultSchema,
  // Stage 4 follow-up item 6: the empty-trash result carries a `removed` key
  // that `okResult` would strip, so it must precede it (the bugfix-5 lesson —
  // most-specific-first).
  emptyTrashResultSchema,
  // Stage 3b fix pass (decision 042): the swipe result carries a `swipeGroups`
  // key that `okResult` would strip, so it must precede it too (the bugfix-5
  // lesson — most-specific-first).
  swipeStateResultSchema,
  settingsResultSchema,
  // Stage 3a item 5 (decision 034): the chat results carry discriminating
  // keys (`chats` / `chatId`) that `okResult` would strip, so they must
  // precede it (the bugfix-5 lesson). Stage 3e item 1: the chat-state
  // results carry a `chatState` key for the same reason. Stage 4b item 5:
  // the context-pins result carries a `pins` key for the same reason.
  chatListResultSchema,
  contextPinsResultSchema,
  // Stage 4b fix pass item 4: the breakdown result carries a `breakdown` key
  // that `okResult` would strip, so it must precede it (bugfix-5 lesson).
  contextBreakdownResultSchema,
  createChatResultSchema,
  keepChatResultSchema,
  chatStateResultSchema,
  // Stage 3a item 7: the search result carries a `hits` key that `okResult`
  // would strip, so it must precede it too. Stage 3e item 5: the away-queue
  // result carries a `queued` key for the same reason.
  listQueuedApprovalsResultSchema,
  searchResultSchema,
  // Stage 2c item 4 (decision 016): most-specific-first — both terminal
  // results carry discriminating keys (`terminals` / `data`) that `okResult`
  // would strip, so they must precede it (the bugfix-5 lesson).
  terminalListResultSchema,
  terminalReadResultSchema,
  // Stage 2d item 2: the rules result carries a `rules` key that `okResult`
  // would strip, so it must precede it too. Stage 4a item 5: the memory
  // results carry discriminating keys (`memories` / `memoryHits` / `memory`)
  // for the same reason.
  listRulesResultSchema,
  listMemoriesResultSchema,
  searchMemoriesResultSchema,
  memoryResultSchema,
  modelsResultSchema,
  okResultSchema,
  failureResultSchema,
]);

export type CommandResult = z.infer<typeof commandResultSchema>;
export type SettingsResult = z.infer<typeof settingsResultSchema>;
export type ModelsResult = z.infer<typeof modelsResultSchema>;
export type StateResult = z.infer<typeof stateResultSchema>;
export type FailureResult = z.infer<typeof failureResultSchema>;
export type TerminalInfoResult = z.infer<typeof terminalInfoSchema>;
export type TerminalListResult = z.infer<typeof terminalListResultSchema>;
export type TerminalReadResult = z.infer<typeof terminalReadResultSchema>;
export type ListRulesResult = z.infer<typeof listRulesResultSchema>;
export type ListMemoriesResult = z.infer<typeof listMemoriesResultSchema>;
export type SearchMemoriesResult = z.infer<typeof searchMemoriesResultSchema>;
export type MemoryResult = z.infer<typeof memoryResultSchema>;
export type ChatListResult = z.infer<typeof chatListResultSchema>;
export type CreateChatResult = z.infer<typeof createChatResultSchema>;
export type KeepChatResult = z.infer<typeof keepChatResultSchema>;
export type OpenChatResult = z.infer<typeof openChatResultSchema>;
export type SearchResult = z.infer<typeof searchResultSchema>;
export type SwipeStateResult = z.infer<typeof swipeStateResultSchema>;

/**
 * Wire format for one IPC round trip. Both sides validate with Zod, so a bad or
 * unknown command is rejected instead of crashing the core.
 */
export const rpcRequestSchema = z.object({
  id: z.number().int().nonnegative(),
  command: commandSchema,
});

export const rpcResponseSchema = z.object({
  id: z.number().int().nonnegative(),
  result: commandResultSchema,
});

export type RpcRequest = z.infer<typeof rpcRequestSchema>;
export type RpcResponse = z.infer<typeof rpcResponseSchema>;

/** Event envelope pushed from core to UI, independent of any request. */
export const eventEnvelopeSchema = z.object({
  event: coreEventSchema,
});

export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;
