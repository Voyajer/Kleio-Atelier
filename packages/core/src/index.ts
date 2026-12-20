export {
  DEFAULT_MAX_STEPS,
  runTurn,
  type RunTurnOptions,
  type TurnResult,
} from './agent/run-turn.js';
export {
  createDevApprovalScenario,
  isDevToolsEnabled,
  DEV_SCENARIO_TEXT,
  type DevApprovalScenario,
  type DevApprovalScenarioOptions,
  type DevToolsEnv,
} from './agent/dev-approval-scenario.js';
export {
  createChatEventSink,
  createChatEventSinkRegistry,
  type ChatEventSinkOptions,
  type ChatEventSinkRegistry,
  type EventPayload,
  type EventSeqSink,
} from './agent/event-seq.js';
export {
  createFakeModel,
  type FakeModel,
  type FakeModelOptions,
  type FakeModelStep,
} from './agent/fake-model.js';
export { createGuidance, type Guidance } from './agent/guidance.js';
export {
  serialiseSettings,
  toConnectionConfig,
  toPersistedConfig,
  validateConfig,
  type SettingsLoadProblem,
  type SettingsLoadResult,
} from './settings/settings-store.js';
export { createInMemoryHistory, type History } from './history/in-memory-history.js';
export {
  isAbortError,
  ModelError,
  type ModelClient,
  type ModelErrorKind,
  type StreamChunk,
  type StreamRequest,
  type StreamUsage,
  type ToolSpec,
} from './model/client.js';
export { createOpenAiClient, type OpenAiClientOptions } from './model/openai-client.js';
export {
  createAgentService,
  type AgentService,
  type AgentServiceOptions,
} from './agent/agent-service.js';
export {
  createApprovals,
  type AnswerOutcome,
  type ApprovalDecision,
  type Approvals,
  type ApprovalsOptions,
  type CancelOutcome,
  type PendingApproval,
  type Resolution,
} from './approvals/approvals.js';
export {
  createEchoTool,
  echoInputSchema,
  type EchoTool,
  type EchoToolOptions,
  type EchoToolResult,
} from './tools/echo.js';
export {
  TOOL_DEFAULT_TIMEOUT_MS,
  TOOL_OUTPUT_MAX_CHARS,
  TOOL_TRIM_KEEP_CHARS,
  createToolRegistry,
  defineTool,
  type ToolCall,
  type ToolCallResult,
  type ToolContext,
  type ToolDefinition,
  type ToolRegistry,
  type ToolRegistryOptions,
  type ToolRunResult,
} from './tools/tools.js';
export { NOTE_MARKER_LINE, noteMessageBody, stripNoteMarker } from './tools/note-marker.js';
export { isUntrustedEnvelope, untrustedEnvelope } from './tools/envelope.js';
