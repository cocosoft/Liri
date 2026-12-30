/**
 * facadeWiring 宿主接口/键表与装配辅助（P2 切片 39 / issue #1783 自 facadeWiring.ts 抽出）
 */
import { SimpleMutex } from '@openliri/kernel';
import type { ToolAwareClient, ParsedToolCall } from '@modules/ai';
import type { ToolRegistry } from '@modules/tools';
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
import type { Message } from '@modules/session/types/message';
import type { LiriEvent } from '@modules/session/types/events';
import type { LoopDetector, TAORLoop } from '@modules/query';
import { wireApprovalOrphanReaper } from './approvalOrphanReaper';
import type { UnifiedTokenTracker } from '@modules/tokenBudget';
import type { HookChainManager } from '@modules/hooks';
import { CompactServiceImpl } from '@modules/compaction';
import type { RollbackIntegration } from '@openliri/infra/security';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
import type { SessionScopedRegistry } from '@openliri/infra/utils/SessionScopedRegistry';
import { beginPlanFileRound, endPlanFileRound } from '@modules/tasks';
import type { MessageService } from '../services/MessageService.js';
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
import { ChatStreamSetup } from './streamSetup';
import { ChatMessagePersistence } from './messagePersistence';
import { ChatStreamFinalize } from './streamFinalize';
import { ChatStreamResume } from './streamResume';
import type { SessionStateMachine } from '@openliri/infra/state/session/SessionStateMachine';
import type { ChatEventLogStore } from './eventLogStore';
import type { ChatRequestPrep } from './requestPrep';
import { buildTAORContextFor } from './taorContextWiring';
import { wireCodeRunnerDeps } from './codeRunnerWiring';
import {
  filterToolSchemasByChatMode,
  resolveChatModePolicy,
} from '../chatModePolicy';
import { getSessionWorkspacePath } from './workspacePath';
import type { ProjectStoreLike } from './projectSandboxPath';
import { type AssertNever } from './wiringHostGuard';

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
  persistSessionMetadata(
    session: ChatSession,
    options?: { throwOnError?: boolean }
  ): Promise<void>;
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

export const FACADE_HOST_REQUIRED_KEYS = [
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

export function wirePdcaLauncherFacade(host: FacadeWiringHost): void {
  const turnRuntimeHost: TurnRuntimeHost = {
    appendStreamEvent: (sid, event) => host.appendStreamEvent(sid, event),
    getStreamMaxTurn: (sid) => host._eventLogStore.getStreamMaxTurn(sid),
    readSessionEvents: (sid, query) => host.readSessionEvents(sid, query),
  };
  host._pdcaLauncher = new PdcaLauncher({
    enablePlanDrivenLoop: true, // 阶段 3 退役（2026-09-01）：灰度开关删除，恒启用
    // S2（2026-12-11）：接管轮的回合边界 —— 与其它执行路径共用同一 `TurnRuntime` 实现
    turnRuntime: {
      // #2622：PDCA 接管轮是内部自动接管，不得以 user_input 语义收口父轮（否则完整回答被标 canceled）
      begin: (sessionId) =>
        beginTurn(turnRuntimeHost, sessionId, 'auto_takeover'),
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
}

export function wireCodeRunnerFacade(host: FacadeWiringHost): void {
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
}
