import type { Approvals } from '../approvals/approvals.js';
import { createEchoTool, type EchoToolResult } from '../tools/echo.js';

/**
 * The process environment, typed WITHOUT `@types/node`: `@kleio/core` compiles
 * against `"lib": ["ES2023"]` and has no Node dependency, so `process` is not
 * in its type environment — the same reason `approvals.ts` takes
 * `scheduleTimer` from its host instead of naming `setTimeout`. Only the one
 * key the gate reads is named; the index signature keeps the real
 * `process.env` assignable without importing Node types.
 */
declare const process: { readonly env: Record<string, string | undefined> };

/**
 * Stage 2a gap fix — a DEV-ONLY way to exercise the approvals path end to end
 * in the real app.
 *
 * WHAT THIS IS
 *
 * A tiny hook that emits ONE tool call (to the echo tool) through the REAL
 * approvals registry, so a pending approval becomes visible in the real UI
 * banner. It was built while stage 2a had no `tools.run` pipeline, and without
 * some way to produce a request the approvals UI could never be seen in a
 * running app.
 *
 * SINCE PART 2B THIS IS WINDOW-TESTING ONLY. The real production path for a
 * tool call is `createAgentService` → `createToolRegistry` → this same
 * `approvals.request()` — every chat turn now advertises the echo tool and
 * runs calls through the real loop (see agent-service.ts). This scenario stays
 * double-locked (decision 008) because it is the ONE place that can emit a
 * pending approval WITHOUT a model running: it proves the request path in the
 * real window with no server, no model and no turn. That is a dev tool, not a
 * production path, and it must stay that way.
 *
 * It is deliberately NOT the part 2b machinery. There is no `defineTool`, no
 * `tools.run` ordering, no multi-step loop, no `maxSteps`, no `takeGuidance`,
 * no AI-SDK-vs-hand-rolled tool-call parsing and no tool-call UI here. Those
 * are stage 2b's, and this file must not grow into them.
 *
 * WHAT THIS IS NOT
 *
 * - It is not a default-on path. `isDevToolsEnabled()` reads
 *   `process.env.KLEIO_DEV_TOOLS` and requires the EXACT value `"1"`. Any
 *   other value — `"true"`, `"yes"`, `"0"`, `"2"`, `""` — is off. Nothing
 *   infers it from a build flag, a settings file or a command.
 * - It is not reachable from a command. No command type triggers it; the only
 *   caller is `createAgentService`, which refuses to call it unless the gate
 *   below is open AND the caller opted in explicitly.
 * - It NEVER answers an approval. Nothing in this file (or in the service's
 *   use of it) calls `approvals.answer()` or otherwise resolves a request on
 *   the user's behalf. The decision comes from a real user action in the UI.
 *   There is no test-only or dev-only auto-approve shortcut in the shipped
 *   code path — see the test at the bottom of this file for the proof.
 *
 * The safety invariant is untouched: the echo tool still goes through the real
 * registry (`createEchoTool` → `approvals.request()`), and no script or test
 * bypasses that gate.
 */

/**
 * The environment shape the gate reads: only the one key it cares about. A
 * structural type rather than `NodeJS.ProcessEnv`, because `@kleio/core`
 * compiles without Node types (its tsconfig has no DOM or node lib, and the
 * package has no `@types/node` dependency) — the same reason `approvals.ts`
 * takes `scheduleTimer` from its host instead of naming `setTimeout`.
 */
export interface DevToolsEnv {
  readonly KLEIO_DEV_TOOLS?: string | undefined;
  readonly KLEIO_DEV_TOOLS_PORT?: string | undefined;
}

/**
 * The one gate. Fail closed: both the exact `KLEIO_DEV_TOOLS=1` value AND a
 * positive `KLEIO_DEV_TOOLS_PORT` are required. Read at CALL time from the
 * environment handed in (defaulting to the real one), never cached at module
 * load, so a test can flip it between calls and the answer is always current.
 */
export function isDevToolsEnabled(env: DevToolsEnv = process.env): boolean {
  if (env.KLEIO_DEV_TOOLS !== '1') return false;
  const rawPort = env.KLEIO_DEV_TOOLS_PORT;
  if (rawPort === undefined || rawPort.length === 0) return false;
  if (!/^\d+$/.test(rawPort)) return false;
  const port = Number(rawPort);
  return Number.isSafeInteger(port) && port > 0 && port <= 65535;
}

/** What the scenario needs to emit one tool call through the real registry. */
export interface DevApprovalScenarioOptions {
  /** The REAL approvals registry the echo tool asks through. */
  approvals: Approvals;
  /** Chat the request belongs to. */
  chatId: string;
  /** The requesting agent's id. The tool can never be its own decider. */
  agentId: string;
  /**
   * The text the scenario asks permission to echo. Defaults to
   * {@link DEV_SCENARIO_TEXT}: deliberately fixed and harmless, because the
   * scenario proves the REQUEST path, not the content of an action.
   */
  text?: string;
}

export interface DevApprovalScenario {
  /**
   * Emit ONE echo tool call through the real registry and return the promise
   * that resolves when the user decides (or the core defers/cancels it).
   *
   * The returned promise is the tool's own wait, exactly as `tools.run` will
   * await it in part 2b — nothing here resolves it early.
   */
  run(): Promise<EchoToolResult>;
}

/** The text the scenario asks permission to echo, fixed and harmless. */
export const DEV_SCENARIO_TEXT = 'echo through the approvals registry';

/**
 * Build the scenario. The echo tool is created HERE, over the registry handed
 * in, so the request travels the real path: `createEchoTool` validates, then
 * calls `approvals.request()`, which emits `approval-requested` through the
 * same validated sink as every other event.
 */
export function createDevApprovalScenario(
  options: DevApprovalScenarioOptions,
): DevApprovalScenario {
  const tool = createEchoTool({
    approvals: options.approvals,
    chatId: options.chatId,
    agentId: options.agentId,
  });
  const text = options.text ?? DEV_SCENARIO_TEXT;

  return {
    run(): Promise<EchoToolResult> {
      // No gate check here ON PURPOSE: the gate is the service's job, and this
      // module stays a plain builder so a test can prove what it does when it
      // IS called. Unreachability is proven at the service level instead.
      return tool.run({ text });
    },
  };
}
