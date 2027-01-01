// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * toolActRound —— 工具轮执行主体（S4 切分第 1 片：`ReActToolLoop.act()` 整段外移）
 *
 * **来源**：`chat/ReActToolLoop.ts#act()`（循环检测 → PathGuard 逐调用跳过 → DecisionGate 门控 →
 * 交互等待 → 并发批次 / 串行执行 → 结果落账与检查点 → 本轮收尾 + 孤儿 `tool/canceled` 终态补发）。
 * 方法体、注释、日志文案**逐字保留**，仅把宿主状态改为经 `ToolActHost` 读取（先例：
 * `ToolResultPostProcess` / `StreamingLlm` / `ToolTurnBudget` 同款 getter/闭包注入）。
 *
 * **为什么整段外移而不先拆子块**：本段共享同一批跨边界状态（`results` / `processedResults` /
 * `parallelBatch` / `progressQueue` / `guardBlockedReasonById`）⇒ 拆成多个 generator 只能靠参数
 * 往返搬运，徒增行为漂移面。先整段外移（单文件体量目标），后续再评估切点。
 *
 * 日志 module 名仍为 `chat:reactToolLoop`（与拆分前一致，日志检索口径不变）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { TOOL_FAILURE_KIND_ABORTED } from '@openliri/infra/utils/toolContract/ToolResult';
import type { TodoBlockData } from '@openliri/service/runtime/api/todo-types';
import { createPathGuard } from '@modules/query';
import type {
  ActResult,
  ReActEvent,
  ToolCallEntry,
  ToolResultEntry,
} from '@modules/query';
import type { QuestionData } from '@modules/runtime/api/CoreAPI.js';
import type { Message } from '@modules/session/types/message.js';
import type { ToolCall, ToolResult } from '@modules/session/types/tool.js';
import { getToolCallName } from '@modules/session/types/tool.js';
import { registerYieldFromResults } from '@modules/session/yield';
import { prepareToolResultsForContext } from '@modules/tools';
import type { ToolLoopContext, ToolLoopInput } from './ToolLoopRunner.js';
import {
  buildAbortedToolResult,
  buildExecutedToolResultEntry,
  createToolProgressQueue,
  recordSkippedToolCall,
  safeStringify,
  type ParallelBatchItem,
  type ToolResultPostProcess,
  type ToolResultPostProcessLoopState,
  type ToolRoundResults,
} from './toolResultPostProcess.js';
import { persistAssistantBeforeToolResults } from './toolOrderPersist.js';
import { resolveToolExecutionGroup } from './toolParallelExecution.js';
import { extractTodoData } from './services/ChatHelper';
import { saveApprovalSuspensionSnapshot } from './services/approvalSuspension';
import {
  shouldAsk as decisionGateCheck,
  isGateCancelled,
  type GateTier,
  type PendingOption,
} from './services/DecisionGate';
import {
  injectUserAnswers,
  registerPendingAnswer,
  suspendForQuestion,
  type AgentInteractionDeps,
} from './agentInteraction';
import { autoAnswerUnattended } from './interactionAutoApprove';
import {
  addPendingQuestion,
  recordAnswer,
  type NegotiationState,
} from './services/NegotiationState';
import type { ReadReuseCache } from './readReuseCache';
import type { StreamingLlm } from './streamingLlm.js';
import {
  buildPatchDecompositionPrompt,
  getMultiFilePatchWarden,
} from './multiFilePatchWarden';

const logger = getLogger('chat:reactToolLoop');

/** 工具轮执行所需的最小循环状态面（超集由 `ReActToolLoopState` 结构满足） */
export interface ToolActLoopState extends ToolResultPostProcessLoopState {
  /** 下一轮消息回填 / 读取复用判据共用（本段只读） */
  messages: Record<string, unknown>[];
}

/** `runToolActRound` 的宿主依赖（全部为实例引用或薄闭包；宿主状态在 run 期内可变） */
export interface ToolActHost {
  ctx: ToolLoopContext;
  input: ToolLoopInput;
  loopState: ToolActLoopState;
  pathGuard: ReturnType<typeof createPathGuard>;
  /** DecisionGate 门控强度（undefined ⇒ 门控未启用） */
  gateTier?: GateTier;
  /** 协商状态（null ⇒ 未启用协商引擎） */
  negotiationState: NegotiationState | null;
  toolResultPostProcess: ToolResultPostProcess;
  readReuse: ReadReuseCache;
  streamingLlm: StreamingLlm;
  /** assistant 消息"先落盘再写工具结果"的去重标记（每次回填后由本模块回写） */
  getOrderFlushedMessageId(): string | null;
  setOrderFlushedMessageId(id: string | null): void;
  /** 该会话是否仍有未过期的挂起交互（顺带清除过期条目） */
  hasPendingInteraction(): boolean;
  registerInteraction(tc: ToolCallEntry): {
    questionData: QuestionData;
    promise: Promise<string[]>;
  };
  interactionDeps(): AgentInteractionDeps;
  recordPendingTodo(todoData: TodoBlockData): void;
  emitProjection(message: Message): void;
  injectRepeatCallCorrection(calls: ToolCallEntry[]): void;
  /** #2911：注入软引导 steering（缺省跳过，不影响既有工具协议） */
  queueSteering?: (text: string, source: 'loop-guard') => void;
}

export async function* runToolActRound(
  calls: ToolCallEntry[],
  host: ToolActHost
): AsyncGenerator<ReActEvent, ActResult, unknown> {
  const {
    ctx,
    input,
    loopState,
    pathGuard,
    gateTier,
    negotiationState,
    toolResultPostProcess,
    readReuse,
    streamingLlm,
  } = host;
  loopState.toolTurnCount++;
  const results: ToolResultEntry[] = [];
  const processedResults: ToolRoundResults['processedResults'] = [];
  const roundResults: ToolRoundResults = { results, processedResults };
  // M3-T3.2（2026-08-31）：读类并发批次——isConcurrencySafe 工具批量并发执行，
  // 其余严格串行。遇到非并发安全工具或循环结束时 flush。
  const parallelBatch: ParallelBatchItem[] = [];
  // 2026-12-02：本轮共用进度队列——执行期边收边由 _pumpProgress 透传（完成后丢弃残留）。
  const progressQueue = createToolProgressQueue();

  try {
    // 4. 循环检测：对本轮工具调用预检（critical 中止，warning 记录）
    for (const tc of calls) {
      const detection = ctx.loopDetector.detect(tc.name, tc.input);
      if (detection.stuck && detection.level === 'critical') {
        loopState.loopDetected = {
          detector: detection.detector ?? 'unknown',
          message: detection.message ?? '未提供详情',
        };
        logger.warn('reactToolLoop:loop_detected', {
          sessionId: ctx.session.id,
          toolName: tc.name,
          detector: loopState.loopDetected.detector,
          message: loopState.loopDetected.message,
          turn: loopState.toolTurnCount,
        });
        return { results: [], allSucceeded: false, anyAborted: false };
      }
    }

    // L2（2026-09-06）：PathGuard 越界路径防护（对齐 batch 三守卫，TAORLoop.ts:938-951）。
    // 仅命中 deny 列表（.env/凭据/密钥/锁文件等）才拦截；无路径参数或未命中 → 放行，正常工具不受影响。
    //
    // 2026-10-07 修复（用户裁定「如果被拦截，可以跳过」）：原实现对任一命中即
    // `return { results: [], ... }` ⇒ **丢弃整批工具调用并终止本轮**，模型再无机会改用
    // 其它路径继续（表现为「被安全护栏拦一次，整个任务就死掉」）。
    // 现改为**按调用粒度跳过**：命中的调用在下方执行循环里回填为失败结果（PAIR-FILL 配对
    // 完整），同批其余调用照常执行、本轮继续；模型收到该失败结果后可自行改用允许的路径。
    // 护栏本身**不放宽**——被命中的调用始终不执行，只是不再牵连整批、不再终止本轮。
    const guardBlockedReasonById = new Map<string, string>();
    for (const tc of calls) {
      const pathCheck = pathGuard.checkToolCall(tc.name, tc.input);
      if (!pathCheck.allowed) {
        const reason = pathCheck.reason ?? '未知原因';
        guardBlockedReasonById.set(tc.id, reason);
        logger.warn('reactToolLoop:pathguard_blocked', {
          sessionId: ctx.session.id,
          toolName: tc.name,
          reason,
          turn: loopState.toolTurnCount,
        });
      }
    }
    host.setOrderFlushedMessageId(
      await persistAssistantBeforeToolResults(
        ctx,
        loopState.assistantMessage,
        host.getOrderFlushedMessageId()
      )
    );

    // P2-1（2026-11-04）：本轮工具执行计时起点（每轮汇总 `reactToolLoop:round summary` 用）
    const roundStart = Date.now();
    for (const tc of calls) {
      // LRO-09 步骤 1a：跳过结果的双写（results + processedResults）已抽到
      // `./toolRoundSkippedResult`（PAIR-FILL 说明见该模块头注释）。
      // 2026-10-07：PathGuard 命中的调用 ⇒ **仅跳过本次**（回填失败结果，配对完整），
      // 同批其余调用照常执行、本轮继续（详见上方 guardBlockedReasonById 注释）。
      const guardReason = guardBlockedReasonById.get(tc.id);
      if (guardReason) {
        recordSkippedToolCall(
          roundResults,
          tc,
          `路径被安全护栏拦截（本次调用未执行）：${guardReason}`,
          // LRO-09：护栏拦截 = 安全门（结构化依据），非模型输出无效
          'safety_blocked',
          // F6（2026-11-22）：机器可读拦截码
          { reason: 'path_guard_blocked' }
        );
        continue;
      }
      // DecisionGate 门控检查（设计方案 §5.3）：执行前检查是否需要用户确认
      if (gateTier) {
        const gateQuestion = decisionGateCheck(
          { toolName: tc.name, toolInput: tc.input },
          gateTier,
          'execute'
        );
        if (gateQuestion) {
          // 选项的结构化语义（CS02）：label 仅供展示，outcome 才是判定依据。
          // gateQuestion.options 缺省（confirm 类问题）时下发「继续 / 取消」兜底选项。
          const gateOptions: PendingOption[] = gateQuestion.options ?? [
            { label: '继续', outcome: 'continue' },
            { label: '取消', outcome: 'cancel' },
          ];
          const gateQuestionData: QuestionData = {
            questionId: gateQuestion.id,
            question: gateQuestion.question,
            header: '决策确认',
            options: gateOptions.map((o) => ({
              label: o.label,
              // 保留既有文案：显式选项统一用 rationale；兜底的「取消」用「跳过此操作」
              description:
                gateQuestion.options || o.outcome === 'continue'
                  ? gateQuestion.rationale
                  : '跳过此操作',
            })),
            multiSelect: false,
            questionType: gateQuestion.type,
          };
          if (host.hasPendingInteraction()) {
            logger.warn('reactToolLoop:gate_already_pending', {
              sessionId: ctx.session.id,
              toolName: tc.name,
            });
            recordSkippedToolCall(
              roundResults,
              tc,
              '已有待处理交互，决策门控被跳过'
            );
            continue;
          }
          const gatePromise = registerPendingAnswer(
            gateQuestion.id,
            host.interactionDeps()
          );
          logger.info('reactToolLoop:gate_question_emitted', {
            sessionId: ctx.session.id,
            toolCallId: tc.id,
            toolName: tc.name,
            questionId: gateQuestion.id,
            signalKind: gateQuestion.signal?.kind,
          });
          if (negotiationState) {
            addPendingQuestion(negotiationState, gateQuestion);
          }
          // S2（2026-12-11）：挂起原语单一化 —— 「落盘 + 下发 question + 心跳等待」
          // 收进 `agentInteraction.suspendForQuestion`，循环体只做委托（不再自带 while 转发）。
          // CS02：选项的结构化 outcome 一并落盘 —— 回放/审计据此重建「取消」判定，
          // 无需再对 label 做字面量匹配（事件日志即结构化事实源，用既有事件类型）。
          const gateWait = yield* suspendForQuestion(
            { questionData: gateQuestionData, promise: gatePromise },
            host.interactionDeps(),
            gateOptions.map((o) => o.outcome)
          );
          const gateAnswers =
            gateWait.kind === 'answered' ? gateWait.answers : undefined;
          if (negotiationState && gateAnswers) {
            recordAnswer(negotiationState, gateQuestion.id, gateAnswers);
          }
          // SESS-20（2026-12-20）：超时/中止不再记成「用户取消执行」，并标
          // failureKind='aborted'（classifyTurn 中性，不计 consecutiveInvalidTurns）
          // —— 与 B18（ask_user_question）同口径。
          if (gateWait.kind !== 'answered') {
            const expired = gateWait.kind === 'expired';
            logger.warn('reactToolLoop:gate_not_executed', {
              sessionId: ctx.session.id,
              toolName: tc.name,
              toolCallId: tc.id,
              waitKind: gateWait.kind,
            });
            recordSkippedToolCall(
              roundResults,
              tc,
              expired
                ? '决策确认等待已超时（未获回答），本次调用未执行'
                : '决策确认等待被中止，本次调用未执行',
              TOOL_FAILURE_KIND_ABORTED,
              {
                reason: expired
                  ? 'decision_gate_timeout'
                  : 'decision_gate_aborted',
              }
            );
            continue;
          }
          // CS02：判定依据选项的结构化 outcome（isGateCancelled），不再匹配 label 字面量
          if (isGateCancelled(gateOptions, gateAnswers)) {
            logger.info('reactToolLoop:gate_rejected', {
              sessionId: ctx.session.id,
              toolCallId: tc.id,
              toolName: tc.name,
            });
            recordSkippedToolCall(
              roundResults,
              tc,
              '用户取消执行',
              TOOL_FAILURE_KIND_ABORTED,
              { reason: 'user_cancelled' }
            );
            continue;
          }
        }
      }

      // 2. 交互恢复：等待用户答案（v3：yield question 穿透挂起链路）；U-02 无人值守下由 helper 注入答复并记审计
      const toolObj = ctx.toolRegistry.getTool(tc.name);
      const isRecovery =
        input.interactionContext &&
        calls.indexOf(tc) === input.interactionContext.interactionIdx;
      // B7（2026-11-09，设计稿 §5-4）：demand 会话问询预算用尽 ⇒ 代答；恢复态仍注入用户答案
      if (
        !autoAnswerUnattended(toolObj, tc, ctx.session, isRecovery) &&
        toolObj?.requiresUserInteraction?.()
      ) {
        if (isRecovery) {
          injectUserAnswers(tc, input.interactionContext!.userAnswers);
        } else {
          // 同轮多提问防护（v3）：Map 单槽不静默覆盖——构造 error result 保证 tool_end 闭环（避免 tool_start 卡片悬挂）
          // S4：判据处顺带清除过期条目（漏释放 ⇒ TTL 自愈，不永久死锁）
          if (host.hasPendingInteraction()) {
            logger.warn('reactToolLoop:interaction_already_pending', {
              sessionId: ctx.session.id,
              toolName: tc.name,
              toolCallId: tc.id,
            });
            recordSkippedToolCall(
              roundResults,
              tc,
              '已有待处理交互，本次提问被拒绝'
            );
            continue;
          }
          const { questionData, promise } = host.registerInteraction(tc);
          // 挂起前产出 question 事件（★ 穿透 generator 挂起链路的唯一通道）
          logger.info('reactToolLoop:interaction_question_emitted', {
            sessionId: ctx.session.id,
            toolCallId: tc.id,
            toolName: tc.name,
            questionId: questionData.questionId,
          });
          // P0 落盘缺口（2026-08-25）：assistant/question 落盘 + 心跳等待 —— 见挂起原语头注。
          // S2（2026-12-11）：原实现此处第二份 while 转发已收敛到 `suspendForQuestion`。
          const waitResult = yield* suspendForQuestion(
            { questionData, promise, toolCallId: tc.id },
            host.interactionDeps()
          );
          if (waitResult.kind !== 'answered') {
            // P0-3 / B18（2026-12-15）：提问超时/中止 ⇒ 跳过工具执行（不再以缺失
            // `_userAnswers` 执行并计入 tool_error/all-tools-failed），回填未执行终态。
            // failureKind='aborted' 在 classifyTurn 属中性（不计 invalid、不清零）。
            const expired = waitResult.kind === 'expired';
            logger.warn('reactToolLoop:interaction_not_executed', {
              sessionId: ctx.session.id,
              toolName: tc.name,
              toolCallId: tc.id,
              waitKind: waitResult.kind,
            });
            recordSkippedToolCall(
              roundResults,
              tc,
              expired
                ? '提问等待已超时（未获回答），本次调用未执行'
                : '提问等待被中止，本次调用未执行',
              TOOL_FAILURE_KIND_ABORTED,
              { reason: expired ? 'ask_user_timeout' : 'ask_user_aborted' }
            );
            continue;
          }
          injectUserAnswers(tc, waitResult.answers);
        }
      }

      // P0-4（2026-08-14）：工具执行事件同步触发 onToolCall（对齐 TAOR 路径 ChatManagerTAORAdapter）：
      // start 携带完整参数对象（不再截断）→ CoreAPIImpl.onToolCall 产出带参数的 tool_call chunk + "🔧 Running tool" 提示；
      // end 携带 ok/message/result → 产出 "✅/❌ Tool xxx completed" 提示 + toolResultCache 注入。
      // （参数显示另有事件流 tool_start 兜底，前端按 toolCallId 去重合并，不产生双卡片。）
      // 排查日志：日志内仍截断 200 字符，实际回调传完整对象。
      // 遗漏 3：safeStringify 防循环引用/BigInt 抛错中断整轮工具。
      const rawArgsJson = safeStringify(tc.input);
      // B 类可观测性缺口 ④（2026-10-25）：工具开始此前仅 DEBUG ⇒ 升 INFO（主链"开始→结束"全程可见）
      // P2-1（2026-11-04）：**每轮汇总**口径 —— 逐工具 start/end 降 debug（真机 47 430 条 / 22.5 MB），
      // 本轮结束由 `reactToolLoop:round summary` 一行承载（见循环尾部）。
      logger.debug('reactToolLoop:onToolCall start', {
        sessionId: ctx.session.id,
        toolName: tc.name,
        toolCallId: tc.id,
        argsLength: rawArgsJson.length,
        detail: rawArgsJson.slice(0, 200),
        onToolCallRegistered: !!ctx.onToolCall,
      });
      ctx.onToolCall?.('start', tc.name, tc.id, {
        args: tc.input,
      });

      // 2026-12-02：进度由 _pumpProgress 执行期实时透传（原实现结束后批量补发 ⇒ 滞后 + 残留）。
      // M3-T3.2（2026-08-31）：读类并发——isConcurrencySafe 工具入批次并发执行，
      // 其余严格串行（对齐 openworker _parallel_safe：low-risk 读并发、写/shell 独占）。
      // 并发工具 start 顺序保持调用顺序；结果落盘/检查点由 _flushParallelBatch 统一
      // 按序后处理（_postProcessToolResult），保证 tool/result 消息与检查点顺序一致。
      const executeRun = async (): Promise<ToolResult> => {
        // R4（2026-12-08）：同一文件未变更且上次结果仍在上下文 ⇒ 复用，不重复读盘。
        const reused = readReuse.tryReuse(tc, loopState.messages);
        if (reused) {
          // #2904/#2905：补充参数签名与分页字段，便于定位误复用
          const reusedArgs = tc.input ?? {};
          let argsKey = '';
          try {
            argsKey = JSON.stringify(reusedArgs);
          } catch {
            // @ignore-catch — argsKey 序列化失败仅回退空 key，不影响工具执行
            argsKey = '';
          }
          logger.info('reactToolLoop:read_reused', {
            sessionId: ctx.session.id,
            toolName: tc.name,
            basedOnCallId: reused.metadata['basedOnCallId'],
            argsKey,
            ...(reusedArgs['pageRange'] !== undefined
              ? { pageRange: reusedArgs['pageRange'] }
              : {}),
            ...(reusedArgs['page'] !== undefined
              ? { page: reusedArgs['page'] }
              : {}),
            ...(reusedArgs['offset'] !== undefined
              ? { offset: reusedArgs['offset'] }
              : {}),
            ...(reusedArgs['limit'] !== undefined
              ? { limit: reusedArgs['limit'] }
              : {}),
          });
          return reused;
        }
        const result = await ctx.executeTool(
          {
            id: tc.id,
            name: tc.name,
            arguments: tc.input,
            sessionId: ctx.session.id,
          },
          {
            useErrorHandler: true,
            onProgress: (p) => {
              const data = (p.data ?? {}) as { percentage?: number };
              if (typeof data.percentage === 'number') {
                progressQueue.push(tc.id, data.percentage);
              }
            },
          }
        );
        readReuse.record(tc, result);
        return result;
      };
      // S5（2026-12-12）：分组判据收敛到 `resolveToolExecutionGroup`（默认 exclusive，
      // 只按工具自声明的 `isConcurrencySafe` 放开为 parallel）。
      const executionGroup = resolveToolExecutionGroup(
        ctx.toolRegistry.getTool(tc.name),
        tc.input
      );
      if (executionGroup === 'parallel') {
        parallelBatch.push({
          tc,
          run: executeRun,
          remainingToolCalls: calls
            .filter((c) => c.id !== tc.id)
            .map((c) => ({
              id: c.id,
              name: c.name,
              arguments: c.input,
            })),
        });
        continue;
      }
      // 非并发安全：先 flush 前面已收集的并发批次（保持执行顺序），再串行执行
      yield* toolResultPostProcess._flushParallelBatch(
        parallelBatch,
        results,
        processedResults,
        progressQueue
      );
      // abort ⇒ 立即以"已中止"结果 fallback；进度在执行期实时透传（完成后残留丢弃）。
      const toolResult = yield* toolResultPostProcess._pumpProgress(
        toolResultPostProcess._raceToolAbort(executeRun, () =>
          buildAbortedToolResult(tc)
        ),
        progressQueue,
        // 2026-12-12：执行期心跳正文（工具名 + 已耗时），见 `_startToolRunHeartbeat`
        [tc.name]
      );

      // 遗漏 2（2026-08-14 复查）：审批等待态判定提前（原 L381 重复计算，现合并）。
      // 审批等待工具不触发 onToolCall('end')——否则 CoreAPIImpl 误发 "✅ Tool completed"、
      // 前端聚合把审批中工具计入 completed++（显示 "2/3 完成"），与 pendingApproval 徽标矛盾。
      const isPendingApproval =
        (toolResult as { result?: { pendingApproval?: boolean } })?.result
          ?.pendingApproval === true;

      const rawResultJson = safeStringify(toolResult.result);
      const resultMessage = toolResult.error
        ? `失败: ${toolResult.error.slice(0, 200)}`
        : `成功: ${rawResultJson.slice(0, 200)}`;
      // 排查锚点：工具执行结果默认可见。失败用 WARN（circuit_breaker 触发时必须能
      // 看到每轮失败原因），成功用 INFO（避免 DEBUG 默认不可见导致排查断链）。
      // 配合 PowerShellTool:execution_failed 等工具自身的失败日志定位根因。
      const toolStatus = toolResult.error ? 'failed' : 'success';
      if (toolResult.error) {
        logger.warn('reactToolLoop:onToolCall end', {
          sessionId: ctx.session.id,
          toolName: tc.name,
          toolCallId: tc.id,
          status: toolStatus,
          detail: resultMessage,
          onToolCallRegistered: !!ctx.onToolCall,
          pendingApproval: isPendingApproval,
        });
      } else {
        // P2-1（2026-11-04）：成功路径降 debug —— 每轮一行汇总见 `reactToolLoop:round summary`。
        logger.debug('reactToolLoop:onToolCall end', {
          sessionId: ctx.session.id,
          toolName: tc.name,
          toolCallId: tc.id,
          status: toolStatus,
          detail: resultMessage,
          onToolCallRegistered: !!ctx.onToolCall,
          pendingApproval: isPendingApproval,
        });
      }
      if (!isPendingApproval) {
        ctx.onToolCall?.('end', tc.name, tc.id, {
          ok: !toolResult.error,
          message: resultMessage,
          result: toolResult.result,
        });
      }

      // 工具结果注册表 + 循环检测记录 + 心跳进度数据（5）
      try {
        ctx.toolResultRegistry.storeResult(
          ctx.session.id,
          tc.id,
          tc.name,
          tc.input,
          { result: toolResult.result, error: toolResult.error },
          ctx.toolResultRegistry.getCurrentRound(ctx.session.id)
        );
        ctx.loopDetector.recordToolCallOutcome(
          tc.name,
          tc.input,
          toolResult.result,
          toolResult.error
        );
      } catch {
        // @ignore-catch — 结果注册/记录失败不影响已完成的工具执行
        // 注册/记录失败不影响执行
      }

      // B. 工具结果消息落盘（对齐旧类 _executeToolRound L673-680）
      // P1-4（2026-08-23）：metadata 携带 parentMessageId（= 归属 assistant 消息 id，G1/N6/A2），
      // convertMessage 的 tool 分支据此生成 tool/result.messageId。
      // T2.3（2026-08-23）：metadata 携带 callSeq（= tool_call 事件 seq，A1③ 闭环）——
      // streamMessageFlow 在写 assistant/tool_call 事件时填充 toolCallSeqMap，
      // convertMessage tool 分支据此直读生成 tool/result.callSeq，不再依赖 _toolCallSeqMap 回填。
      const toolResultMsg = ctx.messageService.createToolResultMessage(
        toolResult,
        {
          sessionId: ctx.session.id,
          metadata: {
            ...(toolResult.metadata as Record<string, unknown> | undefined),
            parentMessageId:
              loopState.assistantMessage?.id ??
              streamingLlm.activeToolRoundMessageId(),
            ...(ctx.toolCallSeqMap?.has(tc.id)
              ? { callSeq: ctx.toolCallSeqMap.get(tc.id) }
              : {}),
          },
        }
      );
      host.emitProjection(toolResultMsg);
      // P3-6（2026-09-02）：文件产出循环检测（串行路径——非并发安全工具走此处）
      toolResultPostProcess._detectFileWriteLoop(tc);

      // G. 流式检查点（对齐旧类 L707-724）：断点续跑依赖此数据
      if (!loopState.completedToolNames.includes(tc.name)) {
        loopState.completedToolNames.push(tc.name);
      }
      loopState.totalCompletedToolCount++;
      if (!isPendingApproval) {
        loopState.completedToolCallIds.push(tc.id);
      }
      try {
        await ctx.streamingCheckpoint.onToolCompleted({
          newMessagesSinceLastCheckpoint: [
            loopState.assistantMessage,
            toolResultMsg,
          ],
          messagesSnapshot: ctx.session.messages.slice(),
          currentToolCalls: calls
            .filter((c) => c.id !== tc.id)
            .map((c) => ({
              id: c.id,
              name: c.name,
              arguments: c.input,
            })),
          completedToolCallIds: [...loopState.completedToolCallIds],
          generatorState: {
            toolTurnCount: loopState.toolTurnCount,
            llmCallCount: loopState.llmCallCount,
          },
          metadata: { model: ctx.options?.model },
          sessionState: ctx.session.state,
        });
      } catch {
        // 流式检查点失败不影响执行（@ignore-catch）
      }

      results.push(buildExecutedToolResultEntry(tc, toolResult));
      // todo chunk 数据：工具结果含 _todoData 时收集（对齐旧类 _executeToolRound extractTodoData）
      const todoData = extractTodoData(toolResult);
      if (todoData) {
        host.recordPendingTodo(todoData);
      }
      processedResults.push({
        normalizedToolCall: {
          id: tc.id,
          name: tc.name,
          arguments: tc.input,
        },
        result: toolResult,
      });
    }

    // M3-T3.2：循环结束 flush 剩余并发批次（并发安全工具的统一后处理）
    yield* toolResultPostProcess._flushParallelBatch(
      parallelBatch,
      results,
      processedResults,
      progressQueue
    );

    // P2-1（2026-11-04）：**每轮汇总**一行 —— 替代逐工具 `onToolCall start/end` 的 INFO 放大
    //（真机 47 430 条 / 22.5 MB）；失败细节仍在 `onToolCall end`（warn）与工具自身日志里。
    if (results.length > 0) {
      const failed = results.filter((r) => r.status === 'error').length;
      logger.info('reactToolLoop:round summary', {
        sessionId: ctx.session.id,
        round: loopState.toolTurnCount,
        toolCount: results.length,
        success: results.length - failed,
        failed,
        roundElapsedMs: Date.now() - roundStart,
        toolNames: results.map((r) => r.name),
        onToolCallRegistered: !!ctx.onToolCall,
      });
    }

    // C. 下一轮消息回填（对齐旧类 L406-411）+ 轮次推进 + unifiedTracker（L413-419）
    // 2026-08-31 工具结果二级防御：超限结果落盘 + 路径引用（防 822KB 工具结果
    // 全量进上下文 OOM），单轮聚合超限 spill（对标 hermes tool_result_storage）
    if (processedResults.length > 0) {
      await prepareToolResultsForContext(processedResults);
    }
    // 下一轮消息回填：assistantMessage 为空时（A-path 首轮主回复消息未挂到
    // loopState 等场景）构造占位 assistant 消息，保证工具结果一定拼入下一轮请求——
    // 否则模型看不到工具结果会重复调用同一工具（实测 iter1 inputTokens 与主回复
    // 完全相同 8398，工具结果未回喂）。
    const assistantMsgForRound =
      loopState.assistantMessage ??
      ({
        id:
          streamingLlm.activeToolRoundMessageId() ||
          `msg-round-${loopState.toolTurnCount}`,
        role: 'assistant',
        content: '',
      } as unknown as Message);
    loopState.messages = ctx.buildToolRoundMessages(
      loopState.messages,
      assistantMsgForRound,
      calls.map((c) => ({
        id: c.id,
        name: c.name,
        arguments: c.input,
      })),
      processedResults as Array<{
        normalizedToolCall: ToolCall;
        result: ToolResult;
      }>
    );
    // #2911：单轮多文件改动 warden —— 达到阈值时软引导模型先给出原子 patch 分解自述
    try {
      const warden = getMultiFilePatchWarden(loopState);
      warden.beginTurn(loopState.toolTurnCount);
      let wardenFiles: string[] | null = null;
      for (const tc of calls) {
        const resultEntry = results.find((r) => r.toolCallId === tc.id);
        if (resultEntry?.status === 'error') continue;
        const status = warden.record(
          tc.name,
          tc.input ?? {},
          loopState.toolTurnCount
        );
        if (status.triggered) wardenFiles = status.files;
      }
      if (wardenFiles) {
        const prompt = buildPatchDecompositionPrompt(wardenFiles);
        host.queueSteering?.(prompt, 'loop-guard');
        logger.warn('reactToolLoop:multi_file_patch_warden', {
          sessionId: ctx.session.id,
          round: loopState.toolTurnCount,
          files: wardenFiles,
          threshold: wardenFiles.length,
        });
      }
    } catch {
      // @ignore-catch — warden 属软引导，失败不中断工具轮
      // warden 属软引导，失败不得中断工具轮
    }
    // P2-3（2026-09-02）：同工具同参数重复调用纠偏——注入必须放在
    // buildToolRoundMessages 之后（保证消息顺序：tool_calls → tool 结果 → 纠偏指令）
    host.injectRepeatCallCorrection(calls);
    ctx.toolResultRegistry.nextRound(ctx.session.id);
    ctx.unifiedTracker.resetStreamTokens(ctx.session.id);
    const model = ctx.options?.model as string | undefined;
    if (model) {
      await ctx.unifiedTracker.updateBaselineForRound(
        loopState.messages as unknown as Record<string, unknown>[],
        model,
        ctx.session.id
      );
    }

    // 阶段 A（A1-d）：成功 yield ⇒ 登记等待 + 标记让出本轮。
    // 判定/登记逻辑与 batch 路径（TAORLoop）共用同一实现（见 N-28 修复）。
    const yieldedEntry = registerYieldFromResults(results, ctx.session.id);
    if (yieldedEntry) {
      logger.info('reactToolLoop:yielded', {
        sessionId: ctx.session.id,
        toolCallId: yieldedEntry.toolCallId,
      });
    }

    return {
      results,
      allSucceeded: results.every((r) => r.status === 'success'),
      // L2（2026-09-17）：中止标志由真实信号/结果派生——原硬编码 false，会话中止时
      // （_raceToolAbort fallback / 串行跳过）工具会被上报为全成功
      anyAborted:
        !!ctx.abortSignal?.aborted ||
        results.some((r) => r.status === 'aborted' || r.status === 'timeout'),
      // 注意：`registerYieldFromResults` 未命中时返回 **null**（非 undefined）
      yielded: yieldedEntry !== null,
      // 审批收尾判据（P0-2/CS02）；S2-b-1：命中时保存挂起快照（开关关 ⇒ 零行为）。
      awaitingApproval: saveApprovalSuspensionSnapshot(
        ctx.session.id,
        loopState,
        ctx.toolCallSeqMap,
        processedResults
      ),
    };
  } finally {
    // 2026-11-06（审批根因簇 P0-2）：等待审批的调用**不是**孤儿——它已落
    // `tool/result`（awaiting_approval）且会在批准后被 resumeStream 重放。
    // 若在此补发 `tool/canceled`，事件侧会把它标记为"已答"（answered），
    // reboot 恢复将永不重放（这正是"批准后什么都没发生"的另一半根因）。
    const awaitingApprovalIds = new Set(
      processedResults
        .filter(
          (pr) =>
            (pr.result as { result?: { pendingApproval?: unknown } })?.result
              ?.pendingApproval === true
        )
        .map((pr) => pr.normalizedToolCall.id)
    );
    // B-2（2026-08-23）：工具调用未完成终态补发——已写 tool_call 事件
    // （toolCallSeqMap 有记录）但未完成的工具，补发 tool/canceled，保证事件流
    // 有完整终态（回放/日志不再把"已放弃"误显示为"进行中"；ask_user_question
    // 等交互挂起同样覆盖）。
    try {
      for (const tc of calls) {
        if (loopState.completedToolCallIds.includes(tc.id)) continue;
        if (awaitingApprovalIds.has(tc.id)) continue; // 等待审批 ⇒ 保留待重放
        if (!ctx.toolCallSeqMap?.has(tc.id)) continue; // 未发 tool_call 事件
        await streamingLlm.appendStreamEvent('tool/canceled', {
          toolCallId: tc.id,
          callSeq: ctx.toolCallSeqMap.get(tc.id) ?? 0,
          reason: '工具调用未完成（工具循环结束/中止）',
        });
      }
    } catch (e) {
      // M1-INV②（2026-08-31）：补发失败会留下"无终态"的孤儿 tool_call
      // （前端 progress 永久悬挂、回放误显示进行中），必须可观测。
      logger.warn('reactToolLoop:tool/canceled 孤儿补发失败', {
        sessionId: ctx.session.id,
        pendingCalls: calls.filter(
          (tc) => !loopState.completedToolCallIds.includes(tc.id)
        ).length,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
}
