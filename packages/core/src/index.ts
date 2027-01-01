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
  type RecordedRequest,
} from './agent/fake-model.js';
export { createGuidance, type Guidance } from './agent/guidance.js';
export {
  FALLBACK_TITLE_MAX_CHARS,
  TITLE_MAX_TRIES,
  TITLE_TIMEOUT_MS,
  classifyTitleAnswer,
  fallbackTitle,
  firstUserMessage,
  foldTitleAnswer,
  initialTitleState,
  readTitleText,
  requestTitle,
  settleTitle,
  shouldTryTitle,
  titleStreamRequest,
  titleSystemPrompt,
  titleUserText,
  type TitleAnswer,
  type TitleRequest,
  type TitleState,
} from './agent/titles.js';
export {
  connectionConfigFromPersisted,
  serialiseSettings,
  toConnectionConfig,
  toPersistedConfig,
  validateConfig,
  type SettingsLoadProblem,
  type SettingsLoadResult,
} from './settings/settings-store.js';
export {
  createInMemoryHistory,
  type History,
  type HistoryAppendMeta,
} from './history/in-memory-history.js';
export {
  addSwipeCandidate,
  classifyToolOutput,
  cleanupSwipeCandidates,
  createDbHistory,
  createSwipeGroup,
  getMarkdownToggle,
  getAllMarkdownToggles,
  getSwipeCandidates,
  getSwipeGroupId,
  setMarkdownToggle,
  switchSwipeCandidate,
  type DbHistoryOptions,
  type ToolOutputClassification,
} from './store/chat-history.js';
export {
  branchChatFromMessageId,
  deleteFromHereById,
  deleteMessageById,
  editMessageById,
  truncateAfterMessageId,
  type DeleteOneResult,
} from './store/message-operations.js';
export {
  formatChatExport,
  formatChatJson,
  formatChatMarkdown,
  type ExportMessage,
} from './store/chat-export.js';
export {
  preserveReasoningFor,
  resolveCapabilities,
  type ModelProfile,
  type ModelProfiles,
  type ResolvedCapabilities,
  type ThinkingMode,
} from './store/model-profiles.js';
export {
  isAbortError,
  ModelError,
  type ModelClient,
  type ModelErrorKind,
  type StreamChunk,
  type StreamRequest,
  type StreamUsage,
  type ToolSpec,
  type WireMessage,
  type ContentPart,
  getTextContent,
  getFirstImageUrl,
  hasImageParts,
  isMultimodalContent,
} from './model/client.js';
export { createOpenAiClient, type OpenAiClientOptions } from './model/openai-client.js';
export {
  createAgentService,
  DEFAULT_AGENT_SYSTEM_PROMPT,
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
  type TimerOutcome,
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
  type ApprovalText,
  type ToolCall,
  type ToolCallResult,
  type ToolContext,
  type ToolDefinition,
  type ToolRegistry,
  type ToolRegistryOptions,
  type ToolRunResult,
} from './tools/tools.js';
export {
  TERMINAL_RUN_DEFAULT_TIMEOUT_MS,
  createTerminalTool,
  terminalInputSchema,
  type TerminalInput,
  type TerminalToolOptions,
} from './tools/terminal-tool.js';
export {
  createMemoryTool,
  memoryAdvertisedSchema,
  memoryInputSchema,
  type MemoryInput,
  type MemoryToolOptions,
} from './tools/memory-tool.js';
export {
  FILE_DIFF_MAX_LINES,
  buildUnifiedDiff,
  renderDiff,
  splitLines,
  type DiffLine,
  type DiffLineKind,
  type DiffOutcome,
} from './tools/diff.js';
export {
  createFileState,
  type ChatFingerprints,
  type FileFingerprint,
  type FileState,
} from './tools/file-state.js';
export {
  createRuleStore,
  ruleSuggestionFor,
  type Rule,
  type RuleCheck,
  type RuleCheckOutcome,
  type RuleDecision,
  type RuleStore,
  type RuleStoreOptions,
} from './approvals/rules.js';
export {
  FILE_MAX_CHARS,
  createFileTools,
  fileEditInputSchema,
  fileReadInputSchema,
  resolveAgainstWorkingFolder,
  type FileEditInput,
  type FileReadInput,
  type FileToolsOptions,
} from './tools/file-tools.js';
export type {
  FsError,
  FsHost,
  FsReadBytes,
  FsReadText,
  FsResult,
  FsStat,
} from './tools/fs-host.js';
export { sniffImageMime, SNIFFED_IMAGE_MIMES, type SniffedMime } from './tools/image-detect.js';
export {
  DOCUMENT_KINDS,
  decodeUtf8,
  odfKindFromMimetype,
  readZipEntries,
  sniffDocument,
  zipContainerKind,
  zipEntryNames,
  type DocumentKind,
  type SniffedDocument,
  type ZipEntries,
} from './documents/detect.js';
export {
  createDocumentExtractor,
  extractDocument,
  parseCsv,
  renderTextTable,
  trimSheet,
  type ExtractedDocument,
  type ExtractorOptions,
} from './documents/extract.js';
export {
  DOCUMENT_MAX_BYTES,
  DOCUMENT_MAX_DECOMPRESSED_BYTES,
  DOCUMENT_MAX_TIME_MS,
  documentResultCharCap,
  mapDocument,
  readDocument,
  readDocumentPart,
  type DocumentMapEntry as ReadDocumentMapEntry,
  type DocumentPartReadResult,
  type DocumentReadFailure,
  type DocumentReadResult,
} from './documents/read-document.js';
export { parsePdf, pdfMap, type PdfPageText, type PdfParseOptions } from './documents/pdf.js';
export {
  allElements,
  findElement,
  headingMap,
  parseXml,
  readDocxComments,
  readDocxParagraphs,
  readDocxTables,
  readOdpSlides,
  readOdsSheets,
  readOdtComments,
  readOdtParagraphs,
  readOdtTables,
  readPptxNotes,
  readPptxSlide,
  readXlsxSheet,
  readXlsxSheets,
  readXlsxSharedStrings,
  type DocxParagraph,
  type PptxSlide,
  type XmlElement,
  type XlsxSheet,
} from './documents/xml.js';
export type {
  DocumentComment,
  DocumentFailure,
  DocumentFullResult,
  DocumentHost,
  DocumentLimits,
  DocumentMapEntry,
  DocumentPartResult,
  DocumentTable,
} from './documents/types.js';
export { NOTE_MARKER_LINE, noteMessageBody, stripNoteMarker } from './tools/note-marker.js';
export { isUntrustedEnvelope, untrustedEnvelope } from './tools/envelope.js';
export {
  COALESCE_INTERVAL_MS,
  COALESCE_MAX_BATCH_BYTES,
  createCoalescer,
  type CoalesceOptions,
  type CoalesceTimer,
  type Coalescer,
} from './terminal/coalesce.js';
export {
  COMMAND_END_POLL_INTERVAL_MS,
  DEFAULT_COLS,
  DEFAULT_ROWS,
  SHELL,
  TERMINALS_PER_CHAT_CAP,
  createTerminalManager,
  type Terminal,
  type TerminalInfo,
  type TerminalManager,
  type TerminalManagerOptions,
  type TerminalOutputPayload,
} from './terminal/manager.js';
export {
  createOsc133Parser,
  type Osc133Marker,
  type Osc133Parser,
} from './terminal/osc133.js';
export {
  OUTPUT_RING_MAX_BYTES,
  createOutputRing,
  type OutputRing,
  type OutputRingOptions,
  type RingRead,
} from './terminal/output-ring.js';
export type { PtyHandle, PtyHost, PtySubscription } from './terminal/pty-host.js';
export {
  HISTORY_FILE,
  PROMPT_END_MARKER,
  PROMPT_START_MARKER,
  bashArgv,
  generateRcfile,
  rcfilePath,
  type RcfileOptions,
} from './terminal/rcfile.js';
export {
  findKonsoleProfiles,
  findKonsoleColorScheme,
  readKonsoleColorScheme,
  konsoleSchemeToTheme,
  parseKonsoleProfile,
  parseKonsoleColorScheme,
  konsoleColorToHex,
  type KonsoleProfile,
  type KonsoleColorScheme,
} from './terminal/konsole-importer.js';
export { stripForModel } from './terminal/strip.js';
export { detectSudoPrompt, noteSudoPrompt } from './terminal/sudo.js';
export type {
  Database,
  SqlRow,
  SqlRunResult,
  SqlStatement,
  SqlValue,
} from './store/database.js';
export {
  MIGRATIONS,
  SCHEMA_VERSION,
  migrate,
  readUserVersion,
  type Migration,
  type MigrationFailure,
  type MigrationResult,
  type MigrateOptions,
} from './store/migrations.js';
export { isUuidv7, newUuidv7, type Uuidv7Options } from './store/ids.js';
export {
  BACKUP_KEEP,
  createBackupKeeper,
  lastBackupAgeDays,
  type BackupKeeper,
  type BackupKeeperOptions,
} from './store/backups.js';
export {
  createDbRuleStore,
  type DbRuleStoreOptions,
} from './store/db-rules.js';
export {
  createDbApprovalQueue,
  type DbApprovalQueue,
  type DbApprovalQueueOptions,
  type QueuedApprovalRow,
  type QueuedSegment,
} from './store/db-approvals.js';
export {
  createDbChatStore,
  type ChatLiveState,
  type DbChatStore,
  type DbChatStoreOptions,
} from './store/db-chats.js';
export {
  createDbMemoriesStore,
  DEFAULT_AGENT_ID,
  MemoryCapError,
  CORE_FACTS_CHAR_CAP,
  type DbMemoriesStore,
  type Memory,
  type MemoryHit,
  type MemorySearchOptions,
} from './store/db-memories.js';
export {
  createDbSearchStore,
  sanitiseQuery,
  type DbSearchStore,
  type SearchHit,
  type SearchOptions,
} from './store/db-search.js';
export {
  RESTART_CANCELLED_NOTE,
  RESTART_NOT_RUN_TEXT,
  incompleteIndices,
  incompleteMarkers,
  recoverAllChats,
  recoverChat,
  recoveryNotice,
  type IncompleteMarker,
  type RecoveryResult,
  type RecoverChatOptions,
} from './store/recovery.js';
export {
  DEFAULT_PARTIAL_INTERVAL_MS,
  DEFAULT_PARTIAL_MIN_BYTES,
  createPartialWriter,
  type PartialWriter,
  type PartialWriterOptions,
} from './store/partial-writer.js';
export {
  MESSAGE_PART_KINDS,
  isMessagePartKind,
  parseParts,
  serialiseParts,
  type ApprovalNotePart,
  type AttachmentRefPart,
  type MessagePart,
  type ReasoningPart,
  type TextPart,
  type ToolCallPart,
  type ToolResultPart,
  type ToolResultStatus,
} from './store/parts.js';
