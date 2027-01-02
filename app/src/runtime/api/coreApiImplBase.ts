/**
 * CoreAPIImpl 字段/构造/基础能力基类（P3-3 #1824/#1828 自 CoreAPIImpl.ts 抽出）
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
import { getRuntimeConfig } from '@openliri/infra/config';
import type { PluginAdminPort } from '@openliri/service/runtime/api/pluginAdminPorts';
import type { AutoReplyPort } from '@openliri/service/runtime/api/autoReplyPorts';
import type { A2APort } from '@openliri/service/runtime/api/a2aPorts';
import type { ToolsPort } from '@openliri/service/runtime/api/toolsPorts';
import type { TenantPurgeReport } from '../tenantPurgeContract';
import type { BridgePort } from '@openliri/service/runtime/api/bridgePorts';
import type { SandboxOpsPort } from '@openliri/service/runtime/api/sandboxOpsPorts';
import type { ChatRequestOpsPort } from '@openliri/service/runtime/api/chatRequestOpsPorts';
import type { WorkbenchExtensionAdminPort } from './coreApiAppDepsTypes';
import type { AutoCompactServiceRefPort } from '@openliri/service/runtime/api/compactPorts';
import type { EmbeddingRefPort } from '@openliri/service/runtime/api/embeddingPorts';
import type { SessionCheckpointRefPort } from '@openliri/service/runtime/api/sessionCheckpointPorts';
import { DomainSnapshotOps } from './domainSnapshotOps';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';
import { MessageMutation } from '@openliri/service/runtime/api/messageMutation';
import { SessionTitling } from '@openliri/service/runtime/api/sessionTitling';
import { SessionAgentOps } from './sessionAgentOps';
import { LlmChatOps } from './llmChatOps';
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
import type { getConverterEngine, FileTypeDetector } from '@modules/tools';
import type { ChatManager } from '@modules/chat';
import type { SessionManager } from '@modules/session/types/session';
import type { ToolManager } from '@modules/tools';
import type { Coordinator } from '@openliri/service/runtime/coordinator';
import { coordinator as defaultCoordinator } from '@openliri/service/runtime/coordinator';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import type { SmartRouter, RouteDecision } from '@modules/ai';
import type { CoreApiAppDeps } from './coreApiAppDepsTypes';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('runtime:api:CoreAPIImpl');

let sharedMessageSnapshotStore: SessionMessageSnapshotStore | null = null;
let sharedMessageSnapshotRoot = '';
let _registeredAppDeps: CoreApiAppDeps | undefined;

export function setRegisteredAppDeps(deps: CoreApiAppDeps | undefined): void {
  _registeredAppDeps = deps;
}

export abstract class CoreAPIImplBase {
  protected abstract cleanupOrphanAttachments(
    sessionId: string,
    deletedMessageIds: string[]
  ): Promise<void>;
  abstract appendScheduleNotice(
    sessionId: string,
    input: { message: string; inputId: string }
  ): Promise<{ ok: boolean; reason?: string }>;

  /**
   * D-227（2026-10-02，B12）：内联 app 依赖（构造器注入；测试/入口覆盖用）。
   * 未提供时统一回退到组合根注册的 {@link CoreApiAppDeps}（懒解析，见 `appDeps` getter）。
   */
  protected readonly _inlineAppDeps?: CoreApiAppDeps;
  protected readonly _inlineChatManager?: ChatManager;
  protected readonly _inlineToolManager?: ToolManager;
  protected readonly _inlineConverterEngine?: ReturnType<
    typeof getConverterEngine
  >;
  protected readonly _inlineFileTypeDetector?: FileTypeDetector;
  /** D-227：会话管理器懒解析（避免构造期访问 app 依赖 —— 与注册时序解耦） */
  protected _sessionManager?: SessionManager;
  protected coordinator: Coordinator;
  /** 模型名内存缓存（仅作后备，事实来源为 ModelRouter DB） */
  protected _modelName: string;
  /** B1（2026-10-05）：领域只读快照 / 梦境 / 知识库文档 / 端口聚合实现（外迁 `domainSnapshotOps.ts`） */
  protected readonly domainSnapshotOps = new DomainSnapshotOps();
  /** B2（2026-10-05）：消息读取 / 事件派生 / 派生校验 / 事件流 / 审批块实现（外迁 `sessionMessagesRead.ts`） */
  protected readonly sessionMessagesRead: SessionMessagesRead =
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
      persistClearedApprovalMarkers: (sessionId, messageIds) =>
        this.messageMutation.persistClearedApprovalMarkers(
          sessionId,
          messageIds
        ),
    });

  /** B3（2026-10-05）：消息编辑 / 回滚实现（外迁 `messageMutation.ts`） */
  protected readonly messageMutation: MessageMutation = new MessageMutation({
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
  protected readonly sessionTitling: SessionTitling = new SessionTitling({
    getChatManager: () => this.chatManager,
  });

  /** C3-S1（2026-10-09）：工具查询 / 会话 CRUD / 代理任务 / 文件类型（外迁 `sessionAgentOps.ts`） */
  protected readonly sessionAgentOps: SessionAgentOps = new SessionAgentOps({
    getToolManager: () => this.toolManager,
    getToolVisibilityOps: () =>
      this.requireAppFacade(
        'toolVisibilityOps',
        this.appDeps.toolVisibilityOps
      ),
    getTaskOps: () => this.requireAppFacade('taskOps', this.appDeps.taskOps),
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
  protected readonly llmChatOps: LlmChatOps = new LlmChatOps({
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
  protected readonly chatStreamOps: ChatStreamOps = new ChatStreamOps({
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
  protected smartRouter: SmartRouter | null = null;

  /** 最近一次路由决策缓存（用于前端 status bar 展示） */
  protected lastRouteDecision: RouteDecision | null = null;

  /** LLM 客户端延迟初始化标记 */
  protected _llmReady = false;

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
      (getRuntimeConfig<string>('ai.deepseek.model') ||
        getRuntimeConfig<string>('ai.model') ||
        '');
    setCronChangeListener((notice) => this.handleCronChangeNotice(notice));
  }

  /** Task 3-3：CronService 变更广播 → 关联会话 schedule 通知（不开启轮次） */
  protected async handleCronChangeNotice(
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
  protected get appDeps(): CoreApiAppDeps {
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
  protected get toolManager(): ToolManager {
    return (this._inlineToolManager ?? this.appDeps.toolManager) as ToolManager;
  }

  /** D-227：会话管理器懒解析（默认 `chatManager.getSessionManager()`，避免构造期访问） */
  protected get sessionManager(): SessionManager {
    if (!this._sessionManager) {
      this._sessionManager =
        this.chatManager.getSessionManager() as SessionManager;
    }
    return this._sessionManager;
  }

  /** D-227：转换引擎懒解析（值经 `CoreApiAppDeps.converterEngine` 注入） */
  protected get converterEngine(): ReturnType<typeof getConverterEngine> {
    return (this._inlineConverterEngine ??
      this.appDeps.converterEngine) as ReturnType<typeof getConverterEngine>;
  }

  /** D-227：文件类型检测器懒解析（值经 `CoreApiAppDeps.fileTypeDetector` 注入） */
  protected get fileTypeDetector(): FileTypeDetector {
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
      branch: string | null;
      mainBranch: string | null;
      status: string | null;
      recentCommits: string | null;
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

  async getToolMetricsSnapshot(): Promise<Record<string, unknown>> {
    const facade = await this.requireAppFacade(
      'toolMetricsOps',
      this.appDeps.toolMetricsOps
    );
    return facade.getSnapshot();
  }

  /** 2026-12-27（P1-2）：未注入的组合根门面统一 fail-closed */
  protected requireAppFacade<T>(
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

  async getWorkbenchExtensionsSnapshot(): Promise<unknown> {
    const provider = this.appDeps.workbenchExtensions;
    if (!provider) return [];
    return provider();
  }

  async getWorkbenchExtensionAdmin(): Promise<WorkbenchExtensionAdminPort> {
    return this.requireAppFacade(
      'workbenchExtensionAdmin',
      this.appDeps.workbenchExtensionAdmin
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
}
