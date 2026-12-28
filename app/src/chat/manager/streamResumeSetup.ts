// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatStreamResume 前置恢复阶段（自 streamResume.ts resume 方法按职责拆分）。
 *
 * 承载状态恢复、检查点恢复/重建、会话加载、剩余工具重建、模型解析与工具装配；
 * 守卫命中（无检查点 / 审批未落定 / 全部完成）时 yield 提示并返回 done。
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
import {
  rebuildRemainingToolCalls,
  selectResumeMessages,
  resetStaleApprovalTurn,
  persistClearedApprovalTurn,
  persistResumeFinalMessage,
  buildResumeLoopOptions,
} from './streamResumeSupport';
import type {
  ResumeExecuteToolOptions,
  ResumeSessionMachine,
  StreamResumeDeps,
} from './streamResumeSupport';

const logger = getLogger('chat:manager');

export async function* prepareResumeSetup(
  deps: StreamResumeDeps,
  sessionId: string
) {
  let machineStarted = false;
  let streamAbortController: AbortController | undefined;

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
        return { kind: 'done' as const, message: null as unknown as Message };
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
          if (deps.sessionAbortControllers.get(sessionId) === streamAbortController) {
            deps.sessionAbortControllers.delete(sessionId);
          }
          return {
          kind: 'done' as const,
          message:
            session.messages[session.messages.length - 1] || ({} as Message),
        };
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
        if (deps.sessionAbortControllers.get(sessionId) === streamAbortController) {
          deps.sessionAbortControllers.delete(sessionId);
        }
        return { kind: 'done' as const, message: session.messages[session.messages.length - 1] || ({} as Message) };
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

  return {
    kind: 'continue' as const,
    streamingCheckpoint,
    resumeEvents,
    session: session!,
    suspensionProbe,
    orderedApiMessages,
    sessionModel,
    activeClient,
    toolDefinitions: toolDefinitions!,
    accumulatedContent,
    remainingToolCalls,
    generatorState: generatorState!,
    machineStarted,
    streamAbortController: streamAbortController!,
  };
}
