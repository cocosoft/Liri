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
 * CoreAPI 实现
 * 串联现有的 ChatManager、ToolManager、Coordinator、ConverterEngine 等服务
 * 作为应用唯一对外门面，为所有外部入口提供一致的功能入口
 */

import { existsSync, promises as fsPromises } from 'fs';
import { join } from 'path';
import { resolveScopedDataDir } from '@openliri/infra/environment';
import {
  assertMetadataRevision,
  planSessionInputEnqueue,
  readMetadataRevision,
  readSessionQueueEvents,
  SessionMessageSnapshotStore,
} from '@modules/session';
import { configManager } from '@openliri/infra/config';
import { broadcastEvent } from '@openliri/infra/utils/eventBroadcast';
// C1（2026-09-30 D-98/D-101）：任务运维**服务层端口**（用于给 `getTaskOpsPort()` 显式标注返回类型）
import type { TaskOpsPort } from '@openliri/service/runtime/api/taskOpsPorts';
import type {
  KnowledgeOpsPort,
  SemanticStoreOpsPort,
} from '@openliri/service/runtime/api/knowledgeOpsPorts';
// C1（2026-09-30 D-106）：AI 运维**服务层端口**（用于给 `getAiOpsPort()` 显式标注返回类型）
import type { AiOpsPort } from '@openliri/service/ports/aiOpsPorts';
// C1（2026-09-30 D-111）：三个小域**服务层端口**（用于给 `getXxxOpsPort()` 显式标注返回类型）
import type { QueryOpsPort } from '@openliri/service/runtime/api/queryOpsPorts';
import type { BuddyOpsPort } from '@openliri/service/runtime/api/buddyOpsPorts';
import type { CommandsOpsPort } from '@openliri/service/runtime/api/commandsOpsPorts';
import type { WorkspaceOpsPort } from '@openliri/service/runtime/api/workspaceOpsPorts';
import type { ProjectOpsPort } from '@openliri/service/runtime/api/projectOpsPorts';
import type { PluginAdminPort } from '@openliri/service/runtime/api/pluginAdminPorts';
import type { SkillsOpsPort } from '@openliri/service/runtime/api/skillsOpsPorts';
import type { AutoReplyPort } from '@openliri/service/runtime/api/autoReplyPorts';
import type { A2APort } from '@openliri/service/runtime/api/a2aPorts';
import type { ToolsPort } from '@openliri/service/runtime/api/toolsPorts';
import type { TenantPurgeReport } from '../tenantPurgeContract';
import type { BridgePort } from '@openliri/service/runtime/api/bridgePorts';
import type { SandboxOpsPort } from '@openliri/service/runtime/api/sandboxOpsPorts';
import type { ChatRequestOpsPort } from '@openliri/service/runtime/api/chatRequestOpsPorts';
import type { AutoCompactServiceRefPort } from '@openliri/service/runtime/api/compactPorts';
import type { EmbeddingRefPort } from '@openliri/service/runtime/api/embeddingPorts';
import type { SessionCheckpointRefPort } from '@openliri/service/runtime/api/sessionCheckpointPorts';
// D-227（2026-10-02，B12 `runtime -> app` 收口）：`AutoCompactService` 原为压缩域**同步**门面所需
// （见 `createAutoCompactService()`）；现改经 `CoreApiAppDeps.createAutoCompactService` 由组合根注入
// ⇒ 删除 `@modules/compaction` 静态值导入（该「文件 × 模块」豁免对随之消失）。
// 2026-10-01（子批 F `runtime -> query` 收口）：B13 的「检查点清理同步门面」已**作废**
// —— `FileCheckpointStorage` 已下沉 `session/storage/`(service)，`session/**` 回归同模块直连
// ⇒ 本文件不再需要静态导入 `@modules/query`（该「文件 × 模块」对随之消失）。
import { DomainSnapshotOps } from './domainSnapshotOps';
import { resolveStreamFinishReason } from '@openliri/service/runtime/api/streamTermination';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import { MessageMutation } from '@openliri/service/runtime/api/messageMutation';
import { SessionTitling } from '@openliri/service/runtime/api/sessionTitling';
// C3-S1（2026-10-09，`.trae/specs/core-api-impl-split.md`）：工具查询 / 会话 CRUD 与查询 /
// 代理任务 / 文件类型 —— 自本文件**纯搬迁**（只搬不改）至 `sessionAgentOps.ts`；此处仅薄转发。
import { SessionAgentOps, type ToolVisibilityOps } from './sessionAgentOps';
// C3-S3（2026-10-09，`.trae/specs/core-api-impl-split.md`）：LLM 客户端懒初始化 / 模型解析 /
// 非流式 `chat` —— 自本文件**纯搬迁**（只搬不改）至 `llmChatOps.ts`；此处仅薄转发。
import { LlmChatOps, type LlmChatAiOps } from './llmChatOps';
import type { ChatStreamRuntimePort } from './chatStreamOps';
// S2（2026-11-19）：流式对话（chatStream + 私有助手）**纯搬迁**至 chatStreamOps.ts → 薄转发
import { ChatStreamOps } from './chatStreamOps';
import type { CoreAPI } from './CoreAPI';
import {
  setCronChangeListener,
  type CronChangeNotice,
} from '@openliri/tasks/cron/changeNotifier';
import type {
  ChatRequest,
  ChatResponse,
  ChatStreamChunk,
  ToolCallSpec,
  ToolResult,
  ToolInfo,
  SessionInfo,
  SessionCreateParams,
  SessionWorkspaceInfo,
  UpdateSessionWorkspaceResult,
  AgentTaskParams,
  AgentProgress,
  AgentResult,
  ConvertFileParams,
} from './CoreAPI';
import type {
  ConversionResult,
  FileInfo,
  ToolVisibilityReport,
} from '@modules/tools';
// D-227（2026-10-02，B12）：仅保留**类型位**（`ReturnType<typeof getConverterEngine>` / `FileTypeDetector`）；
// 值改经 `CoreApiAppDeps` 注入 ⇒ 删除 `@modules/tools` 静态值导入。
import type { getConverterEngine, FileTypeDetector } from '@modules/tools';
// C3-S3（2026-10-09）：`createPermissionManager` 随 `ensureLLMClientInitialized` 迁至 `llmChatOps.ts`
// ⇒ 本文件不再需要该静态值导入（已移除）。
import type { ChatManager } from '@modules/chat';
// D-227（2026-10-02，B12 `runtime -> app` 收口）：原静态值导入 `createChatManager` / `computeUnifiedDiff` /
// `eventNotificationService` / `getCheckpointService` 分别改经 `CoreApiAppDeps` 注入（同步门面）
// 或**方法内动态导入**（异步路径）⇒ 删除 `@modules/chat` 静态值导入（该「文件 × 模块」豁免对随之消失）。
// B2（2026-10-05）：`verifySessionDerivation` 转发签名所需的类型位（实现已外迁 `sessionMessagesRead.ts`）
import type { DerivationDiff, LiteSessionSummary } from '@modules/session';
import type { SessionRoundSummariesResult } from '@openliri/service/runtime/api/roundSummaries'; // B2：按轮摘要返回体

import type { LiriEvent } from '@modules/session/types/events';
import type { SessionManager } from '@modules/session/types/session';
// P3-2（2026-11-16）：onToolCall 两阶段（start / end）产物外移为独立模块
// （原闭包内联段 ~280 行，曾使本文件越过 R04-001 的 2000 行上限）
import type { ToolManager } from '@modules/tools';
import type { Coordinator } from '@openliri/service/runtime/coordinator';
import { coordinator as defaultCoordinator } from '@openliri/service/runtime/coordinator';
import { getLogger } from '@openliri/infra/monitoring';
// D-227（2026-10-02，B12）：`AppError` / `ErrorCategory` / `ErrorSeverity` 供 `appDeps` 懒解析缺注入时抛错。
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
// C3-S3（2026-10-09）：`DEFAULT_MODEL_SENTINEL` 随 `resolveSmartModel` 迁至 `llmChatOps.ts`（已移除）。
// 状态块 statusType 契约（CS02：判据为结构化标记，勿写字面量）
// D-227（2026-10-02，B12 `runtime -> app` 收口）：`@modules/ai` 仅保留**类型位**。
// 同步门面所需（`modelRouter` / `RouteKey` / `resolveModelRoute`）改经 `CoreApiAppDeps.router` 注入；
// 异步路径（`resolveModelRoute` / `RouteKey` / `providerRegistry` / `ToolAwareClient` / `detectPhase` /
// `syncDBProvidersToRegistry` / `detectUnifiedProviders`）改**方法内动态导入**。
import type { SmartRouter, RouteDecision } from '@modules/ai';
// D-227：`getToolManager` 值改经 `CoreApiAppDeps.toolManager` 注入 ⇒ 删除静态值导入。
// 2026-10-01（子批 F `runtime -> agent` 收口）：原顶层静态导入 `getTitleGenerator`，但其**唯一**
// 使用点在 **async** 方法 `generateSessionTitle()` 内 ⇒ 按本文件**既有模式**（同 `getToolsPort()`
// 内的 `await import('@modules/tools')`）改为**方法内动态导入** ⇒ 该「文件 × 模块」对消失
// （转入 R00-003 上报），并附带**懒加载**收益（模块求值期不再拉入 `agent`）。

// [v1.2] costTracker.addCost / recordCost / getCostMetricsBridge 已迁移到 COST_RECORDED 事件订阅者（cost/index.ts）

const logger = getLogger('runtime:api:CoreAPIImpl');

let _coreApiInstance: CoreAPIImpl | null = null;
let sharedMessageSnapshotStore: SessionMessageSnapshotStore | null = null;
let sharedMessageSnapshotRoot = '';

// C3-S1（2026-10-09）：`countConversationMessages` / `countUserMessages` 已随会话查询实现
// 迁至 `sessionAgentOps.ts`（仅在彼处使用）。

/**
 * 模型路由**窄契约**（U7 试点，2026-10-06）。
 *
 * 缘起：`dev_docs/任务计划-20261004.md` §19.4-**U7**「为 14 个 `*Router` 定义 `IRouter` 基契约」
 * 原判「不排期」。回仓做 **13 个 `*Router` 全量族普查**后**订正试点对象**：
 * - ❌ 原建议的「3 个 generation Router」前提**不成立** —— `ImageInputRouter` 是**决策**路由器
 *   （`route()` 返回 `ImageInputDecision`，且该 `route()` **生产零调用**），与两个生成编排器不同族；
 *   `ImageGenerationRouter` / `VideoGenerationRouter` **各只有 1 个生产消费者**（各自 Tool）⇒ 抽公共
 *   契约只会得到"零多态消费者的死契约"（违反 06 报告判据「收口靠删非合」与 CS03 不做投机抽象）。
 * - ✅ 全仓**唯一**满足「≥1 真实多态消费者」的角色 = **模型路由**：`ai/router/resolveModelRoute.ts:103-126`
 *   与 `CoreAPIImpl.resolveSmartModel()` 在 `SmartRouter` / `ModelRouter` 间真实二选一；且本端口
 *   已有**两个实现**（生产适配 = 组合根 `BootPipelineIntegrator.ts:66-71`；测试桩）。
 *
 * 因此本契约**不新增抽象层**，只把此处**既有的内联匿名类型具名化**（零行为变更），
 * 使其可被单测直接锁定（`app/tests/runtime/modelRouteResolverContract.test.ts` 穷尽断言）。
 *
 * ⚠️ 字段一律用 `unknown` / 基础类型，**不引入 app 类型导入**（沿用本文件端口约定，见下）。
 */
export interface ModelRouteResolver {
  /** 默认任务档的模型名（空串表示未配置） */
  resolveDefault(): string;
  /** 按阶段上下文解析（`phase` 用 `unknown`，落点由组合根收窄） */
  resolveWithPhase(phase: unknown): string | null;
  /** 对话档模型名（异步：需读任务分工 / DB） */
  resolveChat(): Promise<string>;
}

/**
 * app 层能力注入包（组合根注册；CoreAPIImpl 属 service 层，禁止静态依赖 app 层）
 *
 * D-227（2026-10-02，B12 `runtime -> app` 收口）：`CoreAPIImpl` 原**静态**值导入
 * `@modules/{tools,chat,ai,compaction}`（4 条 `runtime -> app` 倒挂）⇒ 改为由**入口层组合根**
 * （`bootstrap/pipeline/BootPipelineIntegrator` / `entrypoints/init`）经 `setCoreApiAppDeps()` 注入。
 *
 * ⚠️ 字段用 `unknown` 以**避免新增 app 类型导入**（端口不引 app 类型，连 `import type` 也按仓内
 * 既有端口约定避免）；各**落点**处用 `as` 收窄（本文件已有 `as never` 收窄先例）。
 */
export interface CoreApiAppDeps {
  chatManager: unknown; // 运行期类型 ChatManager（落点处收窄）
  toolManager: unknown; // ToolManager
  converterEngine: unknown; // ReturnType<typeof getConverterEngine>
  fileTypeDetector: unknown; // FileTypeDetector
  /** ai 路由器：**已绑定**操作（隐藏 modelRouter + RouteKey + resolveModelRoute 三符号）；契约见 `ModelRouteResolver` */
  router: ModelRouteResolver;
  /** chat 的检查点服务（同步门面 getSessionCheckpointRef 用） */
  getCheckpointService: () => unknown;
  /** compaction 的每调用新建工厂（createAutoCompactService 用） */
  createAutoCompactService: () => unknown;
  /** ai 的全局 embedding 管理器（同步门面用） */
  globalEmbeddingManager: unknown;
  /**
   * 命令端口工厂（2026-11-24，R00-003 收口）：`commands` 域实现留在 app 层，由**入口层组合根**注入。
   *
   * 原先 `DomainSnapshotOps.getCommandsOpsPort()` 内部 `await import('@modules/commands')` /
   * `.../CommandExecutor.js` —— 属 service → app 的动态跨层引用（静态正则看不见）。
   * 现改为与 `chatManager` / `toolManager` 同一手法：组合根注入，service 侧只调端口。
   *
   * @param chatManager 会话管理器（`brief` 等会话级命令经 `context.chatManager` 取本会话消息）
   */
  commandsOps: (chatManager?: unknown) => CommandsOpsPort;
  /**
   * 知识库文档 provider 的**惰性门面**（2026-11-24，R00-003 收口）。
   *
   * 原先 `DomainSnapshotOps.buildKnowledgeDocsIndex()` / `clearKnowledgeDocsCache()` 内部
   * `await import('@modules/docs/FileDocsProvider')` —— service → app 的动态跨层引用。
   * 现将取值下沉为注入：组合根以**每次调用再 import** 的方式实现，保持原有的惰性时机。
   */
  knowledgeDocsProvider: {
    buildIndex(): ReturnType<CoreAPI['buildKnowledgeDocsIndex']>;
    clearCache(): Promise<void>;
  };
  /**
   * 梦境（dream）运维的**惰性门面**（2026-11-24，R00-003 收口）。
   *
   * 原先 `DomainSnapshotOps` 的 4 个 dream 方法各自 `await import('@modules/dream/<叶子>')`
   * —— service → app 的动态跨层引用（按叶子导入以避开整条桶面）。现由组合根注入同样的
   * 叶子级惰性实现：**每次调用再 import**，HTTP 路径的加载面与缓存时机不变。
   */
  dreamOps: {
    listCycles(params: unknown): Promise<object>;
    queryCycles(filter: unknown): Promise<{ cycles: unknown; stats: unknown }>;
    getCycle(cycleId: string): Promise<unknown | null>;
    readMetrics(): Promise<unknown | null>;
  };
  /**
   * 自动回复运行时门面（2026-11-24，R00-003 收口）：原 `DomainSnapshotOps` 内以相对路径
   * 动态导入 `auto-reply`；A6-2a 起业务实现已迁入 `@openliri/auto-reply` 包。
   */
  autoReplyOps: () => Promise<AutoReplyPort>;
  /**
   * Buddy 运维门面（2026-11-24，R00-003 收口）：原 `DomainSnapshotOps.getBuddyOpsPort()`
   * 内部按需动态导入 `@modules/buddy`（桶）/ `dreamLogStore` / `growthPersistence`。
   */
  buddyOps: () => BuddyOpsPort;
  /**
   * 2026-12-27（P1-2）：infrastructure 只读运维门面，由入口层组合根注入。
   * 均为可选（既有测试夹具零改动）：未注入时 CoreAPI 方法 fail-closed 抛错；
   * 实现保持“每次调用再 import”（见 entrypoints/coreApiAppDepsFacades.ts）。
   */
  vfsMountRegistry?: () => Promise<{ has(name: string): boolean }>;
  resourceGovernorSnapshot?: () => Promise<{
    enabled: boolean;
    limit: number;
    inflightCount: number;
    observedPeakInflight: number;
    observedLimitHits: number;
  }>;
  moduleEnablementSnapshot?: () => Promise<unknown>;
  /** 2026-12-27（P1-2）：沙箱配置/探测能力只读门面（infrastructure handler 经此取数） */
  sandboxOps?: () => Promise<SandboxOpsPort>;
  /** 2026-12-27（P1-2）：Git 上下文快照门面（runtime -> context 收口） */
  gitContextSnapshot?: () => Promise<{
    isGitRepo: boolean;
    status: {
      branch: string;
      mainBranch: string;
      status: string;
      recentCommits: string;
      userName: string | null;
    } | null;
  }>;
  /** 2026-12-27（P1-2）：PathGuard 指标门面（runtime -> chat 收口其中 1 个文件） */
  pathGuardOps?: () => Promise<{
    getMetrics(): Promise<Record<string, unknown>>;
    resetMetrics(): Promise<void>;
  }>;
  /** 2026-12-27（P1-2 切片 6）：项目运维端口门面（runtime -> project 收口） */
  projectOps?: () => Promise<ProjectOpsPort>;
  /** 2026-12-27（P1-2 切片 6）：插件管理端口门面（runtime -> plugins 收口） */
  pluginAdminPort?: () => Promise<PluginAdminPort>;
  /** 2026-12-27（P1-2 切片 7）：聊天请求归一化门面（infrastructure -> ai/chat 收口） */
  chatRequestOps?: () => Promise<ChatRequestOpsPort>;
  /** 2026-12-27（P1-2 切片 8）：A2A 对外面端口门面（runtime -> agent 收口） */
  a2aPort?: () => Promise<A2APort>;
  /** 2026-12-27（P1-2 切片 8）：fast-mode 状态解析门面（runtime -> agent 收口） */
  fastModeState?: (input: {
    globalConfig?: unknown;
  }) => Promise<{ enabled: boolean }>;
  /** 2026-12-27（P1-2 切片 9）：工作空间运维端口门面（runtime -> workspaces/workspace 收口） */
  workspaceOps?: () => Promise<WorkspaceOpsPort>;
  /** 2026-12-27（P1-2 切片 9）：工作空间注册表查询门面（runtime -> workspaces 收口） */
  workspaceStorageOps?: () => Promise<{
    listWorkspaceEntries(): Promise<
      Array<{
        id: string;
        name: string;
        path: string;
        description: string | undefined;
        createdAt: string;
        updatedAt: string;
      }>
    >;
    getWorkspacePath(workspaceId: string): Promise<string | null>;
    deleteWorkspace(path: string): Promise<void>;
  }>;
  /** 2026-12-27（P1-2 切片 9）：Bridge 运行时端口门面（runtime -> workspaces 收口） */
  bridgePort?: () => Promise<BridgePort>;
  /** 2026-12-27（P1-2 切片 10）：会话工作目录解析门面（runtime -> chat 收口） */
  workspaceSessionInfoOps?: () => Promise<{
    resolveRegisteredSessionWorkspaceInfo(
      sessionId?: string
    ): Omit<SessionWorkspaceInfo, 'isStreaming'> | undefined;
    resolveSessionWorkspaceInfoFromMetadata(input: {
      sessionId: string;
      metadata: Record<string, unknown> | undefined;
    }): Omit<SessionWorkspaceInfo, 'isStreaming'>;
  }>;
  /** 2026-12-27（P1-2 切片 10）：内核会话观测门面（runtime -> chat 收口） */
  kernelObservationOps?: () => Promise<{
    observeSession(sessionId: string): Promise<{
      observation: import('@modules/session').SessionObservation;
      liveTurnSnapshot: import('@modules/session').LiveTurnSnapshot | null;
    } | null>;
  }>;
  /** 2026-12-27（P1-2 切片 10）：chatStream 运行时能力门面（runtime -> chat 收口） */
  chatStreamRuntime?: () => Promise<ChatStreamRuntimePort>;
  /** 2026-12-27（P1-2 切片 11）：工具运行时端口门面（runtime -> tools 收口） */
  toolsOps?: () => Promise<ToolsPort>;
  /** 2026-12-27（P1-2 切片 11）：工具可见性报表门面（runtime -> tools 收口） */
  toolVisibilityOps?: () => Promise<ToolVisibilityOps>;
  /** 2026-12-27（P1-2 切片 12）：Office 路由分发门面（infrastructure -> doc 收口） */
  officeRoutes?: () => Promise<{
    dispatch(
      method: string,
      url: string,
      req: import('http').IncomingMessage,
      res: import('http').ServerResponse
    ): Promise<boolean>;
  }>;
  /** 2026-12-27（P1-2 切片 13）：租户清除编排门面（runtime -> query/skills/tasks/ai 收口） */
  tenantPurge?: () => Promise<{
    purgeTenant(tenantId: string): Promise<TenantPurgeReport>;
  }>;
  /** 2026-12-27（P1-2 切片 14）：查询运维端口门面（runtime -> query 收口） */
  queryOps?: () => Promise<QueryOpsPort>;
  /** 2026-12-27（P1-2 切片 15）：技能运维端口门面（runtime -> skills 收口） */
  skillsOps?: () => Promise<SkillsOpsPort>;
  /** 2026-12-27（P1-2 切片 15）：技能辅助能力门面（runtime -> skills 收口） */
  skillsHelpers?: () => Promise<
    import('@openliri/service/runtime/api/skillsOpsPorts').SkillsHelperOps
  >;
  /** 2026-12-27（P1-2 切片 16）：任务运维端口门面（runtime -> tasks 收口） */
  taskOps?: () => Promise<TaskOpsPort>;
  /** 2026-12-27（P1-2 切片 16）：代理任务执行门面（runtime -> tasks 收口） */
  agentTaskOps?: () => Promise<import('./CoreAPI').AgentTaskOpsFacade>;
  /** 2026-12-27（P1-2 切片 17）：AI 运维端口门面（runtime -> ai 收口） */
  aiOps?: () => Promise<AiOpsPort>;
  /** 2026-12-27（P1-2 切片 17）：语义存储创建门面（runtime -> ai 收口） */
  semanticStoreOps?: () => Promise<SemanticStoreOpsPort>;
  /** 2026-12-27（P1-2 切片 17）：LLM 对话 AI 依赖门面（runtime -> ai 收口） */
  llmChatAi?: () => Promise<LlmChatAiOps>;
}

let _registeredAppDeps: CoreApiAppDeps | undefined;
/** 组合根注册（entry 层调用；见 `bootstrap/pipeline/BootPipelineIntegrator.ts`） */
export function setCoreApiAppDeps(deps: CoreApiAppDeps): void {
  _registeredAppDeps = deps;
}

/**
 * 创建 CoreAPIImpl 实例
 * 支持传入可选依赖覆盖，未传入时使用全局默认实例
 */
export function createCoreAPI(
  options?: ConstructorParameters<typeof CoreAPIImpl>[0]
): CoreAPIImpl {
  return new CoreAPIImpl(options);
}

/**
 * 获取全局 CoreAPIImpl 单例
 * 首次调用时自动创建，使用全局默认依赖
 */
export function getCoreAPI(): CoreAPIImpl {
  if (!_coreApiInstance) {
    _coreApiInstance = createCoreAPI();
  }
  return _coreApiInstance;
}

/**
 * S2（2026-11-19，`.trae/specs/core-api-impl-split.md`）：`resolveStreamErrorCode` /
 * `shouldPersistStreamFallback` 两个纯函数随 `chatStream` **原样搬迁**至 `chatStreamOps.ts`
 * （其消费面就是该文件的流式主路径；契约单测已改指新文件）。
 */

// 2026-11-06（N-2）：`resolveStreamFinishReason` 已外移到
// `@openliri/service/runtime/api/streamTermination`（本文件逼近 R04-001 的 2000 行上限）；
// 此处**转发导出**保留既有消费面（测试与通道侧仍从 CoreAPIImpl 取用）。
export { resolveStreamFinishReason };

/**
 * CoreAPI 实现类
 * 通过构造函数注入依赖，所有参数均为可选，默认使用全局单例
 */
export class CoreAPIImpl implements CoreAPI {
  /**
   * D-227（2026-10-02，B12）：内联 app 依赖（构造器注入；测试/入口覆盖用）。
   * 未提供时统一回退到组合根注册的 {@link CoreApiAppDeps}（懒解析，见 `appDeps` getter）。
   */
  private readonly _inlineAppDeps?: CoreApiAppDeps;
  private readonly _inlineChatManager?: ChatManager;
  private readonly _inlineToolManager?: ToolManager;
  private readonly _inlineConverterEngine?: ReturnType<
    typeof getConverterEngine
  >;
  private readonly _inlineFileTypeDetector?: FileTypeDetector;
  /** D-227：会话管理器懒解析（避免构造期访问 app 依赖 —— 与注册时序解耦） */
  private _sessionManager?: SessionManager;
  private coordinator: Coordinator;
  /** 模型名内存缓存（仅作后备，事实来源为 ModelRouter DB） */
  private _modelName: string;
  /** B1（2026-10-05）：领域只读快照 / 梦境 / 知识库文档 / 端口聚合实现（外迁 `domainSnapshotOps.ts`） */
  private readonly domainSnapshotOps = new DomainSnapshotOps();
  /** B2（2026-10-05）：消息读取 / 事件派生 / 派生校验 / 事件流 / 审批块实现（外迁 `sessionMessagesRead.ts`） */
  private readonly sessionMessagesRead: SessionMessagesRead =
    new SessionMessagesRead({
      getChatManager: () => this.chatManager,
      getSessionManager: () => this.sessionManager,
      // B3（2026-10-05）：`_filterDeletedRanges` 已随 C14 外迁并改名 public `filterDeletedRanges`。
      getFilterDeletedRanges:
        () =>
        <T>(sessionId: string, messages: T[]) =>
          this.messageMutation.filterDeletedRanges<T>(sessionId, messages),
      getMessageSnapshotStore: () => {
        const kernelDir = join(resolveScopedDataDir(), 'session-kernel');
        if (!existsSync(kernelDir)) return null;
        if (
          !sharedMessageSnapshotStore ||
          sharedMessageSnapshotRoot !== kernelDir
        ) {
          sharedMessageSnapshotStore = new SessionMessageSnapshotStore(
            kernelDir
          );
          sharedMessageSnapshotRoot = kernelDir;
        }
        return sharedMessageSnapshotStore;
      },
    });

  /** B3（2026-10-05）：消息编辑 / 回滚实现（外迁 `messageMutation.ts`） */
  private readonly messageMutation: MessageMutation = new MessageMutation({
    getChatManager: () => this.chatManager,
    getSessionManager: () => this.sessionManager,
    getCleanupOrphanAttachments: () => (sid, ids) =>
      this.cleanupOrphanAttachments(sid, ids),
    // ⚠️ 闭包惰性求值：`sessionMessagesRead` 的 `getFilterDeletedRanges` 与
    // `messageMutation` 的 `getDeriveSessionMessagesFromEvents` 互指（两模块形成惰性引用环），
    // 因均为**调用时**求值 ⇒ 无构造顺序问题、无运行时递归。
    getDeriveSessionMessagesFromEvents: () => (sid) =>
      this.sessionMessagesRead._deriveSessionMessagesFromEvents(sid),
  });
  /** B4（2026-10-05）：标题 / 元数据 / 执行阶段追踪实现（外迁 `sessionTitling.ts`） */
  private readonly sessionTitling: SessionTitling = new SessionTitling({
    getChatManager: () => this.chatManager,
  });

  /** C3-S1（2026-10-09）：工具查询 / 会话 CRUD / 代理任务 / 文件类型（外迁 `sessionAgentOps.ts`） */
  private readonly sessionAgentOps: SessionAgentOps = new SessionAgentOps({
    getToolManager: () => this.toolManager,
    getToolVisibilityOps: () =>
      this.requireAppFacade(
        'toolVisibilityOps',
        this.appDeps.toolVisibilityOps
      ),
    getChatManager: () => this.chatManager,
    getSessionManager: () => this.sessionManager,
    getSessionMessagesRead: () => this.sessionMessagesRead,
    getMessageMutation: () => this.messageMutation,
    getSessionTitling: () => this.sessionTitling,
    getCoordinator: () => this.coordinator,
    getConverterEngine: () => this.converterEngine,
    getFileTypeDetector: () => this.fileTypeDetector,
    // P1（2026-11-03）：HTTP/CoreAPI 工具执行的权限门（唯一入口 `authorizeToolCall`）
    getPermissionManager: () => this.chatManager.getPermissionManager(),
  });
  /** C3-S3（2026-10-09）：LLM 懒初始化 / 模型解析 / 非流式 chat（外迁 `llmChatOps.ts`） */
  private readonly llmChatOps: LlmChatOps = new LlmChatOps({
    getChatManager: () => this.chatManager,
    getToolManager: () => this.toolManager,
    getSessionTitling: () => this.sessionTitling,
    getRouter: () => this.appDeps.router,
    isLlmReady: () => this._llmReady,
    setLlmReady: (ready) => {
      this._llmReady = ready;
    },
    getSmartRouter: () => this.smartRouter,
    setLastRouteDecision: (decision) => {
      this.lastRouteDecision = decision;
    },
    fastModeState: async (input) => {
      const facade = this.appDeps.fastModeState;
      if (!facade) {
        throw new AppError(
          'CoreAPIImpl: fastModeState 门面未注入（组合根未调用 setCoreApiAppDeps）',
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH
        );
      }
      return facade(input);
    },
    getAiOps: () => this.requireAppFacade('llmChatAi', this.appDeps.llmChatAi),
  });
  /** S2（2026-11-19）：流式对话实现（外迁 `chatStreamOps.ts`） */
  private readonly chatStreamOps: ChatStreamOps = new ChatStreamOps({
    getChatManager: () => this.chatManager,
    getSessionTitling: () => this.sessionTitling,
    getLlmChatOps: () => this.llmChatOps,
    setModelName: (model: string) => {
      this._modelName = model;
    },
    getChatStreamRuntime: () =>
      this.requireAppFacade(
        'chatStreamRuntime',
        this.appDeps.chatStreamRuntime
      ),
  });

  /** SmartRouter 智能路由实例（可选，未设置时使用 modelRouter.resolve 静态路由） */
  private smartRouter: SmartRouter | null = null;

  /** 最近一次路由决策缓存（用于前端 status bar 展示） */
  private lastRouteDecision: RouteDecision | null = null;

  /** LLM 客户端延迟初始化标记 */
  private _llmReady = false;

  /**
   * E-1 diff（2026-08-23）：文件写入工具执行前的内容缓存（key: 文件路径，供 end 时计算 unified diff）
   */

  constructor(options?: {
    chatManager?: ChatManager;
    sessionManager?: SessionManager;
    toolManager?: ToolManager;
    coordinator?: Coordinator;
    converterEngine?: ReturnType<typeof getConverterEngine>;
    fileTypeDetector?: FileTypeDetector;
    modelName?: string;
    /** D-227（2026-10-02）：app 层能力注入包（组合根/测试内联） */
    appDeps?: CoreApiAppDeps;
  }) {
    // D-227：不再在构造期求值 app 依赖默认值（旧为 createChatManager()/globalToolManager/
    // getConverterEngine()/new FileTypeDetector()）⇒ 改为 getter 懒解析，启动期「创建」与「注册」解耦。
    this._inlineAppDeps = options?.appDeps;
    this._inlineChatManager = options?.chatManager;
    this._inlineToolManager = options?.toolManager;
    this._inlineConverterEngine = options?.converterEngine;
    this._inlineFileTypeDetector = options?.fileTypeDetector;
    this._sessionManager = options?.sessionManager;
    this.coordinator = options?.coordinator ?? defaultCoordinator;
    this._modelName =
      options?.modelName ??
      configManager.env('DEEPSEEK_MODEL') ??
      configManager.env('AI_MODEL') ??
      '';
    setCronChangeListener((notice) => this.handleCronChangeNotice(notice));
  }

  /** Task 3-3：CronService 变更广播 → 关联会话 schedule 通知（不开启轮次） */
  private async handleCronChangeNotice(
    notice: CronChangeNotice
  ): Promise<void> {
    const actionLabel: Record<CronChangeNotice['action'], string> = {
      update: '更新',
      pause: '暂停',
      resume: '恢复',
      delete: '删除',
    };
    const safeName = notice.name
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 80);
    const message = `[定时任务] 任务已${actionLabel[notice.action]}：${safeName} (${notice.jobId})`;
    const sessionIds = new Set<string>();
    if (notice.targetKind === 'session' && notice.targetSessionId) {
      sessionIds.add(notice.targetSessionId);
    }
    if (notice.sessionKey) sessionIds.add(notice.sessionKey);
    if (sessionIds.size === 0) return;
    const now = Date.now();
    let index = 0;
    for (const sessionId of sessionIds) {
      await this.appendScheduleNotice(sessionId, {
        message,
        inputId: `schedule_notice_${notice.jobId}_${now}_${index++}`,
      });
    }
  }

  /**
   * D-227（2026-10-02，B12 `runtime -> app` 收口）：app 层依赖的**懒解析**注入包。
   *
   * ⚠️ 懒解析是关键 —— 组合根的「注册」与「创建」顺序无关，仅当**访问**某个 app 能力时才解析
   * （启动时序：`getCoreAPI()` 的创建先于任何 app 依赖访问，注册由其前的组合根完成）。
   */
  private get appDeps(): CoreApiAppDeps {
    const d = this._inlineAppDeps ?? _registeredAppDeps;
    if (!d) {
      throw new AppError(
        'CoreAPIImpl: app 层依赖未注入（组合根未调用 setCoreApiAppDeps）',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH
      );
    }
    return d;
  }

  /**
   * P1-5: 公开 ChatManager 以支持会话流式状态查询。
   * D-227：由构造期字段改为懒解析 getter（值经 `CoreApiAppDeps.chatManager` 注入）。
   */
  get chatManager(): ChatManager {
    return (this._inlineChatManager ?? this.appDeps.chatManager) as ChatManager;
  }

  /** D-227：ToolManager 懒解析（`getToolManager()` 门面保持签名不变，内部读本 getter） */
  private get toolManager(): ToolManager {
    return (this._inlineToolManager ?? this.appDeps.toolManager) as ToolManager;
  }

  /** D-227：会话管理器懒解析（默认 `chatManager.getSessionManager()`，避免构造期访问） */
  private get sessionManager(): SessionManager {
    if (!this._sessionManager) {
      this._sessionManager =
        this.chatManager.getSessionManager() as SessionManager;
    }
    return this._sessionManager;
  }

  /** D-227：转换引擎懒解析（值经 `CoreApiAppDeps.converterEngine` 注入） */
  private get converterEngine(): ReturnType<typeof getConverterEngine> {
    return (this._inlineConverterEngine ??
      this.appDeps.converterEngine) as ReturnType<typeof getConverterEngine>;
  }

  /** D-227：文件类型检测器懒解析（值经 `CoreApiAppDeps.fileTypeDetector` 注入） */
  private get fileTypeDetector(): FileTypeDetector {
    return (this._inlineFileTypeDetector ??
      this.appDeps.fileTypeDetector) as FileTypeDetector;
  }

  /**
   * 设置当前模型名称（同步更新内存缓存，调用方需同时写 ModelRouter DB）
   */
  setModelName(modelName: string): void {
    this._modelName = modelName;
  }

  /**
   * 获取当前模型名称
   * 收敛为 ModelRouter 单源：优先从 DB 读取 default 任务模型，_modelName 仅作后备
   */
  getModelName(): string {
    // D-227（2026-10-02）：`modelRouter.resolve('default')` → 经注入路由器（隐藏 app 符号）。
    const routerModel = this.appDeps.router.resolveDefault();
    if (routerModel) return routerModel;
    return this._modelName;
  }

  /**
   * 设置 SmartRouter 实例（启用智能路由决策）
   */
  setSmartRouter(router: SmartRouter): void {
    this.smartRouter = router;
    logger.info('SmartRouter 已接入 CoreAPIImpl');
  }

  /**
   * 移除 SmartRouter（回退到静态路由）
   */
  removeSmartRouter(): void {
    this.smartRouter = null;
    this.lastRouteDecision = null;
  }

  /**
   * 获取当前 SmartRouter 实例
   */
  getSmartRouter(): SmartRouter | null {
    return this.smartRouter;
  }

  /**
   * 获取最近一次路由决策（供前端展示）
   */
  getLastRouteDecision(): RouteDecision | null {
    return this.lastRouteDecision;
  }

  /**
   * HTTP 服务就绪后的 LLM 预热（2026-09-03）
   *
   * 根因修复：此前 LLM 客户端完全依赖"首个请求触发延迟初始化"，用户在应用启动
   * 窗口期（启动清理等重量级 initialize 未完成）发消息时，chatStream 会串行等待
   * 完整初始化（实测 43s）→ 前端等 37s 无字节 abort 流 → 用户感知"才提要求就中断"。
   * 本方法在 HTTP listen 回调中后台预热（fire-and-forget），把初始化从"首条消息
   * 关键路径"提前到"服务就绪时刻"，显著缩短启动窗口期消息的等待。
   */
  warmupLLM(): void {
    this.llmChatOps.ensureLLMClientInitialized().catch((err) => {
      logger.warning('warmupLLM: LLM 预热失败（首条消息将承担延迟初始化）', {
        error: String(err),
      });
    });
  }

  /**
   * 确保会话已从磁盘加载（幂等）
   * 与 LLM 客户端初始化解耦，用于在 HTTP session handler 中提前加载会话列表。
   */
  async ensureSessionsLoaded(): Promise<void> {
    await this.chatManager.ensureSessionsLoaded();
  }

  /**
   * 非流式对话（实现已外迁 `llmChatOps.ts`；`ensureLLMClientInitialized` / `resolveSmartModel`
   * 亦随之外迁，C3-S3）
   */
  async chat(request: ChatRequest): Promise<ChatResponse> {
    return this.llmChatOps.chat(request);
  }

  /**
   * S2（2026-11-19，`.trae/specs/core-api-impl-split.md`）：整块与私有助手已**原样搬迁**至
   * `chatStreamOps.ts`；此处仅薄转发（签名与行为不变）。
   */
  async *chatStream(
    request: ChatRequest
  ): AsyncGenerator<ChatStreamChunk, ChatResponse, unknown> {
    return yield* this.chatStreamOps.chatStream(request);
  }

  async executeTool(
    sessionId: string,
    toolCall: ToolCallSpec
  ): Promise<ToolResult> {
    return this.sessionAgentOps.executeTool(sessionId, toolCall);
  }

  // ---- B1 纯搬迁（2026-10-05）：以下 22 个「领域只读快照 / 梦境 / 知识库文档 / 技能·插件·通道端口」
  // 的实现已外迁至同目录 `domainSnapshotOps.ts`（`DomainSnapshotOps`，零宿主依赖）；
  // 此处仅保留与被迁实现逐字等价的薄转发。

  async getGitContextSnapshot(): Promise<{
    isGitRepo: boolean;
    status: {
      branch: string;
      mainBranch: string;
      status: string;
      recentCommits: string;
      userName: string | null;
    } | null;
  }> {
    return this.requireAppFacade(
      'gitContextSnapshot',
      this.appDeps.gitContextSnapshot
    );
  }

  async getPathGuardMetrics(): Promise<Record<string, unknown>> {
    const facade = await this.requireAppFacade(
      'pathGuardOps',
      this.appDeps.pathGuardOps
    );
    return facade.getMetrics();
  }

  async resetPathGuardMetrics(): Promise<void> {
    const facade = await this.requireAppFacade(
      'pathGuardOps',
      this.appDeps.pathGuardOps
    );
    await facade.resetMetrics();
  }

  /** 2026-12-27（P1-2）：未注入的组合根门面统一 fail-closed */
  private requireAppFacade<T>(
    name: string,
    facade: (() => Promise<T>) | undefined
  ): Promise<T> {
    if (!facade) {
      throw new AppError(
        `CoreAPIImpl: ${name} 门面未注入（组合根未调用 setCoreApiAppDeps）`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH
      );
    }
    return facade();
  }

  async getVfsMountRegistry(): Promise<{ has(name: string): boolean }> {
    return this.requireAppFacade(
      'vfsMountRegistry',
      this.appDeps.vfsMountRegistry
    );
  }

  async getResourceGovernorSnapshot(): Promise<{
    enabled: boolean;
    limit: number;
    inflightCount: number;
    observedPeakInflight: number;
    observedLimitHits: number;
  }> {
    return this.requireAppFacade(
      'resourceGovernorSnapshot',
      this.appDeps.resourceGovernorSnapshot
    );
  }

  async getModuleEnablementSnapshot(): Promise<unknown> {
    return this.requireAppFacade(
      'moduleEnablementSnapshot',
      this.appDeps.moduleEnablementSnapshot
    );
  }

  async getSandboxOps(): Promise<SandboxOpsPort> {
    return this.requireAppFacade('sandboxOps', this.appDeps.sandboxOps);
  }

  async getChatRequestOps(): Promise<ChatRequestOpsPort> {
    return this.requireAppFacade('chatRequestOps', this.appDeps.chatRequestOps);
  }

  async purgeTenant(tenantId: string): Promise<TenantPurgeReport> {
    const facade = await this.requireAppFacade(
      'tenantPurge',
      this.appDeps.tenantPurge
    );
    return facade.purgeTenant(tenantId);
  }

  async dispatchOfficeRoutes(
    method: string,
    url: string,
    req: import('http').IncomingMessage,
    res: import('http').ServerResponse
  ): Promise<boolean> {
    const facade = await this.requireAppFacade(
      'officeRoutes',
      this.appDeps.officeRoutes
    );
    return facade.dispatch(method, url, req, res);
  }

  async listWorkspaceEntries(): Promise<
    Array<{
      id: string;
      name: string;
      path: string;
      description: string | undefined;
      createdAt: string;
      updatedAt: string;
    }>
  > {
    const ops = await this.requireAppFacade(
      'workspaceStorageOps',
      this.appDeps.workspaceStorageOps
    );
    return ops.listWorkspaceEntries();
  }

  async getWorkspacePath(workspaceId: string): Promise<string | null> {
    const ops = await this.requireAppFacade(
      'workspaceStorageOps',
      this.appDeps.workspaceStorageOps
    );
    return ops.getWorkspacePath(workspaceId);
  }

  async deleteWorkspace(path: string): Promise<void> {
    const ops = await this.requireAppFacade(
      'workspaceStorageOps',
      this.appDeps.workspaceStorageOps
    );
    await ops.deleteWorkspace(path);
  }

  async listDreamCycles(params: {
    page: number;
    pageSize: number;
    triggerSource?: string;
    status?: string;
    startTime?: number;
    endTime?: number;
    sortOrder?: 'asc' | 'desc';
  }): Promise<object> {
    // 2026-11-24（R00-003 收口）：经注入的 dream 惰性门面（见 `CoreApiAppDeps.dreamOps`）
    return this.appDeps.dreamOps.listCycles(params);
  }

  async queryDreamCycles(filter: {
    from?: number;
    to?: number;
    triggerSource?: string;
    status?: string;
    statusIn?: string[];
    limit?: number;
    offset?: number;
  }): Promise<{ cycles: unknown; stats: unknown }> {
    return this.appDeps.dreamOps.queryCycles(filter);
  }

  async getDreamCycle(cycleId: string): Promise<unknown | null> {
    return this.appDeps.dreamOps.getCycle(cycleId);
  }

  async readDreamMetrics(): Promise<unknown | null> {
    return this.appDeps.dreamOps.readMetrics();
  }

  async buildKnowledgeDocsIndex(): Promise<
    Array<{
      relativePath: string;
      content?: string | undefined;
      title?: string | undefined;
      source?: string | undefined;
      category?: string | undefined;
      tags?: string[] | undefined;
    }>
  > {
    // 2026-11-24（R00-003 收口）：经注入的惰性门面取值（见 `CoreApiAppDeps.knowledgeDocsProvider`）
    return this.appDeps.knowledgeDocsProvider.buildIndex();
  }

  async clearKnowledgeDocsCache(): Promise<void> {
    return this.appDeps.knowledgeDocsProvider.clearCache();
  }

  async getClawHubSkillAdapter() {
    const helpers = await this.requireAppFacade(
      'skillsHelpers',
      this.appDeps.skillsHelpers
    );
    return helpers.getClawHubSkillAdapter();
  }

  async validateSkillId(id: string): Promise<string | null> {
    const helpers = await this.requireAppFacade(
      'skillsHelpers',
      this.appDeps.skillsHelpers
    );
    return helpers.validateSkillId(id);
  }

  async sanitizeSkillId(name: string): Promise<string> {
    const helpers = await this.requireAppFacade(
      'skillsHelpers',
      this.appDeps.skillsHelpers
    );
    return helpers.sanitizeSkillId(name);
  }

  async skillMdRequiresApproval(skillMdText: string): Promise<boolean> {
    const helpers = await this.requireAppFacade(
      'skillsHelpers',
      this.appDeps.skillsHelpers
    );
    return helpers.skillMdRequiresApproval(skillMdText);
  }

  async parseSkillFrontmatter(content: string): Promise<{
    frontmatter?: { description?: string | undefined } | undefined;
  }> {
    const helpers = await this.requireAppFacade(
      'skillsHelpers',
      this.appDeps.skillsHelpers
    );
    return helpers.parseSkillFrontmatter(content);
  }

  async getPluginAdminPort(): Promise<PluginAdminPort> {
    return this.requireAppFacade(
      'pluginAdminPort',
      this.appDeps.pluginAdminPort
    );
  }

  async getToolsPort(): Promise<ToolsPort> {
    return this.requireAppFacade('toolsOps', this.appDeps.toolsOps);
  }

  async getAutoReplyPort(): Promise<AutoReplyPort> {
    // 2026-11-24（R00-003 收口）：经注入门面（见 `CoreApiAppDeps.autoReplyOps`）
    return this.appDeps.autoReplyOps();
  }

  async getA2APort(): Promise<A2APort> {
    return this.requireAppFacade('a2aPort', this.appDeps.a2aPort);
  }

  async getBridgePort(): Promise<BridgePort> {
    return this.requireAppFacade('bridgePort', this.appDeps.bridgePort);
  }

  /**
   * 压缩域**同步**门面（2026-10-01 D-217，子批 E `chat` 组）
   *
   * `session/compaction/ServiceAdapters.ts`（service）原先**静态**导入
   * `@openliri/service/services/compact/AutoCompactService`；该目录**改归 app**（现为独立模块
   * `@modules/compaction`，见 spec §3.5 D-217 方案乙）后会构成 `session -> app` 倒挂 ⇒ 改经本门面取用。
   *
   * ⚠️ **为何同步而非端口 Promise**：调用点在 `SessionGateway` 的**构造函数**与
   * **同步 fluent API**（`wireWithRealServices(): this`）内，改异步会向上传染 ⇒ 采用
   * 本仓既有 sanctioned 缝（同 `getChatManager()` / `getToolManager()`）：暴露**同步**取用方法。
   *
   * D-227（2026-10-02，B12）：不再**静态**导入 app 层 `AutoCompactService`，改由组合根经
   * `CoreApiAppDeps.createAutoCompactService` 注入工厂 ⇒ 消除 `runtime -> compaction` 倒挂。
   * 👉 语义不变：**每次调用新建实例**（下方仍以工厂现取现建）。
   */
  createAutoCompactService(): AutoCompactServiceRefPort {
    // D-227：注入工厂**每调用新建**（与旧 `new AutoCompactService()` 同语义）；`unknown` 于落点收窄。
    const service = this.appDeps.createAutoCompactService() as {
      checkAndCompact(
        sessionId: string,
        messages: unknown[],
        model: string
      ): { shouldCompact: boolean };
      performAutoCompact(
        sessionId: string,
        messages: unknown[],
        model: string
      ): Promise<{ success: boolean; error?: string | undefined }>;
    };
    return {
      checkAndCompact: (
        sessionId: string,
        messages: unknown[],
        model: string
      ) => service.checkAndCompact(sessionId, messages, model),
      performAutoCompact: async (
        sessionId: string,
        messages: unknown[],
        model: string
      ) => {
        const result = await service.performAutoCompact(
          sessionId,
          messages,
          model
        );
        return { success: result.success, error: result.error };
      },
    };
  }

  /**
   * 嵌入能力**同步**门面（2026-10-01 D-222，子批 F `ai` 组）
   *
   * `session/memory/SessionMemoryManager.ts` + `session/bootstrap/SessionSystemBootstrap.ts`（service）
   * 原先**静态**导入 app 层 `@modules/ai`（`EmbeddingManager` 类型 + `globalEmbeddingManager` 值）
   * ⇒ 2 条 `session -> ai`(app) 倒挂 ⇒ 改经本门面取用（投影见 `./embeddingPorts#EmbeddingRefPort`）。
   *
   * ⚠️ **为何同步而非端口 Promise**：`getSessionMemoryManager()` 是**同步懒初始化**
   * （`if (!memoryManager) { memoryManager = new SessionMemoryManager(…) }`）⇒ 改异步会向上传染
   * ⇒ 采用本仓既有 sanctioned 缝（同 `createAutoCompactService()` / `getChatManager()`）。
   *
   * D-227（2026-10-02，B12）：不再**静态**导入 app 层 `globalEmbeddingManager`，改由组合根经
   * `CoreApiAppDeps.globalEmbeddingManager` 注入 ⇒ 消除 `runtime -> ai` 倒挂（返回类型不变）。
   */
  getGlobalEmbeddingManager(): EmbeddingRefPort {
    return this.appDeps.globalEmbeddingManager as EmbeddingRefPort;
  }

  // ⚠️ 已删除（2026-10-01，子批 F `runtime -> query` 收口）：B13 曾在此提供
  // `getCheckpointCleanup(): CheckpointCleanupPort` 门面（当时 `FileCheckpointStorage` 还在
  // `query/`(app) 且被判"app 耦合、不可下沉"）。该前提**随 B11 失效**（其唯一 app 耦合
  // `chat/types/checkpoint` 已迁 `session/types/`(service)）⇒ 文件已下沉 `session/storage/`，
  // `session/**` 回归同模块直连 ⇒ **门面与 `./checkpointPorts.ts` 一并作废删除**（净 −1）。

  /**
   * 会话检查点取用**同步**门面（2026-10-01 B11 余 1 条 · `session -> chat` 收口）
   *
   * `session/compaction/ServiceAdapters.ts`（service）原先**静态**导入 app 层 `@modules/chat`
   * 的 `getCheckpointService`（值）与 `SessionCheckpointService`（类型）⇒ 1 条 `session -> chat`(app) 倒挂。
   * ⚠️ 该取用是**装配值**（非类型）⇒ 移类型文件无效 ⇒ 走门面（投影见
   * `./sessionCheckpointPorts#SessionCheckpointRefPort`）。
   *
   * ⚠️ **为何同步**：调用点在**同步函数** `createWiredCompactionBridge()` 体内（由 `SessionGateway`
   * 构造函数 / 同步 fluent API 调用）⇒ 不可改异步 ⇒ 采用本仓既有 sanctioned 缝。
   *
   * D-227（2026-10-02，B12）：不再**静态**导入 app 层 `getCheckpointService`，改由组合根经
   * `CoreApiAppDeps.getCheckpointService` 注入 ⇒ 消除 `runtime -> chat` 倒挂（返回类型不变）。
   */
  getSessionCheckpointRef(): SessionCheckpointRefPort {
    return this.appDeps.getCheckpointService() as SessionCheckpointRefPort;
  }

  // ---- B1 纯搬迁（2026-10-05）：以下 9 个 Ops 端口聚合实现已外迁至同目录 `domainSnapshotOps.ts`；
  // 此处仅保留与被迁实现逐字等价的薄转发。

  async getKnowledgeOpsPort(): Promise<KnowledgeOpsPort> {
    const port = await this.domainSnapshotOps.getKnowledgeOpsPort();
    return {
      ...port,
      createSemanticStore: async (indexDir: string) => {
        const ops = await this.requireAppFacade(
          'semanticStoreOps',
          this.appDeps.semanticStoreOps
        );
        return ops.createSemanticStore(indexDir);
      },
    };
  }

  async getTaskOpsPort(): Promise<TaskOpsPort> {
    return this.requireAppFacade('taskOps', this.appDeps.taskOps);
  }

  async getAiOpsPort(): Promise<AiOpsPort> {
    return this.requireAppFacade('aiOps', this.appDeps.aiOps);
  }

  async getQueryOpsPort(): Promise<QueryOpsPort> {
    return this.requireAppFacade('queryOps', this.appDeps.queryOps);
  }

  async getBuddyOpsPort(): Promise<BuddyOpsPort> {
    // 2026-11-24（R00-003 收口）：经注入门面（见 `CoreApiAppDeps.buddyOps`）
    return this.appDeps.buddyOps();
  }

  async getCommandsOpsPort(): Promise<CommandsOpsPort> {
    // 2026-11-24（R00-003 收口）：实现由组合根注入（见 `CoreApiAppDeps.commandsOps`）
    return this.appDeps.commandsOps(this.chatManager);
  }

  async getWorkspaceOpsPort(): Promise<WorkspaceOpsPort> {
    return this.requireAppFacade('workspaceOps', this.appDeps.workspaceOps);
  }

  async getSkillsOpsPort(): Promise<SkillsOpsPort> {
    return this.requireAppFacade('skillsOps', this.appDeps.skillsOps);
  }

  async getProjectOpsPort(): Promise<ProjectOpsPort> {
    return this.requireAppFacade('projectOps', this.appDeps.projectOps);
  }

  /** 实现已外迁 `sessionAgentOps.ts`（C3-S1，2026-10-09） */
  async listTools(): Promise<ToolInfo[]> {
    return this.sessionAgentOps.listTools();
  }

  async getTool(name: string): Promise<ToolInfo | undefined> {
    return this.sessionAgentOps.getTool(name);
  }

  /** P1「可解释性」（2026-10-16）：薄转发到 `sessionAgentOps`，只读、零行为变更 */
  async getToolVisibilityReport(query?: {
    taskType?: string;
    extraCategories?: readonly string[];
  }): Promise<ToolVisibilityReport[]> {
    return this.sessionAgentOps.getToolVisibilityReport(query);
  }

  async createSession(params?: SessionCreateParams): Promise<SessionInfo> {
    return this.sessionAgentOps.createSession(params);
  }

  /** D3（2026-08-24）：事件级 fork（实现已外迁 `sessionAgentOps.ts`） */
  async forkSession(
    sourceId: string,
    options: {
      boundary?: number;
      childTitle?: string;
      childId?: string;
      truncateBeforeMessageId?: string;
      sideChat?: boolean;
    } = {}
  ): Promise<{
    success: boolean;
    session?: SessionInfo;
    boundary?: number;
    copied?: number;
    error?: string;
  }> {
    return this.sessionAgentOps.forkSession(sourceId, options);
  }

  async getSession(
    sessionId: string,
    options?: { skipMessageCounts?: boolean }
  ): Promise<SessionInfo | undefined> {
    return this.sessionAgentOps.getSession(sessionId, options);
  }

  /**
   * 2026-12-05（会话工作目录显示与修改）：生效工作目录快照。
   *
   * 分层：解析实现属 app 层（`chat/manager/workspacePath`），本文件是 service→app 的
   * sanctioned 缝 ⇒ 沿用本仓既有动态导入口径（同 `getToolsPort()`）。
   */
  async getSessionWorkspaceInfo(
    sessionId: string
  ): Promise<SessionWorkspaceInfo | undefined> {
    const chat = this.chatManager;
    const memory = chat.getSessions().find((s) => s.id === sessionId);
    let metadata = memory?.metadata as Record<string, unknown> | undefined;
    if (!memory) {
      const stored = await chat.getSessionGateway().getSession(sessionId);
      if (!stored) return undefined;
      metadata = stored.metadata as Record<string, unknown> | undefined;
    }
    const workspaceOps = await this.requireAppFacade(
      'workspaceSessionInfoOps',
      this.appDeps.workspaceSessionInfoOps
    );
    const resolved =
      workspaceOps.resolveRegisteredSessionWorkspaceInfo(sessionId) ??
      workspaceOps.resolveSessionWorkspaceInfoFromMetadata({
        sessionId,
        metadata,
      });
    return {
      ...resolved,
      isStreaming: chat.isSessionStreaming(sessionId),
    };
  }

  /**
   * 2026-12-05：修改当前会话工作目录（`null` = 清除会话覆盖）。
   *
   * 与 UI 同口径的 fail-closed：流式中 / 严格边界会话拒绝（409），会话不存在 404。
   * 成功追加 `session/workspace_changed` 事件（log-only，供重启后重建 UI 状态）。
   */
  async updateSessionWorkspace(
    sessionId: string,
    workspacePath: string | null,
    options?: {
      allowDuringTurn?: boolean;
      expectedMetadataRevision?: number;
      suppressMetaBroadcast?: boolean;
    }
  ): Promise<UpdateSessionWorkspaceResult> {
    const chat = this.chatManager;
    const memory = chat.getSessions().find((s) => s.id === sessionId);
    const stored = memory
      ? undefined
      : await chat.getSessionGateway().getSession(sessionId);
    if (!memory && !stored) return { ok: false, reason: 'not_found' };
    const metadata = (memory ?? stored)?.metadata as
      | Record<string, unknown>
      | undefined;
    // 2026-12-27 Issue #1250：先做 optimistic revision 校验，冲突时不得先写审计事件
    // 造成“事件已写但 metadata 未改”的半写状态。
    if (options?.expectedMetadataRevision !== undefined) {
      assertMetadataRevision(
        options.expectedMetadataRevision,
        readMetadataRevision(metadata ?? {}),
        sessionId
      );
    }
    if (metadata?.workspaceStrict === true)
      return { ok: false, reason: 'strict' };
    if (!options?.allowDuringTurn && chat.isSessionStreaming(sessionId)) {
      return { ok: false, reason: 'turn_in_progress' };
    }

    // 2026-12-25（对标 DSH working-directory）：目标目录必须真实存在且为目录；
    // 事件为事实源优先写入，写失败 fail-closed 不改 metadata。
    if (workspacePath !== null) {
      try {
        const st = await fsPromises.stat(workspacePath);
        if (!st.isDirectory()) return { ok: false, reason: 'invalid_path' };
      } catch (err) {
        // @ignore-catch — 不存在/不可访问路径按 invalid_path 返回
        logger.warn('session/workspace_changed 目标目录校验失败', {
          sessionId,
          workspacePath,
          error: err instanceof Error ? err.message : String(err),
        });
        return { ok: false, reason: 'invalid_path' };
      }
    }

    const targetMetadata: Record<string, unknown> = { ...(metadata ?? {}) };
    if (workspacePath === null) delete targetMetadata.workspacePath;
    else targetMetadata.workspacePath = workspacePath;
    const workspaceOps = await this.requireAppFacade(
      'workspaceSessionInfoOps',
      this.appDeps.workspaceSessionInfoOps
    );
    const targetWorkspace: SessionWorkspaceInfo = {
      ...workspaceOps.resolveSessionWorkspaceInfoFromMetadata({
        sessionId,
        metadata: targetMetadata,
      }),
      isStreaming: chat.isSessionStreaming(sessionId),
    };

    try {
      const appendResult = await chat.appendStreamEvent(sessionId, {
        type: 'session/workspace_changed',
        // seq 0 ⇒ 交 EventLog 在 mutex 内原子分配（与标题事件同口径）
        seq: 0,
        time: Date.now(),
        sessionId,
        data: {
          workspacePath,
          source: targetWorkspace.source,
          effectiveCwd: targetWorkspace.effectiveCwd,
        },
      } as LiriEvent);
      if (
        appendResult &&
        typeof appendResult === 'object' &&
        'ok' in appendResult &&
        (appendResult as { ok?: unknown }).ok === false
      ) {
        logger.warn('session/workspace_changed 事件写入返回失败，未修改目录', {
          sessionId,
          workspacePath,
        });
        return { ok: false, reason: 'event_write_failed' };
      }
    } catch (err) {
      logger.warn('session/workspace_changed 事件写入失败，未修改目录', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, reason: 'event_write_failed' };
    }

    await this.sessionAgentOps.updateSessionMeta(sessionId, {
      workspacePath,
      ...(options?.expectedMetadataRevision !== undefined
        ? { expectedMetadataRevision: options.expectedMetadataRevision }
        : {}),
    });
    // 2026-12-27 Issue #890：工具轮次内切换 cwd（allowDuringTurn）等所有调用方
    // 统一广播 metadata 变更，WorkspaceChip/会话列表经 SSE 同步。
    // Issue #1062：PATCH meta 合并写时由 handler 统一广播，suppressMetaBroadcast 跳过。
    if (options?.suppressMetaBroadcast !== true) {
      broadcastEvent('session:meta_updated', { id: sessionId, workspacePath });
    }
    const workspace =
      (await this.getSessionWorkspaceInfo(sessionId)) ?? targetWorkspace;
    // 2026-12-26（DSH working-directory）：目录变更成功后追加 durable steering
    // 模型可见通知（source='workspace'）；失败不回滚目录变更，仅记录告警。
    try {
      const now = Date.now();
      const noticeText =
        workspacePath === null
          ? `[工作目录] 已清除会话覆盖，当前生效目录：${workspace.effectiveCwd}`
          : `[工作目录] 已切换为：${workspace.effectiveCwd}`;
      const noticeId = `workspace_notice_${now}_${Math.random().toString(36).slice(2, 8)}`;
      await chat.appendStreamEvent(sessionId, {
        type: 'context/steering',
        schemaVersion: 1,
        seq: 0,
        time: now,
        sessionId,
        data: {
          message: noticeText,
          text: noticeText,
          source: 'workspace',
          inputId: noticeId,
          status: 'queued',
          createdAt: now,
        },
      } as LiriEvent);
      const barrier = (
        chat as unknown as {
          ensureDurabilityBarrier?: (
            sid: string,
            boundary: string
          ) => Promise<void>;
        }
      ).ensureDurabilityBarrier;
      if (typeof barrier === 'function') {
        await barrier.call(chat, sessionId, 'before_next_step');
      }
    } catch (err) {
      logger.warn('工作目录模型通知写入失败（目录变更已生效）', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { ok: true, workspace };
  }

  /**
   * Task 3-3：向相关已加载/已存在会话追加定时任务变更通知。
   * 只写 durable `context/steering` 事件（source='schedule'），不启动轮次。
   */
  async appendScheduleNotice(
    sessionId: string,
    input: { message: string; inputId: string }
  ): Promise<{ ok: boolean; reason?: string }> {
    const session = await this.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) return { ok: false, reason: 'not_found' };
    if (session.status === 'archived') return { ok: false, reason: 'archived' };
    const chatManager = this.getChatManager();
    const now = Date.now();
    try {
      const appended = await chatManager.appendStreamEvent(sessionId, {
        type: 'context/steering',
        schemaVersion: 1,
        seq: 0,
        time: now,
        sessionId,
        data: {
          message: input.message,
          text: input.message,
          source: 'schedule',
          inputId: input.inputId,
          status: 'queued',
          createdAt: now,
        },
      } as LiriEvent);
      if (
        appended &&
        typeof appended === 'object' &&
        'ok' in appended &&
        appended.ok === false
      ) {
        return { ok: false, reason: 'append_failed' };
      }
      const barrier = (
        chatManager as unknown as {
          ensureDurabilityBarrier?: (
            sid: string,
            boundary: string
          ) => Promise<void>;
        }
      ).ensureDurabilityBarrier;
      if (typeof barrier === 'function') {
        await barrier.call(chatManager, sessionId, 'before_next_step');
      }
      return { ok: true };
    } catch (err) {
      logger.warn('定时任务变更通知写入失败', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, reason: 'append_failed' };
    }
  }

  /**
   * 2026-12-25（对标 DSH session-control）：跨会话 Agent 消息投递。
   * 运行中会话写入持久 queued 输入（下一输入边界消费）；空闲/暂停会话先 resume 再启动轮次。
   */
  async deliverSessionMessage(
    sessionId: string,
    input: {
      content: string;
      source: string;
      sourceSessionId?: string;
      inputId: string;
      idempotencyKey?: string;
    }
  ): Promise<{
    ok: boolean;
    delivery: 'queued' | 'started';
    inputId?: string;
    reason?: string;
  }> {
    const chatManager = this.getChatManager();
    try {
      if (chatManager.isSessionStreaming(sessionId)) {
        const queueEvents = await readSessionQueueEvents(this, sessionId);
        const queueCap = planSessionInputEnqueue(queueEvents);
        if (!queueCap.ok) {
          return {
            ok: false,
            delivery: 'queued',
            inputId: input.inputId,
            reason: 'queue_full',
          };
        }
        const now = Date.now();
        const appended = await chatManager.appendStreamEvent(sessionId, {
          type: 'context/steering',
          schemaVersion: 1,
          seq: 0,
          time: now,
          sessionId,
          data: {
            message: input.content,
            text: input.content,
            source: input.source,
            ...(input.sourceSessionId
              ? { sourceSessionId: input.sourceSessionId }
              : {}),
            inputId: input.inputId,
            status: 'queued',
            createdAt: now,
            ...(input.idempotencyKey
              ? { idempotencyKey: input.idempotencyKey }
              : {}),
          },
        } as LiriEvent);
        if (
          appended &&
          typeof appended === 'object' &&
          'ok' in appended &&
          appended.ok === false
        ) {
          return {
            ok: false,
            delivery: 'queued',
            reason: 'event_write_failed',
          };
        }
        const barrier = (
          chatManager as unknown as {
            ensureDurabilityBarrier?: (
              sid: string,
              boundary: string
            ) => Promise<void>;
          }
        ).ensureDurabilityBarrier;
        if (typeof barrier === 'function') {
          await barrier.call(chatManager, sessionId, 'before_next_step');
        }
        return { ok: true, delivery: 'queued', inputId: input.inputId };
      }
      const gateway = chatManager.getSessionGateway();
      if (typeof gateway.resumeSession === 'function') {
        await gateway.resumeSession(sessionId).catch((err: unknown) => {
          // @ignore-catch — 恢复失败不阻断后续 chat 尝试；chat 自身会 fail-loud
          logger.warn('deliverSessionMessage: resumeSession 失败', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
      void this.chat({
        content: input.content,
        sessionId,
        metadata: {
          source: input.source,
          ...(input.sourceSessionId
            ? { sourceSessionId: input.sourceSessionId }
            : {}),
          inputId: input.inputId,
        },
      }).catch((err: unknown) => {
        // @ignore-catch — 后台唤醒轮次异步失败仅记录日志
        logger.warn('deliverSessionMessage: 启动目标会话轮次失败', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return { ok: true, delivery: 'started', inputId: input.inputId };
    } catch (err) {
      logger.warn('deliverSessionMessage 失败', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, delivery: 'started', reason: 'delivery_failed' };
    }
  }

  // ---- B2 纯搬迁（2026-10-05）：以下「消息读取 / 事件派生 / 派生校验 / 事件流 / 审批块」
  // 的实现已外迁至同目录 `sessionMessagesRead.ts`（`SessionMessagesRead`）；
  // 此处仅保留对外入口（`implements CoreAPI` + HTTP 消费者）的薄转发。

  async getSessionMessages(
    sessionId: string,
    query?: Parameters<CoreAPI['getSessionMessages']>[1]
  ): Promise<{
    messages: Array<{
      id: string;
      role: string;
      content: string;
      timestamp: number;
      tool_calls?: Array<Record<string, unknown>>;
      blocks?: Array<Record<string, unknown>>;
    }>;
    hasMore: boolean;
  }> {
    return this.sessionAgentOps.getSessionMessages(sessionId, query);
  }

  async verifySessionDerivation(sessionId: string): Promise<{
    available: boolean;
    diff?: DerivationDiff;
    reason?: string;
  }> {
    return this.sessionAgentOps.verifySessionDerivation(sessionId);
  }

  getSessionRoundSummaries(
    id: string,
    q?: { limit?: number }
  ): Promise<SessionRoundSummariesResult> {
    return this.sessionAgentOps.getSessionRoundSummaries(id, q);
  }

  async getSessionObservation(sessionId: string): Promise<{
    observation: import('@modules/session').SessionObservation;
    liveTurnSnapshot: import('@modules/session').LiveTurnSnapshot | null;
  } | null> {
    const kernelOps = await this.requireAppFacade(
      'kernelObservationOps',
      this.appDeps.kernelObservationOps
    );
    await this.ensureSessionsLoaded();
    const kernelObservation = await kernelOps.observeSession(sessionId);
    if (kernelObservation) return kernelObservation;
    // 2026-12-25：legacy/未切内核会话回退——由同一事件读取面派生 observation，
    // 保持 /observation 对全部会话可用（不再对旧会话返回 404）。
    const session = await this.getSession(sessionId, {
      skipMessageCounts: true,
    });
    if (!session) return null;
    const eventResult = (await this.getSessionEvents(sessionId, {
      limit: 1_000_000_000,
    })) as unknown as {
      events: import('@modules/session/types/events').LiriEvent[];
      tailSeq: number;
      eventRevision?: string;
      liveTurnSnapshot?: import('@modules/session').LiveTurnSnapshot | null;
    };
    const events = eventResult.events;
    const tailSeq = eventResult.tailSeq ?? 0;
    const [{ projectSessionSummary }, { deriveSessionSurface }] =
      await Promise.all([
        import('@modules/session/kernel/SessionQueryProjection'),
        import('@modules/session/kernel/SessionSurfaceProjection'),
      ]);
    const summary = projectSessionSummary(events);
    const surface = deriveSessionSurface(events);
    const fallbackRevision = `1:${tailSeq}:${events.length}`;
    const eventRevision = eventResult.eventRevision ?? fallbackRevision;
    const [generationRaw, lastSeqRaw, countRaw] = eventRevision.split(':');
    const generation = Number.parseInt(generationRaw ?? '1', 10) || 1;
    const lastSeq = Number.parseInt(lastSeqRaw ?? String(tailSeq), 10);
    const eventCount = Number.parseInt(countRaw ?? String(events.length), 10);
    return {
      observation: {
        sessionId,
        generation,
        lastSeq: Number.isFinite(lastSeq) ? lastSeq : tailSeq,
        eventCount: Number.isFinite(eventCount) ? eventCount : events.length,
        eventRevision,
        summary,
        surface,
      },
      liveTurnSnapshot: eventResult.liveTurnSnapshot ?? null,
    };
  }

  async getSessionEvents(
    sessionId: string,
    query?: {
      fromSeq?: number;
      toSeq?: number;
      /**
       * 向前补页（P1-1，2026-09-22）：只取 `seq < beforeSeq` 的事件，返回其中
       * **紧邻该点之前**的一页（至多 `limit` 条）。与 `fromSeq` 互斥优先。
       */
      beforeSeq?: number;
      types?: Array<string>;
      limit?: number;
      recent?: boolean;
    }
  ): Promise<{
    events: Array<LiriEvent>;
    tailSeq: number;
    /** 更早方向是否还有事件（向前补页用；与 `hasMore` 对称） */
    hasEarlier: boolean;
    hasMore: boolean;
  }> {
    return this.sessionAgentOps.getSessionEvents(sessionId, query);
  }

  async recoverStaleSession(sessionId: string): Promise<boolean> {
    return this.sessionAgentOps.recoverStaleSession(sessionId);
  }

  async updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string,
    override?: { content?: string; hiddenBlockIds?: string[] }
  ): Promise<void> {
    return this.sessionAgentOps.updateMessageBlocks(
      sessionId,
      messageId,
      blocks,
      text,
      override
    );
  }

  /**
   * 删除单条消息（软删除）
   */
  async deleteMessage(
    sessionId: string,
    messageId: string
  ): Promise<{ success: boolean; messages: Array<Record<string, unknown>> }> {
    return this.sessionAgentOps.deleteMessage(sessionId, messageId);
  }

  /**
   * 截断消息（回退到指定消息之前）
   */
  async truncateMessages(
    sessionId: string,
    beforeMessageId: string
  ): Promise<{
    success: boolean;
    messages: Array<Record<string, unknown>>;
    remainingRollbacks: number;
    deletedMessageIds: string[];
    undoResults: Array<{ roundId: number; success: boolean; error?: string }>;
  }> {
    return this.sessionAgentOps.truncateMessages(sessionId, beforeMessageId);
  }

  async listSessions(): Promise<SessionInfo[]> {
    return this.sessionAgentOps.listSessions();
  }

  /**
   * 全文搜索消息（FTS5 倒排索引）（实现已外迁 `sessionAgentOps.ts`）
   */
  async searchMessagesFTS(
    query: string,
    limit?: number,
    allowedSessionIds?: Set<string>
  ): Promise<
    Array<{
      id: string;
      sessionId?: string;
      messageId?: string;
      title: string;
      content: string;
      snippet: string;
      score: number;
      timestamp: number;
    }>
  > {
    return this.sessionAgentOps.searchMessagesFTS(
      query,
      limit,
      allowedSessionIds
    );
  }

  /** 全文搜索消息（带元信息；2026-12-07 供 UI 提示部分结果） */
  async searchMessagesFTSWithMeta(
    query: string,
    limit?: number,
    allowedSessionIds?: Set<string>
  ): Promise<{
    results: Array<{
      id: string;
      sessionId?: string;
      messageId?: string;
      title: string;
      content: string;
      snippet: string;
      score: number;
      timestamp: number;
    }>;
    meta: { skippedShards: number; timedOut: boolean };
  }> {
    return this.sessionAgentOps.searchMessagesFTSWithMeta(
      query,
      limit,
      allowedSessionIds
    );
  }

  /** 轻量列出会话元数据 — 只读文件头 64KB，不加载完整会话（P2：含作用域字段） */
  async listLiteSessions(): Promise<LiteSessionSummary[]> {
    return this.sessionAgentOps.listLiteSessions();
  }

  async deleteSession(sessionId: string): Promise<void> {
    return this.sessionAgentOps.deleteSession(sessionId);
  }

  async listSessionTrash(): Promise<
    Array<{
      trashId: string;
      sessionId: string;
      deletedAt: number;
      title?: string;
      messageCount?: number;
    }>
  > {
    return this.sessionAgentOps.listSessionTrash();
  }

  async restoreSessionFromTrash(
    sessionId: string,
    trashId?: string
  ): Promise<{
    ok: boolean;
    sessionId: string;
    reason?: 'not_found' | 'already_exists' | 'invalid';
  }> {
    return this.sessionAgentOps.restoreSessionFromTrash(sessionId, trashId);
  }

  async clearAllSessions(moduleType?: string): Promise<void> {
    return this.sessionAgentOps.clearAllSessions(moduleType);
  }

  async switchSession(sessionId: string): Promise<void> {
    // 2026-09-25（附带发现 8 根因）：原写法 `this.chatManager.switchSession(sessionId);`
    // **既不 await 也不 catch** ⇒ 两个后果：① 该 promise 的 rejection 无人消费，泄漏为全局
    // `unhandledRejection`（曾产生 37 份崩溃转储）；② **`await coreAPI.switchSession()` 的调用方
    // （如 `session-handlers.ts` 的 HTTP 处理器）立刻拿到 `undefined`**，导致"切到不存在会话"
    // **返回成功而非设计中的 404**，前端 P2-3 的跳转/清空分支从未生效。
    // 必须**传播**该 promise（`return`），让 404 语义与拒绝归属都回到调用方。
    return this.sessionAgentOps.switchSession(sessionId);
  }

  /**
   * P2-5 修复：压缩会话（实现已外迁 `sessionAgentOps.ts`）
   */
  async compactSession(sessionId: string): Promise<unknown> {
    return this.sessionAgentOps.compactSession(sessionId);
  }

  /**
   * 修剪（清理过期/超出保留策略的会话）（实现已外迁 `sessionAgentOps.ts`）
   */
  async pruneSessions(): Promise<unknown> {
    return this.sessionAgentOps.pruneSessions();
  }

  /**
   * 重命名会话标题（实现已外迁 `sessionAgentOps.ts`；`implements CoreAPI` + HTTP/命令/测试消费者）
   */
  async renameSession(
    sessionId: string,
    title: string,
    source: 'user' | 'ai' = 'user'
  ): Promise<void> {
    return this.sessionAgentOps.renameSession(sessionId, title, source);
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：设置占位标题（实现已外迁 `sessionAgentOps.ts`）
   */
  async setPreliminaryTitle(sessionId: string, title: string): Promise<void> {
    return this.sessionAgentOps.setPreliminaryTitle(sessionId, title);
  }

  /**
   * E-3（2026-08-23，方案 D2-B）：是否需要生成/精化标题
   * （实现已外迁 `sessionAgentOps.ts` → `sessionTitling.ts`；
   * 测试消费者经实例方法调用形态访问宿主 ⇒ 保留同名私有转发）
   */
  private shouldAutoTitle(sessionId: string): boolean {
    return this.sessionAgentOps.shouldAutoTitle(sessionId);
  }

  /**
   * 更新会话元数据（实现已外迁 `sessionAgentOps.ts`；`implements CoreAPI` + HTTP 消费者）
   */
  async updateSessionMeta(
    sessionId: string,
    // 参数类型**直接取接口**（唯一事实源）——避免此处与 `CoreAPI` 漂移，
    // 也避免为本文件再抄一份字段清单（R04-001 行数上限亦受影响）。
    meta: Parameters<CoreAPI['updateSessionMeta']>[1]
  ): Promise<void> {
    return this.sessionAgentOps.updateSessionMeta(sessionId, meta);
  }

  /**
   * 生成会话标题（实现已外迁 `sessionAgentOps.ts`；`implements CoreAPI` + HTTP 消费者）
   */
  async generateSessionTitle(
    sessionId: string,
    userMessage: string,
    assistantResponse: string
  ): Promise<string | null> {
    return this.sessionAgentOps.generateSessionTitle(
      sessionId,
      userMessage,
      assistantResponse
    );
  }

  async getCurrentSession(): Promise<SessionInfo | undefined> {
    return this.sessionAgentOps.getCurrentSession();
  }

  async executeAgentTask(params: AgentTaskParams): Promise<AgentResult> {
    const ops = await this.requireAppFacade(
      'agentTaskOps',
      this.appDeps.agentTaskOps
    );
    return ops.executeAgentTask(params, this.coordinator);
  }

  async getAgentProgress(agentId: string): Promise<AgentProgress | undefined> {
    return this.sessionAgentOps.getAgentProgress(agentId);
  }

  async convertFile(params: ConvertFileParams): Promise<ConversionResult> {
    return this.sessionAgentOps.convertFile(params);
  }

  async detectFileType(filePath: string): Promise<FileInfo> {
    return this.sessionAgentOps.detectFileType(filePath);
  }

  /**
   * 获取内部 ChatManager 实例
   * 供 REPL 等入口进行 LLM 客户端配置
   */
  getChatManager(): ChatManager {
    return this.chatManager;
  }

  /**
   * 获取内部 ToolManager 实例
   * 供 REPL 等入口获取工具注册表
   */
  getToolManager(): ToolManager {
    return this.toolManager;
  }

  /**
   * 解析待处理的用户交互（question 回答）
   * 当 LLM 通过 ask_user_question 工具向用户提问后，前端调用此方法提交回答
   */
  async resolveInteraction(
    questionId: string,
    answers: string[],
    sessionId?: string
  ): Promise<boolean> {
    return this.chatManager.resolveInteraction(questionId, answers, sessionId);
  }

  /**
   * P0: 附件清理 — 删除消息后清理孤儿附件文件
   * 检查引用计数，仅当附件不被任何未删除消息引用时才删除文件
   */
  private async cleanupOrphanAttachments(
    sessionId: string,
    deletedMessageIds: string[]
  ): Promise<void> {
    try {
      const session = this.sessionManager.getSession(sessionId);
      if (!session) return;

      const allMessages = session.messages || [];
      const deletedSet = new Set(deletedMessageIds);

      // 收集被删消息的附件 URL 列表
      const deletedAttachments = new Map<
        string,
        { name: string; url: string }
      >();
      for (const msg of allMessages) {
        if (deletedSet.has(msg.id)) {
          const attachments = (msg as unknown as Record<string, unknown>)
            .attachments as Array<{ name: string; url: string }> | undefined;
          if (attachments) {
            for (const att of attachments) {
              if (att.url) {
                deletedAttachments.set(att.url, att);
              }
            }
          }
        }
      }

      if (deletedAttachments.size === 0) return;

      // 检查剩余消息是否引用相同的附件（引用计数）
      const remainingRefs = new Set<string>();
      for (const msg of allMessages) {
        if (!deletedSet.has(msg.id)) {
          const attachments = (msg as unknown as Record<string, unknown>)
            .attachments as Array<{ url: string }> | undefined;
          if (attachments) {
            for (const att of attachments) {
              if (att.url) {
                remainingRefs.add(att.url);
              }
            }
          }
        }
      }

      // 清理零引用附件
      const { unlink } = await import('fs/promises');
      let cleanedCount = 0;
      for (const [url] of deletedAttachments) {
        if (!remainingRefs.has(url)) {
          try {
            // 尝试从 URL 解析文件路径
            // URL 格式可能是 file:///path 或绝对路径
            let filePath = url;
            if (url.startsWith('file://')) {
              filePath = url.slice(7);
            }
            if (filePath.includes('attachments')) {
              await unlink(filePath);
              cleanedCount++;
            }
          } catch {
            // 文件不存在或无法删除，跳过
          }
        }
      }

      if (cleanedCount > 0) {
        logger.info('附件清理完成', {
          sessionId,
          deletedMessageCount: deletedMessageIds.length,
          cleanedAttachments: cleanedCount,
        });
      }
    } catch (err) {
      // 非关键路径，失败不影响主流程
      logger.debug('附件清理异常', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
