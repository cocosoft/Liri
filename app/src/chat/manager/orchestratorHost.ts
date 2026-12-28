import { publishOrchestrationProjection } from '@openliri/infra/state/engine/orchestrationProjection';
// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * orchestratorHost — `ChatOrchestrator` 宿主端口的装配外移（issue #8 · Cut C，2026-10-29）
 *
 * 迁出来源：`ChatManager` 构造函数里 `new ChatOrchestrator({ host: { … } })` 的**对象字面量**
 * （原 1374–1566，约 190 行）。该字面量只是把宿主的既有能力**逐个转发**给编排器，
 * 不承载任何业务判定 ⇒ 搬迁为纯装配，行为等价。
 *
 * ⚠️ 访问面说明（如实）：字面量里的端口全部是 `ChatManager` 的**私有成员**（`_addAndPersistMessage`
 * 等）。本模块以 `OrchestratorWiringHost` 结构接口 + 调用点**单点**类型断言接收宿主 ——
 * 私有成员改名不会被编译器发现，由 `bun test tests/chat` 的构造/编排回归兜底。
 * 若后续要消除该盲区，应把宿主端口改为公开接口（`ChatOrchestratorHost` 直连本类）。
 *
 * 行为不变红线（issue #8）：不新增配置项、不改默认值、不改事件名；日志模块名仍为 `chat:manager`。
 */

import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import type {
  ParsedToolCall,
  ToolAwareClient,
  ToolDefinition,
} from '@modules/ai';
import type { ToolCall, ToolResult } from '@modules/session/types/tool';
import type { ChatSession } from '@modules/session/types/session';
import type {
  ChatResponse as SessionChatResponse,
  Message,
  SendMessageOptions,
  StreamMessageOptions,
} from '@modules/session/types/message';
import type { EventLogQuery, SessionGateway } from '@modules/session';
import {
  MessageRole as SessionMessageRole,
  MessageType as SessionMessageType,
  type UnifiedMessage,
} from '@modules/session/types/UnifiedMessage';
import type { LiriEvent } from '@modules/session/types/events';
import type { ToolRegistry, ToolSchema } from '@modules/tools';
import type {
  ChatManagerTAORContext,
  LoopDetector,
  TAORLoop,
} from '@modules/query';
import type { HookChainManager } from '@modules/hooks';
import type { UnifiedTokenTracker } from '@modules/tokenBudget';
import type { SimpleMutex } from '@openliri/kernel';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
import type { SessionScopedRegistry } from '@openliri/infra/utils/SessionScopedRegistry';
import { agentTelemetry } from '@modules/agent';
import { handleError } from '@openliri/infra/error';
import { containsComplexKeywords } from '@modules/workspace/CouncilOrchestrator';
import { rollupSessionSummaryToLongTerm } from '@openliri/infra/memory';
import { contextLayeringEnabled } from '../services/context/contextLayering';
import type { MessageService } from '../services/MessageService.js';
import type { SessionLifecycleManager } from '../services/SessionLifecycleManager.js';
import type { ImageContextService } from '../services/ImageContextService';
import type { SessionCheckpointService } from '../services/SessionCheckpointService';
import type { SessionMemoryManager } from '../services/SessionMemoryManager';
import type { SessionSummarizer } from '../services/SessionSummarizer';
import type { PdcaLauncher } from '../launchers/PdcaLauncher';
import type { StreamPipeline } from '../pipeline/StreamPipeline.js';
import type { ChatEventLogStore } from './eventLogStore';
import type { ChatRequestPrep } from './requestPrep';
import type { ChatStreamSetup } from './streamSetup';
import type { ChatStreamFinalize } from './streamFinalize';
import type { ChatStreamMessageLifecycle } from '../pipeline/streamMessageLifecycle';
import type { ChatMessagePersistence } from './messagePersistence';
import { buildTAORContextFor } from './taorContextWiring';
import { sendMessageDowngradePath } from './sendDowngrade';
import { executeStepPrompt } from './stepExecution';
import { persistTurnSummary } from '../services/context/turnSummary';
import type { SessionStateMachine } from '@openliri/infra/state/session/SessionStateMachine';
import type { ChatOrchestratorHost } from '../orchestrator/ChatOrchestratorHost.js';
import {
  asWiringHost,
  assertHostSurface,
  type AssertNever,
} from './wiringHostGuard';

const logger = getLogger('chat:manager');

/**
 * 编排器装配所需的**宿主取用面**（全部为 `ChatManager` 的成员；调用点单点断言传入）。
 *
 * 签名逐条照抄宿主实现（`ChatManager.ts`），以便字面量对 `ChatOrchestratorHost` 的类型检查仍然有效。
 */
export interface OrchestratorWiringHost {
  // —— 共享状态 / 已装配的服务（构造期已就绪）——
  _chatSessions: Map<string, ChatSession>;
  _sessionMutexes: Map<string, SimpleMutex>;
  _sessionAbortControllers: Map<string, AbortController>;
  _currentSessionId: string | null;
  _pendingInteractions: SessionScopedRegistry<PendingInteractionEntry>;
  _executingPlan: boolean;
  _lastStreamBuildWindowed: boolean;
  getLoopDetector(sessionId: string): LoopDetector;
  ENABLE_TELEMETRY: boolean;
  MAX_TOOL_TURNS: number;
  messageService: MessageService;
  sessionLifecycle: SessionLifecycleManager;
  hookChainManager: HookChainManager;
  unifiedTracker: UnifiedTokenTracker;
  imageContextService: ImageContextService;
  _checkpointService: SessionCheckpointService;
  /** 会话网关（2026-12-03：压缩结果写回投影，跨重启生效） */
  sessionGateway: SessionGateway;
  /** D2 事件日志实例缓存（#18 薄委托收敛：端口直连，不再经宿主同名转发） */
  _eventLogStore: ChatEventLogStore;
  /** A1 请求构建/快照/压缩（#18 薄委托收敛：端口直连） */
  _requestPrep: ChatRequestPrep;
  _memoryManager: SessionMemoryManager | null;
  _summarizer: SessionSummarizer | null;
  _pdcaLauncher: PdcaLauncher | null;
  llmClient: ToolAwareClient | undefined;
  toolRegistry: ToolRegistry | null;
  onTurnEnd?: () => void;

  // —— 宿主方法（签名同实现）——
  /** 统一消息入口（供 `executeStepPrompt` 注入；ChatManager 契约方法） */
  sendMessage(content: string, options?: SendMessageOptions): Promise<Message>;
  getToolRound(sessionId: string): number;
  incToolRound(sessionId: string): number;
  getClientForModel(model?: string): ToolAwareClient;
  /** S3 消息持久化（#18 薄委托收敛：端口直连子模块） */
  _msgPersist: ChatMessagePersistence;
  appendStreamEvent(
    sessionId: string,
    event: LiriEvent,
    options?: import('../turnEndRegistry').TurnEndAppendOptions
  ): Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  readSessionEvents(
    sessionId: string,
    query: EventLogQuery
  ): Promise<LiriEvent[]>;
  listRecentSessionIds(limit: number): Promise<string[]>;
  updateMessageBlocks(
    sessionId: string,
    messageId: string,
    blocks: Array<Record<string, unknown>>,
    text?: string
  ): Promise<void>;
  bufferStreamTextChunk(
    sessionId: string,
    messageId: string,
    content: string
  ): Promise<{ ok: boolean }>;
  flushStreamEventBuffer(
    sessionId: string
  ): Promise<{ ok: boolean; flushed: number }>;
  ensureDurabilityBarrier?(
    sessionId: string,
    boundary: import('./sessionDurabilityCheckpoint').SessionDurabilityBoundary
  ): Promise<void>;
  getStreamTailSeq(sessionId: string): Promise<number>;
  getSessionMachine(sessionId: string): SessionStateMachine;
  getOrAssembleSystemPrompt(
    session: ChatSession,
    currentMessage?: string,
    options?: {
      ptcToolDefinitions?: readonly import('../services/context/ptcPromptSections').PtcToolDefinitionLike[];
    }
  ): Promise<string>;
  extractMemoryFromChat(
    userContent: string,
    assistantContent: string,
    sessionId: string
  ): Promise<void>;
  recordChatResponseUsage(
    sessionId: string,
    usage: Record<string, number> | null | undefined,
    requestId?: number,
    model?: string
  ): void;
  onLongTaskSignal(
    session: ChatSession,
    fact: { pendingTodoCount: number; consumedTurns: number }
  ): Promise<void>;
  persistSessionMetadata(session: ChatSession): Promise<void>;
  flushPendingPersists(): Promise<void>;
  _shouldUseTAORLoop(sessionId: string): boolean;
  _getOrCreateTAORLoop(
    sessionId: string,
    opts?: { maxTurnsMultiplier?: number; privateInstance?: boolean }
  ): TAORLoop;
  /**
   * #4（2026-11-15）：轮首验证线路判定（实现**装在 wiring 层**，见 `facadeWiring.ts`；
   * 可选 ⇒ 既有测试桩 host 未装配时行为不变）
   */
  applyVerifyRecipeForTurn?(sessionId: string, text: string): void;
  consumePendingResumeIntent(sessionId: string): boolean;
  executeTool(
    toolCall: ToolCall,
    opts?: {
      useErrorHandler?: boolean;
      onProgress?: (progress: {
        toolUseID: string;
        data: Record<string, unknown>;
      }) => void;
      /** PTC：本轮模型可见工具名（wire-safe） */
      visibleToolNames?: readonly string[];
    }
  ): Promise<ToolResult>;
  executePlanSteps(
    session: ChatSession,
    options?: SendMessageOptions
  ): Promise<void>;
  /** #18 薄委托收敛：流式准备/消息构建/收尾端口直连子模块（不再经宿主同名转发） */
  _streamSetup: ChatStreamSetup;
  _streamMessageLifecycle: ChatStreamMessageLifecycle;
  _streamFinalize: ChatStreamFinalize;
  _createStreamPipeline(
    session: ChatSession,
    content: string,
    options?: StreamMessageOptions
  ): StreamPipeline;
  _startRollbackRound(sessionId: string, roundId: number): Promise<void>;
  _endRollbackRound(
    sessionId: string,
    messageSummary: string,
    assistantContent?: string
  ): Promise<void>;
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
 */
const ORCHESTRATOR_HOST_REQUIRED_KEYS = [
  '_chatSessions',
  '_sessionMutexes',
  '_sessionAbortControllers',
  '_currentSessionId',
  '_pendingInteractions',
  '_executingPlan',
  '_lastStreamBuildWindowed',
  'getLoopDetector',
  'sessionGateway',
  'ENABLE_TELEMETRY',
  'MAX_TOOL_TURNS',
  'messageService',
  'sessionLifecycle',
  'hookChainManager',
  'unifiedTracker',
  'imageContextService',
  '_checkpointService',
  '_eventLogStore',
  '_requestPrep',
  '_memoryManager',
  '_summarizer',
  '_pdcaLauncher',
  'toolRegistry',
  'sendMessage',
  'getToolRound',
  'incToolRound',
  'getClientForModel',
  '_msgPersist',
  'appendStreamEvent',
  'readSessionEvents',
  'listRecentSessionIds',
  'updateMessageBlocks',
  'bufferStreamTextChunk',
  'flushStreamEventBuffer',
  'ensureDurabilityBarrier',
  'getStreamTailSeq',
  'getSessionMachine',
  'getOrAssembleSystemPrompt',
  'extractMemoryFromChat',
  'recordChatResponseUsage',
  'onLongTaskSignal',
  'persistSessionMetadata',
  'flushPendingPersists',
  '_shouldUseTAORLoop',
  '_getOrCreateTAORLoop',
  'consumePendingResumeIntent',
  'executeTool',
  'executePlanSteps',
  '_createStreamPipeline',
  '_streamSetup',
  '_streamMessageLifecycle',
  '_streamFinalize',
  '_startRollbackRound',
  '_endRollbackRound',
  '_buildToolRoundMessages',
] as const;

/** 构造期**尚未赋值 / 可选**的成员（存在性检查会误报，故单列） */
const ORCHESTRATOR_HOST_DEFERRED_KEYS = [
  'llmClient',
  'onTurnEnd',
  // #4（2026-11-15）：wiring 层装配的可选端口（`facadeWiring` 赋值）
  'applyVerifyRecipeForTurn',
] as const;

/**
 * 编译期全量覆盖检查：`OrchestratorWiringHost` 的每个成员都必须落进上面两张表之一。
 *
 * 接口新增成员而键表漏登记 ⇒ 此处 `tsc` 报错（`Exclude` 结果不是 `never`）。
 */
export type OrchestratorHostKeysExhaustive = AssertNever<
  Exclude<
    keyof OrchestratorWiringHost,
    | (typeof ORCHESTRATOR_HOST_REQUIRED_KEYS)[number]
    | (typeof ORCHESTRATOR_HOST_DEFERRED_KEYS)[number]
  >
>;

/**
 * 聊天消息 → 投影消息（压缩写回用；role/type/timestamp 归一化）。
 *
 * 合成消息（如 snip 边界）没有 id 时补一个稳定可读的 id，避免投影出现无主行。
 *
 * 2026-12-04：导出供手动压缩入口复用（唯一转换实现，避免第二份投影映射 —— R02）。
 */
export function toUnifiedMessageForProjection(
  sessionId: string,
  m: Message
): UnifiedMessage {
  const role = String(m.role);
  const timestamp =
    m.createdAt instanceof Date ? m.createdAt.getTime() : Date.now();
  const metadata: Record<string, unknown> = { ...(m.metadata ?? {}) };
  if (m.tool_calls) metadata.tool_calls = m.tool_calls;
  if (m.toolCallId) metadata.toolCallId = m.toolCallId;
  // 合成消息（snip 边界）可能没有 id ⇒ 投影行必须有 id，否则读侧 Map 会互相覆盖
  const id =
    typeof m.id === 'string' && m.id.length > 0
      ? m.id
      : `msg-compact-${timestamp}-${Math.random().toString(36).slice(2, 8)}`;
  const type =
    role === 'user'
      ? SessionMessageType.USER
      : role === 'tool'
        ? SessionMessageType.TOOL_RESULT
        : role === 'system'
          ? SessionMessageType.SYSTEM
          : SessionMessageType.ASSISTANT;
  const msgRole =
    role === 'user'
      ? SessionMessageRole.USER
      : role === 'tool'
        ? SessionMessageRole.TOOL
        : role === 'system'
          ? SessionMessageRole.SYSTEM
          : SessionMessageRole.ASSISTANT;
  return {
    id,
    sessionId,
    type,
    role: msgRole,
    content: typeof m.content === 'string' ? m.content : '',
    timestamp,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    ...(m.blocks
      ? {
          blocks: asWiringHost<NonNullable<UnifiedMessage['blocks']>>(m.blocks),
        }
      : {}),
    ...(m.finishReason ? { finishReason: m.finishReason } : {}),
    ...(typeof m.lastEventSeq === 'number'
      ? { lastEventSeq: m.lastEventSeq }
      : {}),
  };
}

/**
 * 构建编排器宿主端口（逐条转发，不含业务判定）。
 *
 * @param host 宿主（`ChatManager` 实例；调用点经 `asWiringHost` 单点断言传入）
 * @param sessionLookupTool `session_lookup` 工具定义（宿主静态常量；仅在 `contextLayeringEnabled()` 时注入）
 */
export function createOrchestratorHost(
  host: OrchestratorWiringHost,
  sessionLookupTool: ToolDefinition
): ChatOrchestratorHost {
  // issue #16：构建前先校验宿主端口存在性（私有成员改名/删除 ⇒ 立即抛错并点名缺失键）
  assertHostSurface(
    host,
    ORCHESTRATOR_HOST_REQUIRED_KEYS,
    'createOrchestratorHost'
  );
  return {
    chatSessions: host._chatSessions,
    sessionMutexes: host._sessionMutexes,
    sessionAbortControllers: host._sessionAbortControllers,
    currentSessionIdRef: {
      get: () => host._currentSessionId,
      set: (id) => {
        host._currentSessionId = id;
      },
    },
    pendingInteractions: asWiringHost<Map<string, unknown>>(
      host._pendingInteractions
    ),
    get toolRoundCount(): number {
      // 设计三：per-session——host 未持有会话时回退当前会话
      return host.getToolRound(host._currentSessionId ?? '');
    },
    incrementToolRoundCount: (): void => {
      const sid = host._currentSessionId;
      if (sid) {
        const next = host.incToolRound(sid);
        logger.debug('chat:toolRoundCount 递增', {
          currentSessionId: sid,
          newValue: next,
        });
      }
    },
    get executingPlan(): boolean {
      return host._executingPlan;
    },
    withExecutingPlan: async <T>(
      flag: boolean,
      fn: () => Promise<T>
    ): Promise<T> => {
      const prev = host._executingPlan;
      host._executingPlan = flag;
      try {
        return await fn();
      } finally {
        host._executingPlan = prev;
      }
    },
    ENABLE_TELEMETRY: host.ENABLE_TELEMETRY,
    ENABLE_PLAN_DRIVEN_LOOP: true, // 阶段 3 退役（2026-09-01）：灰度开关删除，恒启用
    MAX_TOOL_TURNS: host.MAX_TOOL_TURNS,
    messageService: host.messageService,
    sessionLifecycle: host.sessionLifecycle,
    hookChainManager: host.hookChainManager,
    unifiedTracker: host.unifiedTracker,
    imageContextService: host.imageContextService,
    checkpointService: host._checkpointService,
    memoryManager: host._memoryManager,
    summarizer: host._summarizer,
    pdcaLauncher: host._pdcaLauncher,
    getLLMClient: () => host.llmClient as ToolAwareClient,
    getClientForModel: (model?: string) => host.getClientForModel(model),
    getToolRegistry: () => host.toolRegistry,
    buildToolDefinitions: (schemas: unknown[]) =>
      host._requestPrep.buildToolDefinitions(schemas as ToolSchema[]),
    recordToolsSnapshot: (sid, schemas) =>
      host._requestPrep.recordToolsSnapshot(sid, schemas as ToolSchema[]),
    getLoopDetector: (sid) => host.getLoopDetector(sid),
    // S0（2026-12-11）：编排写盘统一走投影总线（唯一订阅者 = `_msgPersist`）
    emitMessageProjection: (event) => host._msgPersist.projection.emit(event),
    appendStreamEvent: (sid, event, options) =>
      host.appendStreamEvent(sid, event, options),
    // 2026-12-03：压缩结果写回投影（跨重启保持压缩；事件已先落盘）
    replaceSessionMessages: (sid, messages) =>
      host.sessionGateway.replaceMessages(
        sid,
        messages.map((m) => toUnifiedMessageForProjection(sid, m as Message))
      ),
    // U4（2026-10-06）：读会话事件（与 appendStreamEvent 成对）——
    // 空闲期在线质量评估器经此按水位增量读；**主链不调用**。
    readSessionEvents: (sid, query) => host.readSessionEvents(sid, query),
    // U4（2026-10-06）：磁盘层"最近更新"会话（历史会话补评用）
    listRecentSessionIds: (limit) => host.listRecentSessionIds(limit),
    // S0（2026-12-11）：终稿 blocks 回写已改走投影事件（`message/blocks`）⇒ 不再暴露直调端口
    bufferStreamTextChunk: (sid, mid, content) =>
      host.bufferStreamTextChunk(sid, mid, content),
    flushStreamEventBuffer: (sid) => host.flushStreamEventBuffer(sid),
    ensureDurabilityBarrier: (sid, boundary) =>
      host.ensureDurabilityBarrier
        ? host.ensureDurabilityBarrier(sid, boundary)
        : Promise.resolve(),
    getStreamTailSeq: (sid) => host.getStreamTailSeq(sid),
    getStreamMaxTurn: (sid) => host._eventLogStore.getStreamMaxTurn(sid),
    getSessionMachine: (sid) => host.getSessionMachine(sid),
    getOrAssembleSystemPrompt: (session, content, options) =>
      host.getOrAssembleSystemPrompt(session, content, options),
    extractFilePathsFromText: (text) =>
      host._requestPrep.extractFilePathsFromText(text),
    extractMemoryFromChat: (u, a, sid) => host.extractMemoryFromChat(u, a, sid),
    recordChatResponseUsage: (sid, usage, requestId, model) =>
      host.recordChatResponseUsage(sid, usage, requestId, model),
    sanitizeApiMessages: (msgs) => host._requestPrep.sanitizeApiMessages(msgs),
    truncateApiMessages: (msgs, max, sid, outputBudgetTokens) =>
      host._requestPrep.truncateApiMessages(msgs, max, sid, outputBudgetTokens),
    persistTurnSummary: (session) => persistTurnSummary(session),
    // D3（2026-09-25）：运行中长任务信号 ⇒ 按既有升级通道接给 PDCA（闸门见 longTaskEscalation）
    onLongTaskSignal: (session, fact) => host.onLongTaskSignal(session, fact),
    // 跨 run 预算（2026-09-25）：轮次边界把 `metadata.toolTurnBudget` 写回会话存储
    persistSessionMetadata: (session) => host.persistSessionMetadata(session),
    flushPendingPersists: () => host.flushPendingPersists(),
    shouldUseTAORLoop: (sid) => host._shouldUseTAORLoop(sid),
    getOrCreateTAORLoop: (sid) => host._getOrCreateTAORLoop(sid),
    // #4（2026-11-15，`.trae/specs/self-verify-turn-surface.md`）：轮首验证线路判定
    //（实现由 `facadeWiring` 装在宿主上；可选调用 ⇒ 未装配时不判定、不落事件）
    applyVerifyRecipeForTurn: (sid, text) =>
      host.applyVerifyRecipeForTurn?.(sid, text),
    // G-T3-1（2026-10-12）：委托路径据此跳过 `taorLoop.reset()`（一次性续跑意图）。
    consumePendingResumeIntent: (sid) => host.consumePendingResumeIntent(sid),
    buildTAORContext: (sid, defs, opts) =>
      buildTAORContextFor(host, sid, defs, opts),
    executeTool: (tc, opts) => host.executeTool(tc as ToolCall, opts),
    executeStepPrompt: (prompt, session, options) =>
      executeStepPrompt(
        (content, opts) => host.sendMessage(content, opts),
        prompt,
        session,
        options
      ),
    executePlanSteps: (session, options) =>
      host.executePlanSteps(session, options),
    triggerCouncilDebate: (wid, topic, ctx, ownerSessionId) =>
      triggerCouncilDebate(wid, topic, ctx, ownerSessionId),
    sendMessageDowngradePath: (session, tcs, msgs, client, options) =>
      sendMessageDowngradePath(
        {
          executeTool: (tc, opts) => host.executeTool(tc, opts),
          createAssistantMessage: (content, opts) =>
            host.messageService.createAssistantMessage(content, opts),
          addAndPersistMessage: (sid, msg) =>
            host._msgPersist.addAndPersistMessage(sid, msg),
        },
        session,
        tcs,
        msgs,
        client,
        options
      ),
    shouldTriggerCouncil: (session, content, options) =>
      session.metadata?.is_ultraplan_mode === true ||
      containsComplexKeywords(content) ||
      options?.metadata?.councilTriggeredManually === true,
    triggerCouncilDebateAsync: (session, content, options) => {
      triggerCouncilDebate(
        session.metadata?.workspaceId || 'default',
        content,
        session.metadata?.context || '',
        session.id
      ).catch((err) => {
        handleError(err, {
          module: 'chat:manager',
          action: 'Council辩论执行失败',
        });
      });
    },
    endTurnTelemetry: (sessionId, _ok, content) => {
      if (host.ENABLE_TELEMETRY) {
        try {
          agentTelemetry.endTurn(sessionId, 'completed');
        } catch (err) {
          logger.debug('Telemetry recording skipped', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
    onTurnEnd: () => host.onTurnEnd?.(),
    _prepareStreamSession: (content, options) =>
      host._streamSetup.prepare(content, options),
    _buildApiMessagesForStream: (msgs, maxCtx, outBudget) =>
      host._streamMessageLifecycle.buildApiMessagesForStream(
        msgs,
        maxCtx,
        outBudget
      ),
    // C 阶段（P1）：session_lookup 工具注入辅助（schema + 本次构建是否切窗）
    getSessionLookupTool: () =>
      contextLayeringEnabled() ? sessionLookupTool : null,
    isLastStreamBuildWindowed: () => host._lastStreamBuildWindowed,
    // D 阶段（v5）：跨会话摘要上卷至长期记忆（adapter 实现：幂等 upsert +
    // skipConsolidation；内部失败仅 warn 不抛）
    rollupSessionSummaryToLongTerm: (input) =>
      rollupSessionSummaryToLongTerm(input),
    _createStreamPipeline: (session, content, options) =>
      host._createStreamPipeline(session, content, options),
    _finalizeStreamMessage: (
      session,
      content,
      acc,
      am,
      fr,
      abortCtl,
      span,
      options,
      terminationReason
    ) =>
      host._streamFinalize.finalize(
        session,
        content,
        acc,
        am,
        fr as SessionChatResponse,
        abortCtl,
        span as ReturnType<ReturnType<typeof getOTelTracing>['startSpan']>,
        options,
        terminationReason
      ),
    startRollbackRound: (sid, roundId) =>
      host._startRollbackRound(sid, roundId),
    endRollbackRound: (sid, content, firstContent) =>
      host._endRollbackRound(sid, content, firstContent),
    buildToolRoundMessages: (msgs, am, tcs, prs) =>
      host._buildToolRoundMessages(msgs, am, tcs, prs),
  };
}

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * councilDebate — Council 辩论触发（issue #19 · Cut H，2026-10-29）
 *
 * 迁出来源：`ChatManager.triggerCouncilDebate`（原 27 行）。无宿主状态依赖
 * （编排投影为模块级只读上报；编排器走**动态 import** 的单一构造点）⇒ 原样外移为纯函数。
 *
 * 行为不变：`PREPARED` 投影仍受 `STATE_PROJECTION_BROADCAST` 门控（默认关 ⇒ 零发布）；
 * 会话级挂起快照的关联键（`ownerSessionId`）逐字透传。
 */

/** 触发 Council 辩论（异步，不阻塞主流程） */
export async function triggerCouncilDebate(
  workspaceId: string,
  topic: string,
  context: string,
  /** 发起辩论的聊天会话 ID（U-14 阶段 1.3：会话级挂起快照的关联键） */
  ownerSessionId?: string
): Promise<void> {
  // T2-8 / `✅-17`（2026-10-13，形态 A）：编排**入口**只读上报 `PREPARED` —— **不**承载
  // "断言/锁定"裁决（四原语严格无状态、只读，见 `state/engine/projectionBroker.ts` 头注）。
  // 受 `STATE_PROJECTION_BROADCAST`（默认关）门控 ⇒ 关时零发布、零行为变更。
  publishOrchestrationProjection({
    primitive: 'PREPARED',
    ...(ownerSessionId !== undefined
      ? { sessionId: ownerSessionId }
      : { orchestrationId: workspaceId }),
  });
  // A10（2026-10-06）：走单一构造点 —— 原 `new CouncilOrchestrator(getCouncilEngine())`
  const { getCouncilOrchestrator } =
    await import('@modules/workspace/CouncilOrchestrator');
  await getCouncilOrchestrator().startCouncil(
    workspaceId,
    topic,
    context,
    undefined,
    ownerSessionId !== undefined ? { ownerSessionId } : undefined
  );
}
