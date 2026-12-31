/**
 * CoreAPI 组合根依赖注入类型（P2 切片 21 / issue #1662 自 CoreAPIImpl.ts 抽出）
 */
import type { TaskOpsPort } from '@openliri/service/runtime/api/taskOpsPorts';
import type { SemanticStoreOpsPort } from '@openliri/service/runtime/api/knowledgeOpsPorts';
import type { AiOpsPort } from '@openliri/service/ports/aiOpsPorts';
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
import { type ToolVisibilityOps } from './sessionAgentOps';
import { type LlmChatAiOps } from './llmChatOps';
import type { ChatStreamRuntimePort } from './chatStreamOps';
import type { CoreAPI, SessionWorkspaceInfo } from './CoreAPI';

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
/** W5/W6：官方扩展安装/授权/诊断管理端口（service 层经组合根注入 app 实现） */
export interface WorkbenchExtensionAdminPort {
  listCatalog(): Promise<unknown> | unknown;
  installOfficial(
    id: string
  ):
    | Promise<{ ok: boolean; id?: string; errors?: string[] }>
    | { ok: boolean; id?: string; errors?: string[] };
  approve(
    id: string
  ):
    | Promise<{ ok: boolean; errors?: string[] }>
    | { ok: boolean; errors?: string[] };
  updateOfficial(id: string): Promise<{
    ok: boolean;
    id?: string;
    errors?: string[];
    rollbackAvailable?: boolean;
  }>;
  rollbackOfficial(id: string): Promise<{ ok: boolean; errors?: string[] }>;
  installFromSource(
    source: string
  ): Promise<{ ok: boolean; id?: string; errors?: string[] }>;
  inspectExtensionSource(source: string): Promise<
    | {
        ok: true;
        id: string;
        name: string;
        version: string;
        moduleId: string;
        capabilities: string[];
        permissions: string[];
        publisher?: string;
        signature: 'present' | 'missing';
        digest?: string;
      }
    | { ok: false; errors: string[] }
  >;
  enable(
    id: string
  ):
    | Promise<{ ok: boolean; errors?: string[] }>
    | { ok: boolean; errors?: string[] };
  disable(
    id: string
  ):
    | Promise<{ ok: boolean; errors?: string[] }>
    | { ok: boolean; errors?: string[] };
  uninstall(
    id: string,
    options?: { purgeData?: boolean }
  ): Promise<boolean> | boolean;
  getDiagnostics(): Promise<unknown> | unknown;
  buildFeedbackPreview(input: {
    events: unknown[];
    note?: string;
    maxEvents?: number;
  }): Promise<unknown> | unknown;
  saveExtensionFeedback(input: {
    events: unknown[];
    note?: string;
    maxEvents?: number;
  }): Promise<{
    id: string;
    savedAt: string;
    path: string;
    eventCount: number;
    hit: boolean;
  }>;
  listExtensionFeedback(): Promise<
    Array<{
      id: string;
      size: number;
      modifiedAt: string;
      eventCount?: number;
      note?: string;
    }>
  >;
  readExtensionFeedback(
    id: string
  ): Promise<{ id: string; json: string } | null>;
  deleteExtensionFeedback(id: string): Promise<boolean>;
  createFeedbackCandidate(id: string): Promise<{
    ok: boolean;
    id?: string;
    result?: 'created' | 'existing';
    errors?: string[];
  }>;
  readOfficialUiAsset(
    id: string,
    assetPath: string
  ):
    | Promise<
        | { ok: true; text: string; contentType: string }
        | { ok: false; errors: string[] }
      >
    | { ok: true; text: string; contentType: string }
    | { ok: false; errors: string[] };
  getExtensionStorage(id: string, key: string): Promise<unknown | null>;
  setExtensionStorage(id: string, key: string, value: unknown): Promise<void>;
  deleteExtensionStorage(id: string, key: string): Promise<boolean>;
  listExtensionStorage(id: string): Promise<string[]>;
}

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
  /** T9：工作台已安装扩展快照（含来源/版本/权限/状态） */
  workbenchExtensions?: () => Promise<unknown>;
  /** W5/W6：官方扩展安装/授权/卸载/诊断管理门面（infrastructure -> extension 收口） */
  workbenchExtensionAdmin?: () => Promise<WorkbenchExtensionAdminPort>;
  /** 2026-12-27（P1-2）：沙箱配置/探测能力只读门面（infrastructure handler 经此取数） */
  sandboxOps?: () => Promise<SandboxOpsPort>;
  /** 2026-12-27（P1-2）：Git 上下文快照门面（runtime -> context 收口） */
  gitContextSnapshot?: () => Promise<{
    isGitRepo: boolean;
    status: {
      branch: string | null;
      mainBranch: string | null;
      status: string | null;
      recentCommits: string | null;
      userName: string | null;
    } | null;
  }>;
  /** 2026-12-27（P1-2）：PathGuard 指标门面（runtime -> chat 收口其中 1 个文件） */
  pathGuardOps?: () => Promise<{
    getMetrics(): Promise<Record<string, unknown>>;
    resetMetrics(): Promise<void>;
  }>;
  /** 2026-12-31：工具调用诊断快照门面（runtime -> tools 收口） */
  toolMetricsOps?: () => Promise<{
    getSnapshot(): Promise<Record<string, unknown>>;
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
    observeSessionMeta(
      sessionId: string
    ): Promise<import('@modules/session').SessionObservationMeta | null>;
    observeSessionLite(sessionId: string): Promise<{
      observation: import('@modules/session').SessionObservationMeta;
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
