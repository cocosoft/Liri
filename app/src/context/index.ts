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
 * 上下文模块统一导出
 */
export { getGitInfo, clearGitCache, type GitInfo } from './GitDetector';
export {
  readProjectFiles,
  readUserPyAppMd,
  type ProjectFiles,
} from './ProjectFileReader';
export { type SystemPromptParts } from './PromptTemplates';
// 红线 S3（2026-11-15）：prompt_snippet 动态段（默认关闭；只作 extra 段追加）
export {
  buildPromptSnippetSection,
  isPromptSnippetEnabled,
  promptSnippetWorkspaceId,
  PROMPT_SNIPPET_ENABLE_ENV,
  PROMPT_SNIPPET_SECTION_NAME,
} from './promptSections/promptSnippetSection';
// P1（2026-12-07）：lesson 动态段（默认关闭；只作 extra 段追加）
export {
  buildLessonSection,
  isLessonGlobalEnabled,
  isLessonInjectionEnabled,
  LESSON_ENABLE_ENV,
  LESSON_GLOBAL_ENABLE_ENV,
  LESSON_SECTION_NAME,
} from './promptSections/lessonSection';
export {
  ProjectRulesLoaderImpl,
  createProjectRulesLoader,
  filterInjectedMemoryFiles,
  type RulesConfig,
  type ProjectRules,
  type MemoryFileInfo,
  type MemoryType,
} from './ProjectRulesLoader';

// React上下文
export {
  StatsProvider,
  useStats,
  type StatsData,
  type StatsContextType,
} from './StatsContext';
export {
  MailboxProvider,
  useMailbox,
  type MailboxItem,
  type MailboxContextType,
} from './MailboxContext';
export { NotificationsProvider, useNotifications } from './notifications';
export {
  FPSMetricsProvider,
  useFPSMetrics,
  type FPSMetrics,
  type FPSMetricsContextType,
} from './FPSMetricsContext';
// P3-6: 上下文引擎插件导出
export { ContextEngineRegistry } from './ContextEnginePlugin';
export type {
  ContextEnginePlugin,
  CompressionRequest,
  CompressionResult,
} from './ContextEnginePlugin';

export * from '@openliri/infra/utils/EffectScope';

export * from '@openliri/kernel/DependencyRegistry.js';

// 2026-08-29 R03-002 收敛：compaction / window / async 统一出口
// C7 收敛（2026-08-30）：AutoCompactionPolicy 已删除，评估统一走 UnifiedTokenTracker
export { compactionOrchestrator } from './compaction/CompactionOrchestrator';
// 2026-10-17（M5）：保留度探针统一出口 —— 折叠区与截断兜底共用同一度量口径
export {
  DEFAULT_RETENTION_WARN_RATIO,
  measureRetention,
  type RetentionResult,
} from '@modules/context-engine/compaction/retentionProbe';
// 2026-12-06：结构化事实抽取（确定性，无 LLM）—— 压缩链路与提交侧共用
export {
  extractStructuredFacts,
  hasStructuredFacts,
  renderStructuredFactsBlock,
} from '@modules/context-engine/compaction/structuredFacts';
export {
  compactionMetricsTracker,
  type ContextSnapshot,
} from '@modules/context-engine/compaction/CompactionMetrics';
export {
  resolveContextWindow,
  resolveContextWindowAsync,
  parsePromptTokensFromError,
  parseContextOverflowSignal,
  calibrateContextWindow,
} from './window/ContextWindowResolver';
export { COMPACTION_REQUEST_OUTCOME } from './compaction/CompactionOrchestrator';
export type {
  CompactionContext,
  CompactionFailure,
  CompactionOutcome,
  CompactionRequestOutcome,
  CompactionRequestReporter,
} from './compaction/CompactionOrchestrator';

// B3-2（2026-09-23）：注入型提示统一类型（前缀由类型给出，唯一渲染入口 renderFragment）
export {
  createFragment,
  renderFragment,
  getAllFragmentPrefixes,
  FRAGMENT_KIND_FIELD,
  type ContextualFragment,
  type FragmentKind,
} from '@modules/context-engine/fragments/ContextualFragment';
export { asyncContextStorage } from '@openliri/infra/utils/AsyncContextStorage';

// 2026-08-31 A1：发送前消息投影（对标 PilotDeck MessageProjector）
export {
  MessageProjector,
  messageProjector,
  INJECTED_RESULT_CONTENT,
  type ProjectionWarning,
  type ProjectionWarningCode,
  type ProjectionResult,
} from '@modules/context-engine/projection/MessageProjector';

// 2026-08-30 R03-002 收敛：persistence 子路径统一出口
export {
  hydrateOnStartup,
  serializeOnShutdownSync,
} from './persistence/ContextPersistenceLifecycle.js';

// 2026-10-01 分层拆分：内置提示词段落注册入口（app 侧注入 infra 框架）
export { registerPromptSections } from './promptSections/index.js';
