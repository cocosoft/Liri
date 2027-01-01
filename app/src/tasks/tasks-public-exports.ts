/**
 * tasks 公开导出分片（P2 切片 8 / issue #1388；自 index.ts 迁出以守健康度 800 行阈值）
 */
// 导出分离式运行时
export { DetachedTaskRuntime } from './DetachedTaskRuntime';
export type {
  DetachedTaskConfig,
  DetachedTaskResult,
} from './DetachedTaskRuntime';

// 导出投递适配器
export { TaskDeliveryAdapter } from './TaskDeliveryAdapter';
export type { TaskDeliveryConfig } from './TaskDeliveryAdapter';

// 导出持久化任务队列
export { PersistentTaskQueue } from './PersistentTaskQueue';
export type {
  QueueEntry,
  QueueStats,
  QueueStatus,
} from './PersistentTaskQueue';

// 导出多阶段梦境
export {
  MultiPhaseDreamExecutor,
  isToolReadOnly,
  DREAM_PHASE_DEFAULTS,
} from './dream/DreamPhases';
export type {
  DreamPhase,
  DreamPhaseConfig,
  MultiPhaseDreamResult,
  DreamPhaseProgressCallback,
} from './dream/DreamPhases';

// 导出通用 task 接口类型
export type {
  TaskPriority,
  Task,
  TaskCreateOptions,
  TaskUpdateOptions,
  TaskQueryOptions,
  TaskStorage,
  TaskService,
  TaskExecutor,
  TaskQueue,
} from './types';

// 导出审计、状态服务
export { TaskAuditService } from './TaskAuditService';
export { TaskStatusService } from './TaskStatusService';
export type { SnapshotOptions, TaskStatusSnapshot } from './types';

// 导出生命周期追踪
export { LifecycleTracker } from './LifecycleTracker';
export type {
  LifecyclePhase,
  LifecycleEvent,
  ILifecycleTask,
} from './LifecycleTracker';

// 导出监控任务
export { MonitorTask } from './MonitorTask';
export type { MonitorTarget } from './MonitorTask';

// 导出 PDCA 编排器
export {
  LongRunningTaskOrchestrator,
  getOrCreateOrchestrator,
  getOrchestrator,
  getAllOrchestrators,
  setStepLoopFactory,
} from './LongRunningTaskOrchestrator';
export type {
  PdcaPhase,
  PdcaStatus,
  PdcaMetrics,
  StepLoopFactory,
} from './LongRunningTaskOrchestrator';
// P2（2026-11-04，方案 §3.3）：长程策略快照的会话侧端口（chat 装配期注册一次）
export { setTaskSessionPolicyPort } from './lro/taskSessionPolicyPort';
export type { TaskSessionPolicyPort } from './lro/taskSessionPolicyPort';
// P0-A 残留（2026-12-07）：用户回合在飞时让位计划推进的会话侧端口（chat 装配期注册一次）
export { setSessionTurnPort } from './lro/executeRoundGuards';
export type { SessionTurnPort } from './lro/executeRoundGuards';
// 2026-11-08：PDCA 终态回执（chat 装配期注册会话落点；见 `lro/terminalReceipt`）
export { setPdcaReceiptSink } from './lro/terminalReceipt';
// 2026-11-08：崩溃遗留被启动扫描标 abort 后的中断回执（入口层调用）
export { emitPdcaInterruptedReceipts } from './lro/terminalReceipt';
// B6（2026-11-09）：demand 会话中途发言并入当前计划（设计稿 §5-1；chat 侧单一入口）
export { appendSupplementToSession } from './lro/demandSupplement';
// P0-1（2026-11-10，demand 准入门）：PDL 快路径的交付留存（B3 契约在分流变化后仍生效）
export { persistDemandDeliveryText } from './lro/terminalReceipt';
// 2026-11-08（D55）：启动期失败收口（CLI `/goal start` 用；经本出口导出，禁止直连 lro 子目录）
export { markStartFailure } from './lro/checkpointPersist';
// P2（2026-11-04，方案 §3.3）：会话活跃长程任务（任务档审批的判定依据）
export {
  getActiveTaskIdForSession,
  releaseTaskScope,
} from './lro/taskScopeRegistry';
export type {
  PolicyReplayPatch,
  PolicySnapshotInput,
  TaskPolicySnapshot,
} from './lro/policySnapshot';
export { generateAuditReport } from './AuditReport';
export type { AuditReport, AuditStepEntry } from './AuditReport';
export {
  parseReviewFromText,
  isReviewPassed,
  formatReviewSummary,
} from './PlanReview';
export type { PlanReview, ReviewIssue, ReviewDecision } from './PlanReview';

// 导出 Curator 审查范围扩展
export { CuratorReviewScope, curatorReviewScope } from '@modules/tools';
export type {
  ExtendedReviewResult,
  FileReviewTarget,
  MemoryReviewTarget,
  ConfigReviewTarget,
  CuratorScopeConfig,
} from '@modules/tools';

// CG3 自主执行闭环
export {
  createCg3Services,
  wireSelfWakeToCron,
  wireAlwaysOnToChat,
  startCg3,
  getCg3,
} from './Cg3Bootstrap';
export type { Cg3BootstrapResult } from './Cg3Bootstrap';
// U-02（2026-10-20）：AlwaysOn 最小可用自主执行 —— 供 entry 层经模块出口引入（R03-002）
export { AlwaysOnManager } from './alwayson/AlwaysOnManager';
// 默认配置（含自评超时 / 预留 token —— entry 的自评实现读这里，避免魔法数字散落）
export { DEFAULT_ALWAYSON_CONFIG } from './alwayson/types';
export {
  bootstrapAlwaysOn,
  type AlwaysOnProject,
  type AlwaysOnBootstrapDeps,
  type AlwaysOnBootstrapResult,
} from './alwayson/AlwaysOnBootstrap';
export {
  ALWAYSON_ASSIGNMENT_STATE_ENDED,
  ALWAYSON_ASSIGNMENT_STATE_PENDING,
  ALWAYSON_ASSIGNMENT_STATE_RUNNING,
  createAlwaysOnBridge,
  type AlwaysOnBridge,
  type AlwaysOnBridgeDeps,
  type AlwaysOnPromptHooks,
  type AlwaysOnUsage,
  type AlwaysOnWorkspaceRef,
  type AlwaysOnWorkspacePrepareResult,
  type AlwaysOnWorkspaceFinishResult,
} from './alwayson/AlwaysOnBridge';
// 目标达成自评（2026-10-20）：纯函数（提示词构造 / 结构化解析）独立成模块，
// 模型调用仍由 entry 注入 ⇒ `tasks` 不依赖 `chat`（R00-001）。
export {
  buildGoalEvaluationPrompt,
  parseGoalEvaluation,
  unverifiedGoal,
  formatGoalAchievementLine,
  type AlwaysOnGoalVerdict,
  type AlwaysOnGoalEvaluation,
  type AlwaysOnGoalPromptInput,
} from './alwayson/goalEvaluator';
// 2026-10-08：删除 `CommandBridge` 再导出 —— 其**唯一**引用方 `AlwaysOnRuntime` 从未注入它
// （取证见该类 `tryRun()` 注释），删除后 `tasks/commands/CommandBridge.ts` 零消费者 ⇒ 一并删除。
// 2026-10-08：删除 `SteeringBridge` 再导出 —— 第二套 steering（`tasks/steering/SteeringBridge` +
// `query/SteeringManager`）实测**零外部消费者**且 `AlwaysOnRuntime.steerBridge` 从未注入/调用 ⇒
// 死代码。steering 现只有一套：`query/ReActLoop.steeringQueue`（见 §1.6 `context/steering` 事件）。
export { cg3DataDir, cg3Log } from './cg3Env';

// P2-9: 批量并行处理导出
export { BatchRunner } from './BatchRunner';
export type {
  BatchConfig,
  BatchWorker,
  BatchProgress,
  BatchItem,
  BatchResult,
} from './BatchRunner';

// P3-1: 任务蓝图目录导出
export {
  findBlueprint,
  renderBlueprintPrompt,
  BUILTIN_BLUEPRINTS,
} from './TaskBlueprintCatalog';
export type { TaskBlueprint, BlueprintSlot } from './TaskBlueprintCatalog';

// P3-13: 任务列表视图导出
export { sortAndFilterTasks, getTaskPillLabel } from './TaskListView';
export type { TaskListViewItem, TaskListViewConfig } from './TaskListView';

// P3-2: 跨进程调度锁
export {
  CrossProcessLock,
  createCronLock,
} from '@openliri/tasks/CrossProcessLock';
export type { CrossProcessLockOptions } from '@openliri/tasks/CrossProcessLock';

export * from './cron';

// 2026-12-06：任务完成总结（终态回执的「完成情况」要点，纯函数）
export * from './completionSummary';

export * from './PdcaWorkItemBridge.js';
// 2026-11-07（真机）：审计报告落盘读取（重启后恢复）经 barrel 暴露给服务层端口
export * from './lro/reporting.js';

// P33（2026-11-02）：已结束工作项的 Mandate 重校验（消息唤醒前）
export * from './autonomy/revalidate.js';
// P33/P35：自治策略读取（入口侧按 `sources.fs` 决定是否注册 fs 来源）
export { loadAutonomyPolicy } from './autonomy/policyConfig';

// P34（2026-11-02）：工单阶段派生 + 派工记录（方案 §5 P34）
export {
  deriveTicketStage,
  isPersonStage,
  ticketStageKey,
} from './ticketStage';
export type {
  AssignmentStateLike,
  PersonAction,
  ReportStateLike,
  TicketFacts,
  TicketStage,
} from './ticketStage';
export {
  ASSIGNMENT_STATE_RUNNING,
  isActiveAssignmentState,
  // P36-b（2026-11-02）：启动期收尾遗留 running 派工（ownership 投影的根因修复）
  closeOrphanRunningAssignments,
  closeTicketAssignmentStore,
  claimActiveTicketAssignment,
  findWorkItemIdBySession,
  getTicketAssignment,
  latestTicketAssignment,
  listTicketAssignments,
  listTicketAssignmentsBySession,
  cancelOrphanPendingAssignments,
  cancelPendingAssignmentById,
  listPendingAssignments,
  recoverOrphanRunningAssignments,
  updateTicketAssignment,
  upsertTicketAssignment,
  TICKET_ASSIGNMENTS_TABLE,
} from './ticketAssignmentStore';
export type {
  AssignmentState,
  ClaimActiveResult,
  ReportState,
  TicketAssignmentRecord,
} from './ticketAssignmentStore';
// P36-b（2026-11-02）：装配期收尾遗留 running 派工（ownership 投影的"永不解除持有"根因修复）
export {
  recoverOrphanPendingAssignments,
  registerPendingAssignmentResumer,
  resetOrphanAssignmentSweepForTest,
  resetPendingAssignmentResumersForTest,
  sweepOrphanAssignments,
  type PendingAssignmentResumer,
} from './ticketAssignmentRecovery';
// O1-2：工作项派工所有权协调器 + worker 槽位管理
export {
  WorkAssignmentCoordinator,
  type BeginWorkAssignmentInput,
  type BeginWorkAssignmentResult,
  type FinishWorkAssignmentOptions,
  type FinishWorkAssignmentResult,
} from './orchestration/WorkAssignmentCoordinator';
export {
  WorkerSlotManager,
  type WorkerSlotAcquireResult,
  type WorkerSlotConfig,
  type WorkerSlotLease,
  type WorkerSlotPriority,
  type WorkerSlotRequest,
  type WorkerSlotSnapshot,
} from './orchestration/WorkerSlotManager';

// P39（2026-11-02）：驾驶舱读侧聚合（方案 §5 P39）——纯函数；UI/评测集不在本批
export {
  COCKPIT_GROUP_LABELS,
  COCKPIT_GROUP_ORDER,
  buildCockpitSnapshot,
  checkCockpitInvariants,
  isPersonGroupKey,
} from './cockpit';
export type {
  CockpitGroup,
  CockpitItem,
  CockpitMetrics,
  CockpitSnapshot,
} from './cockpit';
export { loadCockpitItems, markActionableAttention } from './cockpit';
export type { CockpitSourceDeps } from './cockpit';
export {
  SYSTEM_ATTENTION_MIN_ATTEMPTS,
  buildCockpitAttention,
} from './cockpit';
export type {
  CockpitAttentionInboxInput,
  CockpitAttentionItem,
  CockpitAttentionSystemProblem,
} from './cockpit';
// P39-b-2：完整历史 / 一键接管判定（纯函数）
export {
  buildCockpitHistory,
  pickTakeoverSessionId,
  selectWorkItemDecisions,
} from './cockpit';
export type {
  CockpitDecisionFact,
  CockpitExecutionFact,
  CockpitHistory,
  CockpitWorkItemFact,
} from './cockpit';

// P38（2026-11-02）：统一 effects 队列（方案 §5 P38）——只导出内核，不接线具体分域台账
export { EffectQueue, EFFECT_QUEUE_TABLE } from './effects';
// P38-b-2：`reply` 影子队列（只写不派发；由宿主注入 channels 的影子端口）
export { REPLY_EFFECT_KIND, replyEffectKey, shadowReplyRelay } from './effects';
export {
  LAUNCH_EFFECT_KIND,
  claimLaunchEffect,
  getLaunchEffect,
  setLaunchEffectQueueForTest,
  settleLaunchEffect,
} from './effects';
export type { LaunchEffectClaim } from './effects';
export type {
  ReplyEffectPayload,
  ReplyShadowInput,
  ReplyShadowQueue,
} from './effects';
// P38-b-3：`reply` 派发运行时（开关开启时由宿主启动扫描器）
export {
  createDefaultReplyDispatchDeps,
  dispatchDueReplies,
  enqueueReplyEffect,
  kickReplyEffectDispatcher,
  setReplyEffectQueueForTest,
  startReplyEffectDispatcher,
} from './effects';
export type { ReplyDispatchDeps } from './effects';
// P39-b-2：effects 计数（面板观测面；单例连接）
export {
  getEffectCounts,
  getEffectProblems,
  pruneEffectQueue,
  setEffectCountsQueueForTest,
  toEffectCountsSummary,
} from './effects';
export type { EffectCountsSummary } from './effects';
export {
  EFFECT_CLAIM_STALE_MS,
  EFFECT_DEFAULT_LATER_MS,
  EFFECT_FAILURES_BEFORE_ERROR,
  EFFECT_KIND_MAX_ATTEMPTS,
  EFFECT_KINDS,
  EFFECT_MAX_RETRY_MS,
  EFFECT_RETRY_BASE_MS,
  EFFECT_STATUSES,
  EFFECT_STATUS_ATTEMPTING,
  EFFECT_STATUS_FAILED,
  EFFECT_STATUS_PENDING,
  EFFECT_STATUS_SETTLED,
  effectRetryDelay,
} from './effects';
export type {
  ClaimEffectResult,
  ClaimedEffect,
  EffectEntry,
  EffectKind,
  EffectOutcome,
  EffectStatus,
} from './effects';

// P35（2026-11-02）：Source / Trigger / Thread（方案 §5 P35）。
// 只导出实现，不在此处接线任何来源 —— 生产接线需先补消费者登记（CD02）。
export {
  SourceCursorStore,
  SOURCE_CURSORS_TABLE,
  SOURCE_TRIGGERS_TABLE,
} from './sources/cursor';
export { SourceRegistry } from './sources/registry';
export type { SourceRegistryOptions, TriggerHandler } from './sources/registry';
export {
  createCronSource,
  cronTickToInbound,
  CRON_SOURCE_ID,
} from './sources/cronSource';
export type { CronTick, CronTickFeed } from './sources/cronSource';
export {
  createFsSignalSource,
  fileSignalToInbound,
  FS_SOURCE_ID,
} from './sources/fsSignalSource';
export type { FileSignal, FsSignalSource } from './sources/fsSignalSource';
export {
  asThreadKey,
  computeTriggerId,
  toTrigger,
  SOURCE_EVENT_TYPES,
  THREAD_KEY_PREFIX,
} from './sources/types';
export type {
  EventSource,
  InboundEvent,
  OrchestrationSource,
  SourceEventType,
  SourceHealth,
  ThreadKey,
  Trigger,
} from './sources/types';

// 2026-09-24 R03-002 收敛：goal / swarm / selfwake 子目录统一出口
export {
  getTaskGoalStore,
  isTerminalGoalStatus,
  canTransitionGoal,
  TASK_GOALS_TABLE,
  TASK_GOAL_TERMINAL_STATUSES,
} from './goal/TaskGoalStore';
export type {
  TaskGoal,
  TaskGoalStatus,
  TaskGoalUpdateReason,
} from './goal/TaskGoalStore';
export { TaskGoalStore } from './goal/TaskGoalStore';
export {
  setGoalEventSink,
  emitGoalCreated,
  emitGoalUpdated,
  emitGoalStatusChanged,
  takeBatchGoalInstruction,
  takeIdleContinuationInstruction,
  takeMainSessionBudgetWrapUp,
} from './goal/GoalEvents';
export type { GoalEventAppender, GoalEventType } from './goal/GoalEvents';
export {
  isIdleContinuationTask,
  resolveIdleContinuation,
  enqueueIdleContinuation,
  IDLE_CONTINUE_TASK_PREFIX,
} from '@openliri/tasks/goal/goalIdleContinuation';
// D2+（2026-11-14）：重启后未达终态目标的**跨会话续接**（启动期登记一次唤醒）
export {
  isStartupGoalResumeTask,
  enqueueStartupGoalResumes,
  resolveStartupGoalResume,
  STARTUP_RESUME_TASK_PREFIX,
} from './goal/goalStartupResume';
export type {
  StartupResumeReport,
  StartupResumeTarget,
} from './goal/goalStartupResume';
// D3（2026-11-14）：持久 DAG 的重启续跑（启动期登记一次唤醒；触发走既有 selfWake 执行器）
export {
  buildPlanResumeInstruction,
  buildPlanResumeTaskId,
  enqueueStartupPlanResumes,
  isStartupPlanResumeTask,
  isPlanResumable,
  parsePlanResumeTaskId,
  PLAN_RESUME_MAX_PLANS,
  PLAN_RESUME_STALE_AFTER_MINUTES,
  PLAN_STARTUP_RESUME_TASK_PREFIX,
  planHeartbeatMs,
  resetStalePlanSteps,
  resolveStartupPlanResume,
  selectResumablePlans,
} from './plan/planStartupResume';
export type {
  PlanResumeReport,
  PlanResumeScheduler,
  PlanResumeSource,
  PlanResumeTarget,
} from './plan/planStartupResume';
// D7（2026-11-14）：计划影响预演（零执行；历史台账 + 工具副作用声明）
export {
  buildPlanImpactPreview,
  hasRecordedImpact,
  renderPlanImpactPreview,
} from './plan/planImpactPreview';
export type {
  PlanImpactOptions,
  PlanImpactPreview,
  PlanImpactRisk,
  ToolSideEffectClass,
} from './plan/planImpactPreview';
// D7 二期（2026-11-14）：`/plan preview` 的计划选择（纯函数）
export { selectPlanForPreview } from './plan/planPreviewSelection';
export type { SelectPlanForPreviewResult } from './plan/planPreviewSelection';
// D7 三期（2026-11-14）：副作用流水聚合（工具/计划维度）
export {
  buildSideEffectLog,
  collectPlanSideEffects,
  renderSideEffectLog,
} from './plan/sideEffectLog';
export type {
  RecordedFileOp,
  SideEffectLog,
  SnapshotLike,
} from './plan/sideEffectLog';
export {
  settleGoalForRun,
  settleGoalForTurn,
  settleGoalById,
  ensureGoalForBatch,
} from '@openliri/tasks/goal/goalRunBinding';
export type { GoalTurnReason } from '@openliri/tasks/goal/goalRunBinding';
export {
  chargeGoalUsage,
  chargeSessionGoalUsage,
  injectMainSessionBudgetWrapUp,
} from '@openliri/tasks/goal/goalBudget';
export { setSelfWakeResumeHandler } from './selfwake/SelfWakeService';
// T-⑥12（2026-10-03）：自唤醒续跑审计（`session/wake`）的唯一写入出口（注入式装配）
export {
  setSelfWakeAuditSink,
  hasSelfWakeAuditSink,
  recordSelfWake,
} from '@openliri/tasks/selfwake/SelfWakeAudit';
export { getCg3SelfWakeService } from './Cg3Bootstrap';
export {
  SLEEP_FOR_TOOL,
  SLEEP_UNTIL_TOOL,
  createSelfWakeToolExecutors,
} from '@openliri/tasks/selfwake/SelfWakeTools';
export {
  AgentSwarm,
  DEFAULT_SWARM_CONCURRENCY,
} from '@openliri/tasks/swarm/AgentSwarm';
export type {
  SwarmExecutor,
  AgentSwarmResult,
} from '@openliri/tasks/swarm/AgentSwarm';
