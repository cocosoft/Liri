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
export type { MemoryManager } from './MemoryManager';
export {
  recordMemoryDegradation,
  clearMemoryDegradation,
  getMemoryDegradation,
  resetMemoryDegradationForTest,
  type MemoryDegradationEntry,
  type MemoryDegradationSource,
} from './memoryDegradation';
// T-①07（A5 记忆分层收敛）：记忆能力的窄端口契约（取代上面那个无人实现的全能型接口，见
// .trae/specs/memory-port-unification.md）。T1-1 已建端口；T1-2 由 MemoryManagerImpl 声明 implement。
export type {
  MemoryReadPort,
  MemoryWritePort,
  MemorySearchPort,
  MemoryForgetPort,
} from './ports/MemoryPort';
export {
  MemoryManagerImpl,
  getMemoryManager,
  selectEvictions,
  type EvictionCandidate,
} from './MemoryManager';
export {
  registerSessionSummaryMemoryType,
  idempotencyKey,
  buildSessionSummaryMemoryInput,
  rollupSessionSummaryToLongTerm,
  rebuildForSession,
  clearSessionSummaries,
} from './adapters/SessionSummaryAdapter';
export type {
  SessionSummaryAdapterInput,
  SessionSummaryMemoryInput,
} from './adapters/SessionSummaryAdapter';

export * from './consolidation';
export * from './indexer';
export * from './priority';

export { ContextFence, getContextFence, CONTEXT_FENCE } from './ContextFence';
export { MemorySanitizer } from './MemorySanitizer';
export type { SanitizeLevel, SanitizeResult } from './MemorySanitizer';
export {
  rebuildTagRelationGraph,
  upsertTagRelationsForMemory,
} from './services/MemoryRelationProducer';
export {
  acquireMemoryWriteLock,
  withMemoryWriteLock,
  getMemoryWriteLockMetrics,
  resetMemoryWriteLockMetrics,
} from './utils/MemoryWriteLock';
export type {
  MemoryWriteLockHandle,
  MemoryWriteLockOptions,
  MemoryWriteLockMetrics,
} from './utils/MemoryWriteLock';
export { MemorySyncService, getMemorySyncService } from './MemorySyncService';
export type { SyncStatus, SyncRecord, SyncConfig } from './MemorySyncService';
export {
  MemoryObservabilityTracker,
  buildMemoryObservabilityAlerts,
  dispatchMemoryObservabilityAlerts,
  normalizeObservabilitySnapshot,
  loadMemoryObservabilitySnapshot,
  saveMemoryObservabilitySnapshot,
} from './MemoryObservability';
export type {
  MemoryObservabilitySnapshot,
  MemoryObservabilityAlert,
  MemoryObservabilityAlertSink,
} from './MemoryObservability';
export * from './providers';

// 导出Liri集成服务
export {
  PYAppIntegrationService,
  createPYAppIntegrationService,
  pyAppIntegrationService,
} from './services/PYAppIntegrationService';
export type {
  PYAppConfig,
  Rule,
  Preference,
} from './services/PYAppIntegrationService';

// 导出记忆摘要服务（记忆→提示词适配层）
export { MemorySummarizer } from './services/MemorySummarizer';

// 导出会话上下文类型（记忆检索专用）
export type { MemorySessionContext } from './types/SessionContext';
export type {
  MemorySearchMode,
  MemorySearchDiagnostics,
} from './types/Memory';

// P2-5: 记忆类型扩展（FEEDBACK/REFERENCE + XML 模板）
export {
  MemoryType,
  RULE_MEMORY_TYPE,
  getTypeSemantics,
  getAllTypeSemantics,
  isValidMemoryType,
  renderMemoryXMLTemplate,
} from './types/MemoryType';
export type { MemoryTypeSemantics } from './types/MemoryType';

// P2-6: LLM 精选记忆检索
export {
  buildSelectionPrompt,
  parseSelectionResult,
  applySelection,
} from './MemoryLLMSelector';
export type { MemoryItem, SelectionConfig } from './MemoryLLMSelector';

// P2-7: 记忆外部漂移检测
export {
  MemoryDriftDetector,
  getMemoryDriftDetector,
} from './MemoryDriftDetector';
export type { DriftSnapshot } from './MemoryDriftDetector';

// P1-2: 会话级记忆冻结快照
export {
  FrozenSnapshotService,
  getFrozenSnapshotService,
  resetFrozenSnapshotService,
} from './FrozenSnapshotService';

// 2026-08-29 R03-002 收敛：truncation / freshness / auto / scanner 统一出口
export {
  truncateMemoryContent,
  MAX_MEMORY_LINES,
  MAX_MEMORY_BYTES,
} from './MemoryTruncation';
// P0-1（2026-11-25）：长期记忆顶层索引注入段（系统提示只读 MEMORY.md 头部）
export { buildMemoryIndexSection } from './services/MemoryPromptBuilder';
export {
  formatMemoryFreshnessTag,
  type MemoryFreshnessInput,
} from './services/memoryFreshness';
// P2-1（2026-11-25）：索引头部条目读取（供伙伴记忆回响等轻量消费方复用同一索引）
export {
  readMemoryIndexEntries,
  filterSummariesAlreadyIndexed,
} from './services/MemoryPromptBuilder';
export type { MemoryIndexEntry } from './services/MemoryPromptBuilder';
export type { TruncationResult } from './MemoryTruncation';
export { getMemoryFreshness } from './MemoryFreshness';
export { isAutoMemoryEnabled, getAutoMemPath } from './AutoMemory';
export {
  MemorySecretScanner,
  scanForSecrets,
  containsSecrets,
  sanitizeSecrets,
  // P26-2 P1（2026-10-07）：全量遮蔽版本（供 SensitiveDataService 复用同一规则表，CS01）
  redactSecretsFully,
  scanMemoryContent,
  validateMemoryContent,
} from './scanners/MemorySecretScanner';
export type {
  SecretMatch,
  SecretScanResult,
} from './scanners/MemorySecretScanner';

// 2026-08-30 R03-002 收敛：services / integrations 统一出口
export { MemoryIntegration } from './integrations/MemoryIntegration';
export {
  UnifiedSearchService,
  createUnifiedSearchService,
} from './services/UnifiedSearchService';
export type {
  MemorySearchProvider,
  UnifiedSearchResult,
} from './services/UnifiedSearchService';
// P1-2 / P2-2（2026-11-25）：记忆检索统一实现（会话/团队/全局 + 高级检索）
export {
  searchMemory,
  advancedSearchMemories,
} from './services/MemorySearchService';
export type {
  MemorySearchScope,
  MemorySearchHit,
  MemorySearchOptions,
  MemorySearchOutcome,
  MemorySearchDeps,
  SessionMemorySource,
  GlobalMemorySource,
  TeamMemorySource,
  TranscriptEntryLike,
  TranscriptSearcher,
  AdvancedMemorySearchOptions,
} from './services/MemorySearchService';
