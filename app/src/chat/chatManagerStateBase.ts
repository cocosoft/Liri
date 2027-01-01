import { configManager } from '@openliri/infra/config';
import { resolveBaseToolTurns } from './loopTurnLimits.js';
import { ImageContextService } from './services/ImageContextService';
import { buildChatManagerHelpers } from './manager/assembly';
import {
  SessionRuntimeState,
  TAOR_MULTIPLIER_KEY_SEP,
  shouldPersistRecalculatedTotal,
} from './manager/sessionRuntimeState';
import {
  registerCleanShutdownHandler,
  registerCloseHandler,
  registerEventBufferFlusher,
} from './lifecycle/shutdownHooks';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
import { SessionScopedRegistry } from '@openliri/infra/utils/SessionScopedRegistry';
import { EventLogStorage } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import { SessionAccessFacade } from './services/SessionAccessFacade';
import { SessionLifecycleManager } from './services/SessionLifecycleManager.js';
import { ResumeCoordinator } from './services/ResumeCoordinator.js';
import { ContextCompactor } from './services/ContextCompactor.js';
import { SessionSummarizer } from './services/SessionSummarizer';
import { SessionMemoryManager } from './services/SessionMemoryManager';
import { TaskFacade } from './facades/TaskFacade';
import { PdcaLauncher } from './launchers/PdcaLauncher';
import { PdcaLaunchCoordinator } from './manager/pdcaLaunch';
import { ChatStreamSetup } from './manager/streamSetup';
import { ChatMessagePersistence } from './manager/messagePersistence';
import { ChatStreamFinalize } from './manager/streamFinalize';
import { ChatStreamResume } from './manager/streamResume';
import { ChatOrchestrator } from './orchestrator/ChatOrchestrator.js';
import { SimpleMutex } from '@openliri/kernel';
import { getRequestPrincipalKey } from '@openliri/kernel/identity/requestScope.js';
import { setCurrentSessionInMap } from './manager/currentSessionPointer.js';
import type {
  Message,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ToolIntegration } from '@modules/session/types/tool.js';
import {
  MessageService,
  createMessageService,
} from './services/MessageService.js';
import {
  StreamService,
  createStreamService,
} from './services/StreamService.js';
import { createCheckpointService } from './services/SessionCheckpointService.js';
import { HookChainManager } from '@modules/hooks';
import { ToolAwareClient } from '@modules/ai';
import type { IToolExecutor } from '@modules/ai';
import type { ToolRegistry } from '@modules/tools';
import { installBudgetSuspendResume } from './manager/checkpointBudget';
import { SESSION_LOOKUP_TOOL } from './manager/toolDefinitions';
import { installHostWiring } from './manager/hostWiring';
import {
  createOrchestratorHost,
  type OrchestratorWiringHost,
} from './manager/orchestratorHost';
import { wireChatFacades, type FacadeWiringHost } from './manager/facadeWiring';
import { asWiringHost } from './manager/wiringHostGuard';
import { createTurnOpenProbeFromStore } from './manager/sessionStatusReconcile';
import type { ProjectStoreLike } from './manager/projectSandboxPath';
import { type VerifierModelState } from './manager/verifierModel';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import { QueryEngine } from '@modules/query';
import {
  TokenBudgetController,
  getDefaultTokenBudget,
} from '@modules/tokenBudget';
import { UnifiedTokenTracker } from '@modules/tokenBudget';
import { ContextTracker } from '@modules/query';
import { registerDefaultOutputGuards } from './outputGuards/index.js';
import { compactionOrchestrator } from '@modules/context';
import { FileCheckpointStorage } from '@modules/session';
import { TAORLoop } from '@modules/query';
import { PlanDrivenLoop } from '@modules/tasks';
import { estimateTokens } from '@modules/tokenBudget/tokenizer/TokenEstimator';
import { ToolExecutionService } from './services/ToolExecutionService.js';
import { LoopDetector } from '@modules/query';
import { CompactServiceImpl } from '@modules/compaction';
import { SessionGateway, createSessionGateway } from '@modules/session';
import { RollbackIntegration } from '@openliri/infra/security';

export abstract class ChatManagerStateBase {
  protected abstract _getOrCreateEventLog(sessionId: string): EventLogStorage;
  protected abstract getToolRound(sessionId: string): number;
  protected abstract isSessionStreaming(sessionId: string): boolean;
  protected abstract resumeStream(
    sessionId: string,
    checkpointId: string,
    binding?: { inboxId?: string; toolCallId?: string; turn?: number }
  ): AsyncGenerator<string | ChatStreamChunk, Message, unknown>;
  protected abstract getClientForModel(model?: string): ToolAwareClient;
  protected abstract _getOrCreateTAORLoop(
    sessionId: string,
    opts?: {
      maxTurnsMultiplier?: number;
      privateInstance?: boolean;
      roleId?: string;
    }
  ): TAORLoop;
  protected abstract _ensureBudgetSuspendResumeInstalled(): void;
  protected abstract clearToolRound(sessionId: string): void;
  protected abstract streamMessage(
    content: string,
    options?: StreamMessageOptions
  ): AsyncGenerator<string | ChatStreamChunk, Message, unknown>;
  protected abstract appendStreamEvent(
    sessionId: string,
    event: LiriEvent,
    options?: import('./turnEndRegistry').TurnEndAppendOptions
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  protected abstract flushAllCheckpoints(): Promise<void>;

  /**
   * 消息服务
   */
  protected messageService: MessageService;

  /**
   * 流服务
   */
  protected streamService: StreamService;

  /**
   * 当前会话ID（本地缓存）—— **按请求身份分桶**（多租户 P0 阶段 2，2026-10-21）。
   *
   * 改造前是**进程级单字段**：服务端并发用户共用一格，A 打开会话会改掉 B 的"当前会话"。
   * 现改为 `Map<principalKey, sessionId>`：桌面端恒为 `local:local` 单桶 ⇒ 行为与改造前一致；
   * 已认证请求各写各的桶。键由 `getRequestPrincipalKey()` 提供（无请求作用域 ⇒ 本地身份）。
   *
   * 惰性建 Map：白盒测试用 `Object.create(prototype)` 构造实例（字段初始化器不执行），
   * 直接在 setter 里补建可避免测试被迫感知内部结构。
   */
  protected _currentSessionIds?: Map<string, string>;

  protected get _currentSessionId(): string | null {
    return this._currentSessionIds?.get(getRequestPrincipalKey()) ?? null;
  }

  protected set _currentSessionId(id: string | null) {
    setCurrentSessionInMap(
      (this._currentSessionIds ??= new Map<string, string>()),
      getRequestPrincipalKey(),
      id
    );
  }

  /** 记录每个会话的离开时间戳，用于回切召回检测 */
  protected _sessionLeaveTimes = new Map<string, number>();

  /**
   * 会话内存缓存
   */
  protected _chatSessions: Map<string, ChatSession> = new Map();

  /**
   * LRO-06：`ProjectStore` 实例缓存（仅"项目会话 + 无显式 workspacePath"分支用到，
   * 延迟 `require` 创建；实现见 `manager/projectSandboxPath.ts`）。
   */
  protected readonly _projectSandboxStoreRef: { current?: ProjectStoreLike } =
    {};

  /**
   * 会话级互斥锁 — 防止同一会话并发流式请求（Bug Fix: 工具链被用户新消息打断）
   */
  protected _sessionMutexes = new Map<string, SimpleMutex>();

  /**
   * 会话级中止控制器 — 新请求到达时中止旧流
   */
  protected _sessionAbortControllers = new Map<string, AbortController>();

  /**
   * B-05（2026-10-09）：sessionId → 本次执行的 `executionId`（由入口经
   * `ChatRequest.executionId` → `StreamMessageOptions.executionId` 下传）。
   *
   * 与 `_sessionAbortControllers` 同生命周期：流开始登记、流结束清理。
   * **消费者是工具执行器**（`executeTool`）——在每个工具**执行之前**做 `beginToolCall` 记账，
   * 落盘失败 ⇒ **拒绝该工具**（逐工具 fail-closed）。
   */
  protected _sessionExecutionIds = new Map<string, string>();

  /**
   * 传统工具循环最大轮次（防止无 TAORLoop 保护时的死循环）
   * 基础阈值解析统一入口：loopTurnLimits.resolveBaseToolTurns（调用方分级基础，
   * 2026-09-01 对标 cc_code）——env MAX_TAOR_TURNS / MAX_TOOL_TURNS 可覆盖，默认 30。
   * 死循环拦截由 LoopDetector 承担（2026-08-30 治理：默认 300→30）。
   */
  protected readonly MAX_TOOL_TURNS = resolveBaseToolTurns();

  /**
   * 检查点服务
   */
  protected _checkpointService: ReturnType<typeof createCheckpointService>;

  /**
   * LLM客户端
   */
  protected llmClient: ToolAwareClient | undefined;

  /**
   * 工具集成
   */
  protected toolIntegration: ToolIntegration | undefined;

  /**
   * 工具注册表
   */
  protected toolRegistry: ToolRegistry | null = null;

  /**
   * 工具执行服务（P3：从 ChatManager 提取 executeTool + _executeToolInternal）
   */
  protected _toolExecutionService: ToolExecutionService | null = null;

  /**
   * C 阶段（2026-09-02，P1）：最近一次流式请求构建（_buildApiMessagesForStream）
   * 是否发生分页切窗——供 streamMessageFlow 决定是否注入 session_lookup 取回工具。
   * 单值近似（并发多会话构建时以最近一次为准，仅影响工具注入，无正确性风险）。
   */
  protected _lastStreamBuildWindowed = false;

  /** D5②（2026-09-02）：最近一次流式构建是否判定为代码/长文档会话（切窗时驱动取回增强） */
  protected _lastStreamBuildCodeContext = false;

  /**
   * 权限管理器
   */
  protected permissionManager: unknown = null;

  /**
   * 工具执行器
   */
  protected toolExecutor: IToolExecutor | null = null;

  /**
   * 子Agent管理器
   */
  protected subAgentManager: unknown = null;

  /**
   * 会话持久化网关
   */
  protected sessionGateway: SessionGateway;

  /**
   * HookChain 管理器
   */
  protected hookChainManager: HookChainManager;

  protected _executingPlan = false;

  /**
   * 待处理的用户交互（工具暂停/恢复机制）— 按 sessionId 隔离（P0-1）
   * 当工具需要用户输入时，streamMessage 会 yield question 分块，
   * 然后 await 此 Promise，直到 UI 层调用 resolveInteraction() 解析
   * 多会话并行时互不覆盖（原为单例，会话 B 的交互会覆盖 A 的 Promise）
   */
  protected _pendingInteractions =
    new SessionScopedRegistry<PendingInteractionEntry>();

  /**
   * 查询引擎
   */
  protected queryEngine: QueryEngine | undefined;

  /**
   * Token 预算管理器（仅累计，不做循环控制——循环控制由 Phase 2 的 StopHookManager 负责）
   */
  protected tokenBudget: TokenBudgetController;

  /** 统一追踪器 — 请求前预检 + 流式水位 + 请求后校准 */
  protected unifiedTracker: UnifiedTokenTracker;

  /**
   * 上下文压缩追踪器（记录压缩前后 token 数、压缩比等指标）
   */
  protected contextTracker: ContextTracker = new ContextTracker(100);

  /**
   * P2-1（2026-11-15）：会话级瞬时状态（工具轮次计数 / 会话状态机 / 一次性续跑意图）
   * 集中到 `manager/sessionRuntimeState.ts`；本类只做薄转发。
   *
   * 下三个方法**必须**保留：`getToolRound` / `incToolRound` 是 `wireChatFacades` 的宿主端口，
   * 删掉会被 `wiringHostGuard` 判为「装配契约破坏」（实测 44 例失败）。
   */
  protected readonly _runtimeState = new SessionRuntimeState();

  /**
   * Tracker feature flags（默认 false，灰度控制）
   */
  protected readonly ENABLE_TELEMETRY =
    configManager.env('ENABLE_AGENT_TELEMETRY') === 'true';

  protected readonly ENABLE_ERROR_HANDLER =
    configManager.env('ENABLE_ERROR_HANDLER') === 'true';

  /**
   * RC-D（08-09）：Durable Resume 灰度开关（默认启用）
   * 关闭后跳过启动时的断点续传扫描。
   * 可通过 ENABLE_DURABLE_RESUME=false 关闭。
   */
  protected readonly ENABLE_DURABLE_RESUME =
    configManager.env('ENABLE_DURABLE_RESUME') !== 'false';

  /**
   * S3（P1-5 §5 S3）/ CM-6：PlanDrivenLoop 与 Code Mode 的**分流决策**已外移到
   * `manager/routing.ts`（纯决策：只读配置 / feature / env，无会话状态；issue #19 · Cut H）。
   */

  /**
   * P0 修复（2026-08-14 排查）：TAORLoop 按 sessionId 的 Map 缓存——原单例 `_taorLoop`
   * 首次调用固化了 sessionId，若首个检查点 sessionId 为空（脏数据），之后所有会话
   * 共用绑定空 id 的 TAORLoop → steering 队列/检查点跨会话串扰。Map 化 + 非空校验根治。
   */
  protected readonly _taorLoops = new SessionScopedRegistry<TAORLoop>(
    TAOR_MULTIPLIER_KEY_SEP
  );

  /**
   * G-3（2026-10-18）：主对话验证器的**独立模型**解析状态（issue #17 · D7 外移到
   * `manager/verifierModel.ts`）。
   *
   * - `callModel === null` ⇒ 未配置 `verifier` 角色 ⇒ **不注入** TAOR 配置（行为零变化）；
   * - 惰性解析：`resolveRoleModel('verifier')` 是异步，而 `_getOrCreateTAORLoop` 同步 ——
   *   故在 `sendMessage` 入口先 await `ensureVerifierCallModel(this._verifier)` 再建实例。
   */
  protected readonly _verifier: VerifierModelState = {
    callModel: null,
    resolved: null,
  };

  /**
   * RC-E（08-09）：PlanDrivenLoop 实例（懒初始化）
   * B3（2026-09-04）：按 sessionId 的 Map——原单例 `_planDrivenLoop` 首次会话固化
   * taorContext，跨会话复用导致串扰（与 _taorLoops 的 P0 修复同源）。
   */
  protected readonly _planDrivenLoops =
    new SessionScopedRegistry<PlanDrivenLoop>();

  /** P2-3: LoopDetector — 循环检测器（P0-3：按会话分桶，随会话拆除回收） */
  protected readonly _loopDetectors = new SessionScopedRegistry<LoopDetector>();

  /**
   * 回滚集成（按会话 ID 索引）
   */
  protected rollbackIntegrations: Map<string, RollbackIntegration> = new Map();

  /**
   * 会话级图片上下文管理服务
   * 负责图片路径注册、路径匹配、图像上下文跟踪
   */
  protected imageContextService = new ImageContextService();

  /**
   * P4-fix: 待落盘的持久化 Promise 集合
   * _addAndPersistMessage 为 fire-and-forget 时，将 Promise 加入此集合。
   * 在 generator 返回前通过 flushPendingPersists() 等待全部落盘，
   * 确保 WAP 规范：操作结果在响应返回前已写入 DB。
   */
  protected _pendingPersistPromises: Set<Promise<void>> = new Set();

  /**
   * 8 个构造期 helper 的装配（A 批外移，2026-11-05）。
   *
   * 构造参数与各模块的历史说明见 `manager/assembly.ts`；下文保留同名字段别名，
   * 使全部调用点与测试（按字段名 mock）逐字不变。
   */
  protected readonly _helpers = buildChatManagerHelpers({
    getCurrentSessionId: () => this._currentSessionId,
    isCodeContext: () => this._lastStreamBuildCodeContext,
    getToolCallSeqMap: () => this._toolCallSeqMap,
    getToolCallSeqMapRebuilt: () => this._toolCallSeqMapRebuilt,
    getToolResultCallIds: () => this._toolResultCallIds,
    getToolCallNameMap: () => this._toolCallNameMap,
    getOrCreateEventLog: (sid: string) => this._getOrCreateEventLog(sid),
    getChatSessions: () => this._chatSessions,
    getContextTracker: () => this.contextTracker,
    getToolRound: (sid: string) => this.getToolRound(sid),
    getPendingInteractions: () => this._pendingInteractions,
    getMessageService: () => this.messageService,
    addAndPersistMessage: (sid, msg, opts) =>
      this._msgPersist.addAndPersistMessage(sid, msg, opts),
    getRollbackIntegrations: () => this.rollbackIntegrations,
    getPermissionManager: () => this.permissionManager,
    getSessionGateway: () => this.sessionGateway,
    isSessionExecuting: (sid) => this.isSessionStreaming(sid),
    resumeStreamForAnswer: (sid) => this.resumeStream(sid, ''),
    getImageContextService: () => this.imageContextService,
    getSessionAccess: () => this.sessionAccess,
    recordModelInputSnapshot: (sid, input) =>
      this._requestPrep.recordModelInputSnapshot(sid, input),
    getClientForModel: (model?: string) => this.getClientForModel(model),
    getLlmClient: () => this.llmClient,
    getTokenBudget: () => this.tokenBudget,
    getOrCreateTAORLoop: (sid: string) => this._getOrCreateTAORLoop(sid),
    isDurableResumeEnabled: () => this.ENABLE_DURABLE_RESUME,
    shouldPersistRecalculatedTotal: (before, after) =>
      shouldPersistRecalculatedTotal(before, after),
    getCheckpointService: () => this._checkpointService,
    scanBudgetSuspendCheckpoints: async () => {
      const { resumeManager } = await import('@modules/query/ResumeManager.js');
      return resumeManager.scanBudgetSuspends();
    },
    installBudgetSuspendResume: () =>
      this._ensureBudgetSuspendResumeInstalled(),
    setLastStreamBuildWindowed: (v) => {
      this._lastStreamBuildWindowed = v;
    },
    setLastStreamBuildCodeContext: (v) => {
      this._lastStreamBuildCodeContext = v;
    },
    getLastStreamBuildCodeContext: () => this._lastStreamBuildCodeContext,
    getSessionLifecycle: () => this.sessionLifecycle,
    dropEventLogSession: (sid: string) => this._eventLogStore.dropSession(sid),
    clearToolRound: (sid: string) => this.clearToolRound(sid),
    getStreamMaxTurn: (sid: string) =>
      this._eventLogStore.getStreamMaxTurn(sid),
    getUnifiedTracker: () => this.unifiedTracker,
    getYieldResumerInstalled: () => this._yieldResumerInstalled,
    setYieldResumerInstalled: (v: boolean) => {
      this._yieldResumerInstalled = v;
    },
    setYieldResumerUninstall: (fn: (() => void) | null) => {
      this._yieldResumerUninstall = fn;
    },
    streamMessage: (content, options) => this.streamMessage(content, options),
    // D3 三期（2026-11-19）：计划重启的**系统级续跑**入口 —— 必须经访问器交给 recovery；
    // 此前 recovery 误从"纯访问器 deps 对象"上读 `_pdcaLaunch`（恒 undefined）⇒ 静默回退。
    getPdcaLaunch: () => this._pdcaLaunch,
  });

  protected readonly _eventLogStore = this._helpers.eventLogStore;

  protected readonly _requestPrep = this._helpers.requestPrep;

  protected readonly _rollback = this._helpers.rollback;

  protected readonly _promptAssembly = this._helpers.promptAssembly;

  protected readonly _bootstrap = this._helpers.bootstrap;

  protected readonly _streamMessageLifecycle =
    this._helpers.streamMessageLifecycle;

  protected readonly _sessionTeardown = this._helpers.sessionTeardown;

  protected readonly _recovery = this._helpers.recovery;

  /**
   * M1 事件溯源：toolCallId → seq 映射
   *
   * 用于 tool/result 事件回填 callSeq。
   * key: toolCallId, value: 对应的 assistant/tool_call 事件的 seq
   */
  protected _toolCallSeqMap: Map<string, number> = new Map();

  /** T2.2（2026-08-23）：已从 events 重建过 _toolCallSeqMap 的会话集合（懒重建去重） */
  protected _toolCallSeqMapRebuilt: Set<string> = new Set();

  /**
   * 2026-12-05：已有**终态** tool/result 的 toolCallId（重放幂等判据）。
   *
   * 与 `_toolCallSeqMap` 同批懒重建；`awaiting_approval` 占位不计入。
   */
  protected _toolResultCallIds: Set<string> = new Set();

  /**
   * 2026-12-05：toolCallId → 工具名（供 tool/result 事件回填 `toolName`）。
   *
   * 来源：assistant/tool_call 的 `name`（实时写入或从事件日志懒重建）。
   * 解决 TAOR/实时持久化创建的 tool 消息 metadata 不含 toolName，
   * 导致诊断侧把事件记成 `unknown` 的问题。
   */
  protected _toolCallNameMap: Map<string, string> = new Map();

  /** A-7（2026-08-23）：待对账会话集合（Phase D T-D 对账服务消费） */
  protected readonly _pendingReconcileSessions: Set<string> = new Set();

  /**
   * TB-10 修复（2026-09-23）：入队后延迟执行对账的**去抖窗口**（ms）。
   *
   * 语义：append 失败入队后，延迟这段时间再消费一次 —— 既给瞬时 IO 问题留自愈余地
   * （避免"刚失败就去对账"产出误导性漂移报告），也把同一故障窗口内的**多次失败合并为一次**。
   * 声明为 `static` 是为了**测试可覆写**（本仓 app 侧无 fake-timer 基建，见 TB-10 回归用例）。
   */
  static reconcileDrainDelayMs = 3_000;

  /** 待对账去抖定时器（重复入队 ⇒ 重置，只保留最后一次） */
  protected _reconcileDrainTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 会话子系统访问门面
   */
  protected sessionAccess = new SessionAccessFacade();

  /** 会话生命周期门面（SessionLifecycleManager 拆分；装配见 `manager/facadeWiring.ts`） */
  protected sessionLifecycle!: SessionLifecycleManager;

  /** 检查点/恢复门面（ResumeCoordinator 拆分） */
  protected resumeCoordinator!: ResumeCoordinator;

  /** 上下文压缩门面（ContextCompactor 拆分） */
  protected contextCompactor!: ContextCompactor;

  /** 消息编排门面（ChatOrchestrator 拆分） */
  protected chatOrchestrator: import('./orchestrator/ChatOrchestrator.js').ChatOrchestrator;

  /** 第一阶段收敛：会话摘要生成器 */
  protected _summarizer: SessionSummarizer | null = null;

  /** 第一阶段收敛：Session Memory 管理器 */
  protected _memoryManager: SessionMemoryManager | null = null;

  /** 第一阶段收敛：PDCA 启动器 */
  protected _pdcaLauncher: PdcaLauncher | null = null;

  /** U-22/S1：PDCA 自动启动簇，方法体见 `manager/pdcaLaunch.ts` */
  protected _pdcaLaunch!: PdcaLaunchCoordinator;

  /** U-22/S2：流式请求准备段（`_prepareStreamSession` 的实现，见 `manager/streamSetup.ts`） */
  protected _streamSetup!: ChatStreamSetup;

  /** U-22/S3：消息持久化 / 事件投影（`_addAndPersistMessage` 等的实现，见 `manager/messagePersistence.ts`） */
  protected _msgPersist!: ChatMessagePersistence;

  /** U-22/S4：流式消息收尾（`_finalizeStreamMessage` 的实现，见 `manager/streamFinalize.ts`） */
  protected _streamFinalize!: ChatStreamFinalize;

  /** U-22/S4：断点续跑（`resumeStream` 的实现，见 `manager/streamResume.ts`） */
  protected _streamResume!: ChatStreamResume;

  /** P0-2（2026-08-25）：正在执行隐性 PDCA launch 的会话集合（会话级锁，防重复任务卡片） */
  protected _pdcaLaunchingSessions = new Set<string>();

  /**
   * 任务执行门面
   */
  protected taskFacade = new TaskFacade();

  /**
   * 压缩服务
   */
  protected compactService: CompactServiceImpl;

  /**
   * P0-2: 每次 Agent Loop（TAORLoop）完成后的回调。
   * 由 AlwaysOnManager 注册，用于更新 agent_busy 状态。
   */
  public onTurnEnd?: () => void;

  /**
   * 构造函数
   */
  constructor() {
    // 13-P2-1：注册输出侧统一护栏（幂等；`OUTPUT_GUARD=false` 默认 ⇒ 空注册，零行为变更）
    registerDefaultOutputGuards();
    this.messageService = createMessageService();
    this.streamService = createStreamService();
    // #2915：生产工厂默认装配完整服务（含 SessionPruner），否则 POST /v1/sessions/prune 恒 501
    this.sessionGateway = createSessionGateway();
    // 2027-01-01 issue #2864：修剪时排除权威活跃会话，探针与运行态同源
    this.sessionGateway.setSessionActiveProbe((sessionId) =>
      this.isSessionStreaming(sessionId)
    );
    // 2026-11-21（真机 52 paused / 4 error）：崩溃恢复只应处理"真的被中断"的会话。
    // `active` 的语义是"可继续对话"（一轮正常结束后不改），旧口径每次硬重启都会把所有
    // 用过的会话标成 paused/error ⇒ 这里把「最后一个 turn 是否未闭合」接事件日志。
    this.sessionGateway.setCrashRecoveryTurnProbe(
      createTurnOpenProbeFromStore(this._eventLogStore)
    );
    this.compactService = new CompactServiceImpl();
    this.hookChainManager = HookChainManager.getInstance();
    this._checkpointService = createCheckpointService(
      new FileCheckpointStorage()
    );
    const defaultBudget = getDefaultTokenBudget('default');
    this.tokenBudget = new TokenBudgetController(
      'default',
      defaultBudget,
      defaultBudget.total,
      undefined,
      estimateTokens
    );
    this.unifiedTracker = new UnifiedTokenTracker(
      this.tokenBudget,
      new ContextTracker()
    );
    // C7 收敛：压缩评估统一走 UnifiedTokenTracker（注入到单例编排器）
    compactionOrchestrator.setTracker(this.unifiedTracker);
    // issue #8 · Cut C（2026-10-29）：宿主级 sink / 退出钩子 / 内存水位装配已外移到
    // `manager/hostWiring.ts`（注册顺序与迁移前逐条一致；退出钩子注册表仍在模块级，
    // 经参数传入以避免循环 import）。
    installHostWiring({
      appendStreamEvent: (sid, event) => this.appendStreamEvent(sid, event),
      flushAllPendingEventBuffers: () =>
        this._eventLogStore.flushAllPendingEventBuffers(),
      flushAllCheckpoints: () => this.flushAllCheckpoints(),
      markCleanShutdown: () => this.sessionGateway.markCleanShutdown(),
      closeSessionGateway: () => this.sessionGateway.close(),
      registerEventBufferFlusher,
      registerCleanShutdownHandler,
      registerCloseHandler,
    });

    // issue #8 · Cut C / #16：子门面装配外移（顺序不变）+ 宿主端口单点断言与契约守卫
    wireChatFacades(asWiringHost<FacadeWiringHost>(this));

    // 消息编排门面（issue #8 · Cut C）：宿主端口字面量外移到 `manager/orchestratorHost.ts`
    // （逐条转发、无业务判定）；#16 起由 `asWiringHost` 单点断言 + 装配契约守卫兜底。
    this.chatOrchestrator = new ChatOrchestrator({
      host: createOrchestratorHost(
        asWiringHost<OrchestratorWiringHost>(this),
        SESSION_LOOKUP_TOOL
      ),
    });

    // Fix round 2（2026-10-12）：预算挂起唤醒端口**不再在构造器内注册**，改为惰性装配
    // （见 `_ensureBudgetSuspendResumeInstalled`，入口 = `sendMessage` / `streamMessage`）。
    // 构造器内注册会让每次 `createChatManager()`（命令处理器常见，且从不 `cleanup()`）
    // 产生的丢弃实例都向**进程级单例**注册 listener 并以**单槽覆盖**劫持 `setResumeHandler`
    // ⇒ 唤醒回调指向无会话状态的实例。惰性装配后：丢弃实例从不装配 ⇒ 不累积、不劫持。
  }

  /**
   * D5-A（2026-09-25，`.trae/specs/memory-dedup-blocking-rootfix.md`）：会话 → 该会话
   * 「对话记忆」的 memoryId。用于**按会话聚合**（原实现每轮新建一条 ⇒ 库随轮数线性增长，
   * 本机实测已 576 条，全库去重成本 O(n²) 随之膨胀）。
   */
  protected readonly _conversationMemoryIdBySession = new Map<string, string>();

  /** 阶段 A（A1-e）：yield 恢复器是否已装配（懒装配幂等守卫） */
  protected _yieldResumerInstalled = false;

  /**
   * 阶段 A（A1-e）/ B1-O1-1：恢复器卸载函数。
   *
   * 必须接收并保存：否则实例重建后**旧 listener 闭包仍持有旧实例**
   * （结算信号会唤醒旧实例），且监听器数组只增不减。
   */
  protected _yieldResumerUninstall: (() => void) | null = null;

  /**
   * Task 7：预算挂起唤醒端口是否已装配（幂等守卫）。
   *
   * Fix round 2：装配改为**惰性**（入口 `sendMessage` / `streamMessage`），故本守卫同时承担
   * 「至多装一次」与「`cleanup()` 只摘除自有装配」两职 —— 未装配的实例不覆盖/不清除他人 handler。
   */
  protected _budgetSuspendResumeWired = false;

  /** Task 7：预算放行监听解绑函数（`cleanup` 卸载，防实例重建后闭包累积）。 */
  protected _budgetReliefUninstall: (() => void) | null = null;
}
