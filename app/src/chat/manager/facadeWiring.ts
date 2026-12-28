// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * facadeWiring — 子门面 / 服务装配外移（issue #8 · Cut C，2026-10-29）
 *
 * 迁出来源：`ChatManager` 构造函数里的「第一阶段收敛」到「断点续跑」区块
 * （原 1116–1374，约 259 行）。内容全部是 `new X({ …端口… })` 的装配，**不含业务判定**。
 *
 * 顺序敏感的约束（逐条保持迁移前顺序）：`_summarizer`/`_memoryManager` → 步骤循环工厂 →
 * `_pdcaLauncher` → `_wireCodeRunnerDeps()` → `_toolExecutionService` → `sessionLifecycle` →
 * `resumeCoordinator` → `contextCompactor` → `_pdcaLaunch` → `_streamSetup` → `_msgPersist` →
 * `_streamFinalize` → `_streamResume`。后段门面**按值读取**前段结果（如 `sessionLifecycle`），
 * 故本函数内必须按此顺序赋值。
 *
 * ⚠️ 访问面说明（如实）：端口值全部取自 `ChatManager` 的**私有成员**；本模块以
 * `FacadeWiringHost` 结构接口 + 调用点单点断言接收宿主。私有成员改名不会被编译器发现，
 * 由 `bun test tests/chat` 的构造/编排回归兜底。
 *
 * 行为不变红线（issue #8）：不新增配置项、不改默认值、不改事件名。
 */

import { SimpleMutex } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
// B7（2026-11-09，设计稿 §5-4）：demand 问询预算的落盘端口（宿主侧注入会话存储）
// B12（2026-11-09）：代答留痕端口（预算用尽后的自动作答需在会话里可见）
import {
  formatDemandAutoAnswerNotice,
  setDemandAskPersistHook,
  setDemandAutoAnswerNoticeHook,
} from '../interactionAutoApprove';
// P0（2026-11-24）：等待审批收口的调用侧归一（idle → running，不改转移表契约）
import { pauseForApproval } from '../services/sessionMachineGuards';
import type {
  ToolAwareClient,
  ToolDefinition,
  ParsedToolCall,
} from '@modules/ai';
import type { ToolRegistry, ToolSchema } from '@modules/tools';
import type {
  ToolCall,
  ToolIntegration,
  ToolResult,
} from '@modules/session/types/tool';
import type {
  ChatSession,
  CreateSessionParams,
} from '@modules/session/types/session';
import type {
  EventLogQuery,
  EventLogStorage,
  SessionGateway,
} from '@modules/session';
// L5（2026-12-12）：跨进程兜底 —— 进程内无挂起登记时读事件日志尾部判定"挂起中的 turn"
import { readTurnTailFromLog } from '@modules/session';
import type {
  Message,
  SendMessageOptions,
} from '@modules/session/types/message';
import type { LiriEvent } from '@modules/session/types/events';
import type {
  ChatManagerTAORContext,
  LoopDetector,
  TAORLoop,
} from '@modules/query';
import { wireApprovalExpiryCloseout } from './approvalExpiryCloseout';
import { wireApprovalOrphanReaper } from './approvalOrphanReaper';
import type { UnifiedTokenTracker } from '@modules/tokenBudget';
import type { HookChainManager } from '@modules/hooks';
import { CompactServiceImpl } from '@modules/compaction';
import type { RollbackIntegration } from '@openliri/infra/security';
import type {
  ApprovalScope,
  ApprovalSnapshot,
} from '@openliri/infra/permission';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
import type { SessionScopedRegistry } from '@openliri/infra/utils/SessionScopedRegistry';
// P2（2026-11-04，方案 §3.3）：`setTaskSessionPolicyPort` = 长程任务策略快照的会话侧端口
// （与 `setStepLoopFactory` 同因：装配期注册一次，避免 6 个编排入口逐个注入漏配）
import {
  getActiveTaskIdForSession,
  setPdcaReceiptSink,
  setSessionTurnPort,
  setStepLoopFactory,
  setTaskSessionPolicyPort,
  // 2026-11-28：计划执行轮（PDCA / 长程任务）的文件回滚录制
  beginPlanFileRound,
  endPlanFileRound,
} from '@modules/tasks';
// P2（2026-11-04，§3.3）：会话活跃长程任务 → 任务档审批（infra 端口）
import { setActiveTaskIdResolver } from '@openliri/infra/permission';
// 2026-11-11（渠道绑定补齐）：Inbox 提交时按会话补齐渠道绑定（写入侧见 `streamMessageFlow`）
import {
  setInboxChannelResolver,
  type InboxChannelBinding,
} from '@openliri/service/runtime/InboxManager';
import type { MessageService } from '../services/MessageService.js';
// 2026-11-24：续跑清理陈旧审批标记后的"只写消息行"回写
import { persistChatMessage } from '../services/ChatHelper.js';
import type { SessionAccessFacade } from '../services/SessionAccessFacade';
import { SessionLifecycleManager } from '../services/SessionLifecycleManager.js';
import { ResumeCoordinator } from '../services/ResumeCoordinator.js';
import { ContextCompactor } from '../services/ContextCompactor.js';
import type { SessionCheckpointService } from '../services/SessionCheckpointService.js';
import { SessionMemoryManager } from '../services/SessionMemoryManager';
import { SessionSummarizer } from '../services/SessionSummarizer';
import type { ImageContextService } from '../services/ImageContextService';
import { ToolExecutionService } from '../services/ToolExecutionService.js';
import type { ChatRecovery } from './recovery';
import { PdcaLauncher } from '../launchers/PdcaLauncher';
import {
  beginTurn,
  endTurn,
  type TurnRuntimeHost,
} from '../services/turnRuntime';
import { PdcaLaunchCoordinator } from './pdcaLaunch';
// #4（2026-11-15，`.trae/specs/self-verify-turn-surface.md`）：轮首验证线路判定
import { applyTurnVerifyRecipeForHost } from './verifyRecipeTurn';
import { ChatStreamSetup } from './streamSetup';
import { ChatMessagePersistence } from './messagePersistence';
import { ChatStreamFinalize } from './streamFinalize';
import { ChatStreamResume } from './streamResume';
import type { SessionStateMachine } from '@openliri/infra/state/session/SessionStateMachine';
import type { ChatEventLogStore } from './eventLogStore';
import type { ChatRequestPrep } from './requestPrep';
import { buildTAORContextFor } from './taorContextWiring';
import {
  isAwaitingUserApproval,
  isCommandApproved,
  submitToolApproval,
} from './toolApproval';
import { wireCodeRunnerDeps } from './codeRunnerWiring';
import {
  resolveRouteDecision,
  shouldUseCodeMode,
  shouldUsePlanDrivenLoop,
} from './routing';
import {
  registerRouteDecisionRecorder,
  type RouteDecisionSource,
} from '@openliri/infra/utils/contracts/routeDecisionRecorder';
// 2026-11-19：PDL 步骤的工具定义与聊天发送路径同源（唯一实现见 chatModePolicy）
import {
  filterToolSchemasByChatMode,
  resolveChatModePolicy,
} from '../chatModePolicy';
// 2026-11-10：`registerWorkspacePathHost` —— 提示词侧复用同一工作区解析（注册一次）
import {
  getSessionWorkspacePath,
  registerWorkspacePathHost,
} from './workspacePath';
// 2026-11-09（方案 B）：长程任务 cwd 与工具 cwd 共用安全判定（唯一实现见 toolCwdScope）
import { resolveTaskCwd } from '../services/toolCwdScope';
import { setTaskWorkspaceResolver } from '@modules/agent';
// B 批外移（2026-11-05）：会话元数据 / 文本投影改为纯函数直调（宿主不再保留转发方法）
import {
  getSessionApprovalMode,
  getSessionAutonomy,
  getSessionPermissionMode,
  getSessionWorkMode,
  getSessionSandboxPermissionLevel,
  getSessionWorkspaceId,
  isLastAssistantOutputFallback,
  isSessionWorkspaceStrict,
  recentUserText,
} from './sessionAccessors';
// B1（2026-10-30）：会话工作区根列表（首根 = 主工作区）仍由 `workspacePath` 单一实现
import { getSessionWorkspaceRoots as resolveSessionWorkspaceRoots } from './workspacePath';
import { registerSessionWorkModeResolver } from '@openliri/infra/utils/contracts/workMode';
import {
  nextPlanArtifactSubmission,
  registerPlanReviewHandler,
  resolvePlanArtifactFromMetadata,
} from '@openliri/infra/utils/contracts/planArtifact';
import type { ProjectStoreLike } from './projectSandboxPath';
import { persistTurnSummary } from '../services/context/turnSummary';
import { assertHostSurface, type AssertNever } from './wiringHostGuard';

/** 工具执行的进度回调（`executeTool` 的 opts 形状） */
interface ToolExecOpts {
  useErrorHandler?: boolean;
  onProgress?: (progress: {
    toolUseID: string;
    data: Record<string, unknown>;
  }) => void;
  /** PTC：本轮模型可见工具名（wire-safe） */
  visibleToolNames?: readonly string[];
}

/**
 * 装配所需的**宿主取用面**（全部为 `ChatManager` 的成员；调用点单点断言传入）。
 *
 * 签名逐条照抄宿主实现（`ChatManager.ts`），保持各子门面构造期的类型检查仍然有效。
 */
export interface FacadeWiringHost {
  // —— 共享状态 / 依赖（构造期已就绪）——
  llmClient: ToolAwareClient | undefined;
  sessionAccess: SessionAccessFacade;
  _chatSessions: Map<string, ChatSession>;
  messageService: MessageService;
  toolRegistry: ToolRegistry | null;
  toolIntegration: ToolIntegration | undefined;
  permissionManager: unknown;
  imageContextService: ImageContextService;
  rollbackIntegrations: Map<string, RollbackIntegration>;
  sessionGateway: SessionGateway;
  _currentSessionId: string | null;
  _sessionLeaveTimes: Map<string, number>;
  _sessionMutexes: Map<string, SimpleMutex>;
  _sessionAbortControllers: Map<string, AbortController>;
  _sessionExecutionIds: Map<string, string>;
  _pendingInteractions: SessionScopedRegistry<PendingInteractionEntry>;
  _pendingPersistPromises: Set<Promise<void>>;
  _toolCallSeqMap: Map<string, number>;
  /** 2026-12-05：已有终态 tool/result 的 toolCallId（重放幂等判据） */
  _toolResultCallIds: Set<string>;
  /** 2026-12-05：toolCallId → 工具名（供 tool/result 回填 `toolName`） */
  _toolCallNameMap: Map<string, string>;
  _pdcaLaunchingSessions: Set<string>;
  /**
   * 2026-11-03：会话级 TAORLoop 缓存（**非创建式**取值 —— 撤销验证器配方时不得新建循环）。
   * 结构化声明（只需 `resetVerifierConfig`）免得本文件引入 query 的重依赖类型。
   */
  _taorLoops: SessionScopedRegistry<{ resetVerifierConfig(): void }>;
  compactService: CompactServiceImpl;
  _checkpointService: SessionCheckpointService;
  unifiedTracker: UnifiedTokenTracker;
  hookChainManager: HookChainManager;
  ENABLE_ERROR_HANDLER: boolean;
  ENABLE_TELEMETRY: boolean;
  MAX_TOOL_TURNS: number;
  getLoopDetector(sessionId: string): LoopDetector;
  _recovery: ChatRecovery;

  // —— 装配产物（本函数赋值）——
  _summarizer: SessionSummarizer | null;
  _memoryManager: SessionMemoryManager | null;
  _pdcaLauncher: PdcaLauncher | null;
  _toolExecutionService: ToolExecutionService | null;
  sessionLifecycle: SessionLifecycleManager;
  resumeCoordinator: ResumeCoordinator;
  contextCompactor: ContextCompactor;
  _pdcaLaunch: PdcaLaunchCoordinator;
  _streamSetup: ChatStreamSetup;
  _msgPersist: ChatMessagePersistence;
  _streamFinalize: ChatStreamFinalize;
  _streamResume: ChatStreamResume;

  // —— 宿主方法（签名同实现）——
  _getOrCreateTAORLoop(
    sessionId: string,
    opts?: { maxTurnsMultiplier?: number; privateInstance?: boolean }
  ): TAORLoop;
  /**
   * #4（2026-11-15）：轮首验证线路判定端口（**由本文件的 wiring 装配**，见
   * `wireChatFacades`；`OrchestratorWiringHost` 侧为可选成员）。
   */
  applyVerifyRecipeForTurn?(sessionId: string, text: string): void;
  createSession(params: CreateSessionParams): Promise<ChatSession>;
  /** LRO-06：`ProjectStore` 实例缓存（`getSessionWorkspacePath` 端口直连所需） */
  _projectSandboxStoreRef: { current?: ProjectStoreLike };
  getStreamTailSeq(sessionId: string): Promise<number>;
  isSessionStreaming(sessionId: string): boolean;
  appendStreamEvent(
    sessionId: string,
    event: LiriEvent,
    options?: import('../turnEndRegistry').TurnEndAppendOptions
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  readSessionEvents(
    sessionId: string,
    query: EventLogQuery
  ): Promise<LiriEvent[]>;
  /** 由 `wireApprovalOrphanReaper` 在本函数末端赋值（见 FACADE_HOST_DEFERRED_KEYS） */
  reapOrphanApprovalCalls?(sessionId?: string): Promise<unknown>;
  persistSessionMetadata(session: ChatSession): Promise<void>;
  _waitForAbortSettled(
    sessionId: string,
    controller: AbortController
  ): Promise<void>;
  getSessionMachine(sessionId: string): SessionStateMachine;
  _requestReconcile(sessionId: string, eventLog: EventLogStorage): void;
  /** D2 事件日志实例缓存（#18 薄委托收敛：端口直连，不再经宿主同名转发） */
  _eventLogStore: ChatEventLogStore;
  /** A1 请求构建/快照（#18 薄委托收敛：端口直连） */
  _requestPrep: ChatRequestPrep;
  getToolRound(sessionId: string): number;
  incToolRound(sessionId: string): number;
  _escalateToPdcaViaBareSession(params: {
    session: ChatSession;
    assistantContent: string;
    lastUserContent: string;
    /** 2026-12-06：分流判定用的本轮消息（缺省回退 lastUserContent） */
    routingUserContent?: string;
  }): Promise<void>;
  _autoCreateProject(
    session: ChatSession,
    workspaceId: string | undefined,
    result: { hasGoal: boolean; deliverables: number; goalSummary?: string }
  ): Promise<string | null>;
  flushPendingPersists(): Promise<void>;
  getLLMClient(): ToolAwareClient;
  /** 2026-12-06：按模型名取客户端（续跑按会话模型解析后使用；与其它发送路径同源） */
  getClientForModel(model?: string): ToolAwareClient;
  executeTool(toolCall: ToolCall, opts?: ToolExecOpts): Promise<ToolResult>;
  recordChatResponseUsage(
    sessionId: string,
    usage: Record<string, number> | null | undefined,
    requestId?: number,
    model?: string
  ): void;
  getToolRegistry(): ToolRegistry | null;
  _buildToolRoundMessages(
    currentMessages: Record<string, unknown>[],
    currentAssistantMsg: Message,
    currentToolCalls: ParsedToolCall[],
    processedResults: Array<{
      normalizedToolCall: ToolCall;
      result: ToolResult;
    }>
  ): Record<string, unknown>[];
}

/**
 * 装配期**必须存在**的宿主成员（issue #16 契约守卫；`key in host` 逐条校验）。
 *
 * 只列**输入**：输出（本函数赋值）在装配前不存在，不能参与存在性检查。
 */
const logger = getLogger('chat:facadeWiring');

const FACADE_HOST_REQUIRED_KEYS = [
  'sessionAccess',
  '_chatSessions',
  'messageService',
  'toolRegistry',
  'permissionManager',
  'imageContextService',
  'rollbackIntegrations',
  'sessionGateway',
  '_currentSessionId',
  '_sessionLeaveTimes',
  '_sessionMutexes',
  '_sessionAbortControllers',
  '_sessionExecutionIds',
  '_pendingInteractions',
  '_pendingPersistPromises',
  '_toolCallSeqMap',
  '_toolResultCallIds',
  '_toolCallNameMap',
  '_pdcaLaunchingSessions',
  '_taorLoops',
  'compactService',
  '_checkpointService',
  'unifiedTracker',
  'hookChainManager',
  'ENABLE_ERROR_HANDLER',
  'ENABLE_TELEMETRY',
  'MAX_TOOL_TURNS',
  'getLoopDetector',
  '_recovery',
  '_getOrCreateTAORLoop',
  'createSession',
  '_projectSandboxStoreRef',
  'getStreamTailSeq',
  'isSessionStreaming',
  'appendStreamEvent',
  'readSessionEvents',
  'persistSessionMetadata',
  '_waitForAbortSettled',
  'getSessionMachine',
  '_eventLogStore',
  '_requestPrep',
  '_requestReconcile',
  'getToolRound',
  'incToolRound',
  '_escalateToPdcaViaBareSession',
  '_autoCreateProject',
  'flushPendingPersists',
  'getLLMClient',
  'getClientForModel',
  'executeTool',
  'recordChatResponseUsage',
  'getToolRegistry',
  '_buildToolRoundMessages',
] as const;

/** 构造期**尚未赋值**的成员（由宿主稍后注入；存在性检查会误报，故单列） */
const FACADE_HOST_DEFERRED_KEYS = [
  'llmClient',
  'toolIntegration',
  'reapOrphanApprovalCalls',
] as const;

/** 本函数**赋值**的产物（装配前不存在，不参与存在性检查） */
const FACADE_HOST_OUTPUT_KEYS = [
  '_summarizer',
  '_memoryManager',
  '_pdcaLauncher',
  '_toolExecutionService',
  'sessionLifecycle',
  'resumeCoordinator',
  'contextCompactor',
  '_pdcaLaunch',
  '_streamSetup',
  '_msgPersist',
  '_streamFinalize',
  '_streamResume',
  // #4（2026-11-15）：轮首验证线路判定端口（本函数赋值）
  'applyVerifyRecipeForTurn',
] as const;

/**
 * 编译期全量覆盖检查：`FacadeWiringHost` 的每个成员都必须落进上面三张表之一。
 *
 * 接口新增成员而键表漏登记 ⇒ 此处 `tsc` 报错（`Exclude` 结果不是 `never`）。
 */
export type FacadeHostKeysExhaustive = AssertNever<
  Exclude<
    keyof FacadeWiringHost,
    | (typeof FACADE_HOST_REQUIRED_KEYS)[number]
    | (typeof FACADE_HOST_DEFERRED_KEYS)[number]
    | (typeof FACADE_HOST_OUTPUT_KEYS)[number]
  >
>;

/**
 * 装配全部子门面（顺序敏感，见文件头注释）。
 */
export function wireChatFacades(host: FacadeWiringHost): void {
  // issue #16：装配前先校验宿主端口存在性（私有成员改名/删除 ⇒ 立即抛错并点名缺失键）
  assertHostSurface(host, FACADE_HOST_REQUIRED_KEYS, 'wireChatFacades');
  // 2026-12-28：向 infra 注册会话 workMode 权威解析器（含仅有 sessionId 的执行入口）
  registerSessionWorkModeResolver((sid) =>
    sid ? getSessionWorkMode(host._chatSessions, sid) : undefined
  );
  // 2026-12-28（#1619）：向 infra 注册统一路由决策事件记录器（PDCA/子代理按文本上报）
  registerRouteDecisionRecorder(async ({ sessionId, text, source }) => {
    const decision = resolveRouteDecision(text);
    await host.appendStreamEvent(sessionId, {
      type: 'route/decision',
      schemaVersion: 1,
      seq: 0,
      time: Date.now(),
      sessionId,
      data: {
        messagePreview: text.slice(0, 160),
        mode: decision.mode,
        reasons: decision.reasons,
        taskCategory: decision.taskCategory,
        modelTaskType: decision.modelTaskType,
        presetId: decision.presetId,
        role: decision.role,
        toolSurface: decision.toolSurface,
        promptFragment: decision.promptFragment,
        confidence: decision.confidence,
        source: source as RouteDecisionSource,
        complexity: decision.complexity,
        dangerousTool: decision.dangerousTool,
        planDrivenEligible: decision.planDrivenEligible,
        codeModeEnabled: decision.codeModeEnabled,
        codeModeHit: decision.codeModeHit,
        codeModeTrafficPercent: decision.codeModeTrafficPercent,
        codeModeHash: decision.codeModeHash,
        decidedAt: Date.now(),
      },
    } as never);
  });

  // 2026-12-28（#1618）：计划审阅处理器（PlanTool action=submit）——产物落会话 metadata，
  // 由 SessionTitling.updateSessionMeta 在切到 do 模式时标记 approved。
  registerPlanReviewHandler({
    async submitPlan({ sessionId, markdown, title }) {
      const session = host._chatSessions.get(sessionId);
      if (!session) {
        throw new Error(`会话不存在，无法提交计划审阅: ${sessionId}`);
      }
      const previous = resolvePlanArtifactFromMetadata(session.metadata);
      const artifact = nextPlanArtifactSubmission(previous, {
        markdown,
        ...(title ? { title } : {}),
      });
      const metadata = session.metadata as unknown as Record<string, unknown>;
      metadata.planArtifact = artifact;
      await host.persistSessionMetadata(session);
      // #1618：计划提交落可回放事件 + 广播元数据更新（UI 横幅可即时刷新）
      try {
        await host.appendStreamEvent(sessionId, {
          type: 'plan/artifact',
          schemaVersion: 1,
          seq: 0,
          time: Date.now(),
          sessionId,
          data: {
            action: 'submitted',
            planId: artifact.id,
            revision: artifact.revision,
            status: artifact.status,
            ...(artifact.title !== undefined ? { title: artifact.title } : {}),
            at: Date.now(),
          },
        } as never);
      } catch {
        // @ignore-catch — 事件写入失败不阻断计划提交
      }
      try {
        const { broadcastEvent } = await import('@modules/infrastructure');
        broadcastEvent('session:meta_updated', { id: sessionId });
      } catch {
        // @ignore-catch — SSE 广播失败不影响已持久化的计划产物
      }
      return artifact;
    },
    getPlanArtifact(sessionId) {
      const session = sessionId
        ? host._chatSessions.get(sessionId)
        : undefined;
      return resolvePlanArtifactFromMetadata(session?.metadata);
    },
  });
  // 第一阶段收敛：初始化提取的服务
  // 2026-12-03：惰性读取 —— `setLLMClient()` 在装配之后才调用
  host._summarizer = new SessionSummarizer(() => host.llmClient);
  host._memoryManager = new SessionMemoryManager(
    host.sessionAccess,
    // 2026-12-03：惰性读取 —— `setLLMClient()` 在装配之后才调用
    () => host.llmClient,
    host._chatSessions
  );
  // 2026-10-08（长程任务「执行不了」根因修复）：向 tasks 层注册步骤 TAORLoop 工厂。
  // 此前**只有** PdcaLauncher（会话内升级 / 阶段链）显式 `setTAORLoopFactory`，
  // 而 `getOrCreateOrchestrator()` 这条入口（前端「用编排推进」按钮 = `POST /v1/pdca/start`、
  // CLI `/goal start`）**从不注入** ⇒ 步骤退化为"纯 LLM 文本执行"：模型看不到工具、
  // 工具调用也无处执行（事故 `pdca_muz3wada`：`hasTAORLoop:false`，9 步 / 0 次工具调用）。
  // 注册后两条入口同源同行为。
  setStepLoopFactory((sid, opts) => host._getOrCreateTAORLoop(sid, opts));
  // 2026-11-08：向 tasks 层注册「PDCA 终态回执」的会话落点。
  // 与上一行同因：编排入口有多个（`/v1/pdca/start` / 审批后 resume / 重启恢复），
  // 若只在 HTTP 启动路径写回执，审批续跑的终态就**没有回执**（真机 `pdca_mw6rx5kr`）。
  setPdcaReceiptSink((receipt) => {
    // 同文连续回执去重（真机 `pdca_mw6sfu1y`）：批准后续跑又立刻挂起 ⇒ 会写出第二条
    // 完全相同的「⏸ 1/3 步已达成」，用户看到的是重复噪音；审批卡仍会挂到最后一条消息上。
    const messages = host._chatSessions.get(receipt.sessionId)?.messages;
    const last = messages?.[messages.length - 1];
    if (last && last.content === receipt.text) return;
    const message = host.messageService.createAssistantMessage(receipt.text, {
      sessionId: receipt.sessionId,
      metadata: { taskId: receipt.taskId, pdcaReceipt: true },
    });
    host._msgPersist.addAndPersistMessage(receipt.sessionId, message);
  });
  // P2（§3.3）：任务档审批 —— 把"会话当前活跃长程任务"解析器注册给权限层
  // （权限层不能反向依赖 tasks；未注册 ⇒ 任务档条目一律不命中，只多问一次）
  setActiveTaskIdResolver((sid) => getActiveTaskIdForSession(sid));
  // 2026-11-10（指标 2 归因）：系统提示词需要会话工作区基准 —— 注册一次，提示词与工具共用
  // 同一解析实现（`ChatManager` 已到 2000 行上限，不再向其加装配行）。
  registerWorkspacePathHost({
    getSession: (id) => host._chatSessions.get(id),
    projectSandboxStoreRef: host._projectSandboxStoreRef,
  });
  // 2026-11-09（真机 `pdca_mw8txe5r`）：长程任务 cwd 与会话工作区对齐。
  // 此前任务恒定跑在 `~/.pyapp/workspaces/<taskId>`（空目录）⇒ 用户选中目录里的既有
  // 文件完全不可见，依赖既有文件的步骤必然失败。
  // 方案 B（2026-11-09）：解析走 `resolveTaskCwd` —— 与工具 cwd **同一套安全判定**
  // （租户越界 ⇒ 回退该身份根），且裸会话**不再保留任务隔离目录**，改用会话级目录；
  // 任务级隔离目录只留给并行 Agent / 蜂群（它们本就该多实例隔离）。
  setTaskWorkspaceResolver((sid) => {
    if (!sid) return undefined;
    const explicit = getSessionWorkspacePath(
      {
        getSession: (id) => host._chatSessions.get(id),
        projectSandboxStoreRef: host._projectSandboxStoreRef,
      },
      sid
    );
    return resolveTaskCwd(explicit, sid).cwd;
  });
  // P2（2026-11-04，方案 §3.3）：向 tasks 层注册「长程任务策略快照」的**会话侧端口**。
  // 与上一行同因：编排入口有 6 个（会话内升级 / `/v1/pdca/start` / `/goal` / 阶段链 /
  // 启动恢复 / HTTP 快照），逐个注入必漏 ⇒ 装配期注册一次，tasks 层按需取用。
  // 语义：capture = 读会话当前策略；applyReplay = 只改**内存**会话（不落库，不篡改用户设置）。
  setTaskSessionPolicyPort({
    capture: (sid) => {
      const session = host._chatSessions.get(sid);
      if (!session) return undefined;
      const metadata = session.metadata as Record<string, unknown> | undefined;
      return {
        permissionMode: metadata?.permission_mode,
        approvalMode: metadata?.approvalMode,
        workspaceRoots: resolveSessionWorkspaceRoots(
          {
            getSession: (id) => host._chatSessions.get(id),
            projectSandboxStoreRef: host._projectSandboxStoreRef,
          },
          sid
        ),
      };
    },
    applyReplay: (sid, patch) => {
      const session = host._chatSessions.get(sid);
      if (!session) return;
      const metadata = session.metadata as Record<string, unknown>;
      if (patch.permissionMode !== undefined)
        metadata.permission_mode = patch.permissionMode;
      if (patch.approvalMode !== undefined)
        metadata.approvalMode = patch.approvalMode;
      if (patch.workspaceRoots !== undefined)
        metadata.workspaceRoots = patch.workspaceRoots;
    },
    // 2026-12-13：步骤工具授权用**生效值**（本地会话缺省 auto-local），
    // 与聊天主链同一判定；`capture().approvalMode` 仍是快照用的声明值。
    resolveApprovalMode: (sid) =>
      getSessionApprovalMode(host._chatSessions, sid),
    // 2026-12-28：LRO 步骤工具的 Plan Mode 只读边界
    resolveWorkMode: (sid) => getSessionWorkMode(host._chatSessions, sid),
  });

  // P0-A 残留（2026-12-07）：计划在批次边界让位同会话的用户回合。
  // 会话互斥在**流式/非流式**回合期间均被持有 ⇒ 直接以其锁定状态判定「回合在飞」，
  // 不新增第二套"回合中"标记（避免与 mutex 生命周期漂移）。
  setSessionTurnPort({
    isTurnActive: (sid) => host._sessionMutexes.get(sid)?.isLocked() === true,
  });

  // B7（2026-11-09，设计稿 §5-4）：demand 问询预算落盘 —— 「最多问 1 次」需跨重启保持。
  // 只增补 `metadata.demandAskUsed`（写入前重读存储，避免覆盖并发改动）；失败只告警（内存标记已生效）。
  setDemandAskPersistHook((sessionId) => {
    void (async () => {
      try {
        const stored = await host.sessionGateway.getSession(sessionId);
        if (!stored) return;
        stored.metadata = { ...stored.metadata, demandAskUsed: true };
        await host.sessionGateway.updateSession(stored);
      } catch (e) {
        // @ignore-catch — 落盘失败不影响内存标记（下次提问再补）
        logger.warn('demand 问询预算落盘失败', {
          sessionId,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    })();
  });

  // B12（2026-11-09）：demand 问询预算用尽后的代答在会话里**留痕**（否则用户以为模型跳过了追问）。
  // 结构化标记 `demandAskAutoAnswered` 供后续判定，**不读文案**（CS02）；写入失败只告警。
  setDemandAutoAnswerNoticeHook(({ sessionId, answers }) => {
    try {
      host._msgPersist.addAndPersistMessage(
        sessionId,
        host.messageService.createAssistantMessage(
          formatDemandAutoAnswerNotice(answers),
          { sessionId, metadata: { demandAskAutoAnswered: true } }
        )
      );
    } catch (e) {
      // @ignore-catch — 提示属附加信息，写入失败不得影响工具执行
      logger.warn('demand 代答提示写入失败', {
        sessionId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  });

  const turnRuntimeHost: TurnRuntimeHost = {
    appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
    getStreamMaxTurn: (sid) => host._eventLogStore.getStreamMaxTurn(sid),
    readSessionEvents: (sid, query) => host.readSessionEvents(sid, query),
  };
  host._pdcaLauncher = new PdcaLauncher({
    enablePlanDrivenLoop: true, // 阶段 3 退役（2026-09-01）：灰度开关删除，恒启用
    // S2（2026-12-11）：接管轮的回合边界 —— 与其它执行路径共用同一 `TurnRuntime` 实现
    turnRuntime: {
      begin: (sessionId) => beginTurn(turnRuntimeHost, sessionId),
      end: (sessionId, handle, info) =>
        endTurn(turnRuntimeHost, sessionId, handle, info),
    },
    taorLoopFactory: (sid, opts) => host._getOrCreateTAORLoop(sid, opts),
    buildTAORContext: (sid, defs, opts) =>
      buildTAORContextFor(host, sid, defs, opts),
    sessionMap: host._chatSessions,
    // P2-2（2026-11-06）：PDL 步骤 prompt 的工作区（与工具 cwd 同一解析函数）
    getSessionWorkspacePath: (sid) =>
      getSessionWorkspacePath(
        {
          getSession: (id) => host._chatSessions.get(id),
          projectSandboxStoreRef: host._projectSandboxStoreRef,
        },
        sid
      ),
    messageService: host.messageService,
    // 2026-11-19（真机验证修复）：PDL 步骤的工具定义 —— 与聊天发送路径**同源**：
    // `toolRegistry.getToolSchemas()` → `filterToolSchemasByChatMode` → `buildToolDefinitions`。
    // 未注入时 launcher 传 `[]` ⇒ 模型请求不带 tools ⇒ 步骤只能"自述无工具/伪造调用文本"。
    getToolDefinitions: (sid) => {
      const registry = host.getToolRegistry();
      if (!registry) return [];
      const session = host._chatSessions.get(sid);
      const visibleSchemas = filterToolSchemasByChatMode(
        registry.getToolSchemas(),
        resolveChatModePolicy(
          (session?.metadata as Record<string, unknown> | undefined)?.[
            'chatMode'
          ]
        )
      );
      return host._requestPrep.buildToolDefinitions(visibleSchemas);
    },
    persistMessage: (sid, msg) =>
      host._msgPersist.addAndPersistMessage(sid, msg),
    // 2026-11-28：计划执行轮的文件回滚录制（PDCA 快路径写文件此前无 pre-image/无快照）
    startPlanFileRound: (sid) => beginPlanFileRound(sid),
    endPlanFileRound: (sid, summary) => endPlanFileRound(sid, summary),
    persistSessionMetadata: (session) => host.persistSessionMetadata(session),
    // 转正（2026-09-01）：任务分解 Provider——任务分工→chat 路由→ProviderRegistry
    // （模型体系唯一事实来源，不硬编码模型名）；失败/缺失返回 null，TaskDecomposer 降级简单分解
    getDecomposerProvider: async () => {
      try {
        const { resolveModelRoute, RouteKey } =
          await import('@modules/ai/router/resolveModelRoute');
        const { providerRegistry } = await import('@modules/ai');
        const modelId = await resolveModelRoute(RouteKey.CHAT);
        return providerRegistry.getByModel(modelId) ?? null;
      } catch {
        return null;
      }
    },
  });

  // CM-6：Code Mode 运行期依赖接线（CODE_MODE 开启时）
  // issue #19 · Cut G：实现已外移到 `manager/codeRunnerWiring.ts`（端口直连，不经宿主同名转发）
  wireCodeRunnerDeps({
    getCurrentSessionId: () => host._currentSessionId,
    getOrCreateEventLog: (sid) => host._eventLogStore.getOrCreateEventLog(sid),
    readSessionEvents: (sid, query) =>
      host._eventLogStore.readSessionEvents(sid, query),
    appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
    // PTC（2026-12-25）：子调用走 ToolExecutionService 完整管线（延迟读取，服务稍后装配）
    executeSubTool: (req) => {
      const service = host._toolExecutionService;
      if (!service) {
        return Promise.resolve({
          ok: false,
          error: 'tool execution service unavailable (fail-closed)',
          errorCode: 'TOOL_REGISTRY_UNAVAILABLE',
        });
      }
      return service.executeSubToolCall(req);
    },
  });

  // 第三阶段收敛：初始化工具执行服务
  // 2026-11-11（渠道绑定补齐）：Inbox 提交时按会话补齐 channel_id / channel_session_id / trace_id。
  // 数据源 = 会话内存元数据 `channelBinding`（`streamMessageFlow` 在渠道轮次写入）；
  // 查不到 ⇒ undefined（不臆造来源，CS03）⇒ 普通会话行为与改动前逐字一致。
  setInboxChannelResolver(async (sessionId) => {
    const binding = host._chatSessions.get(sessionId)?.metadata?.[
      'channelBinding'
    ] as InboxChannelBinding | undefined;
    return binding;
  });
  host._toolExecutionService = new ToolExecutionService({
    getToolRegistry: () => host.toolRegistry,
    getToolIntegration: () => host.toolIntegration ?? null,
    getPermissionManager: () => host.permissionManager,
    imageContextService: host.imageContextService,
    rollbackIntegrations: host.rollbackIntegrations,
    sessionGateway: host.sessionGateway,
    chatSessions: host._chatSessions,
    currentSessionId: host._currentSessionId ?? '',
    enableErrorHandler: host.ENABLE_ERROR_HANDLER,
    submitToolApproval: (
      toolName,
      input,
      sid,
      toolCallId,
      approvalReason,
      approvalScope,
      approvalSnapshot
    ) =>
      submitToolApproval(
        {
          toolRegistry: host.toolRegistry,
          // B8（2026-11-18）：审批批量合并的**同轮次限定** —— 读会话当前工具轮次
          // （`streamMessageToolLoop` 在每轮开跑前写 `metadata.roundCounter`）
          getCurrentRoundId: (sid) => {
            const counter =
              host._chatSessions.get(sid)?.metadata?.['roundCounter'];
            return typeof counter === 'number' ? counter : undefined;
          },
          // P0-4 / B16（2026-12-15）：审批卡归属回合（事件日志权威 turn）
          resolveCurrentTurn: async (sid) => {
            const turn = await host._eventLogStore.getStreamMaxTurn(sid);
            return turn > 0 ? turn : undefined;
          },
          // 2026-12-19（P0 默认安全）：审批卡「工作区内/外」标记
          getWorkspaceRoots: (sid) =>
            resolveSessionWorkspaceRoots(
              {
                getSession: (id) => host._chatSessions.get(id),
                projectSandboxStoreRef: host._projectSandboxStoreRef,
              },
              sid
            ),
        },
        toolName,
        input,
        sid,
        toolCallId,
        approvalReason,
        approvalScope,
        approvalSnapshot
      ),
    getSessionWorkspacePath: (sid) =>
      getSessionWorkspacePath(
        {
          getSession: (id) => host._chatSessions.get(id),
          projectSandboxStoreRef: host._projectSandboxStoreRef,
        },
        sid
      ),
    getSessionWorkspaceId: (sid) =>
      getSessionWorkspaceId(host._chatSessions, sid),
    isSessionWorkspaceStrict: (sid) =>
      isSessionWorkspaceStrict(host._chatSessions, sid),
    // B1（2026-10-30，issue #35）：多根工作区（仅 FEATURE_WORKSPACE_MULTI_ROOT 开启时消费）
    getSessionWorkspaceRoots: (sid) =>
      resolveSessionWorkspaceRoots(
        {
          getSession: (id) => host._chatSessions.get(id),
          projectSandboxStoreRef: host._projectSandboxStoreRef,
        },
        sid
      ),
    // PR-3（2026-10-23）：会话级审批模式（缺省 ask）
    getSessionApprovalMode: (sid) =>
      getSessionApprovalMode(host._chatSessions, sid),
    // P1（2026-11-04）：会话级权限模式（缺省 ⇒ 进程默认档）
    getSessionPermissionMode: (sid) =>
      getSessionPermissionMode(host._chatSessions, sid),
    // 2026-12-28：会话工作模式（plan 只读边界）
    getSessionWorkMode: (sid) =>
      getSessionWorkMode(host._chatSessions, sid),
    // 2026-12-19（P0 默认安全）：会话级沙箱权限位（缺省 ⇒ 全局配置）
    getSessionSandboxPermissionLevel: (sid) =>
      getSessionSandboxPermissionLevel(host._chatSessions, sid),
    // P0-4 / B16：工具权限层建审批卡时写 metadata.turn（同一事件日志权威来源）
    getCurrentTurn: async (sid) => {
      if (!sid) return undefined;
      const turn = await host._eventLogStore.getStreamMaxTurn(sid);
      return turn > 0 ? turn : undefined;
    },
    // P0（2026-11-17）：会话自主度 —— 许愿式（demand）在权限层兑现"中途最多问一次"
    getSessionAutonomy: (sid) => getSessionAutonomy(host._chatSessions, sid),
    isCommandApproved: (toolName, input, sid, approvalFingerprint) =>
      isCommandApproved(toolName, input, sid, approvalFingerprint),
    sessionLookup: (args) => host._eventLogStore.sessionLookup(args),
    // R3（2026-09-21）：向工具执行注入**会话级中断控制器**。
    // 工具 context 原先没有 `abortController`（被内联类型断言掩盖）⇒ AgentTool 的
    // 父级取消桥接恒空转。此 Map 即 `stopMessage()` 中止的对象（见 `_sessionAbortControllers`），
    // 故"用户点停止"从此能传导到工具内部（并行批次短路未投递 worker）。
    getSessionAbortController: (sessionId) =>
      sessionId ? host._sessionAbortControllers.get(sessionId) : undefined,
    // G8（2026-11-03）：会话工作区不可用 ⇒ 投影一次系统提示（持久化 + 界面可见）
    appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
  });

  // 会话生命周期门面：与会话状态共享 Map 引用 + currentSessionId 端口
  host.sessionLifecycle = new SessionLifecycleManager({
    chatSessions: host._chatSessions,
    currentSessionIdRef: {
      get: () => host._currentSessionId,
      set: (id) => {
        host._currentSessionId = id;
      },
    },
    sessionLeaveTimes: host._sessionLeaveTimes,
    sessionMutexes: host._sessionMutexes,
    sessionAbortControllers: host._sessionAbortControllers,
    sessionGateway: host.sessionGateway,
    sessionAccess: host.sessionAccess,
    hookChainManager: host.hookChainManager,
    messageService: host.messageService,
    // P0-4 / B14（2026-12-15）：会话加载 / 下一轮开始前收割历史孤儿审批调用
    reapOrphanApprovalCalls: (sid) =>
      host.reapOrphanApprovalCalls?.(sid) ?? Promise.resolve(),
  });

  // 检查点/恢复门面：注入 checkpointService + 共享会话 Map + createSession 委托
  host.resumeCoordinator = new ResumeCoordinator({
    checkpointService: host._checkpointService,
    chatSessions: host._chatSessions,
    createSession: (p) => host.createSession(p),
    loadSession: (sid) => host.sessionLifecycle.getOrLoadSession(sid),
    replaceMessages: async (sid, messages) => {
      const { toUnifiedMessageForProjection } =
        await import('./orchestratorHost.js');
      await host.sessionGateway.replaceMessages(
        sid,
        messages.map((m) => toUnifiedMessageForProjection(sid, m as never))
      );
    },
    persistSession: async (session) => {
      const stored = await host.sessionGateway.getSession(session.id);
      if (!stored) return;
      const nextMeta = {
        ...(session.metadata as Record<string, unknown>),
      };
      // I8：回滚 metadata 应忠实还原检查点；仅保留检查点缺省时的归属字段防止丢失
      if (
        nextMeta.owner === undefined &&
        (stored.metadata as Record<string, unknown> | undefined)?.owner !==
          undefined
      ) {
        nextMeta.owner = (stored.metadata as Record<string, unknown>).owner;
      }
      stored.title =
        typeof nextMeta.title === 'string' && nextMeta.title.length > 0
          ? nextMeta.title
          : (session.title ?? stored.title);
      stored.metadata = nextMeta as typeof stored.metadata;
      stored.status = session.state as never;
      await host.sessionGateway.updateSession(stored);
    },
    computeDeletedRange: async (sid, checkpointMessages) => {
      const [deriverModule, tombstoneModule] = await Promise.all([
        import('@modules/session/storage/EventMessageDeriver'),
        import('../services/rollbackTombstone'),
      ]);
      const events = await host._eventLogStore.readAllSessionEvents(sid);
      const derived = deriverModule.deriveMessagesFromEvents(
        events,
        []
      ) as unknown as Array<{ id?: unknown; lastEventSeq?: unknown }>;
      return tombstoneModule.computeRollbackDeletedRange(
        derived,
        checkpointMessages
      );
    },
  });

  // 上下文压缩门面：注入 compactService + 共享会话 Map + currentSessionId 端口
  host.contextCompactor = new ContextCompactor({
    compactService: host.compactService,
    chatSessions: host._chatSessions,
    currentSessionIdRef: {
      get: () => host._currentSessionId,
      set: (id) => {
        host._currentSessionId = id;
      },
    },
  });

  // PDCA 自动启动簇（U-22/S1 外移）：注入 host 端口，方法体在 `chat/manager/pdcaLaunch.ts`。
  host._pdcaLaunch = new PdcaLaunchCoordinator({
    launchingSessions: host._pdcaLaunchingSessions,
    getPdcaLauncher: () => host._pdcaLauncher,
    shouldUsePlanDrivenLoop: (msg) => shouldUsePlanDrivenLoop(msg),
    shouldUseCodeMode: (msg) => shouldUseCodeMode(msg),
    appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
    persistSessionMetadata: (session) => host.persistSessionMetadata(session),
    recentUserText: (session, n) => recentUserText(session, n),
    // BUG-A（2026-10-27）：长任务信号升级时区分"模型产出"与"空输出兜底"（结构化标记）
    isLastAssistantOutputFallback: (session) =>
      isLastAssistantOutputFallback(session),
    // LRO-11（2026-10-26）：执行模式可见告知（"仍在普通对话循环"等）
    notifyUser: (sid, text, metadata) => {
      host._msgPersist.addAndPersistMessage(
        sid,
        host.messageService.createAssistantMessage(text, {
          sessionId: sid,
          metadata: { isTaskMessage: true, ...metadata },
        })
      );
    },
  });

  // #4（2026-11-15，`.trae/specs/self-verify-turn-surface.md` §3.2）：**轮首**验证线路判定端口。
  // 装在宿主上（与 `_pdcaLaunch` 同法）⇒ `ChatManager` 本体不新增成员（R04-001 触顶）。
  // 门控 `SELF_VERIFY_PATTERN` 默认关 ⇒ 不建循环、配方不变；命中意图时落 `turn_dispatch` 决策。
  host.applyVerifyRecipeForTurn = (sessionId, text) =>
    applyTurnVerifyRecipeForHost(
      {
        getOrCreateTAORLoop: (sid) => host._getOrCreateTAORLoop(sid),
        // 2026-11-03 既有语义：门控关闭时只撤销**已存在**实例（不得为此新建循环）
        resetVerifierConfigIfActive: (sid) =>
          host._taorLoops.get(sid)?.resetVerifierConfig(),
        appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
      },
      sessionId,
      text
    );

  // 流式请求准备段（U-22/S2 外移）：注入 host 端口，方法体在 `chat/manager/streamSetup.ts`。
  host._streamSetup = new ChatStreamSetup({
    currentSessionId: () => host._currentSessionId,
    getOrLoadSession: (sid, metadata) =>
      host.sessionLifecycle.getOrLoadSession(sid, metadata),
    onModelSwitch: (model) => host.unifiedTracker.onModelSwitch(model),
    beginStreamSession: (sid, model) =>
      host.unifiedTracker.beginStreamSession(sid, model),
    getExistingAbort: (sid) => host._sessionAbortControllers.get(sid),
    waitForAbortSettled: (sid, ac) => host._waitForAbortSettled(sid, ac),
    setAbortController: (sid, ac) => {
      host._sessionAbortControllers.set(sid, ac);
    },
    setExecutionId: (sid, executionId) => {
      host._sessionExecutionIds.set(sid, executionId);
    },
    checkpointService: host._checkpointService,
    getOrCreateMutex: (sid) => {
      let mutex = host._sessionMutexes.get(sid);
      if (!mutex) {
        mutex = new SimpleMutex();
        host._sessionMutexes.set(sid, mutex);
      }
      return mutex;
    },
    executePreMessageHook: (args) =>
      host.hookChainManager.execute('chat', args),
    createUserMessage: (content, opts) =>
      host.messageService.createUserMessage(content, opts),
    addAndPersistMessage: (sid, msg) => {
      host._msgPersist.addAndPersistMessage(sid, msg);
    },
    startProcessing: (sid) => {
      host.getSessionMachine(sid).start('processUserInput');
    },
  });

  // 消息持久化 / 事件投影（U-22/S3 外移）：注入 host 端口，方法体在
  // `chat/manager/messagePersistence.ts`；待落盘 Promise 集合仍归宿主（flush 共用）。
  host._msgPersist = new ChatMessagePersistence({
    chatSessions: host._chatSessions,
    sessionGateway: host.sessionGateway,
    getOrCreateEventLog: (sid) => host._eventLogStore.getOrCreateEventLog(sid),
    appendEventChecked: (sid, event) =>
      host._eventLogStore.appendEventChecked(sid, event),
    hasStreamedTextForMessage: (sid, messageId) =>
      host._eventLogStore.hasStreamedTextForMessage(sid, messageId),
    isKernelSession: (sid) => host._eventLogStore.isKernelSession(sid),
    rebuildToolCallSeqMap: (sid) =>
      host._eventLogStore.rebuildToolCallSeqMap(sid),
    toolCallSeqMap: host._toolCallSeqMap,
    toolResultCallIds: host._toolResultCallIds,
    toolCallNameMap: host._toolCallNameMap,
    requestReconcile: (sid, eventLog) => host._requestReconcile(sid, eventLog),
    pendingPersistPromises: host._pendingPersistPromises,
    createAssistantMessage: (content, opts) =>
      host.messageService.createAssistantMessage(content, opts),
    getStreamTailSeq: (sid) => host.getStreamTailSeq(sid),
    // 2026-12-11：流式态唯一判定点（宿主 `isSessionStreaming`）——blocks 回写后是否立即
    // 折叠重复快照由此决定，不在装配层另立"在飞流"副本。
    isStreaming: (sid) => host.isSessionStreaming(sid),
  });

  // 流式消息收尾（U-22/S4 外移）：注入 host 端口，方法体在
  // `chat/manager/streamFinalize.ts`；abort/executionId 两个 Map 与宿主共享。
  host._streamFinalize = new ChatStreamFinalize({
    // S0（2026-12-11）：收尾写盘同样走投影总线（唯一订阅者 = `_msgPersist`）
    emitMessageProjection: (event) => host._msgPersist.projection.emit(event),
    getStreamMaxTurn: (sid) => host._eventLogStore.getStreamMaxTurn(sid),
    getToolRound: (sid) => host.getToolRound(sid),
    hasTurnEnded: (sid, turn) => host._eventLogStore.hasTurnEnded(sid, turn),
    appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
    endStreamSession: (sid) => host.unifiedTracker.endStreamSession(sid),
    finishSessionMachine: (sid, reason) => {
      host.getSessionMachine(sid).finish(reason);
    },
    // 2026-11-13：等待审批 ⇒ 状态机 `requires_action`（不是本轮完成）
    // P0（2026-11-24）：转移表里 idle 只能 → running；而"等待审批"可能在"本轮已被提前收尾
    // （idle）"之后才判定出来（真机 `session_mwq5ookl21aa28ea96`：pause 抛
    // IllegalTransitionError ⇒ 兜底补写 turn/end{canceled} ⇒ 前端显示"已中断"）。
    // 这里先归一（idle → running）再 pause，并留痕观测该路径频次；不改转移表契约。
    pauseSessionMachine: (sid, reason) => {
      const machine = host.getSessionMachine(sid);
      if (pauseForApproval(machine, reason)) {
        logger.warn('会话状态机 pause 前归一（idle → running）', {
          sessionId: sid,
          reason,
        });
      }
    },
    // 2026-11-13：出口消息已落盘时，仍需按最新 metadata 收敛会话状态
    syncStateForMessage: (sid, msg) =>
      host._msgPersist.syncStateForMessage(sid, msg),
    sessionAbortControllers: host._sessionAbortControllers,
    sessionExecutionIds: host._sessionExecutionIds,
    persistTurnSummary: (session) => persistTurnSummary(session),
    accumulateSessionMemory: (sid, user, assistant, tokens, toolCalls) => {
      host._memoryManager!.accumulate(sid, user, assistant, tokens, toolCalls);
    },
    recentUserText: (session, n) => recentUserText(session, n),
    shouldUseCodeMode: (msg) => shouldUseCodeMode(msg),
    escalateToPdcaViaBareSession: (params) =>
      host._escalateToPdcaViaBareSession(params),
    autoCreateProject: (session, workspaceId, result) =>
      host._autoCreateProject(session, workspaceId, result),
    maybeLaunchPdca: (session, assistantContent, projectId, lastUser) =>
      host._pdcaLaunch.maybeLaunch(
        session,
        assistantContent,
        projectId,
        lastUser
      ),
    isTelemetryEnabled: () => host.ENABLE_TELEMETRY,
    summarizeSession: (session, message) => {
      void host._summarizer!.summarize(session, message).catch(() => {
        /* 摘要生成失败不阻塞 */
      });
    },
    flushPendingPersists: () => host.flushPendingPersists(),
    // P2-4①（2026-11-28）：回合收尾折叠投影重复快照（底层无该能力即 no-op）
    foldMessageProjection: (sid) =>
      host.sessionGateway.foldMessageProjection(sid),
    // P2-6（2026-11-28，台账 L16030①）：渠道绑定在统一收尾点落盘（跨重启可恢复）
    persistSessionMetadata: (session) => host.persistSessionMetadata(session),
    incToolRound: (sid) => host.incToolRound(sid),
  });

  // 断点续跑（U-22/S4 外移）：注入 host 端口，方法体在
  // `chat/manager/streamResume.ts`；互斥锁 / abort 两个 Map 与宿主共享。
  host._streamResume = new ChatStreamResume({
    sessionMutexes: host._sessionMutexes,
    resumeSessionState: async (sid) => {
      await host.sessionGateway.resumeSession(sid);
    },
    checkpointService: host._checkpointService,
    rebuildTrailingTurnFromEvents: (sid) =>
      host._recovery.rebuildTrailingTurnFromEvents(sid),
    // L5（2026-12-12）：续跑接管挂起轮 —— 进程内登记优先；重启后读事件日志的
    // `session/suspension{suspended}` 标记（同一判据 `classifyTurnTail`）。
    findSuspendedTurn: async (sid) => {
      const inMemory = host._eventLogStore.findSuspendedTurn(sid);
      if (inMemory) return inMemory;
      const tail = await host._eventLogStore.getTurnTail(sid);
      return tail.open && tail.suspended && tail.turn ? tail.turn : null;
    },
    getOrLoadSession: (sid) => host.sessionLifecycle.getOrLoadSession(sid),
    sessionAbortControllers: host._sessionAbortControllers,
    // 2026-12-06：续跑按**会话模型**取客户端（此前用全局 getLLMClient ⇒ 模型被发给
    // 错误供应商，真机 session_mxaxhbevc6e723c708）。
    getClientForModel: (model) => host.getClientForModel(model),
    getSessionMachine: (sid) => host.getSessionMachine(sid),
    getToolSchemas: () =>
      host.toolRegistry ? host.toolRegistry.getToolSchemas() : null,
    buildToolDefinitions: (schemas) =>
      host._requestPrep.buildToolDefinitions(schemas),
    recordToolsSnapshot: (sid, schemas) =>
      host._requestPrep.recordToolsSnapshot(sid, schemas),
    maxToolTurns: host.MAX_TOOL_TURNS,
    executeTool: (tc, opts) => host.executeTool(tc, opts),
    pendingInteractions: host._pendingInteractions,
    getLoopDetector: (sid) => host.getLoopDetector(sid),
    messageService: host.messageService,
    // S0（2026-12-11）：续跑写盘统一走投影总线（唯一订阅者 = `_msgPersist`）
    emitMessageProjection: (event) => host._msgPersist.projection.emit(event),
    // 2026-11-24：清理陈旧审批标记后的回写（只写消息行，不追加事件）
    persistMessage: (sid, msg) =>
      persistChatMessage(host.sessionGateway, sid, msg),
    // 2026-12-25：续跑收尾的跨轮摘要与会话 metadata 合并落盘
    persistSessionMetadata: (session) => host.persistSessionMetadata(session),
    // N-6（2026-11-06）：续跑轮实时写 assistant/tool_call 事件（回放能生成工具卡）
    appendStreamEvent: (sid, event, options) =>
      host.appendStreamEvent(sid, event, options),
    // P0-1 / B15：续跑新开轮前共用回合所有权守卫（读事件日志收口旧未闭合轮）
    readSessionEvents: (sid, query) =>
      host._eventLogStore.readSessionEvents(sid, query),
    // 2026-11-12：续跑轮 turn 编号取自事件日志最大 turn（与流式主路径同源，避免编号回退）。
    // 走已登记的 `_eventLogStore` 端口，不新增宿主成员（避免装配契约守卫的键表扩散）。
    getStreamMaxTurn: (sid) => host._eventLogStore.getStreamMaxTurn(sid),
    unifiedTracker: host.unifiedTracker,
    recordChatResponseUsage: (sid, usage, requestId, model) =>
      host.recordChatResponseUsage(sid, usage, requestId, model),
    getToolRegistry: () => host.getToolRegistry(),
    // 2026-11-12：`awaiting_approval` 调用的重放前提 = 审批已落定（放行缓存命中或卡片已处理）
    isAwaitingUserApproval: (tc) =>
      isAwaitingUserApproval(
        { toolRegistry: host.toolRegistry },
        tc.name,
        (tc.arguments ?? {}) as Record<string, unknown>,
        tc.sessionId,
        tc.id
      ),
    buildToolRoundMessages: (msgs, am, tcs, prs) =>
      host._buildToolRoundMessages(msgs, am, tcs, prs),
  });

  // 2026-12-15（P0-6 / B13）：审批过期事件收口方法（实现见 manager/approvalExpiryCloseout）。
  // 放在装配末端：不新增 `ChatManager.ts` 行数（已贴 2000 行大小棘轮），运行期对象即宿主实例。
  wireApprovalExpiryCloseout(host);
  // 2026-12-15（P0-4 / B14）：历史孤儿审批调用收割器（实现见 manager/approvalOrphanReaper）。
  wireApprovalOrphanReaper(host);
}
