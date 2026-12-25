// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatStreamResume —— 断点续跑（`resumeStream`）外移模块（ChatManager 拆分批 U-22/S4）
 *
 * **来源**：从 `ChatManager.ts` 外移 `resumeStream`（289 行）。
 *
 * **职责（单一：一次「从持久化状态继续跑工具轮」的完整流程）**：
 *   ① 会话互斥（acquire → 最外层 finally 唯一 release）
 *   ② 状态恢复（PAUSED → ACTIVE）+ 自动检查点恢复（无则从 events.jsonl 尾部重建）
 *   ③ 重建剩余工具调用 → 交给统一 ReActToolLoop（`createChatAgentLoop`）执行
 *   ④ 收尾落盘 assistant 消息
 *
 * **行为等价**：日志文案、异常语义、yield 顺序与 `finally` 释放点**逐字未变**
 * （仅把 `this.` 换成注入的 deps）。E2E-1 的「锁释放在最外层」根因修复原样保留。
 */

import type {
  ParsedToolCall,
  ToolAwareClient,
  ToolDefinition,
} from '@modules/ai';
import { estimateMessagesTokens } from '@modules/ai';
// 2026-12-06：会话模型标识（UUID / 名称）→ 模型名的单一解析实现（HTTP 边界同源）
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
// S0（2026-12-11）：循环体只 emit 投影事件
import type { MessageProjectionEvent } from './messageProjection';
import { DataSessionStatus } from '@modules/session/types/session.js';
// P1（2026-11-04）：恢复路径的轮次上限同样按会话 chatMode 放大
import { resolveChatModeToolTurns } from '../loopTurnLimits.js';
// P1 收口（2026-11-05）：续跑路径同样按会话 `chatMode` 裁剪工具集（与流式/非流式同一实现）
import {
  filterToolSchemasByChatMode,
  resolveChatModePolicy,
} from '../chatModePolicy.js';
import type { ToolCall, ToolResult } from '@modules/session/types/tool.js';
import type { UnifiedTokenTracker } from '@modules/tokenBudget';
import type { ToolRegistry, ToolSchema } from '@modules/tools';
// P0-2（2026-11-06）：审批恢复后 tool 结果可能被"等待审批提示"隔开 ⇒ 发送前修正顺序
import {
  declaredToolCallsOf,
  normalizeResumeApiMessages,
  sessionMessagesToApiMessages,
} from './resumeMessageOrder.js';
// S2-b-1（2026-11-30，口径 B）：挂起快照的命中判定（开关默认关 ⇒ 恒 disabled）
import { takeSuspensionForResume } from './resumeSuspension.js';
import { persistTurnSummary } from '../services/context/turnSummary';
// S2-b-1（3b 修复）：续跑轮的挂起点 seq 回填 + 快照写事件（与 streamFinalize 同口径）
import { getSessionSuspensionRegistry } from '../services/SessionSuspensionRegistry';
// L4（2026-12-12）：答复触发续跑的一次性答案注入（取走即消费）
import { getQuestionAnswerResumeRegistry } from '../services/questionAnswerResume';
// L5（2026-12-12）：跨挂起回合 —— 续跑接管挂起轮（不新开 turn/start），再次挂起仍不写 turn/end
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
// 2026-12-11（单一判定点）：`turn/end.finishReason` 的唯一映射入口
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
// 2026-12-21：续跑工具轮消费的 todo 必须落 assistant/todo 事件（与流式主路径同源），
// 否则审批续跑后的 todo_write 完成态不会进入事件日志，前端任务卡永远停在旧进度。
import { buildTodoEventData } from '../orchestrator/streamMessageHelpers';

import { StreamingAutoCheckpoint } from '../services/StreamingAutoCheckpoint';
// 2026-12-06：续跑前把状态机从 requires_action 复位到 running（与 pauseForApproval 同风格）
import { resumeForRuntime } from '../services/sessionMachineGuards';
// P1-2（2026-11-06）：会话状态复位后通知前端重取（清掉"待审批"徽标）
import { notifySessionMetaUpdated } from '../services/sessionMetaBroadcast';
import { stripThinkResponseTags } from '../services/context/thinkTags';
import { repairImageUrls } from '../services/ChatHelper';
import { stripBareExploration } from '../services/bareExplorationStripper';
// 2026-11-24（真机 session_mwrf18pu00456e0f2b）：续跑时清除上一轮「因等待审批收尾」的陈旧标记
import { clearAwaitingApprovalTurnMarkers } from '../terminationOutput';
import type { MessageService } from '../services/MessageService.js';
import type { PendingInteractionEntry } from '@openliri/infra/utils/pendingInteractions';
// 2026-11-06（审批根因簇 P0-1）：识别「等待审批」的 tool_call —— 批准后必须重放
// 2026-11-12：`planToolReplay` —— 审批未落定的调用不得重放（否则重复写 awaiting_approval）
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
async function rebuildRemainingToolCalls(params: {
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
function selectResumeMessages(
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
function resetStaleApprovalTurn(messages: Message[]): Message | null {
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
async function persistClearedApprovalTurn(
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
async function persistResumeFinalMessage(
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

export class ChatStreamResume {
  constructor(private readonly deps: StreamResumeDeps) {}

  async *resume(
    sessionId: string,
    checkpointId: string,
    binding?: ApprovalResumeBinding
  ): AsyncGenerator<string | ChatStreamChunk, Message, unknown> {
    let deps = this.deps;

    // P2-1: 获取会话互斥锁，防止并发恢复请求操作同一会话
    let mutex = deps.sessionMutexes.get(sessionId);
    if (!mutex) {
      mutex = new SimpleMutex();
      deps.sessionMutexes.set(sessionId, mutex);
    }
    await mutex.acquire();

    // E2E-1 根因修复（2026-10-12）：**互斥锁的释放必须覆盖 `acquire` 之后的全部出口**。
    // 修复前本方法只有工具循环那一段的 `try/finally` 在 release，而其**之前**的两个执行出口
    // —— `StreamingAutoCheckpoint.restore()` 抛错、以及「无可用检查点 ⇒ yield error + return」
    // ——都落在该 `finally` **之外** ⇒ 锁永久泄漏。（`resumeSession` 那段自带 try/catch，
    // 不构成第三个出口。）
    // 后果（真实 E2E 实证）：`getHeldDurationMs() > 0` 使该会话被 `ChatOrchestrator.sendMessage`
    // 的在飞守卫（`上一条回复仍在生成中…`，`ChatOrchestrator.ts:681-686`）**永久**判为"生成中"：
    // 预算挂起唤醒的「重发一轮」被挡下（`resumeSuspendedSession: 流式重发失败`），再次唤醒则
    // `SimpleMutex: acquire timeout after 30000ms`。故把 `try` 前移到 `acquire` 之后，
    // **release 仍只有最外层这一处**（唯一释放点，避免双重 release 清零他人持有的锁）。
    // 2026-11-12：续跑轮 turn 包裹状态（0 = 未开启）。开启后必须在 finally 收尾，
    // 否则崩溃恢复会把它当成"未闭合 turn"并合成 canceled ⇒ 前端把正常续跑标成「已中断」。
    let resumeTurnNo = 0;
    // P1-9 / C1：收尾关键事件写失败时延迟到所有清理（mutex/作用域/controller）完成后再抛
    let finallyError: unknown = null;
    /**
     * 2026-12-06：本轮是否已把会话状态机复位到 `running`（复位过才在 finally 收口）。
     * 与 `resumeTurnNo` 分开：状态机在 turn/start 之前复位，即使后续没有 turn 也要回 idle。
     */
    let machineStarted = false;
    /**
     * 2026-11-25（真机 `session_mww15fnr1f4e56775e`）：续跑注册的 abortController 必须在**所有出口**
     * 回收。原实现只在 `_finalizeStreamMessage` 删除；而续跑在「剩余调用重建」阶段抛错
     * （`TypeError: tc.function.arguments`）时根本走不到 finalize ⇒ controller 泄漏
     * ⇒ `isSessionStreaming()` 恒 true ⇒ 之后每次审批的 `waitForSessionIdle` 都等满 120s 并静默放弃。
     */
    let streamAbortController: AbortController | undefined;
    let resumeFinishReason:
      | 'stop'
      | 'length'
      | 'tool_use'
      | 'error'
      | 'canceled'
      | 'yielded'
      | undefined;
    let resumeTerminationReason: string | undefined;
    // P0-1（2026-12-20）：续跑全程登记「在飞」—— 审批批准后 `inbox` 先变 `replied`，
    // 续跑入口的 `getOrLoadSession()` 会触发孤儿审批收割；若不登记，收割器会把这条
    // 正在恢复的审批占位误判为「批准后未续跑」并抢先写假终态/关闭 turn。
    markSessionResuming(sessionId);
    // P1-3：续跑视为该会话的新执行代次（旧流/旧回调的提交随之失效）
    advanceSessionEpoch(sessionId);
    const resumeScope = createExecutionScope(sessionId, 'resume');
    activateExecutionScope(resumeScope);
    deps = {
      ...deps,
      appendStreamEvent: (sid, event, options) =>
        this.deps.appendStreamEvent(sid, event, {
          ...options,
          executionScope: resumeScope,
        }),
    };
    try {
      // 中断治理（2026-08-15）：resume 时同步恢复会话状态（PAUSED → ACTIVE），
      // 避免崩溃恢复标记的 paused 会话在磁盘上永久冻结；失败不阻断检查点恢复主流程
      try {
        await deps.resumeSessionState(sessionId);
      } catch (e) {
        // @ignore-catch — 状态恢复失败不影响检查点恢复
        logger.warn('resume 时恢复会话状态失败', {
          sessionId,
          error: String(e),
        });
      }

      const streamingCheckpoint = new StreamingAutoCheckpoint(
        deps.checkpointService,
        sessionId
      );

      let restoreResult: Awaited<
        ReturnType<StreamingAutoCheckpoint['restore']>
      >;
      try {
        restoreResult = await streamingCheckpoint.restore();
      } catch (err) {
        // BUG-1 修复：此处不再 release（由最外层 finally 统一释放一次，
        // 避免双重 release 清零他人持有的锁）。
        throw err;
      }
      if (!restoreResult) {
        // M2-T2.1（2026-08-31）：无自动检查点 → 从 events.jsonl 尾部重建未完成 turn。
        // 对齐 openworker _unanswered_trailing_tool_calls：重启/引擎不可用后，
        // 已答工具（有 result/canceled 终态）跳过、未答工具重放，不重复执行。
        restoreResult = await deps.rebuildTrailingTurnFromEvents(sessionId);
      }
      if (!restoreResult) {
        yield {
          type: 'error',
          content: '无可用检查点，无法恢复',
          sessionId,
        } as ChatStreamChunk;
        return null as unknown as Message;
      }

      const { checkpoint, stepIndex, completedToolCallIds, generatorState } =
        restoreResult;

      // P0-4 / B16：读取事件流一次，用于审批绑定解析与结果归属校验（读失败降级为旧路径）
      let resumeEvents: LiriEvent[] | undefined;
      if (typeof deps.readSessionEvents === 'function') {
        try {
          resumeEvents = await readApprovalResumeEvents(
            deps.readSessionEvents,
            sessionId
          );
        } catch (e) {
          // @ignore-catch — 事件读取失败降级为无绑定旧路径（不阻断续跑）
          logger.warn('resumeStream: 读取审批绑定事件失败（降级旧路径）', {
            sessionId,
            error: String(e),
          });
        }
      }

      // BUG-A2 修复（2026-08-26）：恢复后同步检查点节奏——新实例 stepIndex=0
      // 会导致恢复后的全量/delta 检查点时间错位
      streamingCheckpoint.restoreStepIndex(stepIndex);

      // 1. 恢复会话状态
      const session = await deps.getOrLoadSession(sessionId);
      // 2026-12-01（真机 `session_mx433mdt40288b9d5b`）：检查点可能**落后于已落盘结果**
      // （TAOR 路径不逐工具更新检查点）⇒ 仅按检查点的 `completedToolCallIds` 过滤会把
      // 已完成的调用整批重放（实证：同 callId 两次 HTTP 201、结果重复落盘）。
      // 以**实际已落盘消息**为准补一份已答集，与检查点合并后再重建剩余调用。
      const liveMessages = Array.isArray(session.messages)
        ? [...session.messages]
        : [];
      session.messages = selectResumeMessages(
        sessionId,
        checkpoint.messages,
        liveMessages
      );
      // P1-2（2026-11-06）：续跑即"用户已处理" ⇒ 内存态同步复位。
      // 存储态由上面的 `resumeSessionState` 复位（已把 requires_action 视作可恢复态），
      // 这里补内存投影，否则同一进程内列表仍显示"待审批"。
      session.state = DataSessionStatus.ACTIVE;
      // P1-2：广播单条会话元数据 ⇒ 前端把"待审批"徽标换回正常态
      await notifySessionMetaUpdated(sessionId);

      // 2. 创建新的 streamAbortController
      streamAbortController = new AbortController();
      deps.sessionAbortControllers.set(sessionId, streamAbortController);

      // 3. 找到最后一条含 tool_calls 的 assistant 消息，提取剩余工具
      // 2026-11-06（审批根因簇 P0-1）：`awaiting_approval` 的 tool/result 虽已落盘，
      // 但**不是终态**——审批通过后必须重放。原实现只按 completedToolCallIds 过滤，
      // 而待审批调用的结果以"成功形状"落盘 ⇒ 被视为已完成 ⇒ 日志打印
      // 「所有工具已完成，无需恢复」，批准后什么都没发生。
      const awaitingApprovalIds = extractAwaitingApprovalToolCallIds(
        session.messages
      );
      // 2026-12-01：检查点已答集 ∪ 实际已落盘已答集（防止检查点落后导致整批重放）
      const completedIds = [
        ...new Set([
          ...completedToolCallIds,
          ...extractAnsweredToolCallIds(liveMessages),
        ]),
      ];
      // P3-2（复杂度清理）：剩余调用重建外移为 `rebuildRemainingToolCalls`（**逐字搬迁**）
      const { accumulatedContent, remainingToolCalls, stillWaitingApproval } =
        await rebuildRemainingToolCalls({
          sessionId,
          messages: session.messages,
          completedToolCallIds: completedIds,
          awaitingApprovalIds,
          isAwaitingUserApproval: deps.isAwaitingUserApproval,
        });

      // 2026-11-24：**审批确已落定**（没有仍被未处理审批卡挡住的调用）才清掉上一轮挂在
      // 末条助手消息上的 `awaiting_approval` 收尾标记 —— 否则续跑期间会话会被反复写回
      // `requires_action`（侧栏「待审批」）。仍在等审批时保留标记与提示，界面继续如实显示等待。
      // 只回写消息行（不追加事件）：事件层"上一轮确实因审批收尾"是历史事实，不改写。
      if (stillWaitingApproval === 0) {
        await persistClearedApprovalTurn(sessionId, session, deps);
      }

      if (remainingToolCalls.length === 0) {
        if (stillWaitingApproval > 0) {
          logger.info(
            'resumeStream: 审批尚未落定，本次不重放（避免重复审批卡）',
            {
              sessionId,
              stillWaitingApproval,
            }
          );
          yield {
            type: 'status',
            // `task_all_done` = "本次无可执行项"（`budgetResume` 据此判非实质进展）；
            // 文案如实说明仍在等审批，不得说"任务已全部完成"。
            statusType: STATUS_TYPE.TASK_ALL_DONE,
            content: `仍在等待审批（${stillWaitingApproval} 个工具未落定），本次续跑未执行任何工具`,
            sessionId,
          } as ChatStreamChunk;
          return (
            session.messages[session.messages.length - 1] || ({} as Message)
          );
        }
        logger.info('resumeStream: 所有工具已完成，无需恢复', { sessionId });
        // L4（2026-12-12）：无可重放调用 ⇒ 未消费的答案注入作废（避免后续无关续跑误用旧答案）
        getQuestionAnswerResumeRegistry().clear(sessionId);
        // BUG-1 修复：此处不再 release（由最外层 finally 统一释放一次）
        yield {
          type: 'status',
          statusType: STATUS_TYPE.TASK_ALL_DONE,
          content: '任务已全部完成',
          sessionId,
        } as ChatStreamChunk;
        return session.messages[session.messages.length - 1] || ({} as Message);
      }

      // 2026-11-06（审批根因簇 P0-1）：重放的调用在历史里**已有**一条 awaiting_approval
      // 的 tool 结果。协议要求每个 tool_call 恰好一条 tool 应答（重复会被 provider 拒绝），
      // 故构建给 LLM 的消息时剔除这条旧结果——重放产出的新结果才是本轮唯一应答。
      // 落盘侧保留两条（"提交过审批" → "批准后实际结果"）作为审计轨迹。
      // N-15（2026-11-06 真机）：占位消息的 id 可能在顶层、`metadata.toolCallId` 或
      // `content` 的 JSON 字符串里 ⇒ 判定收敛到 `resumeMessageOrder` 的单一实现。
      const replayIds = new Set(remainingToolCalls.map((tc) => tc.id));
      const rebuiltApiMessages = normalizeResumeApiMessages(
        sessionMessagesToApiMessages(session.messages),
        replayIds
      );
      // 2026-11-30（S2-b-1 口径 B）：开关开启时尝试复用暂停时的输入快照；命中前提是
      // 「快照与上面的重建结果逐字节相等」，否则 miss 走原重建（开关默认关 ⇒ 零行为）。
      // 3b：命中/未命中落 `session/suspension`（log-only，只含哈希与条数）。
      const suspensionProbe = await takeSuspensionForResume({
        sessionId,
        replayIds,
        rebuiltApiMessages,
        appendEvent: (event) => deps.appendStreamEvent(sessionId, event),
      });
      const orderedApiMessages = suspensionProbe.hit
        ? suspensionProbe.apiMessages
        : rebuiltApiMessages;

      // 4. 获取工具定义（P1 收口 2026-11-05：按会话 `chatMode` 裁剪，同一实现）
      // 2026-12-06：**按会话模型取客户端**，不得使用全局绑定（见 StreamResumeDeps 注释）。
      // 解析失败 ⇒ fail-closed（与 modelClient 的 BUG-08 同口径），避免把模型名发给错误供应商。
      const rawSessionModel = (
        session.metadata as Record<string, unknown> | undefined
      )?.model;
      const resolvedSessionModel = await resolveModelIdentifier(
        typeof rawSessionModel === 'string' ? rawSessionModel : undefined
      );
      if (resolvedSessionModel.isUuid && !resolvedSessionModel.resolved) {
        throw new AppError(
          '会话模型无法解析（模型记录不存在）。为避免把模型名发给错误的供应商，本次续跑已中止；请重新选择模型后重试。',
          ErrorCategory.CONFIGURATION,
          ErrorSeverity.MEDIUM,
          'AI_MODEL_UNRESOLVED'
        );
      }
      const sessionModel = resolvedSessionModel.model;
      const activeClient = deps.getClientForModel(sessionModel);
      const chatModePolicy = resolveChatModePolicy(
        (session.metadata as Record<string, unknown> | undefined)?.chatMode
      );
      const allSchemas = deps.getToolSchemas();
      const toolSchemas = allSchemas
        ? filterToolSchemasByChatMode(allSchemas, chatModePolicy)
        : allSchemas;
      const toolDefinitions: ToolDefinition[] = toolSchemas
        ? deps.buildToolDefinitions(toolSchemas)
        : [];
      // TR-12-B（2026-09-22）：本轮工具清单落事件（引用式去重）——§1.6 红线
      if (toolSchemas && toolDefinitions.length > 0) {
        deps.recordToolsSnapshot(sessionId, toolSchemas);
      }

      logger.info('resumeStream: 开始恢复执行', {
        sessionId,
        stepIndex,
        completedToolCount: completedIds.length,
        remainingToolCount: remainingToolCalls.length,
        // 2026-11-06：其中有多少是"审批已通过、需要重放"的调用
        replayedAwaitingApproval: remainingToolCalls.filter((tc) =>
          awaitingApprovalIds.has(tc.id)
        ).length,
        toolTurnCount: generatorState.toolTurnCount,
      });

      yield {
        type: 'status',
        statusType: STATUS_TYPE.RESUME,
        content: `从第 ${stepIndex} 步恢复 — 剩余 ${remainingToolCalls.length} 个工具`,
        sessionId,
      } as ChatStreamChunk;

      // 2026-12-06（INV-EC-O4）：续跑 = 用户已处理审批后的继续执行 ⇒ 状态机必须
      // 从 `requires_action` 回到 `running`。此前只复位持久化状态（resumeSessionState），
      // 侧栏一直停在"待审批"，前端把整段续跑视为无进展。
      try {
        const normalizedIdle = resumeForRuntime(
          deps.getSessionMachine(sessionId),
          '审批后续跑'
        );
        machineStarted = true;
        if (normalizedIdle) {
          logger.info('resumeStream: 会话状态机 idle → running 归一', {
            sessionId,
          });
        }
      } catch (e) {
        // @ignore-catch — 状态机复位失败不阻断续跑（与既有 resumeSessionState 同口径）
        logger.warn('resumeStream: 会话状态机复位失败', {
          sessionId,
          error: String(e),
        });
      }

      // 2026-11-12（真机 `session_mwd9bnoyc7e3051cde`）：续跑轮此前**不写 turn/start**，
      // 其 text/tool_call/tool_result 事件全部落在上一个 `turn/end` 之后 ⇒ 回放时这一段没有
      // turn 归属（实时侧由聚合器本地补 turn/start，二者不对称），也没有 finishReason。
      // L5（2026-12-12，INV-EC-C3 字面口径）：挂起轮**没有** turn/end ⇒ 续跑**接管同一 turn**
      //（不写新 turn/start，只落 `session/suspension{resumed}`）；无挂起轮时才沿用"新开一轮"。
      try {
        // P0-4 / B16：有绑定时按 (turn, toolCallId, inboxId) 反查唯一挂起轮；
        // 绑定不一致 ⇒ fail-fast，禁止静默接管别的回合。
        let suspendedTurn: number | null = null;
        if (binding && resumeEvents) {
          const resolution = resolveSuspendedTurnForApproval(
            resumeEvents,
            binding
          );
          if (resolution.kind === 'conflict') {
            logger.warn('resumeStream: 审批绑定与挂起回合不一致，中止续跑', {
              sessionId,
              reason: resolution.reason,
              candidates: resolution.candidates,
              binding,
            });
            try {
              await deps.appendStreamEvent(sessionId, {
                type: 'session/suspension',
                seq: 0,
                time: Date.now(),
                sessionId,
                data: {
                  phase: 'miss',
                  ...(binding.turn && binding.turn > 0
                    ? { turn: binding.turn }
                    : {}),
                  reason: 'approval_binding_conflict',
                  ...(binding.inboxId ? { inboxId: binding.inboxId } : {}),
                  ...(binding.toolCallId
                    ? { toolCallId: binding.toolCallId }
                    : {}),
                },
              });
            } catch {
              // @ignore-catch — 审计事件写入失败不阻断 fail-fast 收口
            }
            yield {
              type: 'error',
              content: `审批绑定不一致（${resolution.reason}），已中止本次续跑，请重新发起。`,
              sessionId,
            } as ChatStreamChunk;
            return null as unknown as Message;
          }
          if (resolution.kind === 'bound') suspendedTurn = resolution.turn;
        }
        if (suspendedTurn === null) {
          suspendedTurn = await deps.findSuspendedTurn(sessionId);
        }
        if (suspendedTurn && suspendedTurn > 0) {
          resumeTurnNo = suspendedTurn;
          const resumed = await deps.appendStreamEvent(sessionId, {
            type: 'session/suspension',
            seq: 0,
            time: Date.now(),
            sessionId,
            data: {
              phase: 'resumed',
              turn: suspendedTurn,
              // P0-4 / B16：回放可证明"哪张审批卡恢复了哪一轮的哪次调用"
              ...(binding?.inboxId ? { inboxId: binding.inboxId } : {}),
              ...(binding?.toolCallId
                ? { toolCallId: binding.toolCallId }
                : {}),
            },
          });
          // P1-9：resumed 事件失败不得继续执行（否则审批卡已消费、日志仍挂起）
          assertCriticalEventWritten(resumed, sessionId, 'session/suspension');
          clearTurnSuspended(sessionId, suspendedTurn);
          logger.info('resumeStream: 接管挂起中的回合（不新开 turn/start）', {
            sessionId,
            turn: suspendedTurn,
            resumedFromCallSeq: suspensionProbe.hit
              ? suspensionProbe.suspendedAtCallSeq
              : undefined,
          });
        } else {
          // P0-1 / B15：无挂起轮时新开轮前先收口旧未闭合轮（与 startStreamTurn 共用守卫）；
          // 收口失败 ⇒ fail-closed 不写新 turn/start（保留 resumeTurnNo=0）。
          let closeoutFailed = false;
          const readSessionEvents = deps.readSessionEvents;
          if (typeof readSessionEvents === 'function') {
            const superseded = await closeSupersededTurnsBeforeNewTurn({
              sessionId,
              readEvents: (query) => readSessionEvents(sessionId, query),
              appendEvent: (event) => deps.appendStreamEvent(sessionId, event),
            });
            closeoutFailed = superseded.failedTurns.length > 0;
            if (closeoutFailed) {
              logger.warn('resumeStream: 旧未闭合轮收口失败，不新开 turn', {
                sessionId,
                failedTurns: superseded.failedTurns,
              });
            }
          }
          if (!closeoutFailed) {
            const persistedTurn = await deps.getStreamMaxTurn(sessionId);
            const nextTurn = persistedTurn + 1;
            const started = await deps.appendStreamEvent(sessionId, {
              type: 'turn/start',
              seq: 0,
              time: Date.now(),
              sessionId,
              data: {
                turn: nextTurn,
                // S2-b-1（A2 断言）：快照命中时显式标明"本回合从哪次调用接续"
                ...(suspensionProbe.hit
                  ? { resumedFromCallSeq: suspensionProbe.suspendedAtCallSeq }
                  : {}),
              },
            });
            assertCriticalEventWritten(started, sessionId, 'turn/start');
            resumeTurnNo = nextTurn;
          }
        }
      } catch (err) {
        if (err instanceof CriticalEventWriteError) {
          logger.error(
            'resumeStream: 关键状态事件写入失败，fail-closed 中止续跑',
            {
              sessionId,
              eventType: err.eventType,
              reason: err.reason,
            }
          );
          resumeTurnNo = 0;
          yield {
            type: 'error',
            content: `续跑中止：会话状态事件写入失败（${err.reason}）`,
            sessionId,
            errorCode: 'CRITICAL_EVENT_WRITE_FAILED',
          } as ChatStreamChunk;
          return null as unknown as Message;
        }
        // @ignore-catch — 非关键路径事件追加失败不阻断续跑（CS03）；未开启 ⇒ finally 也不写 end
        resumeTurnNo = 0;
      }

      // 断线恢复动态上限（2026-09-01）：剩余工具数决定所需轮次，避免恢复的
      // 长任务在基础阈值（30 轮）内被误杀。历史轮次 + 剩余工具 + 5 轮余量。
      // P1（2026-11-04）：基础阈值先按会话 chatMode 放大（deep / code ×2）。
      // S2-b-1：快照命中 ⇒ 续用暂停时的轮次计数（不从头计；快照与重建已证明同输入）。
      const toolTurnCount = suspensionProbe.hit
        ? suspensionProbe.toolTurnCount
        : generatorState.toolTurnCount;
      const MAX_TOOL_TURNS = Math.max(
        resolveChatModeToolTurns(
          deps.maxToolTurns,
          (session.metadata as Record<string, unknown> | undefined)?.chatMode
        ),
        toolTurnCount + remainingToolCalls.length + 5
      );

      // P0-4 / B16：结果归属校验 —— 待重放调用所属 turn 与本次恢复 turn 不一致 ⇒ fail-fast，
      // 禁止把跨回合调用的结果写入当前回合上下文。
      if (resumeEvents && resumeTurnNo > 0) {
        const callTurns = resolveToolCallTurns(resumeEvents);
        const mismatched = remainingToolCalls.filter((tc) => {
          const owner = callTurns.get(tc.id);
          return owner !== undefined && owner !== resumeTurnNo;
        });
        if (mismatched.length > 0) {
          logger.warn('resumeStream: 待重放调用不属于当前恢复回合，中止续跑', {
            sessionId,
            resumeTurnNo,
            toolCallIds: mismatched.map((tc) => tc.id),
          });
          try {
            await deps.appendStreamEvent(sessionId, {
              type: 'session/suspension',
              seq: 0,
              time: Date.now(),
              sessionId,
              data: {
                phase: 'miss',
                turn: resumeTurnNo,
                reason: 'tool_call_turn_mismatch',
                ...(mismatched[0] ? { toolCallId: mismatched[0].id } : {}),
                ...(binding?.inboxId ? { inboxId: binding.inboxId } : {}),
              },
            });
          } catch {
            // @ignore-catch — 审计事件失败不阻断 fail-fast 收口
          }
          yield {
            type: 'error',
            content: '工具调用所属回合与当前恢复回合不一致，已中止本次续跑。',
            sessionId,
          } as ChatStreamChunk;
          return null as unknown as Message;
        }
      }

      // 5. 工具执行循环（轻量模式收敛 2026-09-01：复用 ReActToolLoop，经统一工厂。
      //    对齐 ReActToolLoop.reason 首轮"直接执行剩余工具"语义（needsInitialLlmCall=false），
      //    消除手写循环（原三轨之一）。恢复场景简化语义保持：不启用审批/心跳。
      const { toolResultRegistry } =
        await import('@modules/tool/ToolResultRegistry.js');
      // S2-b-1（3b 修复）：续跑轮新发起的工具调用也维护 callId→seq，供"再次挂起"写 turn/end
      const toolCallSeqMap = new Map<string, number>();
      // N-6：**被重放**的调用在原始回合已写过 assistant/tool_call 事件 ⇒ 后处理补写时须跳过
      const replayedCallIds = new Set(remainingToolCalls.map((tc) => tc.id));
      const toolLoopCtx = {
        session,
        // 2026-12-06：把解析后的会话模型透传给工具轮（ReActToolLoop 用它填
        // `ctx.options.model` 并随请求下发；缺失时保持旧行为）。
        // RC-3（2026-12-07）：同时声明本段是**同一任务的系统续跑**（见 buildResumeLoopOptions）。
        options: buildResumeLoopOptions(sessionModel),
        abortSignal: streamAbortController.signal,
        toolCallSeqMap,
        replayedCallIds,
        executeTool: (tc: ParsedToolCall, opts: unknown) =>
          deps.executeTool(
            { id: tc.id, name: tc.name, arguments: tc.arguments, sessionId },
            {
              ...(opts as ResumeExecuteToolOptions),
              visibleToolNames: toolDefinitions
                .map((t) => t.function?.name ?? '')
                .filter((n): n is string => n.length > 0),
            }
          ),
        pendingInteractions: deps.pendingInteractions,
        loopDetector: deps.getLoopDetector(sessionId),
        messageService: deps.messageService,
        emitMessageProjection: (event: MessageProjectionEvent) =>
          deps.emitMessageProjection(event),
        checkpointService: deps.checkpointService,
        // Task 5 Fix round 1：端口装配已**收敛到 `buildToolLoopContext` 内**（含必填 `suspend`）⇒
        // 此处传裸检查点；「恢复路径漏接 suspend ⇒ 幽灵挂起」由该收敛点统一兜住。
        streamingCheckpoint,
        activeClient,
        unifiedTracker: deps.unifiedTracker,
        recordChatResponseUsage: (
          sid: string,
          usage: Record<string, number>,
          requestId?: number,
          model?: string
        ) => deps.recordChatResponseUsage(sid, usage, requestId, model),
        toolResultRegistry,
        toolRegistry: deps.getToolRegistry(),
        toolDefinitions,
        buildToolRoundMessages: (
          msgs: unknown,
          am: Message,
          tcs: unknown,
          prs: unknown
        ) =>
          deps.buildToolRoundMessages(
            msgs as Record<string, unknown>[],
            am,
            tcs as ParsedToolCall[],
            prs as Array<{
              normalizedToolCall: ParsedToolCall;
              result: ToolResult;
            }>
          ),
        maxToolTurns: deps.maxToolTurns,
        estimateMessagesTokens,
      } as unknown as import('../ToolLoopRunner.js').ToolLoopContext;

      const { createChatAgentLoop } = await import('../createAgentLoop.js');
      const { reactEventsToChunks } = await import('../reactEventsToChunks.js');
      // 空 assistant 消息占位：ReActToolLoop 首轮直接执行剩余工具，工具轮内自行构建
      // assistant 消息（含叙述/达上限提示），input.assistantMessage 仅作 finalize 兜底 base
      const resumeAssistantMsg = deps.messageService.createAssistantMessage(
        '',
        {
          sessionId,
        }
      );
      // L4（2026-12-12）：答复触发的续跑 —— 取走一次性答案注入。
      // SESS-17（2026-12-20）：取走点延后到模型解析/工具装配全部完成之后 ——
      // 原实现在模型解析（UUID 无法解析会抛错）之前就 `take()`，异常时答案永久丢失
      // 且提问已被视为已答。命中 ⇒ 重放注入用户答案；未命中索引 ⇒ 作废并如实留痕。
      const injectedAnswer = getQuestionAnswerResumeRegistry().take(sessionId);
      const interactionIdx = injectedAnswer
        ? remainingToolCalls.findIndex(
            (tc) => tc.id === injectedAnswer.toolCallId
          )
        : -1;
      if (injectedAnswer && interactionIdx < 0) {
        logger.warn('答复后续跑：答案注入未命中重放集合（本次重新提问）', {
          sessionId,
          toolCallId: injectedAnswer.toolCallId,
          replayCount: remainingToolCalls.length,
        });
      }
      const loop = createChatAgentLoop({
        mode: 'stream',
        ctx: toolLoopCtx,
        input: {
          apiMessages: orderedApiMessages as unknown as Array<
            Record<string, unknown>
          >,
          currentToolCalls: remainingToolCalls,
          assistantMessage: resumeAssistantMsg,
          needsInitialLlmCall: false, // 首轮直接执行剩余工具（恢复语义）
          // L4：命中答案注入 ⇒ 重放的交互工具按"已答"处理（与 `toolActRound` 的 isRecovery 同源）
          ...(injectedAnswer && interactionIdx >= 0
            ? {
                interactionContext: {
                  userAnswers: injectedAnswer.answers,
                  interactionIdx,
                },
              }
            : {}),
        },
        config: { maxIterations: MAX_TOOL_TURNS },
      });

      // 消费 ReActEvent 流 → ChatStreamChunk（含文本增量 reasoning_delta → text chunk）
      let loopMessage: Message | null = null;
      const loopIter = loop.run({
        apiMessages: orderedApiMessages as unknown as Array<
          Record<string, unknown>
        >,
        currentToolCalls: remainingToolCalls,
        assistantMessage: resumeAssistantMsg,
      });
      let loopStep = await loopIter.next();
      // N-6：本条消息（续跑轮唯一持久化的 assistant）已写过的 tool_call 事件数
      let toolCallEventsWritten = 0;
      // 2026-12-21：消费 ReActToolLoop 收集的 pendingTodos → 落 assistant/todo + yield todo
      // （与 streamMessageToolLoop 同口径；消耗即清空，故循环内与收尾各调一次兜底）
      const drainPendingTodos = async (): Promise<ChatStreamChunk[]> => {
        const chunks: ChatStreamChunk[] = [];
        for (const todoData of loop.getPendingTodos()) {
          try {
            await deps.appendStreamEvent(sessionId, {
              type: 'assistant/todo',
              schemaVersion: 1,
              seq: 0,
              time: Date.now(),
              sessionId,
              data: buildTodoEventData(todoData),
            } as LiriEvent);
          } catch {
            // @ignore-catch — todo 事件落盘失败不阻断续跑（CS03）
          }
          chunks.push({
            type: 'todo',
            content: JSON.stringify(todoData),
            sessionId,
            todoData,
          } as ChatStreamChunk);
        }
        return chunks;
      };
      // N-6：**被重放**的调用在原始回合已写过 assistant/tool_call 事件（tool_start 在
      // 审批闸门之前发出）⇒ 不再重复写，避免同一 callId 挂到两条助手消息上（重复工具卡）。
      // （`replayedCallIds` 已在 ctx 装配前定义，供后处理补写判定复用）
      while (!loopStep.done) {
        const reactEvent = loopStep.value;
        for (const chunk of reactEventsToChunks(reactEvent, sessionId)) {
          yield chunk;
        }
        yield* await drainPendingTodos();
        // N-6（2026-11-06）：与流式主路径同口径，在工具启动时写 assistant/tool_call 事件，
        // 使回放/派生能生成 tool_call 块（否则续跑轮的工具结果只能显示「工具返回 #ID」）。
        // messageId 固定为续跑轮唯一的 assistant 消息 id（本次续跑不产生逐轮消息）。
        if (
          reactEvent.type === 'tool_start' &&
          !replayedCallIds.has(reactEvent.callId)
        ) {
          try {
            const appended = await deps.appendStreamEvent(sessionId, {
              type: 'assistant/tool_call',
              schemaVersion: 1,
              seq: 0,
              time: Date.now(),
              sessionId,
              data: {
                toolCallId: reactEvent.callId,
                name: reactEvent.name,
                args: reactEvent.input ?? {},
                messageId: resumeAssistantMsg.id,
                callSeq: 0,
              },
            } as LiriEvent);
            if (appended.ok) {
              toolCallEventsWritten++;
              toolCallSeqMap.set(reactEvent.callId, appended.tailSeq);
            }
          } catch {
            // @ignore-catch — 事件追加失败不阻断续跑（CS03）
          }
        }
        loopStep = await loopIter.next();
      }
      // 收尾补偿：最后一批工具结果产生的 todo 若未在事件循环内消费，此处补落盘 + 下发
      yield* await drainPendingTodos();
      loopMessage = loopStep.value; // ReActToolLoop.run 返回值（finalize 的 Message）

      // 6. 清理
      deps.sessionAbortControllers.delete(sessionId);

      // ReActToolLoop 已通过 finalize 构建 assistant 消息（含工具轮叙述/达上限提示）；
      // 异常时回退手写构建（CS03）
      const assistantMessage =
        loopMessage ??
        deps.messageService.createAssistantMessage(
          // 2026-12-08：异常回退路径仅在确有工具调用事件时剥离裸探索段；
          // 无法确认有工具调用时保留原文，避免误删最终回答。
          toolCallEventsWritten > 0
            ? stripBareExploration(
                stripThinkResponseTags(repairImageUrls(accumulatedContent))
              )
            : stripThinkResponseTags(repairImageUrls(accumulatedContent)),
          { sessionId }
        );
      assistantMessage.sessionId = sessionId;
      assistantMessage.finishReason = streamAbortController.signal.aborted
        ? 'abort'
        : 'stop';
      // 2026-11-12：turn/end 的终态（与上面落盘消息同源；正常收尾 stop，中止 canceled）
      resumeFinishReason = streamAbortController.signal.aborted
        ? 'canceled'
        : 'stop';
      // 终止原因原样透传（与工具轮 `streamMessageToolLoop` 同口径；正常收尾为 `completed`，
      // 前端 `getTerminationNotice` 对其不显示，不制造噪音）。此处不做字面量比较（状态词汇门禁）。
      resumeTerminationReason = loop.getTerminationReason();
      // N-6：tool_call 事件已实时写 ⇒ 落盘时不要由 convertMessage 再生成一遍（避免重复块）
      if (toolCallEventsWritten > 0) {
        assistantMessage.metadata = {
          ...(assistantMessage.metadata ?? {}),
          __toolCallsWritten: true,
        };
      }
      await persistResumeFinalMessage(
        sessionId,
        session,
        assistantMessage,
        deps
      );

      return assistantMessage;
    } finally {
      // 2026-11-12：续跑轮收尾 —— `turn/start` 已写就必须闭合（正常 stop / 中断 canceled /
      // 异常 error 都要写），否则崩溃恢复把这段当"未闭合 turn"合成 canceled，
      // 前端会把正常续跑显示成「该回复已中断」。
      if (resumeTurnNo > 0) {
        try {
          // S2-b-1（3b 修复）：续跑轮再次挂起时同样写挂起点 seq（旁路由探测回填/本轮 save 记录）
          const pendingSuspendSeq =
            getSessionSuspensionRegistry().takeSuspendSeq(sessionId);
          // P0-4 / B16：续跑再次挂起时同样写 toolCallId/inboxId 绑定
          const pendingSuspendBinding =
            getSessionSuspensionRegistry().takeSuspendBinding(sessionId);
          const awaitingApproval =
            resumeTerminationReason === TRANSIENT_AWAITING_APPROVAL;
          if (awaitingApproval) {
            // L5（2026-12-12）：续跑再次挂起 ⇒ 仍**不写** turn/end（回合继续跨挂起）。
            // 挂起事实由 `session/suspension{suspended, turn}` 承载；本 turn 的终态由
            // 真正跑完的那次续跑写（同一 turn，唯一一条 turn/end）。
            const suspension = getSessionSuspensionRegistry().peek(sessionId);
            const suspended = await deps.appendStreamEvent(sessionId, {
              type: 'session/suspension',
              seq: 0,
              time: Date.now(),
              sessionId,
              data: {
                phase: 'suspended',
                turn: resumeTurnNo,
                // L5 补：回合级终态随事件走（与 `streamFinalize` 同口径）
                terminationReason: TRANSIENT_AWAITING_APPROVAL,
                ...(pendingSuspendSeq
                  ? { suspendedAtCallSeq: pendingSuspendSeq }
                  : {}),
                ...(pendingSuspendBinding?.toolCallId
                  ? { toolCallId: pendingSuspendBinding.toolCallId }
                  : {}),
                ...(pendingSuspendBinding?.inboxId
                  ? { inboxId: pendingSuspendBinding.inboxId }
                  : {}),
                ...(suspension
                  ? {
                      messageCount: suspension.apiMessages.length,
                      apiMessagesHash: suspension.apiMessagesHash,
                      pendingCallCount: suspension.pendingCallIds.length,
                    }
                  : {}),
              },
            });
            assertCriticalEventWritten(
              suspended,
              sessionId,
              'session/suspension'
            );
            markTurnSuspended(sessionId, resumeTurnNo);
          } else {
            const ended = await deps.appendStreamEvent(sessionId, {
              type: 'turn/end',
              seq: 0,
              time: Date.now(),
              sessionId,
              data: {
                turn: resumeTurnNo,
                // 2026-12-11（单一判定点）：有终止原因时由 `decideTurnEnd` 统一映射
                //（此前直接透传 `resumeFinishReason`，`awaiting_approval` 会被写成 `stop`）；
                // 无终止原因才用续跑侧已判好的兜底。
                finishReason: resumeTerminationReason
                  ? decideTurnEnd({
                      terminationReason: resumeTerminationReason,
                    })
                  : (resumeFinishReason ?? 'error'),
                ...(resumeTerminationReason
                  ? { terminationReason: resumeTerminationReason }
                  : {}),
              },
            });
            assertCriticalEventWritten(ended, sessionId, 'turn/end');
            // 与 `streamFinalize` 同口径：顺序 turn/end → session/suspension(saved)。
            // 开关关 ⇒ 无快照 ⇒ 不写（零行为）；只落哈希与条数。
            const suspension = getSessionSuspensionRegistry().peek(sessionId);
            if (suspension) {
              const saved = await deps.appendStreamEvent(sessionId, {
                type: 'session/suspension',
                seq: 0,
                time: Date.now(),
                sessionId,
                data: {
                  phase: 'saved',
                  ...(suspension.suspendedAtCallSeq > 0
                    ? { suspendedAtCallSeq: suspension.suspendedAtCallSeq }
                    : {}),
                  messageCount: suspension.apiMessages.length,
                  apiMessagesHash: suspension.apiMessagesHash,
                  pendingCallCount: suspension.pendingCallIds.length,
                },
              });
              assertCriticalEventWritten(
                saved,
                sessionId,
                'session/suspension'
              );
            }
          }
        } catch (err) {
          if (err instanceof CriticalEventWriteError) {
            logger.error(
              'resumeStream: 收尾状态事件写入失败，fail-closed 上抛',
              {
                sessionId,
                eventType: err.eventType,
                reason: err.reason,
              }
            );
            finallyError = err;
          }
          // @ignore-catch — 非关键收尾事件失败不阻断（CS03）
        }
      }
      // 2026-12-06：状态机收口（复位过才收）。正常/失败均回 idle（与 sendMessage 的
      // finally 同口径）；再次挂审批 ⇒ requires_action（pause），与服务端真实状态一致。
      if (machineStarted) {
        try {
          const machine = deps.getSessionMachine(sessionId);
          if (resumeTerminationReason === TRANSIENT_AWAITING_APPROVAL) {
            machine.pause('续跑：再次等待审批');
          } else {
            machine.finish('续跑完成');
          }
        } catch (e) {
          // @ignore-catch — 状态机收口失败不阻断（下一条消息落盘会再同步存储态）
          logger.warn('resumeStream: 会话状态机收口失败', {
            sessionId,
            error: String(e),
          });
        }
      }
      // 2026-11-25：controller 回收（identity 守卫，避免误删后续新流注册的 controller）。
      // 放在 `mutex.release()` 之前：本方法的进程内状态全部收口后，才允许下一轮进入。
      if (
        streamAbortController &&
        deps.sessionAbortControllers.get(sessionId) === streamAbortController
      ) {
        deps.sessionAbortControllers.delete(sessionId);
      }
      clearSessionResuming(sessionId);
      deactivateExecutionScope(resumeScope);
      mutex.release();
      if (finallyError) throw finallyError;
    }
  }
}
