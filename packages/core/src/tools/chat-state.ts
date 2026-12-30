/**
 * Stage 3e item 3: the per-action table that classifies every tool action as
 * mutating or non-mutating, so a read-only chat can refuse the former without
 * asking. The table is PURE DATA: it reads the validated input and answers a
 * boolean; it never runs anything, never touches the database, and never
 * creates an approval request.
 *
 * The spec (STAGE-3.md part 3e item 3):
 * - terminal `open`, `run`, `send_input`, `interrupt`, `close` → mutating
 * - terminal `list`, `read` → not mutating
 * - `file_edit` → mutating
 * - `file_read` → not mutating
 * - a tool with no declared answer counts as mutating (fail-closed)
 *
 * This table is consulted by the tool registry BEFORE the approval flow: when
 * the chat is read-only and the action is mutating, the call returns
 * "Not run: this chat is read-only." immediately — no approval is created,
 * nothing runs, and the model gets the result like any other refusal.
 */

/** The per-action mutating/non-mutating answer for one tool + validated input. */
export interface ActionClassification {
  /** True when the action changes something (mutating); false when it only observes. */
  mutating: boolean;
}

/**
 * Classify one tool action against the per-action table.
 *
 * Returns `undefined` when the tool has no entry in the table (the caller
 * treats that as mutating — fail-closed). Otherwise returns the classification
 * for THIS action (e.g. terminal `list` → not mutating, terminal `run` →
 * mutating).
 */
export function classifyAction(
  toolName: string,
  input: Record<string, unknown>,
): ActionClassification | undefined {
  if (toolName === 'terminal') {
    const action = input['action'];
    if (typeof action !== 'string') return undefined;
    // The mutating actions: open, run, send_input, interrupt, close.
    if (
      action === 'open' ||
      action === 'run' ||
      action === 'send_input' ||
      action === 'interrupt' ||
      action === 'close'
    ) {
      return { mutating: true };
    }
    // The non-mutating actions: list, read.
    if (action === 'list' || action === 'read') {
      return { mutating: false };
    }
    // An unknown action: fail-closed, treat as mutating.
    return { mutating: true };
  }

  if (toolName === 'file_edit') {
    return { mutating: true };
  }

  if (toolName === 'file_read') {
    return { mutating: false };
  }

  if (toolName === 'memory') {
    // Stage 4a bug fix 5: search only observes — a read-only chat must not
    // refuse it. Save, update and delete write, so they stay mutating.
    const action = input['action'];
    if (action === 'search') return { mutating: false };
    if (action === 'save' || action === 'update' || action === 'delete') {
      return { mutating: true };
    }
    // An unknown or missing action: fail-closed, treat as mutating.
    return { mutating: true };
  }

  // No entry: the caller treats undefined as mutating (fail-closed).
  return undefined;
}

/**
 * True when the tool + input combination is mutating (or when the table has no
 * answer — fail-closed). This is the one question the read-only path asks.
 */
export function isMutatingAction(toolName: string, input: Record<string, unknown>): boolean {
  const classification = classifyAction(toolName, input);
  // Undefined (no table entry) counts as mutating: fail-closed.
  return classification === undefined || classification.mutating;
}
