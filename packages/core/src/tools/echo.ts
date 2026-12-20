import { z } from 'zod';

import type { Approvals } from '../approvals/approvals.js';

/**
 * Stage 2a item 8: a fake `echo`-style tool that ALWAYS asks for approval, to
 * prove the whole path (request, UI, answer, timeout/defer, stop) with tests
 * and in the real window.
 *
 * Nothing here runs anything: the tool only registers an approval request and
 * waits for the decision. The "action" it asks permission for is echoing the
 * input text back — deliberately harmless, and clearly shown as `exactAction`
 * so the UI can prove it displays the literal text first and prominently.
 *
 * Stage 2a has no `tools.run` pipeline yet (that is part 2b); this module is
 * the approval REQUESTER the pipeline will call, and it takes the approval
 * registry it was handed, never a global (DESIGN.md §5: "No global state").
 */

export interface EchoToolOptions {
  /** The approval registry this tool asks through. */
  approvals: Approvals;
  /** Chat the requests belong to. */
  chatId: string;
  /** The requesting agent's id. The tool can never be its own decider. */
  agentId: string;
}

export interface EchoToolResult {
  /**
   * What happened to the request. `dismissed` (stage 2b fix 3) means the request
   * was deferred and the user dismissed it: the core dropped it and the action
   * did not run.
   */
  status: 'approved' | 'denied' | 'deferred-pending' | 'cancelled' | 'dismissed';
  /** The echoed text, present only when approved. */
  output?: string;
  /** The note that came with the decision, when there was one. */
  note?: string;
  /** The request id, so tests and the UI can correlate. */
  requestId: string;
}

export interface EchoTool {
  /**
   * Request approval for echoing `input` and, once approved, return it.
   * Resolves when the request is answered, deferred away or cancelled.
   */
  run(input: { text: string }): Promise<EchoToolResult>;
}

/** Zod input schema: the text to echo. Non-empty, like every command. */
export const echoInputSchema = z.object({
  text: z.string().min(1, 'Nothing to echo'),
});

/**
 * Create the echo tool. The approval summary describes the action; the
 * `exactAction` is the literal text that will run, i.e. the echoed string.
 */
export function createEchoTool(options: EchoToolOptions): EchoTool {
  return {
    async run(input: { text: string }): Promise<EchoToolResult> {
      const parsed = echoInputSchema.safeParse(input);
      if (!parsed.success) {
        // Validation happens before anything is asked (DESIGN.md §6 order:
        // find and validate first). A rejection here is a result, not a throw.
        return {
          status: 'denied',
          requestId: '',
          note: parsed.error.issues.map((issue) => issue.message).join('; '),
        };
      }

      const { text } = parsed.data;
      const settled = options.approvals.request({
        chatId: options.chatId,
        agentId: options.agentId,
        tool: 'echo',
        summary: 'Echo the given text back to the user',
        exactAction: text,
        justification: 'The user asked for the text to be echoed',
      });

      const decision = await settled;
      if (decision.note === 'cancelled: emergency stop') {
        return { status: 'cancelled', requestId: decision.requestId };
      }
      switch (decision.decision) {
        case 'approve':
          return {
            status: 'approved',
            output: text,
            ...(decision.note !== undefined ? { note: decision.note } : {}),
            requestId: decision.requestId,
          };
        case 'deny':
          return {
            status: 'denied',
            ...(decision.note !== undefined ? { note: decision.note } : {}),
            requestId: decision.requestId,
          };
        case 'defer':
          // The user asked to hold the decision. The request stays pending;
          // the tool reports it as still waiting rather than pretending to
          // have an answer.
          return {
            status: 'deferred-pending',
            ...(decision.note !== undefined ? { note: decision.note } : {}),
            requestId: decision.requestId,
          };
        case 'dismiss':
          // Stage 2b fix 3 (decision 009): the request was deferred and the user
          // dismissed it. The core dropped it, so the action did not run.
          return {
            status: 'dismissed',
            ...(decision.note !== undefined ? { note: decision.note } : {}),
            requestId: decision.requestId,
          };
        default: {
          const exhaustive: never = decision.decision;
          return {
            status: 'denied',
            requestId: decision.requestId,
            note: `unknown decision ${String(exhaustive)}`,
          };
        }
      }
    },
  };
}
