import { getLocalSession } from './services/ChatHelper';
import { type RecoveryReport, type YieldRecoveryStats } from '@modules/session';
import type { LiriEventData } from '@modules/session/types/events';
import { runManualCompactionForHost } from './services/manualCompaction.js';
import type { ManualCompactionHost } from './services/manualCompaction.js';
import { recordChatResponseUsage as recordChatResponseUsageImpl } from './manager/usageAccounting';
import type {
  Message,
  SendMessageOptions,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type {
  ChatSession,
  CreateSessionParams,
} from '@modules/session/types/session.js';
import type {
  ToolCall,
  ToolResult,
  ToolIntegration,
} from '@modules/session/types/tool.js';
import { MessageService } from './services/MessageService.js';
import { eventNotificationService } from './services/EventNotificationService.js';
import { ToolAwareClient } from '@modules/ai';
import type { IToolExecutor } from '@modules/ai';
import type { ToolRegistry } from '@modules/tools';
import { clearAllDiscoveredTools, clearDiscoveredTools } from '@modules/tools';
import {
  executeToolWithGuards,
  type ExecuteToolOptions,
} from './manager/toolExecution';
import { executeStepPrompt } from './manager/stepExecution';
import { extractMemoryFromChat as extractMemoryFromChatImpl } from './manager/memoryExtract';
import { getClientForModel as getClientForModelImpl } from './manager/modelClient';
import { createSessionManagerFacade } from './manager/sessionManagerFacade';
import { createStreamPipelineFor } from './manager/streamPipelineFactory';
import type { ParsedToolCall } from '@modules/ai';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import { QueryEngine, createQueryEngine } from '@modules/query';
import type { YieldRegistry, YieldWaitingStore } from '@modules/session/yield';
import type { SettlementOutbox } from './yield/SettlementOutbox';
import { StreamPipeline } from './pipeline/StreamPipeline.js';
import { SessionGateway } from '@modules/session';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { ChatManagerStateBase } from './chatManagerStateBase';

export abstract class ChatManagerDelegateBase extends ChatManagerStateBase {
  public abstract sendMessage(
    content: string,
    options?: SendMessageOptions
  ): Promise<Message>;
  protected abstract _unregisterTaorLoop(sessionId: string): void;
  protected abstract _unregisterAllTaorLoops(moduleType?: string): void;

  /**
   * 响应后自动提取记忆（issue #17 · D2：实现体已外移到 `manager/memoryExtract.ts`）。
   *
   * 会话 → memoryId 的 Map 仍由本类持有（实例级生命周期），以端口传入。
   */
  protected async extractMemoryFromChat(
    userContent: string,
    assistantContent: string,
    sessionId: string
  ): Promise<void> {
    return extractMemoryFromChatImpl(
      { conversationMemoryIdBySession: this._conversationMemoryIdBySession },
      userContent,
      assistantContent,
      sessionId
    );
  }

  /**
   * 记录 LLM 响应的令牌用量
   *
   * issue #8 · Cut C（2026-10-29）：实现体已外移到 `manager/usageAccounting.ts`
   * （水位预算 / 日预算结算 / 目标入账 / `metric/timing` 落盘），此处保留同名 thin delegate；
   * **同步签名不变**（事件落盘仍 fire-and-forget，失败只记日志）。
   */
  protected recordChatResponseUsage(
    sessionId: string,
    usage: Record<string, number> | null | undefined,
    requestId?: number,
    model?: string
  ): void {
    recordChatResponseUsageImpl(
      {
        tokenBudget: this.tokenBudget,
        unifiedTracker: this.unifiedTracker,
        appendStreamEvent: (sid, event) => this.appendStreamEvent(sid, event),
        // 2026-11-11：会话级用量回写（累计在 usageAccounting，去抖后经本类落盘）
        chatSessions: this._chatSessions,
        persistSession: (session) =>
          this.persistSessionMetadata(session as ChatSession),
      },
      sessionId,
      usage,
      requestId,
      model
    );
  }

  /**
   * 执行所有计划步骤（委托给 TaskFacade）
   */
  protected async executePlanSteps(
    session: ChatSession,
    options?: SendMessageOptions
  ): Promise<void> {
    await this.taskFacade.executePlanSteps(
      session,
      (prompt, sess, opts) =>
        executeStepPrompt(
          (content, o) => this.sendMessage(content, o),
          prompt,
          sess,
          opts
        ),
      options
    );
  }

  /**
   * P2（08-09）：创建 StreamPipeline 实例
   *
   * issue #17 · D10：端口装配已外移到 `manager/streamPipelineFactory.ts`。
   */
  protected _createStreamPipeline(
    session: ChatSession,
    content: string,
    options?: StreamMessageOptions
  ): StreamPipeline {
    const pipeline = createStreamPipelineFor(this, session, content, options);
    return pipeline;
  }

  /**
   * 多租户 P3：该会话在当前身份下是否**可用**（HTTP 入口 404 语义的唯一判据）。
   *
   * 任何身份都要求会话**确实存在**（BUG-14：本地身份不再豁免存在性）；
   * 本地身份的**归属**判定恒放行，已认证身份按归属判定，
   * 跨身份与"不存在"返回同一 `false`（调用方统一按 404 响应，不泄露存在性）。
   */
  async canUseSession(sessionId: string): Promise<boolean> {
    return this.sessionLifecycle.canUseSession(sessionId);
  }

  /**
   * 会话元数据 / 文本投影已外移（B 批，2026-11-05）：
   * `manager/sessionAccessors.ts`（工作区 ID / 严格边界 / 审批模式 / 权限模式 /
   * 最近 user 文本 / 最近 assistant 文本 / 空输出兜底判定）。
   * 消费方（`facadeWiring` 端口、工具执行、升级判定）直接调用纯函数，宿主不再保留转发方法。
   */

  /** 裸会话 ⇒ PDCA 编排升级（U-22/S1 外移；单一动作入口，实现在 `manager/pdcaLaunch.ts`） */
  protected async _escalateToPdcaViaBareSession(params: {
    session: ChatSession;
    assistantContent: string;
    lastUserContent: string;
    /** 2026-12-06：分流判定用的本轮消息（缺省回退 lastUserContent） */
    routingUserContent?: string;
  }): Promise<void> {
    return this._pdcaLaunch.escalateViaBareSession(params);
  }

  /** D3：运行中长任务信号 ⇒ 升级入口（U-22/S1 外移；闸门与动作见 `manager/pdcaLaunch.ts`） */
  async onLongTaskSignal(
    session: ChatSession,
    fact: { pendingTodoCount: number; consumedTurns: number }
  ): Promise<void> {
    return this._pdcaLaunch.onLongTaskSignal(session, fact);
  }

  /**
   * P0-D: 将内存 session 的 metadata（含 projectId/workspaceId/moduleType）持久化到 gateway 存储
   * 自动建项目/跨会话去重关联项目/工具建项目后调用，防止重启后 projectId 丢失
   */
  async persistSessionMetadata(
    session: ChatSession,
    options?: { throwOnError?: boolean }
  ): Promise<void> {
    try {
      const stored = await this.sessionGateway.getSession(session.id);
      if (stored) {
        stored.metadata = { ...stored.metadata, ...session.metadata };
        await this.sessionGateway.updateSession(stored);
      }
    } catch (e) {
      handleError(e, {
        module: 'chat:manager',
        action: '持久化会话 metadata 失败',
      });
      if (options?.throwOnError === true) throw e;
    }
  }

  /**
   * P1-3（2026-09-26）：doc_pipeline 四阶段进度 → 聊天正文内嵌卡片。
   *
   * 把逐阶段进度以 assistant/doc_workflow 富块事件持久化，经 EventMessageDeriver
   * 派生为当前 assistant 消息的 doc_workflow 块（前端 DocWorkflowProgress 渲染
   * 三阶段进度条）。与 _persistPdcaSnapshot 同法：seq 由 tailSeq 分配、写入走
   * **唯一入口** appendStreamEvent（不绕过事件写入链路与 seq 分配）。
   *
   * 调用方：office:doc-pipeline 工具在 seam 的 onProgress 回调中调用。
   * 落盘失败不抛错（appendStreamEvent 内部已 try/catch，CS03）⇒ 不阻断流水线。
   */
  async persistDocWorkflowProgress(
    sessionId: string,
    data: LiriEventData<'assistant/doc_workflow'>
  ): Promise<void> {
    await this.appendStreamEvent(sessionId, {
      type: 'assistant/doc_workflow',
      // seq 0 ⇒ 原子分配（工具进度回调与流式写者并发，tail+1 会撞号被丢弃）
      seq: 0,
      time: Date.now(),
      sessionId,
      data,
    });
  }

  /** P0: 自动建项目（U-22/S1 外移；实现在 `manager/pdcaLaunch.ts`，行为/返回值不变） */
  protected async _autoCreateProject(
    session: ChatSession,
    workspaceId: string | undefined,
    result: { hasGoal: boolean; deliverables: number; goalSummary?: string }
  ): Promise<string | null> {
    return this._pdcaLaunch.autoCreateProject(session, workspaceId, result);
  }

  /**
   * 流式发送消息
   * @param content 消息内容
   * @param options 选项
   * @returns 异步生成器，产生流数据块
   */
  async *streamMessage(
    content: string,
    options?: StreamMessageOptions
  ): AsyncGenerator<string | ChatStreamChunk, Message, unknown> {
    // 阶段 A（A1-e）：懒装配 yield 恢复器（子代理结算 → 恢复父会话）
    this._ensureYieldResumerInstalled();
    // Fix round 2（2026-10-12）：惰性装配预算挂起唤醒端口（同 yield 恢复器；构造期不再装配）。
    this._ensureBudgetSuspendResumeInstalled();
    return yield* this.chatOrchestrator.streamMessage(content, options);
  }

  /**
   * A4b 拆分：启动期恢复装配已迁至 `ChatRecovery.bootstrapYieldRecovery`（薄转发）。
   * 顺序（等待集重建 → 装配恢复器）与出参不变；由 `main.ts` 的启动序列调用。
   */
  async bootstrapYieldRecovery(options?: {
    registry?: YieldRegistry;
    store?: YieldWaitingStore;
    outbox?: SettlementOutbox;
  }): Promise<YieldRecoveryStats> {
    return this._recovery.bootstrapYieldRecovery(options);
  }

  /**
   * A4b 拆分：恢复编排入口已迁至 `ChatRecovery.bootstrapRecovery`（薄转发）。
   * 顺序（`sessionCrash → [sessionState] → yieldRecovery → lineage`）与报告不变。
   */
  async bootstrapRecovery(opts?: {
    rebuildState?: boolean;
  }): Promise<RecoveryReport> {
    return this._recovery.bootstrapRecovery(opts);
  }

  /**
   * A4b 拆分：装配 yield 恢复器（幂等）已迁至 `ChatRecovery.ensureYieldResumerInstalled`（薄转发）。
   * 两个恢复器字段 `_yieldResumerInstalled` / `_yieldResumerUninstall` 仍归宿主（`cleanup()` 直接读写）。
   */
  protected _ensureYieldResumerInstalled(outbox?: SettlementOutbox): void {
    this._recovery.ensureYieldResumerInstalled(outbox);
  }

  /** 断点续跑（U-22/S4 外移；实现在 `manager/streamResume.ts`） */
  async *resumeStream(
    sessionId: string,
    checkpointId: string,
    binding?: { inboxId?: string; toolCallId?: string; turn?: number }
  ): AsyncGenerator<string | ChatStreamChunk, Message, unknown> {
    return yield* this._streamResume.resume(sessionId, checkpointId, binding);
  }

  /**
   * 解析待处理的用户交互
   * 当工具需要用户输入时，UI 层调用此方法提供用户答案，从而恢复工具执行
   *
   * @param questionId 问题ID（必须与待处理交互的 questionId 匹配）
   * @param answers 用户选择的答案列表
   * @returns 是否成功解析
   */
  // A2 拆分：交互解析已迁至 `ChatRollback.resolveInteraction`（薄转发）
  async resolveInteraction(
    questionId: string,
    answers: string[],
    sessionId?: string
  ): Promise<boolean> {
    return this._rollback.resolveInteraction(questionId, answers, sessionId);
  }

  /**
   * 开始回滚轮次追踪
   * @param sessionId 会话 ID
   * @param roundId 轮次编号
   */
  protected async _startRollbackRound(
    sessionId: string,
    roundId: number
  ): Promise<void> {
    await this._rollback.startRollbackRound(sessionId, roundId);
  }

  /**
   * 结束回滚轮次追踪并创建快照
   * @param sessionId 会话 ID
   * @param messageSummary 用户消息摘要
   * @param assistantContent 本轮首个助手消息内容（用于解析 [FILE_OPERATION] 声明）
   */
  protected async _endRollbackRound(
    sessionId: string,
    messageSummary: string,
    assistantContent?: string
  ): Promise<void> {
    await this._rollback.endRollbackRound(
      sessionId,
      messageSummary,
      assistantContent
    );
  }

  /**
   * 执行文件回滚 — 撤消指定轮次之后的文件操作
   * 用于 truncateMessages（回退消息）时的文件系统级联回滚
   * @param sessionId 会话 ID
   * @param sinceRoundId 从该轮次之后开始撤消
   * @param maxRound 最大轮次编号
   * @param roundIndex 消息ID→轮次ID映射（用于清理）
   * @returns 每个轮次的 undo 结果
   */
  async undoRoundsSince(
    sessionId: string,
    sinceRoundId: number,
    maxRound: number,
    roundIndex: Record<string, number>
  ): Promise<Array<{ roundId: number; success: boolean; error?: string }>> {
    return this._rollback.undoRoundsSince(
      sessionId,
      sinceRoundId,
      maxRound,
      roundIndex
    );
  }

  /**
   * P1-2: 构建工具轮次的 LLM 请求消息（已随 A5a 拆入 `ChatStreamMessageLifecycle`）
   */
  protected _buildToolRoundMessages(
    currentMessages: Record<string, unknown>[],
    currentAssistantMsg: Message,
    currentToolCalls: ParsedToolCall[],
    processedResults: Array<{
      normalizedToolCall: ToolCall;
      result: ToolResult;
    }>
  ): Record<string, unknown>[] {
    return this._streamMessageLifecycle.buildToolRoundMessages(
      currentMessages,
      currentAssistantMsg,
      currentToolCalls,
      processedResults
    );
  }

  /**
   * 执行工具（D 批外移，2026-11-05：checkpoint 边界 + 逐工具记账见 `manager/toolExecution.ts`）
   */
  async executeTool(
    toolCall: ToolCall,
    opts?: ExecuteToolOptions
  ): Promise<ToolResult> {
    return executeToolWithGuards(
      {
        service: this._toolExecutionService!,
        currentSessionId: () => this._currentSessionId,
        sessionExecutionIds: this._sessionExecutionIds,
        resumeCoordinator: this.resumeCoordinator,
      },
      toolCall,
      opts
    );
  }

  /**
   * 创建新会话
   * @param params 创建会话的参数
   * @returns 会话对象
   */
  async createSession(params: CreateSessionParams): Promise<ChatSession> {
    return this.sessionLifecycle.createSession(params);
  }

  /**
   * D3（2026-08-24）：事件级 fork——从源会话任意历史 seq fork 出子会话
   * 委托 SessionGateway.forkSession（血缘注入 + 前缀事件复制）
   *
   * 2026-10-16：`truncateBeforeMessageId` = 「编辑并另存为分支」只保留编辑点之前的历史
   *（边界由网关在源会话事件上解析；解析出的 0 表示该消息之前无历史 ⇒ 零种子分支）。
   */
  async forkSession(
    sourceId: string,
    options: Parameters<SessionGateway['forkSession']>[1] = {}
  ): ReturnType<SessionGateway['forkSession']> {
    return this.sessionGateway.forkSession(sourceId, options);
  }

  async switchSession(sessionId: string): Promise<void> {
    // D2（2026-09-22）：切换即"用户意图转移" ⇒ 释放**非当前会话**的事件快照常驻内存
    // （先 flush 各会话的缓冲正文再释放，见 `_releaseEventLogMemory`）。
    // 放在委托之前：切换后若原会话仍有后台追加，其写入路径不依赖快照（会回落磁盘路径）。
    await this._eventLogStore.releaseInactiveEventLogSnapshots(sessionId);
    return this.sessionLifecycle.switchSession(sessionId);
  }

  getCurrentSession(): ChatSession | undefined {
    return this.sessionLifecycle.getCurrentSession();
  }

  getSessions(): ChatSession[] {
    return this.sessionLifecycle.getSessions();
  }

  async deleteSession(sessionId: string): Promise<void> {
    // I1：注销进程级注册表登记（本会话已不存在）——置于拆除**第一步**，与拆除结果解耦
    // （拆除实现即使抛错，注册表也已回收，不留僵尸 TAORLoop）。
    this._unregisterTaorLoop(sessionId);
    // 2026-11-07（方案 §13）：会话删除 ⇒ 丢弃该会话的「tool_search 已发现工具」登记
    //（内存 LRU，会话已不存在时不该还留着）
    clearDiscoveredTools(sessionId);
    await this._sessionTeardown.deleteSession(sessionId);
  }

  async clearAllSessions(moduleType?: string): Promise<void> {
    this._unregisterAllTaorLoops(moduleType);
    clearAllDiscoveredTools();
    await this._sessionTeardown.clearAllSessions(moduleType);
  }

  async saveSession(session: ChatSession): Promise<void> {
    return this.sessionLifecycle.saveSession(session);
  }

  async loadSession(sessionId: string): Promise<ChatSession | undefined> {
    return this.sessionLifecycle.loadSession(sessionId);
  }

  /** #2854：从持久层回注会话到内存 chatSessions（回收站恢复后调用） */
  async getOrLoadSession(sessionId: string): Promise<ChatSession> {
    return this.sessionLifecycle.getOrLoadSession(sessionId);
  }

  getSessionMessages(sessionId: string): Message[] {
    return this.sessionLifecycle.getSessionMessages(sessionId);
  }

  searchMessages(query: string, sessionId?: string): Message[] {
    return this.sessionLifecycle.searchMessages(query, sessionId);
  }

  /**
   * 添加消息到会话并持久化（§2879：返回 Promise，写前落盘可 await 真落盘结果）
   * @param sessionId 会话ID
   * @param message 消息对象
   */
  addMessage(
    sessionId: string,
    message: Message,
    options?: { throwOnError?: boolean }
  ): Promise<void> {
    return this._msgPersist.addAndPersistMessage(sessionId, message, options);
  }

  /**
   * 获取消息服务
   * @returns 消息服务
   */
  getMessageService(): MessageService {
    return this.messageService;
  }

  /**
   * 获取会话网关（持久化存储）
   * @returns 会话网关
   */
  getSessionGateway(): SessionGateway {
    return this.sessionGateway;
  }

  /**
   * 获取会话管理器
   * （issue #17 · D4：对象字面量已外移到 `manager/sessionManagerFacade.ts`；对外签名仍为 `any`）
   * @returns 会话管理器
   */
  getSessionManager(): any {
    return createSessionManagerFacade({
      getLocalSession: (id) => getLocalSession(this._chatSessions, id),
      currentSessionIdRef: {
        get: () => this._currentSessionId,
        set: (id) => {
          this._currentSessionId = id;
        },
      },
      chatSessions: this._chatSessions,
      addAndPersistMessage: (sid, msg) =>
        this._msgPersist.addAndPersistMessage(sid, msg),
      checkpointService: this._checkpointService,
    });
  }

  /**
   * 根据模型名获取对应的 LLM 客户端
   * （issue #17 · D3：实现体已外移到 `manager/modelClient.ts`；BUG-08 的"不静默回落"语义不变）
   */
  protected getClientForModel(model?: string): ToolAwareClient {
    return getClientForModelImpl(
      {
        llmClient: this.llmClient,
        toolRegistry: this.toolRegistry,
        toolExecutor: this.toolExecutor,
      },
      model
    );
  }

  /**
   * 获取LLM客户端
   * @returns LLM客户端
   */
  getLLMClient(): ToolAwareClient {
    if (!this.llmClient) {
      throw new AppError(
        'LLM client not initialized',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    return this.llmClient;
  }

  /**
   * 获取工具集成
   * @returns 工具集成
   */
  getToolIntegration(): ToolIntegration | undefined {
    return this.toolIntegration;
  }

  /**
   * 设置LLM客户端
   * @param llmClient LLM客户端
   */
  setLLMClient(llmClient: ToolAwareClient): void {
    this.llmClient = llmClient;
  }

  /**
   * 设置工具注册表
   * @param registry 工具注册表
   */
  setToolRegistry(registry: ToolRegistry | null): void {
    this.toolRegistry = registry;
  }

  /**
   * 获取工具注册表
   * @returns 工具注册表
   */
  getToolRegistry(): ToolRegistry | null {
    return this.toolRegistry;
  }

  /**
   * 设置权限管理器
   * @param permissionManager 权限管理器
   */
  setPermissionManager(permissionManager: unknown): void {
    this.permissionManager = permissionManager;
  }

  /**
   * 获取权限管理器
   * @returns 权限管理器
   */
  getPermissionManager(): unknown {
    return this.permissionManager;
  }

  /**
   * 设置工具执行器
   * @param toolExecutor 工具执行器
   */
  setToolExecutor(toolExecutor: IToolExecutor | null): void {
    this.toolExecutor = toolExecutor;
  }

  /**
   * 设置子Agent管理器
   * @param subAgentManager 子Agent管理器
   */
  setSubAgentManager(subAgentManager: unknown): void {
    this.subAgentManager = subAgentManager;
  }

  /**
   * 获取子Agent管理器
   * @returns 子Agent管理器
   */
  getSubAgentManager(): unknown {
    return this.subAgentManager;
  }

  /**
   * 获取事件通知服务
   * @returns 事件通知服务
   */
  getEventNotificationService(): typeof eventNotificationService {
    return eventNotificationService;
  }

  /**
   * 获取查询引擎
   * @returns QueryEngine实例
   */
  getQueryEngine(): QueryEngine {
    if (!this.queryEngine) {
      this.queryEngine = createQueryEngine(this);
    }
    return this.queryEngine;
  }

  /** 手动压缩（2026-12-04：接事件溯源管线，详见 `services/manualCompaction.ts`）。 */
  async compactSession(sessionId?: string) {
    const host = this as unknown as ManualCompactionHost;
    return runManualCompactionForHost(host, sessionId);
  }

  async createCheckpoint(
    sessionId: string,
    label?: string,
    metadata?: Record<string, unknown>
  ): Promise<string> {
    return this.resumeCoordinator.createCheckpoint(sessionId, label, metadata);
  }

  async listCheckpoints(
    sessionId: string
  ): Promise<import('@modules/session/types/checkpoint').SessionCheckpoint[]> {
    return this.resumeCoordinator.listCheckpoints(sessionId);
  }

  async rollbackToCheckpoint(checkpointId: string): Promise<{
    session: ChatSession;
    diff: import('@modules/session/types/checkpoint').CheckpointDiff;
  }> {
    return this.resumeCoordinator.rollbackToCheckpoint(checkpointId);
  }

  async deleteCheckpoint(checkpointId: string): Promise<void> {
    return this.resumeCoordinator.deleteCheckpoint(checkpointId);
  }

  async getLatestCheckpoint(
    sessionId: string
  ): Promise<
    import('@modules/session/types/checkpoint').SessionCheckpoint | null
  > {
    return this.resumeCoordinator.getLatestCheckpoint(sessionId);
  }
}
