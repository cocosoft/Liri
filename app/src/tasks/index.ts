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
 * 任务系统模块
 */

// 导出类型
export type { TaskStatus, TaskType, TaskState } from './types';
export type {
  TaskContext,
  TaskEvent,
  AgentProgress,
  ToolActivity,
} from './types';

// 导出任务基类
export { BaseTask } from '@openliri/tasks/BaseTask';

// 导出本地Bash任务
export { looksLikePrompt, LocalBashTask } from './LocalBashTask';
export type { LocalBashTaskOptions } from './LocalBashTask';

// 导出轻量笔记任务
export { NoteTask } from '@openliri/tasks/NoteTask';

// 导出任务注册表（含便利方法）
export { TaskRegistry, taskRegistry } from './TaskRegistry';
export type { TaskInfo, TaskStats, DisplayStatus } from './TaskRegistry';
export { displayToTaskStatus, taskStatusToDisplay } from './TaskRegistry';

// 导出其他任务类型
export { RemoteAgentTask } from './RemoteAgentTask';
export { DreamTask } from './DreamTask';
export { MonitorMcpTask } from './MonitorMcpTask';
export { stopTask } from './stopTask';
export { InProcessTeammateTask } from './InProcessTeammateTask';

// 导出 BackgroundAgentTask 适配器
export {
  BackgroundAgentTask,
  backgroundTaskInfoToTaskState,
} from '@openliri/tasks/BackgroundAgentTask';

// 导出 TaskOrchestrator
export { TaskOrchestrator, taskOrchestrator } from './TaskOrchestrator';
export type { Plan, PlanStep, PlanProgress } from './TaskOrchestrator';

// 2026-10-01 D-144：PlanDrivenLoop 自 core 移入本层（消除 core → app 倒挂）
export {
  PlanDrivenLoop,
  classifyTaskComplexity,
  hasDangerousToolIntent,
  isEligibleForFastPath,
} from './PlanDrivenLoop';
export type {
  PlanDrivenLoopResult,
  PlanDrivenLoopConfig,
} from './PlanDrivenLoop';
// T-②05（2026-10-03）：快速路径判据的**运行时解析**（读 GlobalConfig.fastPath，缺省回退默认）
export { resolveFastPathPolicy } from './fastPathPolicy';
// 2026-11-28：计划执行轮（PDCA / 长程任务）的文件回滚录制 —— 全部在 PDL 快速路径与
// `LongRunningTaskOrchestrator.executeAllSteps` 里成对使用（见其头注）
export {
  beginPlanFileRound,
  endPlanFileRound,
  runWithPlanFileRound,
} from './planRoundRecorder';
// T-②06（2026-10-03）：经验自动演化 —— 审计落盘出口（`ChatManager` 注入）+ 编排入口
export { setEvolutionAuditSink } from './evolution/EvolutionAudit';
export {
  runAdaptationEvolution,
  createEvolutionDeps,
} from './evolution/AdaptationEvolutionService';
export type {
  EvolutionRunResult,
  EvolutionDeps,
} from './evolution/AdaptationEvolutionService';
// D10（2026-11-14）：成功轨迹 → SOP 草案（蒸馏纯函数 / 草案存储 / 轨迹来源）
export {
  buildSopDraft,
  buildSopMarkdown,
  computeSopDraftId,
  distillSopDrafts,
  sopTitle,
} from './evolution/sopDistill';
export type {
  SopDraftContent,
  SopTrajectory,
  SopTrajectoryStep,
} from './evolution/sopDistill';
export {
  SopDraftStore,
  computeSopDraftStats,
  sopSkillName,
  SOP_DRAFT_APPROVED,
  SOP_DRAFT_PENDING,
  SOP_DRAFT_REJECTED,
} from './evolution/SopDraftStore';
export type {
  SopDraft,
  SopDraftStats,
  SopDraftStatus,
} from './evolution/SopDraftStore';
export {
  readCompletedPlanTrajectories,
  SOP_MAX_TRAJECTORIES,
  toSopTrajectory,
} from './evolution/sopPlanSource';
// M7（2026-11-15）：SOP 观察期度量（只读会话事件；不新增埋点、不改事件契约）
export {
  collectSopSkillObservations,
  judgeSopObservation,
  summarizeSopObservations,
  SOP_OBSERVATION_EVENTS,
  SOP_OBSERVATION_MIN_USES,
  SOP_OBSERVATION_SESSIONS,
  SOP_OBSERVATION_WINDOW_DAYS,
} from './evolution/sopObservation';
export type {
  SopObservation,
  SopObservationJudgement,
  SopObservationVerdict,
  SopObservationWindow,
  SopTurnObservation,
} from './evolution/sopObservation';
// 红线 S1（2026-11-15）：prompt_snippet 台账与渲染（**不接线**；装配层零改动）
export {
  computePromptSnippetId,
  findExpiredSnippets,
  judgeSnippetObservation,
  PromptSnippetStore,
  PROMPT_SNIPPET_ACTIVE,
  PROMPT_SNIPPET_DEFAULT_APPROVER,
  PROMPT_SNIPPET_DRAFT,
  PROMPT_SNIPPET_EXPIRED_NOTE,
  PROMPT_SNIPPET_MAX_ACTIVE,
  PROMPT_SNIPPET_MAX_CHARS,
  PROMPT_SNIPPET_MIN_OBSERVED_TURNS,
  PROMPT_SNIPPET_OBSERVATION_DAYS,
  PROMPT_SNIPPET_OBSERVATION_SESSIONS,
  PROMPT_SNIPPET_REVOKED,
  PROMPT_SNIPPET_TOTAL_MAX_CHARS,
  PROMPT_SNIPPET_TTL_DAYS,
  renderPromptSnippetBlock,
  renderPromptSnippetSection,
  summarizeSnippetObservation,
  validatePromptSnippet,
} from './evolution/promptSnippet';
export type {
  PromptSnippet,
  PromptSnippetContent,
  PromptSnippetRender,
  PromptSnippetSaveResult,
  PromptSnippetSkipReason,
  PromptSnippetStatus,
  PromptSnippetValidation,
  PromptSnippetViolation,
  SnippetObservation,
  SnippetObservationJudgement,
  SnippetObservationVerdict,
} from './evolution/promptSnippet';
// M1（2026-11-15）：学习反馈闭环 —— 低分轮归因 + 候选台账（只读，不产生行为变更）
// M2（2026-11-15）：结构化校验 → 批准 → 语料种子导出 / 撤销
export {
  attributeBadcase,
  BADCASE_CATEGORIES,
  collectTurnToolObservations,
} from './evolution/badcaseAttribution';
export type {
  AttributionInput,
  AttributionResult,
  AttributionToolObservation,
  BadcaseCategory,
  TurnQualityPayload,
} from './evolution/badcaseAttribution';
export {
  computeCategoryDecisions,
  computeLearningCandidateId,
  computeLearningCandidateStats,
  findExpiredApproved,
  isStructurallyVerifiable,
  LEARNING_APPROVAL_DAYS,
  LEARNING_APPROVED_CASES_FILE,
  LEARNING_CANDIDATE_APPROVED,
  LEARNING_CANDIDATE_PENDING,
  LEARNING_CANDIDATE_REJECTED,
  LEARNING_CANDIDATE_VERIFIED,
  LEARNING_EXPIRED_NOTE,
  LEARNING_POLICY_CUTOFF_FLOOR,
  LEARNING_POLICY_CUTOFF_STEP,
  LEARNING_POLICY_MIN_DECIDED,
  LEARNING_POLICY_REJECTION_SHARE,
  LearningCandidateStore,
  suggestCategoryCutoffs,
} from './evolution/learningCandidates';
export type {
  LearningApprovedCase,
  LearningCandidate,
  LearningCandidateContent,
  LearningCandidateGate,
  LearningCandidateSaveResult,
  LearningCandidateStats,
  LearningCandidateStatus,
  LearningCategoryPolicy,
  LearningPolicySuggestion,
} from './evolution/learningCandidates';
export {
  buildLearningCandidates,
  collectRepeatTurns,
  collectTurnQualityTimes,
  collectTurnUserInputs,
  LEARNING_SCAN_DEFAULT_SESSIONS,
  LEARNING_SCAN_EVENTS_PER_SESSION,
  LEARNING_SCAN_EVENT_TYPES,
  LEARNING_SCAN_MAX_CANDIDATES,
} from './evolution/learningScan';
export type { BuildLearningCandidatesOptions } from './evolution/learningScan';
// P0（2026-12-07）：教训台账 —— 候选 → 教训草稿（确定性映射，只落库不注入）
export {
  buildLessonDrafts,
  computeLessonId,
  LESSON_ACTIVE,
  LESSON_DRAFT,
  LESSON_GLOBAL_TTL_DAYS,
  LESSON_INITIAL_CONFIDENCE,
  LESSON_MISTAKE_BY_CATEGORY,
  LESSON_RETIRED,
  LESSON_TTL_DAYS,
  LessonStore,
} from './evolution/lessons';
export type {
  BuildLessonDraftsOptions,
  Lesson,
  LessonContent,
  LessonEvidence,
  LessonEvidenceSource,
  LessonSaveResult,
  LessonScope,
  LessonStatus,
  LessonTrigger,
} from './evolution/lessons';
// P1（2026-12-07）：教训检索与渲染（纯函数；注入段默认关闭）
export {
  applyLessonRelapses,
  buildLessonChecklist,
  buildLessonToolHint,
  confirmLessonPositive,
  LESSON_CHECKLIST_ITEM_MAX_CHARS,
  LESSON_CHECKLIST_MAX_ITEMS,
  LESSON_MAX_CHARS,
  LESSON_MAX_CONFIDENCE,
  LESSON_MAX_ITEMS,
  LESSON_MARKER_VERSION,
  LESSON_MIN_CONFIDENCE,
  LESSON_POSITIVE_CONFIDENCE_STEP,
  LESSON_RELAPSE_CONFIDENCE_STEP,
  LESSON_RETIRE_CONFIDENCE,
  LESSON_RETIRE_RELAPSES,
  LESSON_TOOL_HINT_MAX_CHARS,
  LESSON_TOTAL_MAX_CHARS,
  renderLessonSection,
  selectActiveLessons,
} from './evolution/lessonApply';
export type {
  LessonFeedbackCandidate,
  LessonInjectedEntry,
  LessonMatchContext,
  LessonRelapseChange,
  LessonRelapseOptions,
  LessonRenderResult,
  LessonSkippedEntry,
  LessonSkipReason,
} from './evolution/lessonApply';
// P2（2026-12-07）：本轮已注入教训的进程内登记（工具前提示 / 收尾检查共用）
export {
  clearLessonApplication,
  getAppliedLessons,
  LESSON_APPLIED_TTL_MS,
  recordLessonApplication,
  resetLessonApplicationsForTest,
} from './evolution/lessonApplicationRegistry';
export type { AppliedLessonSummary } from './evolution/lessonApplicationRegistry';
// P3-2（2026-12-07）：教训 ↔ 团队记忆同步（镜像到 team-memory，由既有同步器跨机传输）
export {
  isLessonTeamSyncEnabled,
  LESSON_TEAM_ENABLE_ENV,
  LESSON_TEAM_FILE_PREFIX,
  LESSON_TEAM_KNOWN_MAX,
  LESSON_TEAM_SOURCE,
  LESSON_TEAM_STATE_FILE,
  lessonTeamFileName,
  loadLessonTeamSyncState,
  parseLessonTeamFile,
  renderLessonTeamFile,
  syncLessonsWithTeam,
} from './evolution/lessonTeamSync';
export type {
  LessonTeamSkipReason,
  LessonTeamSkippedEntry,
  LessonTeamSyncResult,
  LessonTeamSyncState,
} from './evolution/lessonTeamSync';
// P3-3 / P3-5（2026-12-07）：外部文件 / 目录导入（只落项目级草稿；--update 可合并）
export {
  computeImportedLessonId,
  importLessonsFromPath,
  shortImportFileName,
} from './evolution/lessonImport';
export type {
  LessonImportOrder,
  LessonImportPreviewEntry,
  LessonImportResult,
  LessonImportSkipReason,
  LessonImportSkippedEntry,
  LessonImportSort,
} from './evolution/lessonImport';
// P3-4（2026-12-07）：生效教训导出（JSON 可回灌 /lesson import；Markdown 复用团队记忆格式）
export {
  exportLessonsToPath,
  selectExportableLessons,
} from './evolution/lessonExport';
export type {
  LessonExportError,
  LessonExportFilter,
  LessonExportFormat,
  LessonExportItem,
  LessonExportOrder,
  LessonExportResult,
  LessonExportSkippedEntry,
  LessonExportSkipReason,
  LessonExportSort,
} from './evolution/lessonExport';
// 2026-11-15：编排模式决策只读统计（判据① 度量；/patterns stats 的数据源）
export {
  PATTERN_DECISION_GATE_MIN_SESSIONS,
  summarizePatternDecisions,
} from './evolution/patternDecisionStats';
export type {
  PatternDecisionSessionInput,
  PatternDecisionSummary,
} from './evolution/patternDecisionStats';
// #1619：统一路由决策遥测聚合（基础 + 成本/延迟/成功/门禁/纠偏）
export {
  summarizeRouteDecisions,
  summarizeRouteDecisionOutcomes,
} from './evolution/routeDecisionStats';
export type {
  RouteDecisionSessionInput,
  RouteDecisionSummary,
  RouteDecisionOutcomeSummary,
} from './evolution/routeDecisionStats';
export { scheduleTopoBatches, computeTopoSkips } from './topoBatches';
export type {
  TopoBatchTask,
  TopoDependencyMode,
  TopoTaskStatus,
} from './topoBatches';
export {
  PitfallRegistry,
  pitfallRegistry,
  normalizePitfallKey,
} from './pitfalls/PitfallRegistry';
export type {
  PitfallEntry,
  PitfallRecordInput,
  PitfallSource,
} from './pitfalls/PitfallRegistry';

// 导出 SQLite 持久化存储
export { SqliteTaskStore, createSqliteTaskStore } from './db/SqliteTaskStore';
export type { TaskRun, SearchResult } from './db/SqliteTaskStore';
export { TASKS_SCHEMA, FTS5_SCHEMA, TABLE_NAMES } from './db/schema';
export { goalMetricsService } from './db/GoalMetricsService';
export type { GoalMetricsService as GoalMetricsServiceType } from './db/GoalMetricsService';

// 导出任务流编排
export { TaskFlowRegistry, taskFlowRegistry } from './TaskFlowRegistry';

// 导出依赖链服务
export { TaskDependencyService } from './TaskDependencyService';

// 导出通知服务
export { TaskNotificationService } from './TaskNotificationService';
export type { DeliveryRecord } from './types';

// 导出一致性核对
export { TaskReconciliationService } from './TaskReconciliationService';
export type {
  ReconciliationIssue,
  ReconciliationResult,
} from './TaskReconciliationService';
export * from './tasks-public-exports';
