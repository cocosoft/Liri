// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * Session模块导出
 */

export {
  FTS5SearchEngine,
  getFTS5SearchEngine,
  resetFTS5SearchEngine,
} from './FTS5SearchEngine';
export type {
  FTSDocument,
  FTSSearchResult,
  FTSConfig,
} from './FTS5SearchEngine';

export * from './types/index.js';
export {
  StorageType,
  createDefaultStorageConfig,
  createFileSystemStorageConfig,
  getStorageTypeName,
} from './storage/UnifiedStorage.js';
export type {
  StorageConfig,
  Transaction,
  UnifiedMessageQueryOptions,
  UnifiedSessionStorage,
} from './storage/UnifiedStorage.js';
export * from './storage/StorageFactory.js';
// 2026-10-01（子批 F · `runtime -> query` 收口）：由 `query/FileCheckpointStorage.ts` 下沉而来
// （其唯一 app 耦合 `chat/types/checkpoint` 随 B11 成为 `session/types/checkpoint`(service) ⇒ 可下沉）。
export { FileCheckpointStorage } from './storage/FileCheckpointStorage.js';
import './storage/MemoryUnifiedStorage.js';
export { StorageAdapter, createStorageAdapter } from './StorageAdapter.js';
// O10b（v7.1）：控制面 Tier1 血缘链（会话祖先判定；P3-1 后**启动期从盘重建**，仍 fail-closed）
export {
  MAX_LINEAGE_HOPS,
  isAncestorSession,
  getSessionParent,
  getLineageSize,
  registerSessionLineage,
  resetSessionLineage,
  rebuildSessionLineage,
  type LineageRebuildEntry,
  type LineageRebuildStats,
  type LineageRebuildDroppedEdge,
} from './lineage/sessionLineage';
export {
  TranscriptManager,
  createTranscriptManager,
} from './TranscriptManager.js';
export type { TranscriptManagerConfig } from './TranscriptManager.js';
export { SessionGateway, createSessionGateway } from './SessionGateway.js';
export type {
  SessionGatewayConfig,
  SessionGatewayKernelRead,
} from './SessionGateway.js';
export {
  setSessionGatewayKernelReadProvider,
  getSessionGatewayKernelReadProvider,
} from './gateway/kernelRead.js';
export {
  setSessionGatewayKernelForkProvider,
  getSessionGatewayKernelForkProvider,
  type SessionGatewayKernelFork,
} from './gateway/kernelFork.js';
export {
  setSessionGatewayKernelProjectionProvider,
  getSessionGatewayKernelProjectionProvider,
  type SessionGatewayKernelProjection,
} from './gateway/kernelProjection.js';
export {
  applySessionProjectionOverlay,
  extractSessionProjectionOverlayFromEvents,
  type SessionProjectionOverlay,
} from './kernel/SessionMessageProjectionOverlay.js';
export {
  SESSION_FACT_SOURCE,
  type SessionFactSource,
} from './kernel/SessionFactSource.js';
export {
  makeEventRevision,
  type SessionObservation,
  type SessionObservationMeta,
} from './kernel/SessionObservation.js';
export {
  SessionMessageSnapshotStore,
  messageSnapshotPathForSession,
  type SessionMessageSnapshotIdentity,
} from './kernel/SessionMessageSnapshot.js';
export {
  buildLegacySessionUsageReport,
  type LegacySessionUsageReport,
} from './storage/LegacySessionUsageReport.js';
export {
  runMaintenanceRecovery,
  type MaintenanceRecoveryEntryReport,
  type MaintenanceRecoveryReport,
} from './kernel/SessionMaintenanceRecovery.js';
export {
  SessionFollowBuffer,
  type SessionFollowOpening,
  type SessionFollowAcceptResult,
} from './kernel/SessionFollow.js';
export { readEventsPaged } from './kernel/SessionEventPaging.js';
export {
  KERNEL_HEALTH_LEVEL,
  KERNEL_METRIC,
  SessionKernelMetricsCollector,
  evaluateKernelHealth,
  kernelMetrics,
  type KernelHealthLevel,
  type KernelMetricKey,
  type KernelMetricsSnapshot,
} from './kernel/SessionKernelMetrics.js';
// 2026-10-31（隔离 P2）：`lite` 列表项类型（含作用域字段）—— CoreAPI / HTTP handler 共用同一份定义
export type { LiteSessionSummary } from './gateway/LiteSessionLister.js';
export {
  queryLiteSessions,
  type LiteSessionQuery,
  type LiteSessionPage,
} from './gateway/LiteSessionQuery.js';
export {
  querySessions,
  type SessionListQuery,
  type SessionListPage,
} from './gateway/SessionListQuery.js';
export {
  ServerLiveTurnProjection,
  LIVE_TURN_STATUS,
  LIVE_ITEM_RETENTION,
  type LiveTurnSnapshot,
  type LiveProjectionItem,
  type LiveTurnStatus,
  type LiveItemRetention,
} from './kernel/SessionLiveProjection.js';
export {
  SessionsWebSocket,
  createSessionsWebSocket,
} from './websocket/index.js';
export type {
  SessionsWebSocketCallbacks,
  SessionsWebSocketConfig,
} from './websocket/index.js';
export {
  RemoteSessionManager,
  createRemoteSessionManager,
} from './remote/index.js';
export type {
  RemoteSessionConfig,
  RemoteSessionCallbacks,
} from './remote/index.js';
export { SessionStore } from './SessionStore.js';
export type { SessionStoreOptions } from './SessionStore.js';
export { SessionPruner } from './SessionPruner.js';
export type { PrunerOptions, PruneResult } from './SessionPruner.js';
export { SessionLock } from './SessionLock.js';
export type { LockOptions, LockAcquireResult } from './SessionLock.js';
export { SessionMigration } from './SessionMigration.js';
export type { MigrationVersion, MigrationResult } from './SessionMigration.js';
export { SessionManager, createSessionManager } from './SessionManager.js';
export type { SessionManagerConfig } from './SessionManager.js';

/**
 * 令牌追踪系统
 */
export { SessionTokenTracker } from './TokenTracker.js';
export type {
  TokenUsageInput,
  TrackerConfig,
  TokenBudgetAlert,
} from './TokenTracker.js';
/**
 * 会话模型（2026-08-29 R03-002 收敛：显式 re-export，避免与 types 链的 MessageType/SessionMetadata 歧义）
 */
export type {
  SessionTokenUsage,
  TokenCostStatus,
  SessionTokenSnapshot,
} from './models/SessionTokenUsage.js';
export {
  createEmptyTokenUsage,
  accumulateTokenUsage,
} from './models/SessionTokenUsage.js';
export type { SessionMessage } from './models/SessionMessage.js';

/**
 * 会话存储（2026-08-29 R03-002 收敛：storage 子目录统一出口）
 */
export { EventLogStorage } from './storage/EventLogStorage.js';
export type { EventLogQuery } from './storage/EventLogStorage.js';
export { MessageToEventMigrator } from './storage/MessageToEventMigrator.js';
export {
  mergeCompactionRanges,
  deriveSessionStats,
  deriveMessagesFromEvents,
  // P2-7/G4（2026-09-25）：派生一致性校验（纯函数，供 CoreAPI.verifySessionDerivation 复用）
  diffDerivationMessages,
} from './storage/EventMessageDeriver.js';
export type {
  DerivationDiff,
  DerivedMessage,
} from './storage/EventMessageDeriver.js';
/**
 * 只读时间旅行（演进方案 W5）：「截至某 seq 的会话长什么样」——纯函数，不写事件、不改状态。
 */
export {
  computeIsHistoricalSlice,
  replayTimelineUntil,
  sliceEventsUntil,
} from './timeline/timelineSlice.js';
export type { TimelineSlice } from './timeline/timelineSlice.js';
export {
  parseSessionSummaries,
  findSummaryForSeq,
  findSummaryByKeyword,
} from './storage/SessionSummaryReader.js';
export type { SessionSummaryRecord } from './storage/SessionSummaryReader.js';
// R03-002（2026-09-24）：墓碑区间 API 经模块桶出口暴露（原 CoreAPIImpl 直接子路径导入）
export {
  addDeletedRange,
  isSeqInDeletedRanges,
} from './storage/deletedRanges.js';

/**
 * 持久化原语（2026-08-29 R03-002 收敛：persistence 子目录统一出口）
 */
export { AtomicWriter, AtomicWriteError } from './persistence/index.js';

/**
 * 上下文修剪系统
 */
export * from './pruning/index.js';

/**
 * 自动压缩桥接
 */
export * from './compaction/index.js';

/**
 * 重置策略系统
 */
export * from './policy/index.js';

/**
 * 优先级与 QoS 系统
 */
export * from './qos/index.js';

/**
 * 会话 Key 路由
 */
export * from './key/index.js';

/**
 * 生命周期事件系统
 */
export * from './lifecycle/index.js';

/**
 * 会话预算系统
 */
export * from './budget/index.js';

/**
 * 会话归档系统
 */
export * from './archive/index.js';

/**
 * 会话崩溃恢复系统
 */
export * from './recovery/index.js';

/**
 * 优先级写入锁系统
 */
export * from './lock/index.js';

/**
 * 跨 Agent 聚合网关
 */
export * from './gateway/index.js';
export {
  canUseSessionAsSideChatSource,
  hasSideChatUsageAfterSeed,
  isSideChatUnused,
  nextSideChatTitle,
} from './gateway/sideChatPolicy.js';

/**
 * 多平台路由系统
 */
export * from './platform/index.js';

// 2026-08-29 R03-002 收敛：执行追踪 / 轨迹 / 记忆 / 对账 统一出口
export { ExecutionPhaseTracker } from './ExecutionPhaseTracker.js';
export { SessionMemoryManager } from './memory/SessionMemoryManager.js';
export type { SessionMemoryPort } from './memory/SessionMemoryPort.js';
export type {
  ExtractionInput,
  MemoryItem,
  SessionMemory,
} from './memory/types.js';
export { SessionMemoryExtractor } from './memory/SessionMemoryExtractor.js';
export type { MemoryExtractionLLM } from './memory/SessionMemoryExtractor.js';
export { MEMORY_TEMPLATE } from './memory/memoryTemplate.js';
export { ReconcileService } from './reconcile/ReconcileService.js';
export { SessionActivityTracker } from './activity/SessionActivityTracker.js';
export { SessionStateHydrator } from './hydration/SessionStateHydrator.js';
// 阶段 P2/P3：新内核会话运行时门面（供生产读写路径按会话接入）
export { SessionNotFoundError } from './contracts/sessionPersistenceContract.js';
export {
  KernelSessionRuntime,
} from './kernel/KernelSessionRuntime.js';
export type {
  KernelSessionRuntimeOptions,
  KernelRuntimeAppendResult,
} from './kernel/KernelSessionRuntime.js';

/**
 * yield 语义（阶段 A：sessions_yield 真实实现）
 */
export * from './yield/index.js';

// 2026-12-25：全日志投影与结构化事件搜索（可删除可重建派生层）
export {
  deriveSessionLogStats,
  type SessionLogStats,
} from './kernel/SessionLogStatsProjection.js';
export {
  deriveSessionTurnOutline,
  type SessionTurnOutline,
  type SessionTurnOutlineEntry,
} from './kernel/SessionTurnOutlineProjection.js';
export {
  SessionLogProjectionCache,
  type SessionLogProjectionIdentity,
} from './kernel/SessionLogProjectionCache.js';
export {
  SessionEventLogSearchIndex,
  classifyEventSearchSurfaces,
  type SessionEventLogSearchHit,
  type SessionEventLogSearchOptions,
  type SessionEventLogSearchResult,
  type SessionEventLogSearchIndexSnapshot,
  type SessionEventSearchSurface,
} from './kernel/SessionEventLogSearchIndex.js';
export { SessionLogPersistentCache } from './kernel/SessionLogPersistentCache.js';
export {
  SessionGlobalEventIndex,
  type GlobalIndexIdentity,
  type UpsertGlobalSessionInput,
  type SessionGlobalEventIndexSnapshot,
  type GlobalEventIndexSnapshotSession,
  type GlobalEventIndexSearchOptions,
  type GlobalEventIndexSearchResult,
} from './kernel/SessionGlobalEventIndex.js';
export {
  MAX_SESSION_INPUT_QUEUE_ITEMS,
  countQueuedSessionInputs,
  planSessionInputEnqueue,
  readSessionQueueEvents,
  type SessionQueueEventsReader,
} from './kernel/SessionInputQueue.js';
export {
  buildSessionTelemetryExport,
  serializeSessionTelemetryExport,
  type SessionTelemetryTokens,
  type SessionTelemetryRecord,
  type SessionTelemetryDisclosure,
  type SessionTelemetryExport,
} from './kernel/SessionTelemetryExport.js';
export {
  searchSessionOccurrences,
  type SessionSearchOccurrence,
  type SessionSearchOccurrencesOptions,
  type SessionSearchOccurrencesResult,
} from './kernel/SessionSearchOccurrences.js';
export {
  discoverExternalSessionJsonlFiles,
  type ExternalSessionDiscoveryFile,
  type ExternalSessionDiscoveryError,
  type ExternalSessionDiscoveryResult,
  type ExternalSessionDiscoveryOptions,
} from './kernel/SessionExternalImportDiscovery.js';
export {
  parseExternalSessionJsonl,
  externalImportSourceHash,
  createEmptyExternalImportLedger,
  readExternalImportLedger,
  isExternalSessionImported,
  recordExternalSessionImport,
  buildExternalImportEvents,
  type ExternalSessionImportMessage,
  type ExternalSessionParseResult,
  type ExternalImportLedger,
  type ExternalImportLedgerEntry,
  type ExternalImportEventTemplate,
} from './kernel/SessionExternalImport.js';
export {
  planSessionTurnRevert,
  type SessionTurnRevertTarget,
  type SessionTurnRevertPlan,
  type SessionTurnRevertFailure,
} from './kernel/SessionTurnRevert.js';
export {
  readAutoResumeState,
  decideSessionAutoResume,
  buildAutoResumeAttemptMetadata,
  summarizeRecoveryCandidateDecision,
  type RecoveryCandidateDecision,
  type SessionAutoResumeMode,
  type SessionAutoResumeState,
  type SessionAutoResumeDecisionInput,
  type SessionAutoResumeDecision,
} from './kernel/SessionAutoResumePolicy.js';
export {
  buildSessionEventTrace,
  type SessionEventTrace,
} from './kernel/SessionEventRelations.js';
export {
  SESSION_ATTACHMENT_PAYLOAD_MAX_BYTES,
  SESSION_ATTACHMENTS_MAX_COUNT,
  normalizeAttachmentType,
  normalizeAttachmentIdentityKey,
  validateAttachmentPayload,
  readSessionAttachments,
  listSessionAttachments,
  upsertSessionAttachment,
  removeSessionAttachment,
  findAttachmentOwnerIds,
  copySessionAttachmentsForFork,
  type SessionAttachment,
  type SessionAttachmentInput,
  type ListSessionAttachmentsOptions,
  type ListSessionAttachmentsResult,
  type UpsertSessionAttachmentResult,
} from './kernel/SessionAttachments.js';
export {
  rankGlobalEventHits,
  paginateGlobalEventHits,
  filterGlobalSearchSessions,
  computeGlobalSearchFingerprint,
  isArchivedGlobalSearchSession,
  type GlobalSearchSessionLike,
  type GlobalSessionEventHit,
  type GlobalSessionEventPage,
} from './kernel/SessionGlobalEventSearch.js';
export {
  SESSION_METADATA_CONFLICT_CODE,
  SessionMetadataConflictError,
  readMetadataRevision,
  assertMetadataRevision,
  nextMetadataRevision,
} from './kernel/SessionMetadataConcurrency.js';
export {
  SessionProjectionRegistry,
  createDefaultSessionProjectionRegistry,
  type SessionProjectionContext,
  type SessionProjectionDefinition,
} from './kernel/SessionProjectionRegistry.js';
export {
  SESSION_REFERENCE_SCHEME,
  encodeSessionReferenceUri,
  decodeSessionReferenceUri,
  formatSessionReferenceMention,
  parseSessionReferenceText,
  buildSessionReferenceContext,
  estimateReferenceTokens,
  type SessionReferenceContextSource,
  type SessionReferenceContextOptions,
  type SessionReferenceContextEntry,
  type SessionReferenceContextResult,
  type SessionReferenceInput,
  type ParsedSessionReference,
  type ParsedSessionReferenceText,
} from './kernel/SessionReference.js';
export {
  prewarmSessionEventSearchIndexes,
  type PrewarmCoreApiPort,
  type PrewarmSessionSummary,
  type SessionEventSearchPrewarmOptions,
  type SessionEventSearchPrewarmReport,
} from './kernel/SessionEventSearchPrewarm.js';
export {
  SESSION_FORMAT_V1_TO_V2,
  SESSION_FORMAT_V2_GENERATION,
  SESSION_FORMAT_V2_MIGRATIONS,
} from './kernel/SessionFormatV2Migration.js';
export {
  exportSessionTranscript,
  redactTranscriptText,
  type TranscriptMessageInput,
  type TranscriptExportMeta,
  type TranscriptExportOptions,
  type TranscriptExportResult,
} from './kernel/SessionTranscriptExport.js';
export {
  replayKernelSessionTrace,
  type SessionTraceReplayReport,
  type SessionTraceReplayIssue,
} from './kernel/SessionTraceReplay.js';
export {
  segmentSessionEvents,
  summarizeSessionEventSegments,
  bisectFirstDivergentEventSegment,
  type SegmentableEvent,
  type SessionEventSegment,
  type SessionEventSegmentSummary,
  type EventPrefixBisectionResult,
} from './kernel/SessionEventSegmentation.js';
export {
  evaluateCanonicalBaselines,
  type CanonicalBaselineKind,
  type CanonicalBaselineInput,
  type CanonicalBaselineResult,
  type CanonicalBaselineSummary,
} from './kernel/SessionCanonicalBaseline.js';
export {
  CANONICAL_DIGEST_SCHEMA_VERSION,
  redactSensitiveText,
  stableStringify,
  summarizeCanonicalMessage,
  computeCanonicalSessionDigest,
  bisectFirstDivergentMessageIndex,
  diffCanonicalSessionDigests,
  renderSessionDiffReportHtml,
  type CanonicalMessageLike,
  type CanonicalizeOptions,
  type CanonicalMessageSummary,
  type CanonicalSessionDigest,
  type SessionDigestInput,
  type SessionDiffDivergenceKind,
  type SessionDiffDivergence,
  type SessionCanonicalDiffReport,
} from './kernel/SessionCanonicalDigest.js';
export {
  generateLegalSessionEvents,
  verifyGeneratedSessionEvents,
  generateLegalSessionOperations,
  verifyGeneratedSessionOperations,
  createHermeticSessionFixture,
  type HermeticSessionFixture,
  type SessionEventGeneratorOptions,
  type SessionOperationKind,
  type SessionOperationTemplate,
  type GeneratedSessionViolation,
} from './kernel/SessionEventGenerator.js';
export {
  SELF_CHECK_SCHEMA_VERSION,
  buildFindingFingerprint,
  createSelfCheckRun,
  validateSelfCheckRun,
  compareSelfCheckRuns,
  filterFindingsAfterCommit,
  dedupeFindingsByFingerprint,
  evaluateRuntimeHealthProbes,
  evaluateSessionsLiteProbe,
  evaluateHealthReportProbe,
  runRuntimeHealthSelfCheck,
  scanLogBounded,
  type RuntimeHealthLike,
  type BoundedLogScanOptions,
  type BoundedLogScanResult,
  type SelfCheckCategory,
  type SelfCheckSeverity,
  type SelfCheckFindingStatus,
  type SelfCheckFinding,
  type SelfCheckProbeResult,
  type SelfCheckWindow,
  type SelfCheckRun,
  type SelfCheckFindingInput,
  type BaselineClassification,
  type BaselineDiffEntry,
  type BaselineDiffResult,
} from './kernel/SessionSelfCheckHarness.js';

export {
  RUN_FAILURE_DIAGNOSIS_SCHEMA_VERSION,
  diagnoseFirstDivergentTurn,
  writeRunFailureDiagnosis,
  type RunTraceEventLike,
  type RunFailureEvidence,
  type RunFailureDiagnosis,
} from './kernel/SessionRunFailureDiagnosis.js';
