// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `@openliri/office` 的外部端口（包内定义，app 装配时注入）。
 *
 * 包内**不得** import `@modules/*`（app/src）；以下能力在 app 侧由具体单例实现，
 * 通过结构兼容的窄接口传入。命名统一带 `Port` 后缀，避免与 app 层同名类型重复（R02）。
 */

// ── 调度（app 的 CronJobStore + computeNextCronRunMs） ──────────────

/** 调度作业的最小结构（只声明办公侧读取的字段） */
export interface CronJobPort {
  id: string;
  name: string;
  schedule?: {
    expr?: string;
    tz?: string;
    display?: string;
    kind?: string;
    runAt?: string;
  };
  state?: string;
}

/** 调度作业存储端口（由 app 的 `CronJobStore` 实现；cron 求值在 infra 的 `utils/cron`） */
export interface CronJobStorePort {
  init(): Promise<void>;
  loadJobs(filter?: { enabled?: boolean }): Promise<CronJobPort[]>;
  /** 入参形状由 app 侧 `CronJobStore` 定义；包内只做透传，不读取字段 */
  upsertJob(job: unknown): Promise<void>;
  deleteJob(id: string): Promise<void>;
  close(): Promise<void>;
}

// ── 工作流 seam（app 的 WorkflowEngine 契约，结构兼容） ────────────

export type WorkflowStopReasonPort = 'completed' | 'cancelled' | 'error';

export interface WorkflowStepSpecPort {
  id: string;
  description: string;
  tool: string;
  params?: Record<string, unknown>;
  dependsOn?: string[];
}

export interface WorkflowDefinitionPort {
  name: string;
  description: string;
  steps: WorkflowStepSpecPort[];
}

export interface WorkflowRunResultPort {
  stopReason: WorkflowStopReasonPort;
  completedSteps: string[];
  value?: unknown;
  error?: string;
}

export type WorkflowStepOutcomePort = 'completed' | 'failed' | 'cancelled';

export interface WorkflowStepStartReportPort {
  stepId: string;
  tool: string;
  description: string;
  startedAt: number;
}

export interface WorkflowStepEndReportPort {
  stepId: string;
  outcome: WorkflowStepOutcomePort;
  error?: string;
}

export interface WorkflowStepReporterPort {
  onStepStart?(report: WorkflowStepStartReportPort): void;
  onStepEnd?(report: WorkflowStepEndReportPort): void;
}

/** 领域 Provider 契约（由 app 的 `WorkflowEngine.registerProvider` 消费） */
export interface WorkflowProviderPort {
  readonly providerId: string;
  listWorkflows(): WorkflowDefinitionPort[];
  execute(
    definition: WorkflowDefinitionPort,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    stepReporter?: WorkflowStepReporterPort
  ): Promise<WorkflowRunResultPort>;
}

// ── doc 流水线运行期端口（app 的 ToolRegistry / CoreAPI / WorkflowEngine） ──

/** 工具查找端口（`getToolRegistry().getTool(name)` 的窄面） */
export interface ToolLookupPort {
  getTool(name: string):
    | {
        name: string;
        execute(
          input: Record<string, unknown>,
          context: unknown
        ): Promise<unknown>;
      }
    | null
    | undefined;
}

/** 文档工作流进度落盘端口（`CoreAPI.getChatManager().persistDocWorkflowProgress`） */
export interface DocWorkflowProgressPort {
  persistDocWorkflowProgress(sessionId: string, data: unknown): Promise<void>;
}

/** 工作流运行端口（`getWorkflowEngine()` 的窄面） */
export interface WorkflowRuntimePort {
  execute(
    workflow: string,
    params: Record<string, unknown>,
    options?: Record<string, unknown>
  ): Promise<WorkflowRunResultPort>;
}

/** run 记录收集器（`createRunRecordCollector` 的窄面） */
export interface RunRecordCollectorPort {
  observer: unknown;
  record: unknown;
  drain(): Promise<void>;
}

/** doc 流水线装配端口（app 侧注入，包内不触碰全局单例） */
export interface DocPipelinePorts {
  getToolRegistry: () => ToolLookupPort;
  getCoreAPI: () => { getChatManager(): DocWorkflowProgressPort };
  getWorkflowEngine: () => WorkflowRuntimePort;
  createRunRecordCollector: (options?: {
    sessionId?: string;
  }) => RunRecordCollectorPort;
}
