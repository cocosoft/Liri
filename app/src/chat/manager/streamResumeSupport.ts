// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatStreamResume 顶层契约与纯函数（自 streamResume.ts 按职责拆分）。
 */

import type {
  ParsedToolCall,
  ToolAwareClient,
  ToolDefinition,
} from '@modules/ai';
import { estimateMessagesTokens } from '@modules/ai';
import { resolveModelIdentifier } from '@modules/ai/models/resolveModelIdentifier';
import { SimpleMutex } from '@openliri/kernel';
import { STATUS_TYPE } from '@shared/types';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import type { LoopDetector } from '@modules/query';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import type { Message } from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { LiriEvent } from '@modules/session/types/events';
import type { MessageProjectionEvent } from './messageProjection';
import { DataSessionStatus } from '@modules/session/types/session.js';
import { resolveChatModeToolTurns } from '../loopTurnLimits.js';
import {
  filterToolSchemasByChatMode,
  resolveChatModePolicy,
} from '../chatModePolicy.js';
import type { ToolCall, ToolResult } from '@modules/session/types/tool.js';
import type { UnifiedTokenTracker } from '@modules/tokenBudget';
import type { ToolRegistry, ToolSchema } from '@modules/tools';
import {
  declaredToolCallsOf,
  normalizeResumeApiMessages,
  sessionMessagesToApiMessages,
} from './resumeMessageOrder.js';
import { takeSuspensionForResume } from './resumeSuspension.js';
import { persistTurnSummary } from '../services/context/turnSummary';
import { getSessionSuspensionRegistry } from '../services/SessionSuspensionRegistry';
import { getQuestionAnswerResumeRegistry } from '../services/questionAnswerResume';
import {
  clearTurnSuspended,
  markTurnSuspended,
  markSessionResuming,
  clearSessionResuming,
} from '../turnEndRegistry';
import {
  activateExecutionScope,
  advanceSessionEpoch,
  createExecutionScope,
  deactivateExecutionScope,
} from './sessionExecutionScope';
import type { TurnEndAppendOptions } from '../turnEndRegistry';
import { TRANSIENT_AWAITING_APPROVAL } from '../services/ToolExecutionService';
import { decideTurnEnd } from '../services/turnRuntime';
import { closeSupersededTurnsBeforeNewTurn } from '../services/turnOwnership';
import {
  assertCriticalEventWritten,
  CriticalEventWriteError,
} from '../services/criticalEventBarrier';
import {
  readApprovalResumeEvents,
  resolveSuspendedTurnForApproval,
  resolveToolCallTurns,
  type ApprovalResumeBinding,
} from './approvalBinding';
import { buildTodoEventData } from '../orchestrator/streamMessageHelpers';
import { StreamingAutoCheckpoint } from '../services/StreamingAutoCheckpoint';
import { resumeForRuntime } from '../services/sessionMachineGuards';
import { notifySessionMetaUpdated } from '../services/sessionMetaBroadcast';
import { stripThinkResponseTags } from '../services/context/thinkTags';
import { repairImageUrls } from '../services/ChatHelper';
import { stripBareExploration } from '../services/bareExplorationStripper';
import { clearAwaitingApprovalTurnMarkers } from '../terminationOutput';
import type { MessageService } from '../services/MessageService.js';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
import {
  extractAnsweredToolCallIds,
  extractAwaitingApprovalToolCallIds,
  planToolReplay,
} from '../utils/pendingToolCalls.js';

const logger = getLogger('chat:manager');

/** `_toolExecutionService.executeTool` 的透传选项（进度链路） */
export interface ResumeExecuteToolOptions {
  useErrorHandler?: boolean;
  onProgress?: (progress: {
    toolUseID: string;
    data: Record<string, unknown>;
  }) => void;
  /** PTC：本轮模型可见工具名（wire-safe） */
  visibleToolNames?: readonly string[];
}

/** 续跑需要的状态机最小面（真实类型 `SessionStateMachine`；测试可传替身） */
export interface ResumeSessionMachine {
  canStart(): boolean;
  start(reason?: string): unknown;
  resume(reason?: string): unknown;
  finish(reason?: string): unknown;
  pause(reason?: string): unknown;
}

export interface StreamResumeDeps {
  /** 会话互斥锁（与宿主共享同一 Map） */
  sessionMutexes: Map<string, SimpleMutex>;
  /** 恢复会话状态（PAUSED → ACTIVE） */
  resumeSessionState: (sessionId: string) => Promise<void>;
  /** 检查点服务（装配 `StreamingAutoCheckpoint`） */
  checkpointService: ConstructorParameters<typeof StreamingAutoCheckpoint>[0];
  /** 无自动检查点时从事件日志尾部重建未完成 turn */
  rebuildTrailingTurnFromEvents: (
    sessionId: string
  ) => Promise<Awaited<ReturnType<StreamingAutoCheckpoint['restore']>>>;
  /** 取或加载会话 */
  getOrLoadSession: (sessionId: string) => Promise<ChatSession>;
  /** 会话级中止控制器（与宿主共享同一 Map） */
  sessionAbortControllers: Map<string, AbortController>;
  /**
   * 按**会话模型**取 LLM 客户端（与 stream / send / TAOR 同一实现）。
   *
   * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：续跑此前用全局绑定的客户端
   * ⇒ DeepSeek 模型被发到 Google Gemini（5 分钟超时 + `Gemini stream error`）。
   * 缺省模型 ⇒ 当前客户端（无模型可解析时保持既有行为）。
   */
  getClientForModel: (model?: string) => ToolAwareClient;
  /**
   * 会话状态机（续跑必须把 `requires_action` 复位为 `running`，收尾再回 idle/requires_action）。
   *
   * 2026-12-06：此前续跑只复位持久化状态、不迁移状态机 ⇒ 侧栏持续停在"待审批"，
   * 前端把整段续跑视为无进展（INV-EC-O4）。
   */
  getSessionMachine: (sessionId: string) => ResumeSessionMachine;
  /** 当前工具 schema 清单（无注册表 ⇒ null） */
  getToolSchemas: () => ToolSchema[] | null;
  /** `ToolSchema[] → ToolDefinition[]` */
  buildToolDefinitions: (schemas: ToolSchema[]) => ToolDefinition[];
  /** 本轮工具清单落事件（引用式去重） */
  recordToolsSnapshot: (sessionId: string, schemas: ToolSchema[]) => void;
  /** 基础工具轮上限（恢复场景会按剩余工具数动态放宽） */
  maxToolTurns: number;
  /** 工具执行（宿主唯一入口） */
  executeTool: (
    toolCall: ToolCall,
    opts?: ResumeExecuteToolOptions
  ) => Promise<ToolResult>;
  /** 待处理交互（与宿主共享同一 Map） */
  pendingInteractions: Map<string, PendingInteractionEntry>;
  /** 循环检测器（按会话取；P0-3：不再共享进程级单例） */
  getLoopDetector: (sessionId: string) => LoopDetector;
  /** 消息服务 */
  messageService: MessageService;
  /** S0（2026-12-11）：只投递投影事件（写盘细节由订阅者决定） */
  emitMessageProjection: (event: MessageProjectionEvent) => Promise<void>;
  /**
   * 2026-11-24：**只写消息行、不追加事件**的落盘入口（清理陈旧审批标记后回写）。
   *
   * 为什么不用 `addAndPersistMessage`：它会把消息再转一遍事件（`appendEventsForMessage`），
   * 对已落盘的同一条消息可能重复写入 `tool/result` 事件；本场景只改 `metadata`/正文提示，
   * 事件层事实（上一轮确实因审批收尾）必须保持不变。
   */
  persistMessage: (sessionId: string, message: Message) => Promise<void>;
  /** 把内存会话 metadata（含跨轮摘要）合并落盘；缺省跳过（旧测试替身） */
  persistSessionMetadata?: (session: ChatSession) => Promise<void>;
  /** 续跑收尾折叠消息投影重复快照（#2825；缺省跳过，旧测试替身） */
  foldMessageProjection?: (sessionId: string) => Promise<void>;
  /**
   * N-6（2026-11-06 真机）：续跑轮实时写 `assistant/tool_call` 事件。
   *
   * 原实现只落最终 assistant 消息（无 tool_call 块）⇒ 续跑轮的工具结果在事件回放里成了
   * **孤儿**（前端只能显示「工具返回 #ID」，没有命令/参数/结构化样式）。这里与流式主路径
   * （`streamMessageToolLoop` 的 tool_start 分支）同源写事件。
   */
  appendStreamEvent: (
    sessionId: string,
    event: LiriEvent,
    options?: TurnEndAppendOptions
  ) => Promise<{ ok: boolean; reason?: string; tailSeq: number }>;
  /**
   * P0-1 / B15（2026-12-15）：事件读取面 —— 续跑新开轮前与流式入口共用同一回合所有权守卫
   * （缺省 ⇒ 旧测试替身跳过收口，保持既有行为）。
   */
  readSessionEvents?: (
    sessionId: string,
    query: import('@modules/session').EventLogQuery
  ) => Promise<LiriEvent[]>;
  /**
   * 2026-11-12（真机 `session_mwd9bnoyc7e3051cde`）：事件日志中已写入的最大 turn 编号。
   *
   * 续跑轮也要有 `turn/start` … `turn/end` 包裹（编号 = 最大 turn + 1）；否则它的
   * text/tool_call/tool_result 事件全落在上一个 `turn/end` 之后 ⇒ 回放侧这段没有 turn 归属
   * （实时侧由聚合器本地补 turn/start），且缺少 `finishReason`/`terminationReason`。
   */
  getStreamMaxTurn: (sessionId: string) => Promise<number>;
  /**
   * L5（2026-12-12）：该会话**挂起中的 turn 号**（进程内登记优先，否则读事件日志的
   * `session/suspension{suspended}` 标记）；无挂起 ⇒ null。
   *
   * 命中 ⇒ 续跑**接管该 turn**（不写 `turn/start`，收尾写该 turn 的 `turn/end`）；
   * 未命中 ⇒ 沿用「新开一轮」的既有口径（兼容历史会话 / 无挂起标记的续跑）。
   */
  findSuspendedTurn: (sessionId: string) => Promise<number | null>;
  /** Token 追踪器（流式水位） */
  unifiedTracker: UnifiedTokenTracker;
  /** 用量记账（宿主唯一入口） */
  recordChatResponseUsage: (
    sessionId: string,
    usage: Record<string, number>,
    requestId?: number,
    model?: string
  ) => void;
  /** 当前工具注册表（可能为 null） */
  getToolRegistry: () => ToolRegistry | null;
  /**
   * 2026-11-12：该调用是否**仍在等用户审批**（有未处理的审批卡且放行缓存未写入）——
   * `awaiting_approval` 调用重放的前置条件。
   *
   * 卡还没处理就重放 ⇒ 再执行一次、再提交同一张卡（同指纹复用同一 Inbox 项）、再写一条
   * `awaiting_approval` tool/result（新 messageId）⇒ 前端重复审批卡。故续跑前必须问它。
   * 实现由宿主注入（`isAwaitingUserApproval`：放行缓存 + Inbox 待审批项，与建卡同一口径）。
   */
  isAwaitingUserApproval: (toolCall: ToolCall) => Promise<boolean>;
  /** 工具轮下一轮请求消息构建 */
  buildToolRoundMessages: (
    currentMessages: Record<string, unknown>[],
    currentAssistantMsg: Message,
    currentToolCalls: ParsedToolCall[],
    processedResults: Array<{
      normalizedToolCall: ToolCall;
      result: ToolResult;
    }>
  ) => Record<string, unknown>[];
}

/**
 * P3-2（复杂度清理）：**重建剩余工具调用**（从 `resume` 逐字外移）。
 *
 * 语义未变：从后往前找最后一条声明了 `tool_calls` 的 assistant 消息，按
 * `completedToolCallIds`（已答）与 `awaitingApprovalIds`（待审批仍需重放）筛出候选，
 * 再逐个问宿主「这张卡是否仍未处理」——**全部仍未落定则本次整体不重放**
 * （否则同指纹复用 Inbox 项 + 重复写 `awaiting_approval` ⇒ 前端重复审批卡）。
 */
export async function rebuildRemainingToolCalls(params: {
  sessionId: string;
  messages: Message[];
  completedToolCallIds: string[];
  awaitingApprovalIds: ReadonlySet<string>;
  isAwaitingUserApproval: StreamResumeDeps['isAwaitingUserApproval'];
}): Promise<{
  accumulatedContent: string;
  remainingToolCalls: ParsedToolCall[];
  stillWaitingApproval: number;
}> {
  const {
    sessionId,
    messages,
    completedToolCallIds,
    awaitingApprovalIds,
    isAwaitingUserApproval,
  } = params;

  let accumulatedContent = '';
  let remainingToolCalls: ParsedToolCall[] = [];
  // 2026-11-12（真机 `session_mwcyhmmpd44e93b602` / `session_mwd5mp8jd5fe8bce9c`）：
  // **剩余调用全部仍被未处理的审批卡挡住时，本次续跑整体空转**（不重放）。原实现无条件重放
  // ⇒ 续跑（含 `resumeCoalescer` 的补跑一波）再执行一次 ⇒ 同指纹复用同一 Inbox 项 +
  // 再写一条 `awaiting_approval` tool/result（新 messageId）⇒ 前端重复审批卡。
  // 混合场景沿用原口径（见 `planToolReplay` 注释）。
  let stillWaitingApproval = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    // N-15：声明可能在 `metadata.tool_calls`，也可能只在顶层 `tool_calls`（事件派生消息）⇒
    // 统一走 `declaredToolCallsOf`，否则重建不出剩余调用（续跑"所有工具已完成"假象）。
    const declared = declaredToolCallsOf(msg);
    if (!declared) continue;
    const tcs = declared as Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }>;
    const candidates = tcs.filter(
      (tc) =>
        !completedToolCallIds.includes(tc.id) || awaitingApprovalIds.has(tc.id)
    );
    // 逐个问宿主：这张卡是否仍未处理（检查点可能不含 `awaiting_approval` 结果 ⇒ 不能只靠本地标记）
    const blockedIds = new Set<string>();
    for (const tc of candidates) {
      const args =
        typeof tc.function.arguments === 'string'
          ? JSON.parse(tc.function.arguments)
          : tc.function.arguments;
      const awaiting = await isAwaitingUserApproval({
        id: tc.id,
        name: tc.function.name,
        arguments: args,
        sessionId,
      });
      if (awaiting) blockedIds.add(tc.id);
    }
    const plan = planToolReplay(candidates, blockedIds);
    stillWaitingApproval = plan.skippedPendingCount;
    remainingToolCalls = plan.replay.map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      arguments:
        typeof tc.function.arguments === 'string'
          ? JSON.parse(tc.function.arguments)
          : tc.function.arguments,
    }));
    accumulatedContent = typeof msg.content === 'string' ? msg.content : '';
    break;
  }

  return { accumulatedContent, remainingToolCalls, stillWaitingApproval };
}

/**
 * 2026-12-18（session_mxt3fwyt6ff4c5c202）：检查点可能落后于已落盘消息（TAOR 不逐工具
 * 更新检查点）——若仍用旧检查点覆盖，最新那条待审批 tool_call 连同它的 awaiting_approval
 * 结果一起丢失 ⇒ rebuildRemainingToolCalls 误判「所有工具已完成，无需恢复」，批准后静默停摆。
 * 以已落盘 live 消息为准：它更长，或含检查点里没有的待审批调用。
 */
export function selectResumeMessages(
  sessionId: string,
  checkpointMessages: Message[],
  liveMessages: Message[]
): Message[] {
  if (liveMessages.length === 0) return checkpointMessages;
  const liveAwaitingIds = extractAwaitingApprovalToolCallIds(liveMessages);
  const useLive =
    liveMessages.length >= checkpointMessages.length ||
    liveAwaitingIds.size > 0;
  if (useLive && liveMessages.length > checkpointMessages.length) {
    logger.info('resumeStream: 检查点落后，采用已落盘消息重建剩余调用', {
      sessionId,
      checkpointMessageCount: checkpointMessages.length,
      liveMessageCount: liveMessages.length,
      liveAwaitingApprovalCount: liveAwaitingIds.size,
    });
  }
  return useLive ? liveMessages : checkpointMessages;
}

/**
 * 2026-11-24（真机 `session_mwrf18pu00456e0f2b`）：把**末条助手消息**上「上一轮因等待审批收尾」的
 * 陈旧标记清掉（原地替换元素，返回新对象；无改动 ⇒ `null`）。
 *
 * 现场：用户批准后，续跑写回的是**同一条**助手消息，`metadata.finishReason='awaiting_approval'`
 * 一直留着 ⇒ 后续每次落该消息都把会话写回 `requires_action`（侧栏「待审批」），前端末条兜底
 * 也一直判"在等审批"。续跑即"用户已处理"，该标记不再是事实（原因详见
 * `clearAwaitingApprovalTurnMarkers` 头注）。
 */
export function resetStaleApprovalTurn(messages: Message[]): Message | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    const cleared = clearAwaitingApprovalTurnMarkers(msg);
    if (!cleared.changed) return null;
    messages[i] = cleared.message;
    return cleared.message;
  }
  return null;
}

/** 审批已落定后清理上一轮挂在消息上的陈旧收尾标记（只回写消息行，不改事件） */
export async function persistClearedApprovalTurn(
  sessionId: string,
  session: ChatSession,
  deps: StreamResumeDeps
): Promise<void> {
  const staleApprovalTurn = resetStaleApprovalTurn(session.messages);
  if (!staleApprovalTurn) return;
  try {
    await deps.persistMessage(sessionId, staleApprovalTurn);
    logger.info('续跑：已清除上一轮「等待审批」收尾标记', {
      sessionId,
      messageId: staleApprovalTurn.id,
    });
  } catch (e) {
    // @ignore-catch — 清理失败不阻断续跑（内存已清，下一次落盘会带上）
    logger.warn('续跑：清理陈旧审批标记落盘失败', {
      sessionId,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** 续跑最终消息落盘 → 刷新跨轮摘要 → 合并持久化会话 metadata */
export async function persistResumeFinalMessage(
  sessionId: string,
  session: ChatSession,
  assistantMessage: Message,
  deps: StreamResumeDeps
): Promise<void> {
  await deps.emitMessageProjection({
    type: 'message/append',
    sessionId,
    message: assistantMessage,
  });
  persistTurnSummary(session);
  // #2825：续跑收尾与普通回合收尾同口径折叠重复快照，避免 messages.jsonl 同 id 多行。
  try {
    await deps.foldMessageProjection?.(sessionId);
  } catch (err) {
    // @ignore-catch — 折叠失败不影响续跑结果（下次收尾/读取快照仍正确）
    logger.warn('续跑：折叠消息投影失败（继续收尾）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    await deps.persistSessionMetadata?.(session);
  } catch (err) {
    // @ignore-catch — 摘要持久化失败不阻断续跑收尾（内存已更新）
    logger.warn('续跑：跨轮摘要持久化失败（继续收尾）', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 续跑段交给 ReActToolLoop 的 options（RC-3，2026-12-07）。
 *
 * 审批 / 预算续跑属于**同一任务的系统续跑**：必须带 `metadata.systemResume=true`，
 * 否则 `toolTurnBudget` 不继承 todo/预算快照，且在初始化时用**空快照**覆盖
 * `session.metadata.todoExpansion` ⇒ 终稿后「仍有未完成 todo」的收尾提醒读到 0，
 * 回合被误判为 completed（真机 `session_mxcs0lx8583bdea594`）。
 */
export function buildResumeLoopOptions(sessionModel?: string): {
  model?: string;
  metadata: { systemResume: true };
} {
  return {
    ...(sessionModel ? { model: sessionModel } : {}),
    metadata: { systemResume: true },
  };
}
