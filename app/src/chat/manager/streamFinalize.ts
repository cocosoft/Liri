// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatStreamFinalize —— 流式消息收尾簇（ChatManager 拆分批 U-22/S4）
 *
 * **来源**：从 `ChatManager.ts` 外移 `_finalizeStreamMessage`（294 行，P2-3.5 提取自
 * `streamMessage` 的 finally 与最终 return）。
 *
 * **职责（单一：一轮流式请求**如何收尾**）**：
 *   ① 兜底落盘 assistant 消息（非工具调用路径）
 *   ② 工具型轮次补写 `turn/end`（顺序契约：`turn/start → … → assistant/tool_call → turn/end`）
 *   ③ 资源清理（流式水位 / 会话状态机 / OTel span / abort 控制器 / executionId）
 *   ④ 收尾副作用（跨轮摘要、Session Memory、telemetry、会话摘要、隐性引擎钩子）
 *   ⑤ 等待未完成持久化 → 递增 turn 计数 → 返回最终消息
 *
 * **行为等价**：日志文案、事件载荷、条件分支与 `.catch` 兜底语义**逐字未变**
 * （仅把 `this.` 换成注入的 deps）。日志 module 名仍为 `chat:manager`。
 *
 * **注入依赖**（`StreamFinalizeDeps`，全闭包 ⇒ 无字段初始化顺序陷阱）。
 */

import { SpanStatusCode } from '@opentelemetry/api';

import { agentTelemetry } from '@modules/agent';
import { extractUsageFromResponse } from '@modules/ai';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import type { LiriEvent } from '@modules/session/types/events';
import type {
  Message,
  StreamMessageOptions,
  ChatResponse,
} from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';

import { getYieldRegistry, YIELD_FINISH_REASON } from '@modules/session/yield';
import { countTurnToolCalls } from '../utils/messages.js';
import type { MessageProjectionEvent } from './messageProjection';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';
import {
  isCapabilityDirectIntent,
  isDemandGoalIntent,
  isExecutionTaskIntent,
  resolveIntentScope,
} from '../taskIntent';
import { isDemandSession } from '../autonomy';
import {
  isEmptyOutputFallbackMessage,
  isOutputBudgetExhaustedMessage,
} from '../terminationOutput';
// 2026-12-11（INV-EC-C2 / O2）：终止原因 → 结果语义的**单一事实源**（与 loop_runs 同表）
import {
  facetForTerminationReason,
  LOOP_OUTCOME_ABORTED,
} from '@openliri/infra/system/loopFacets';
import type { LoopOutcome } from '@openliri/infra/system/loopFacets';
// 状态字面量棘轮：`turn/end.finishReason` 取既有常量表（唯一事实源），不裸写词汇
import {
  decideTurnEnd,
  TURN_FINISH_REASONS,
  type TurnFinishReason,
} from '../services/turnRuntime';
import { TRANSIENT_AWAITING_APPROVAL } from '../services/ToolExecutionService';
// S2-b-1（3b）：挂起点 seq 的轻量旁路 + 快照（事件可观测）；开关关时快照不存在 ⇒ 零行为
import { getSessionSuspensionRegistry } from '../services/SessionSuspensionRegistry';
// L5（2026-12-12）：挂起轮登记（不写 turn/end，供兜底写者跳过"中止补齐"）
import { markTurnSuspended } from '../turnEndRegistry';
import {
  applyBareSessionEscalation,
  collectBareUserTexts,
  lastUserMessageContent,
} from './bareSessionEscalation';

import { assertCriticalEventWritten } from '../services/criticalEventBarrier';
import { resolveRouteDecision } from './routing';
const logger = getLogger('chat:manager');

export interface StreamFinalizeDeps {
  /** S0（2026-12-11）：只投递投影事件（写盘细节由订阅者决定，不再直调持久化） */
  emitMessageProjection: (event: MessageProjectionEvent) => Promise<void>;
  /** 当前轮编号（事件日志已写入的最大 turn） */
  getStreamMaxTurn: (sessionId: string) => Promise<number>;
  /** per-session 工具轮计数 */
  getToolRound: (sessionId: string) => number;
  /** 该 turn 是否已写过 `turn/end`（单写者幂等守卫） */
  hasTurnEnded: (sessionId: string, turn: number) => boolean;
  /** 事件写入唯一入口（`seq` 传 0 ⇒ 由 `EventLog.append` 原子分配） */
  appendStreamEvent: (sessionId: string, event: LiriEvent) => Promise<unknown>;
  /** 停止流式水位监测（仅本会话） */
  endStreamSession: (sessionId: string) => void;
  /** 会话状态机收口（idle） */
  finishSessionMachine: (sessionId: string, reason: string) => void;
  /** 会话状态机进入「需要用户操作」（等待审批） */
  pauseSessionMachine: (sessionId: string, reason: string) => void;
  /** 消息已落盘时按最新 metadata 收敛会话状态（2026-11-13） */
  syncStateForMessage: (sessionId: string, message: Message) => void;
  /** 会话级中止控制器（与宿主共享同一 Map） */
  sessionAbortControllers: Map<string, AbortController>;
  /** 会话级 executionId（与宿主共享同一 Map） */
  sessionExecutionIds: Map<string, string>;
  /** 跨轮对话摘要持久化 */
  persistTurnSummary: (session: ChatSession) => void;
  /** Session Memory 累计 */
  accumulateSessionMemory: (
    sessionId: string,
    content: string,
    accumulatedContent: string,
    tokens: number,
    toolCalls: number
  ) => void;
  /** 最近 N 条 user 文本 */
  recentUserText: (session: ChatSession, n?: number) => string;
  /** Code Mode 判定 */
  shouldUseCodeMode: (message: string) => boolean;
  /** 裸会话 ⇒ PDCA 升级 */
  escalateToPdcaViaBareSession: (params: {
    session: ChatSession;
    assistantContent: string;
    lastUserContent: string;
    /** 2026-12-06：分流判定用的本轮消息（缺省回退 lastUserContent） */
    routingUserContent?: string;
  }) => Promise<void>;
  /** 自动建项目（goal + 产出物达标且会话未关联项目） */
  autoCreateProject: (
    session: ChatSession,
    workspaceId: string | undefined,
    result: { hasGoal: boolean; deliverables: number; goalSummary?: string }
  ) => Promise<string | null>;
  /** PDCA launch 统一出口 */
  maybeLaunchPdca: (
    session: ChatSession,
    assistantContent: string,
    projectId: string,
    lastUserContent: string | undefined
  ) => void;
  /** Tracker 灰度开关 */
  isTelemetryEnabled: () => boolean;
  /** 会话摘要生成（异步，不阻塞消息流） */
  summarizeSession: (session: ChatSession, message: Message) => void;
  /** 等待所有未完成的持久化（WAP 规范） */
  flushPendingPersists: () => Promise<void>;
  /**
   * P2-4①（2026-11-28，真机 `session_mwz477wj251057474e`）：**回合收尾折叠投影重复快照**
   *（同一 messageId 的整行快照折叠为一行）。底层无该能力时为 no-op。
   */
  foldMessageProjection: (sessionId: string) => Promise<void>;
  /**
   * P2-6（2026-11-28，台账 L16030①）：把会话内存 metadata 合并持久化。
   *
   * 现状缺口：`channelBinding`（渠道绑定）由工具选择阶段写进内存 metadata，但**只有工具轮**
   * 会在收尾 await 落盘（`streamMessageToolLoop`）⇒ 纯问答轮来自渠道时，绑定永不落盘，
   * 重启后 Inbox 提交取不到 `channel_id`/`channel_session_id`/`trace_id`。
   */
  persistSessionMetadata: (session: ChatSession) => Promise<void>;
  /** per-session turn 计数递增 */
  incToolRound: (sessionId: string) => void;
}

/**
 * 结果语义 → 状态机理由前缀（空串 = 正常完成）。
 *
 * 用**标识符键**而非 `case 'paused':` 字面量分支：状态字面量棘轮把裸状态词视为需报备的
 * 新出现点，而这里只是在消费 `LoopOutcome` 的取值，不是第二处状态判定。
 */
const FINISH_REASON_BY_OUTCOME: Record<LoopOutcome, string> = {
  success: '',
  failed: '失败',
  aborted: '中止',
  incomplete: '未完成',
  paused: '暂停',
};

/**
 * 2026-12-11（INV-EC-C2）：收尾时写进会话状态机的**理由文案**（目标态恒为 `idle`，只让理由如实）。
 *
 * 语义取 `facetForTerminationReason`（`loopFacets`，与 `loop_runs` 台账同表）：
 * 失败 / 中止 / 未完成 / 暂停各有前缀，只有 success（或本轮无终止原因＝纯文本正常轮）
 * 才写「本轮完成」。`awaiting_approval` 与 `yielded` 由调用方单独处理（目标态不同或文案已定）。
 */
export function resolveFinishMachineReason(
  terminationReason: string | undefined
): string {
  if (!terminationReason) return '本轮完成';
  const prefix =
    FINISH_REASON_BY_OUTCOME[
      facetForTerminationReason(terminationReason).outcome
    ];
  return prefix ? `本轮${prefix}（${terminationReason}）` : '本轮完成';
}

/**
 * 2026-12-11（INV-EC-C2 口径统一）：流式轮次的 `turn/end.finishReason`（单一判定点）。
 *
 * 为什么抽出来：该字段此前在 `_writeTurnEnd` 里用内联三元判定，只区分「让出 / 失败 /
 * 有工具调用 / 其它」，**中止轮落 `stop` 或 `tool_use`** —— 与另一条写入路径
 * `turnRuntime.resolveTurnFinishReason`（非流式 TAOR，`aborted ⇒ canceled`）口径相反：
 * 同一件事（用户中止）在两处得出不同 conclusion，客户端 `isInterruptedFinish` 只认
 * `canceled`，于是流式中止轮拿不到「该回复已中断」而只剩一条较弱的原因徽标。
 *
 * 优先级：`yielded` > 强制收敛（`CONVERGED_TURN_REASONS` ⇒ `stop`）> 等审批（⇒ `tool_use`）
 * > 中止（facet `aborted`，含 `system_aborted`）> 失败 > 工具活动 > 正常完成。
 * 中止优先于「最终响应仍带工具调用」：用户中断时工具活动的存在不构成"正常工具轮"。
 * 判定一律取 `loopFacets` 的结果语义（与 `loop_runs` 台账同表），不另立原因清单。
 */
export function resolveStreamTurnFinishReason(facts: {
  yieldPending: boolean;
  terminationReason: string | undefined;
  hasFinalToolCalls: boolean;
}): TurnFinishReason {
  if (facts.yieldPending) return YIELD_FINISH_REASON;
  // 2026-12-11（单一判定点）：收敛 / 等审批 / 中止 / 失败 / 未完成 一律由 `decideTurnEnd` 给结论，
  // 本函数只保留流式独有的 `yielded`（让出等待子代理）前置判定。
  return decideTurnEnd({
    terminationReason: facts.terminationReason,
    hasFinalToolCalls: facts.hasFinalToolCalls,
  });
}

export class ChatStreamFinalize {
  constructor(private readonly deps: StreamFinalizeDeps) {}

  /**
   * P2-3.5: 流式消息最终化 — 清理资源 + 持久化 + 构建返回消息
   *
   * 提取自 streamMessage 的 finally 块和最终 return 逻辑。
   */
  async finalize(
    session: ChatSession,
    content: string,
    accumulatedContent: string,
    assistantMessage: Message,
    finalResponse: ChatResponse | null,
    streamAbortController: AbortController,
    streamSpan: ReturnType<ReturnType<typeof getOTelTracing>['startSpan']>,
    options?: StreamMessageOptions,
    /** TB-16（2026-09-24）：主循环终止判定（写入 `turn/end.terminationReason`） */
    terminationReason?: string
  ): Promise<Message> {
    const deps = this.deps;

    // 2026-11-03 P1：把主循环终止判定挂到**出口消息**的 metadata —— `CoreAPIImpl.chatStream`
    // 据此把 `terminationReason` 写进 SSE 终块，前端当轮即可显示「为什么停下」，
    // 不必等刷新后的事件回放。与 `turn/end.terminationReason` 同源（同一入参），不另造判据。
    if (terminationReason) {
      const withMeta = assistantMessage as {
        metadata?: Record<string, unknown>;
      };
      withMeta.metadata = { ...withMeta.metadata, terminationReason };
    }

    // 确保助手消息的**终态**持久化（含工具轮后产生的最终正文 / terminationReason）。
    //
    // 2026-12-21（真机 `session_mxvmza7x1282ff157b` 空回复）：
    // 工具轮在首个 act 前已把携带 tool_calls 的早期快照（content=''）落盘
    //（`persistAssistantBeforeToolResults`）；随后各轮复用同一对象，`toolReasonRound`
    // 在内存里把最终正文写回。原判据按 id 判"已持久化"直接跳过本处 ⇒ 最终正文只存在于
    // 内存与事件流（`assistant/text-batch`），`messages.jsonl` 仍是空正文早期快照，
    // 重载后表现为空回复。
    // 现改为始终投递终态投影：载荷未变时 `addAndPersistMessage` 按签名幂等跳过；
    // 载荷变化（最终正文/终止元数据）则追加一条新快照（读侧后写覆盖 + 回合收尾折叠）。
    await deps.emitMessageProjection({
      type: 'message/append',
      sessionId: session.id,
      message: assistantMessage,
    });
    // 2026-11-13（真机 `session_mwdcivrue74d4838ff`）：出口消息多已由工具轮次落盘，上面的
    // `addAndPersistMessage` 被跳过 ⇒ 刚挂上的 `terminationReason` 不会触发状态收敛，
    // 会话在审批期间仍是 `active`（列表无「待审批」）。此处按最新 metadata 显式收敛一次；
    // 无变化时 `resolveSessionStateAfterMessage` 返回 null，天然幂等。
    deps.syncStateForMessage(session.id, assistantMessage);

    // P0-fix-3（2026-08-23，顺序错乱根因）：工具调用轮次的 turn/end 在此补写（原样外移为私有方法）。
    // P1-9 / I1：关键事件写失败先记录，保证后续资源/状态收尾仍执行，结束时再如实抛出。
    let turnEndError: unknown = null;
    try {
      await this._writeTurnEnd(
        session,
        assistantMessage,
        finalResponse,
        terminationReason
      );
    } catch (err) {
      turnEndError = err;
      logger.error('streamFinalize: turn 收尾事件写入失败（继续清理后上抛）', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Phase 1c: 停止流式水位监测（仅停本会话，不再误停其他并发会话）
    deps.endStreamSession(session.id);
    // 2026-11-13：等待审批不是"本轮正常完成" —— 状态机应落 `requires_action`（等人点卡），
    // 不得按普通收尾回 `idle`，否则状态机侧同样把暂停当"已结束"。
    if (terminationReason === TRANSIENT_AWAITING_APPROVAL) {
      deps.pauseSessionMachine(session.id, '等待审批');
    } else if (terminationReason === YIELD_FINISH_REASON) {
      // 阶段 A（A1-d，2026-12-11）：`sessions_yield` 让出 turn —— 目标态仍是 `idle`
      // （子代理结算后自动续跑，不需要用户点任何东西，落 `requires_action` 反而会误导），
      // 但**理由必须如实**：此前与普通收尾共用「本轮完成」，转移审计把"暂停可续"记成
      // "正常完成"，与同轮 `turn/end.terminationReason='yielded'` 自相矛盾。
      deps.finishSessionMachine(session.id, '本轮让出（等待子代理结算）');
    } else {
      // 2026-12-09：收尾原因不再写死「工具执行完成」——纯文本轮（0 次工具调用）
      // 也会走到这里，旧文案与事实不符（真机 `session_mxfjn8dbc7d45a8931`）。
      // 2026-12-11（INV-EC-C2）：理由按**结果语义**分家，语义取 `loopFacets` 的单一事实源
      //（与 `loop_runs` 台账同表）——此前失败/中止/未完成一律记「本轮完成」，
      // 转移审计与同轮已写的错误正文自相矛盾（如工具循环抛 `internal_error` 时）。
      deps.finishSessionMachine(
        session.id,
        resolveFinishMachineReason(terminationReason)
      );
    }
    getOTelTracing().endSpan(streamSpan, SpanStatusCode.OK);

    // Bug Fix: 清理 AbortController（当前流已完成，允许新请求）
    if (
      deps.sessionAbortControllers.get(session.id) === streamAbortController
    ) {
      deps.sessionAbortControllers.delete(session.id);
    }
    // B-05（2026-10-09）：同步清理会话 `executionId`（仅当仍属本次流）
    if (deps.sessionExecutionIds.get(session.id) === options?.executionId) {
      deps.sessionExecutionIds.delete(session.id);
    }

    // 跨轮对话摘要：保存关键决策
    deps.persistTurnSummary(session);

    // Session Memory: 累计本轮数据，达到阈值则触发提炼
    // 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：原读 `usage.inputTokens`，而 provider
    // 实际返回 `prompt_tokens/completion_tokens` ⇒ token 恒 0，长会话永不触发提炼。
    const responseUsage = extractUsageFromResponse(finalResponse);
    deps.accumulateSessionMemory(
      session.id,
      content,
      accumulatedContent,
      responseUsage?.inputTokens ?? 0,
      // 2026-12-03：按本轮实际工具结果计数（原取最终响应的声明，多轮循环下恒 0）
      countTurnToolCalls(session.messages)
    );

    options?.onComplete?.(assistantMessage);

    // 隐性引擎钩子：项目会话的消息完成后，触发 Plan/Do/Check/Act 分析
    // P0-4: 优先使用 projectId（项目上下文），兜底 workspaceId（UI 环境）
    const contextId =
      (session.metadata?.projectId as string | undefined) ??
      (session.metadata?.workspaceId as string | undefined);

    // P0-1（2026-09-06，A1/C2）：裸会话（无 projectId/workspaceId）不经过 persist 门
    // （persist 被 contextId 门控），此处独立轻量预筛——执行意图（X 预筛）+ 非 code mode
    // → 强意图直接自动：自动建项目（default workspace）→ 同轮 _maybeLaunchPdca（决策 1-A）。
    // A4 轮次闸（R4 放宽，2026-09-06 走查 W5）：第 2+ 轮一律可升级；首轮仅当首条消息命中
    // 【强产出意图】（帮我/我要…做/写/开发）放行——"首条即复杂任务"的小白场景不再被
    // 拦（走查实证：首条"帮我做个游戏"因轮次闸被拦、长跑无方法论接管）；弱动词
    // （检查/验证/补）与纯闲聊首条仍要求 2+ 轮，防一次性求助/闲聊被误升级。
    // P0-1 修正（走查发现）：任务轮内模型可能 ask_user_question 澄清，澄清回答/后续
    // 消息会占住"最后一条 user"位置使任务原句被覆盖 → 判定聚合最近 3 条 user 文本。
    const bareLastContent = deps.recentUserText(session, 3);
    // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：分流判定只读**本轮**消息。
    // `bareLastContent` 聚合最近 3 条，长提示词会污染后续短指令的复杂度/意图判定
    // （"可以了，仅仅是测试验证。"被 979 字提示词带成复杂任务 ⇒ 误启动阶段链）。
    const currentUserContent = deps.recentUserText(session, 1).trim();
    // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：意图范围标记（只讨论 / 执行）。
    // 只讨论 ⇒ 不自动建项目、不起计划、不写产物；下游只读标记，不重复做文本判定。
    const intentScope = resolveIntentScope(
      currentUserContent || bareLastContent
    );
    const previousIntentScope = session.metadata.intentScope;
    if (previousIntentScope !== intentScope) {
      session.metadata.intentScope = intentScope;
      // 首次默认 execute 不落盘（普通会话保持零额外 IO）；consult / consult→execute 才持久化
      if (previousIntentScope !== undefined || intentScope === 'consult') {
        try {
          await deps.persistSessionMetadata(session);
        } catch (err) {
          logger.warn('intentScope 持久化失败（继续收尾）', {
            sessionId: session.id,
            intentScope,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    const consultOnly = intentScope === 'consult';
    // BUG-A（2026-10-27，真机长程任务）：本轮若以「空输出兜底」收尾，正文是**系统文案**
    // 而非模型产出 ⇒ 不得作为编排任务描述流转（实测被当作 PDCA 需求，建出无关需求并灌入
    // 89 条无关消息）。判定用**结构化标记** `metadata.emptyOutputFallback`，
    // **禁止**对文案做字符串匹配（CS02）。
    const emptyOutputFallback = isEmptyOutputFallbackMessage(assistantMessage);
    // N-13（2026-11-06）：本轮若以「输出预算被推理耗尽」收尾，同样**没有模型产出**
    // ⇒ 与兜底轮同口径，不得作为编排任务描述流转。
    const outputBudgetExhausted =
      isOutputBudgetExhaustedMessage(assistantMessage);
    const userTexts = collectBareUserTexts(session);
    const capabilityDirect = isCapabilityDirectIntent(
      userTexts.lastSingleContent
    );
    // B2（2026-11-09）：demand（许愿式）会话 —— 用户只给目标即**同轮**升级编排，不看轮次闸
    // 与强动词措辞；能力直通 / 空输出兜底 / 输出预算 / Code Mode 四项否决仍保留。
    const demandMode = isDemandSession(session.metadata);
    // 2026-11-18（真机 `session_mwkthat73b80a6724f`）：等待审批收尾时出口正文是系统提示语，
    // 不得作为编排任务描述（与 `_writeTurnEnd` / 状态机同一判据，结构化、非文案比对）。
    const awaitingApprovalStop =
      terminationReason === TRANSIENT_AWAITING_APPROVAL;
    await applyBareSessionEscalation({
      session,
      contextId,
      assistantMessage,
      lastUserContent: bareLastContent,
      routingUserContent: currentUserContent,
      userTexts,
      emptyOutputFallback,
      outputBudgetExhausted,
      awaitingApprovalStop,
      capabilityDirect,
      demandMode,
      shouldUseCodeMode: deps.shouldUseCodeMode,
      escalate: deps.escalateToPdcaViaBareSession,
    });

    // S6/PDCA 门控修正（2026-09-06）：persist 分支不再要求 assistantMessage.content 非空——
    // 工具型收尾消息 content 常为 ''（chatStream fullContentLength=0），原门控令项目会话内的
    // 新目标消息被整段跳过：引擎无判定、PDCA 不 launch（走查实证 04:40:51，620s 任务完成零判定）。
    const lastUserContent = lastUserMessageContent(session);
    // 等待审批收尾不是"本轮正常完成"：不得在挂起期间自动建项目 / 拉起 PDCA，
    // 否则后台会在用户还没点审批卡时继续执行（会话状态与前后端不一致）。
    if (
      !awaitingApprovalStop &&
      contextId &&
      (assistantMessage.content || lastUserContent.trim())
    ) {
      // S6 修正（2026-09-06）：把用户最后一条消息一并交给引擎做 goal 判定（persist userText）——
      // "帮我做xx"请求句在用户消息里、而 persist 主输入是助手回复；不纳入则引擎 hasGoal 恒漏判
      // （走查实证 03:30:06），下方 fallback 退化为常驻路径而非兜底。
      ImplicitEngineHook.persist(
        contextId,
        (assistantMessage.content as string) ?? '',
        undefined,
        session.id,
        lastUserContent
      )
        .then(async (result) => {
          // P0: 自动建项目 — 检测到 goal + deliverable 且会话未关联项目时自动创建
          // P3-1: 用户消息含明确项目意图时降阈值为 1，否则保持 2
          const hasExplicitIntent =
            /(?:帮我|我要|我想|给我)\s*(?:做|开发|规划|设计|建|创建|写|整理|实现|搭建|部署)/.test(
              lastUserContent
            );
          // B2（2026-11-09）：demand 会话首条即可能已是完整目标 ⇒ 交付物阈值降为 1
          const deliverableThreshold = hasExplicitIntent || demandMode ? 1 : 2;

          // PDL 启动修复（2026-09-05，K3 排查）：ImplicitEngineHook 的 hasGoal 仅靠文本
          // 正则（须含"目标：…"等字样），普通"实现计划/分步/补测试"措辞永不命中 → 自动
          // PDCA/PDL 在项目会话形同虚设。此处对【项目会话 + 用户明确产出意图】兜底放行
          // goal；复杂/危险任务仍由 _shouldUsePlanDrivenLoop 分流进 LRTO（只放行升级通道）。
          // B2（2026-11-09）：demand 会话按"目标意图"放行（措辞不限强动词）
          const userTaskIntent =
            isExecutionTaskIntent(lastUserContent) ||
            (demandMode && isDemandGoalIntent(lastUserContent));
          const goalTriggered =
            result.hasGoal ||
            (Boolean(session.metadata?.projectId) &&
              userTaskIntent &&
              !deps.shouldUseCodeMode(lastUserContent || ''));
          if (goalTriggered && !result.hasGoal && session.metadata?.projectId) {
            logger.info('pdca:goal_fallback_by_user_intent', {
              sessionId: session.id,
              projectId: session.metadata.projectId,
              intent: lastUserContent.slice(0, 60),
            });
          }

          // P0-1（2026-09-06，A1 同轮串联）：await 自动建项目完成（内部已写
          // session.metadata.projectId 并持久化），使下方 launch 判定在本轮即可读到
          // projectId —— 消除"首轮只建项目、绝不 launch PDCA"的时序互斥。
          // 失败返回 null 仅告警，不阻塞消息流（CS03）。
          if (
            !consultOnly &&
            result.hasGoal &&
            result.deliverables >= deliverableThreshold &&
            !session.metadata?.projectId &&
            // P2（2026-11-07）：单次能力请求不建项目（与下方 launch 同口径）
            !capabilityDirect
          ) {
            await deps.autoCreateProject(session, contextId, result);
          }

          // 升级通道：检测到目标时自动发起完整 PDCA 循环（统一出口 _maybeLaunchPdca，
          // P0-1 提取：含会话级 launch 锁防重复卡片、分流决策 trace、双路径 launch）
          // CM-6 互斥（2026-08-25）：Code Mode 分流命中时跳过 PDCA，避免双引擎并发
          if (consultOnly) {
            // 2026-12-06：纯咨询/讨论轮不拉起编排（不建项目、不起计划、不写产物）
            logger.info('pdca:launch_skip_consult_only', {
              sessionId: session.id,
              projectId: session.metadata?.projectId,
              intent: lastUserContent.slice(0, 60),
            });
          } else if (goalTriggered && session.metadata?.projectId) {
            if (capabilityDirect) {
              // P2（2026-11-07）：单次能力请求（识图 / 读文件 / 查版本）不拉起编排
              logger.info('pdca:launch_skip_capability_direct', {
                sessionId: session.id,
                projectId: session.metadata.projectId,
                intent: lastUserContent.slice(0, 60),
              });
            } else if (!deps.shouldUseCodeMode(lastUserContent || '')) {
              deps.maybeLaunchPdca(
                session,
                // BUG-A：兜底文案 ⇒ 用**用户任务原句**作描述（同裸会话分支，单一判定口径）
                emptyOutputFallback
                  ? lastUserContent
                  : (assistantMessage.content as string),
                session.metadata.projectId as string,
                lastUserContent
              );
            } else {
              // A4（2026-09-06，P1-1）：Code Mode 命中目标意图 → 显式提示而非静默跳过
              // （原 CM-6 静默互斥让用户以为"没触发"，现经 pdca:decision 事件告知前端）。
              logger.info('pdca:skip_code_mode', {
                sessionId: session.id,
                projectId: session.metadata.projectId,
              });
              import('../../tasks/PdcaLiveEvents')
                .then((m) =>
                  m.emitPdcaLiveEvent(
                    'pdca:decision',
                    {
                      sessionId: session.id,
                      projectId: session.metadata?.projectId,
                    },
                    {
                      decision: 'code-mode',
                      message:
                        '检测到目标任务，但当前处于 Code Mode（CM-6 互斥未启动 PDCA）。如需分步执行可退出 Code Mode 后重发。',
                    }
                  )
                )
                .catch(() => {
                  // @ignore-catch — 事件广播失败不影响主流程（CS03）
                });
            }
          }
        })
        .catch(() => {
          /* 隐性引擎失败不阻塞消息流 */
        });
    }

    // Phase 2: Telemetry + Trajectory 完成
    if (deps.isTelemetryEnabled()) {
      try {
        agentTelemetry.endTurn(session.id, 'completed');
      } catch (err) {
        logger.debug('Telemetry recording skipped', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // S6: 会话摘要生成（异步，不阻塞消息流）
    if (session.metadata?.projectId) {
      deps.summarizeSession(session, assistantMessage);
    }

    // P4-fix: 等待所有未完成的持久化完成后再返回（WAP 规范）
    await deps.flushPendingPersists();

    // P2-6（2026-11-28，台账 L16030①）：渠道绑定只写在内存 metadata，而**只有工具轮**会在
    // 收尾落盘（`streamMessageToolLoop`）⇒ 纯问答轮来自渠道时绑定永不落盘、重启即丢。
    // 这里在统一收尾点补一次（仅当确有绑定，普通会话零额外 IO）。
    if (session.metadata?.['channelBinding']) {
      try {
        await deps.persistSessionMetadata(session);
      } catch (err) {
        logger.warn('渠道绑定持久化失败（继续收尾）', {
          sessionId: session.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // P2-4①（2026-11-28，真机 `session_mwz477wj251057474e`）：回合收尾折叠投影重复快照 ——
    // 实测同一条助手消息在单轮内被整行追加 42 份（≈630 KB，会话投影 2.83 MB / 328 行），
    // 既有阈值（100 次/2 MB、单消息 1 MB）都够不着。此处只在**有重复快照**时重写一次，
    // 异步执行、不阻塞本轮返回；无重复则 no-op（不产生额外 O(n) 写）。
    void deps.foldMessageProjection(session.id).catch((err: unknown) => {
      logger.warn('foldMessageProjection 失败（不影响本轮结果）', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // 修复：每完成一次完整 turn 递增计数，确保 turn 编号唯一（否则恒为 turn=1）
    // 设计三：per-session 计数，并发会话互不干扰
    deps.incToolRound(session.id);
    logger.debug('chat:streamFinalize toolRoundCount 递增', {
      sessionId: session.id,
      newValue: deps.getToolRound(session.id),
    });

    // #1619：每轮统一路由决策事件（log-only；失败不阻断收尾）
    try {
      const routeText = deps.recentUserText(session, 1).trim();
      if (routeText.length > 0) {
        const decision = resolveRouteDecision(routeText);
        const toolSurface =
          typeof decision.toolSurface === 'string'
            ? decision.toolSurface
            : [...decision.toolSurface];
        await deps.appendStreamEvent(session.id, {
          type: 'route/decision',
          schemaVersion: 1,
          seq: 0,
          time: Date.now(),
          sessionId: session.id,
          data: {
            messagePreview: routeText.slice(0, 160),
            mode: decision.mode,
            reasons: decision.reasons,
            taskCategory: decision.taskCategory,
            modelTaskType: decision.modelTaskType,
            presetId: decision.presetId,
            role: decision.role,
            toolSurface,
            promptFragment: decision.promptFragment,
            confidence: decision.confidence,
            ...(decision.subagentRole
              ? { subagentRole: decision.subagentRole }
              : {}),
            ...(decision.modelOverride
              ? { modelOverride: decision.modelOverride }
              : {}),
            source: 'chat' as const,
            complexity: decision.complexity,
            dangerousTool: decision.dangerousTool,
            planDrivenEligible: decision.planDrivenEligible,
            codeModeEnabled: decision.codeModeEnabled,
            codeModeHit: decision.codeModeHit,
            codeModeTrafficPercent: decision.codeModeTrafficPercent,
            codeModeHash: decision.codeModeHash,
            decidedAt: Date.now(),
          },
        });
      }
    } catch (err) {
      logger.debug('route:decision_persist_failed', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (turnEndError) throw turnEndError;
    return assistantMessage;
  }

  /**
   * 工具活动轮次的 `turn/end` 补写（原样外移自 `finalize`；P0-fix-3 / Fix2 / 阶段 A）。
   *
   * 时机关键：assistant/tool_call 事件由 _addAndPersistMessage 落盘时（convertMessage）生成，
   * 必须在落盘 assistant 消息**之后**写入 turn/end，才能保证：
   *   events.jsonl 顺序 = turn/start → text/thinking → tool/result → assistant/tool_call → turn/end
   * （此前在 streamMessageFlow 工具循环后补写，tool_call 事件晚于 turn/end，仍无 turn 包裹。）
   * 无工具调用轮次：turn/end 已在 streamMessageFlow LLM 流结束后写入（!hasToolCalls 分支），此处不重复写。
   * 2026-08-24 修复：写入条件从"最终响应有 tool_calls"放宽为"本轮发生过工具活动"——
   * 工具型轮次若最终响应无 tool_calls（工具执行后直接给答案），原逻辑不写 turn/end，
   * turn 永久未闭合 → 崩溃恢复每次启动合成 canceled closers → 前端所有回复显示"该回复已中断"。
   */
  private async _writeTurnEnd(
    session: ChatSession,
    assistantMessage: Message,
    finalResponse: ChatResponse | null,
    terminationReason?: string
  ): Promise<void> {
    const deps = this.deps;
    const hasFinalToolCalls =
      Array.isArray(finalResponse?.tool_calls) &&
      finalResponse!.tool_calls.length > 0;
    const hasToolActivity =
      hasFinalToolCalls ||
      (Array.isArray(assistantMessage.blocks) &&
        assistantMessage.blocks.some(
          (b) => b.type === 'tool_call' || b.type === 'tool_result'
        ));
    if (!hasToolActivity) return;
    // S2-b-1（3b）：无条件**消费**挂起点 seq（避免异常路径留下的陈旧值串到下一轮）。
    const pendingSuspendSeq = getSessionSuspensionRegistry().takeSuspendSeq(
      session.id
    );
    // P0-4 / B16：挂起事件同时写 toolCallId/inboxId（续跑按绑定恢复同一挂起轮）
    const pendingSuspendBinding =
      getSessionSuspensionRegistry().takeSuspendBinding(session.id);
    const awaitingApproval = terminationReason === TRANSIENT_AWAITING_APPROVAL;

    /**
     * L5（2026-12-12，`INV-EC-C3` 字面口径）：**挂起轮不写 `turn/end`** —— 回合保持未闭合，
     * 批准后的续跑在**同一 turn** 内继续（不写新 `turn/start`）。
     *
     * 归属键改由 `session/suspension{phase:'suspended', turn}` 承担（回放据此把该轮判为
     * "挂起中"而非"已结束"）。同批配套：`EventLogRepair` 不对挂起轮补 `canceled`、
     * 编排器兜底 `finalizeStreamFlow` 见挂起登记即跳过、前端按该事件收尾审批卡生命周期。
     *
     * 快照可观测字段（`messageCount` / `apiMessagesHash` / `pendingCallCount`）并入本事件，
     * 不再另落一条 `saved`（同一事实一个事件，避免"挂起"与"快照"两条并列事实源）。
     */
    if (awaitingApproval) {
      const persistedTurn = await deps.getStreamMaxTurn(session.id);
      const turn =
        persistedTurn > 0 ? persistedTurn : deps.getToolRound(session.id) + 1;
      const suspension = getSessionSuspensionRegistry().peek(session.id);
      const appended = await deps.appendStreamEvent(session.id, {
        type: 'session/suspension',
        seq: 0,
        time: Date.now(),
        sessionId: session.id,
        data: {
          phase: 'suspended',
          turn,
          // L5 补（刷新/回放同源）：回合级终态随事件走。挂起轮不写 `turn/end`，
          // 服务端派生据此仍能给出 `awaiting_approval`（否则刷新后正文提示不复位）。
          terminationReason: TRANSIENT_AWAITING_APPROVAL,
          // S2-b-1（3b）：让回放能区分"回合结束"与"挂起在调用 N"
          ...(pendingSuspendSeq
            ? { suspendedAtCallSeq: pendingSuspendSeq }
            : {}),
          // P0-4 / B16：审批—回合—调用绑定键
          ...(pendingSuspendBinding?.toolCallId
            ? { toolCallId: pendingSuspendBinding.toolCallId }
            : {}),
          ...(pendingSuspendBinding?.inboxId
            ? { inboxId: pendingSuspendBinding.inboxId }
            : {}),
          // 开关关 ⇒ 注册表无快照 ⇒ 三项省略（零行为）；只落哈希与条数，不落全文
          ...(suspension
            ? {
                messageCount: suspension.apiMessages.length,
                apiMessagesHash: suspension.apiMessagesHash,
                pendingCallCount: suspension.pendingCallIds.length,
              }
            : {}),
        },
      });
      assertCriticalEventWritten(appended, session.id, 'session/suspension');
      markTurnSuspended(session.id, turn);
      return;
    }

    // turn 编号与 turn/start 一致：turn/start 已写入事件日志，读取最大 turn 即为当前轮编号
    const persistedTurn = await deps.getStreamMaxTurn(session.id);
    const turn =
      persistedTurn > 0 ? persistedTurn : deps.getToolRound(session.id) + 1;
    // Fix2（2026-09-05）：turn/end 单写者幂等——若该 turn 已被 streamMessageFlow
    // 或本 finalize 写过 end（appendStreamEvent 中央登记），跳过，杜绝双 end。
    // 阶段 A（A1-d）：本轮若以 sessions_yield 让出（act 阶段已登记等待），
    // turn/end 携带 yield 语义；并回填 turn 编号供恢复侧的"取代判定"使用。
    // 注意：**不写 PAUSED**——会话对外状态保持 running（阶段A-恢复通路设计Spec §3-D2）。
    const yieldRegistry = getYieldRegistry();
    const yieldPending = yieldRegistry.get(session.id);
    if (yieldPending) {
      yieldRegistry.updateTurn(session.id, turn, yieldPending);
    }
    if (!deps.hasTurnEnded(session.id, turn)) {
      const appended = await deps.appendStreamEvent(session.id, {
        type: 'turn/end',
        // seq 0 ⇒ 原子分配（收尾可能与后台写者并发，tail+1 会撞号被丢弃）
        seq: 0,
        time: Date.now(),
        sessionId: session.id,
        data: {
          turn,
          finishReason: resolveStreamTurnFinishReason({
            yieldPending: Boolean(yieldPending),
            terminationReason,
            hasFinalToolCalls,
          }),
          // TB-16（2026-09-24）：主循环终止判定（与 finishReason 语义不同；无循环时省略）
          ...(terminationReason ? { terminationReason } : {}),
          ...(yieldPending ? { yielded: true } : {}),
        },
      });
      assertCriticalEventWritten(appended, session.id, 'turn/end');
      // S2-b-1（3b）：快照写入的可观测（顺序契约：turn/end → session/suspension(saved)）。
      // 开关关 ⇒ 注册表无快照 ⇒ 不写（零行为）；只落哈希与条数，不落输入全文。
      const suspension = getSessionSuspensionRegistry().peek(session.id);
      if (suspension) {
        const saved = await deps.appendStreamEvent(session.id, {
          type: 'session/suspension',
          seq: 0,
          time: Date.now(),
          sessionId: session.id,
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
        assertCriticalEventWritten(saved, session.id, 'session/suspension');
      }
    }
  }
}
