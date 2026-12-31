// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `@openliri/office` 的外部端口（包内定义，app 装配时注入）。
 *
 * 包内**不得** import `@modules/*`（app/src）；以下能力在 app 侧由具体单例实现，
 * 通过结构兼容的窄接口传入。命名统一带 `Port` 后缀，避免与 app 层同名类型重复（R02）。
 */

import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import type { OfficeCLIInfo, OfficeCLIVersionConstraint } from './types';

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

/** 工作流引擎端口（运行 + Provider 注册，供 doc 生命周期装配 seam） */
export interface WorkflowEnginePort extends WorkflowRuntimePort {
  hasProvider(providerId: string): boolean;
  registerProvider(provider: WorkflowProviderPort): void;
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
  getWorkflowEngine: () => WorkflowEnginePort;
  createRunRecordCollector: (options?: {
    sessionId?: string;
  }) => RunRecordCollectorPort;
}

// ── doc 生命周期端口（app 的 MCP / ToolManager / FeatureFlag / 治理表） ──

/** 特性开关端口（app: kernel.feature） */
export interface FeatureFlagPort {
  isEnabled(flag: string): boolean;
}

/** 运行期工具元数据端口（app: registerRuntimeToolMeta） */
export interface DocRuntimeToolMetaPort {
  category: string;
  pack: string;
  riskClass: string;
  readOnly: boolean;
  destructive?: boolean;
}

/** 模块工具治理声明端口（app: OFFICE_TOOL_GOVERNANCE 的窄面） */
export interface OfficeToolGovernancePort {
  name: string;
  category?: string;
  pack?: string;
  riskClass: string;
  readOnly: boolean;
  destructive?: boolean;
}

/** doc 生命周期对全局工具管理器的端口（app: globalToolManager + registerRuntimeToolMeta） */
export interface DocToolManagerPort {
  registerTool(tool: Tool): void;
  unregisterTool(name: string): void;
  executeTool(
    name: string,
    params: Record<string, unknown>,
    context: Record<string, unknown>
  ): Promise<unknown>;
  registerToolMeta(name: string, meta: DocRuntimeToolMetaPort): () => void;
}

/** OfficeCLI MCP 配置形状（与 `buildOfficeCLIMcpConfig` 的结构兼容） */
export interface OfficeCliMcpConfigPort {
  type: 'stdio';
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * OfficeCLI 的 MCP 连接端口（app 侧以动态 `import('@openliri/mcp/**')` 实现）。
 *
 * 包内不直接触碰 MCP 全局单例；app 适配器只在方法被调用时加载 MCP 模块，
 * 保持既有「动态导入 + 失败隔离」时序。端口方法失败时抛错，由服务统一 catch 归类。
 */
export interface OfficeMcpPort {
  /** MCPServerManager 里是否已登记 officecli 服务器 */
  hasOfficeCliServer(): Promise<boolean>;
  /** 登记 officecli 服务器配置到 MCPServerManager */
  addOfficeCliServer(config: OfficeCliMcpConfigPort): Promise<void>;
  /** 主动通过 MCP 客户端连接 officecli；成功返回 true */
  connectOfficeCliDirect(config: OfficeCliMcpConfigPort): Promise<boolean>;
  /** 拉取 officecli 工具注入 toolsCache 并刷新工具桥；返回刷新数与注入数 */
  syncServerTools(config: OfficeCliMcpConfigPort): Promise<{
    count: number;
    injectedTools: number;
  }>;
  /** 读取 officecli 连接状态与存活状态集合（app: MCPServerManager + MCPServerStatus） */
  getOfficeCliConnectionStatus(): Promise<{
    connStatus: string | undefined;
    aliveStatuses: readonly string[];
  }>;
}

/** OfficeCLI 检测端口（缺省走包内 OfficeCLIDetector；测试可替换） */
export interface DocOfficeCliDetectionPort {
  detectOfficeCLI(): Promise<OfficeCLIInfo>;
  getVersionConstraint(): OfficeCLIVersionConstraint;
  resolveNativeBinary(): string | null;
  buildOfficeCLIMcpConfig(info: OfficeCLIInfo): OfficeCliMcpConfigPort;
}

/** 审计记录端口（app/包内 OfficeAuditLogger；测试可替换） */
export interface DocAuditPort {
  record(entry: {
    user: string;
    operation: string;
    target: string;
    result: 'success' | 'fail';
  }): Promise<void>;
}

/** doc 生命周期服务装配端口（app 侧注入，包内不 import @modules/*） */
export interface DocLifecyclePorts {
  featureFlag: FeatureFlagPort;
  tools: DocToolManagerPort;
  pipeline: DocPipelinePorts;
  mcp: OfficeMcpPort;
  governance: readonly OfficeToolGovernancePort[];
  /** 输出目录解析（缺省 infra resolveOutputDir） */
  resolveOutputDir?: () => string;
  /** OfficeCLI 检测（缺省包内 OfficeCLIDetector） */
  detection?: DocOfficeCliDetectionPort;
  /** 降级时的安装引导（缺省包内 registerOfficeCLIInstallPrompt） */
  registerInstallPrompt?: () => void;
  /** 审计记录（缺省包内 OfficeAuditLogger） */
  audit?: DocAuditPort;
  /** office:edit 工具工厂（app 可注入会话感知版本；缺省包内 createOfficeEditTool） */
  createEditTool?: () => Tool;
}
