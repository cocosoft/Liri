import type { ParsedToolCall } from '@modules/ai';
import { estimateMessagesTokens } from '@modules/ai';
import { SimpleMutex } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import type { Message } from '@modules/session/types/message.js';
import type { LiriEvent } from '@modules/session/types/events';
// S0（2026-12-11）：循环体只 emit 投影事件
import type { MessageProjectionEvent } from './messageProjection';
// P1（2026-11-04）：恢复路径的轮次上限同样按会话 chatMode 放大
import { resolveChatModeToolTurns } from '../loopTurnLimits.js';
import type { ToolResult } from '@modules/session/types/tool.js';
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
import { TRANSIENT_AWAITING_APPROVAL } from '../services/ToolExecutionService';
// 2026-12-11（单一判定点）：`turn/end.finishReason` 的唯一映射入口
import { decideTurnEnd } from '../services/turnRuntime';
import { closeSupersededTurnsBeforeNewTurn } from '../services/turnOwnership';
import {
  assertCriticalEventWritten,
  CriticalEventWriteError,
} from '../services/criticalEventBarrier';
import {
  resolveSuspendedTurnForApproval,
  resolveToolCallTurns,
  type ApprovalResumeBinding,
} from './approvalBinding';
// 2026-12-21：续跑工具轮消费的 todo 必须落 assistant/todo 事件（与流式主路径同源），
// 否则审批续跑后的 todo_write 完成态不会进入事件日志，前端任务卡永远停在旧进度。
import { buildTodoEventData } from '../orchestrator/streamMessageHelpers';
import { appendReplayResultsWithoutDuplicateAssistant } from './resumeMessageOrder.js';
import { stripThinkResponseTags } from '../services/context/thinkTags';
import { repairImageUrls } from '../services/ChatHelper';
import { stripBareExploration } from '../services/bareExplorationStripper';

const logger = getLogger('chat:manager');
import {
  persistResumeFinalMessage,
  buildResumeLoopOptions,
} from './streamResumeSupport';
import type {
  ResumeExecuteToolOptions,
  ResumeSessionMachine,
  StreamResumeDeps,
} from './streamResumeSupport';
import { prepareResumeSetup } from './streamResumeSetup';
export { buildResumeLoopOptions } from './streamResumeSupport';
export type {
  ResumeExecuteToolOptions,
  ResumeSessionMachine,
  StreamResumeDeps,
} from './streamResumeSupport';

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
    const previousAbortController = deps.sessionAbortControllers.get(sessionId);
    try {
      let resumeSetup;
      try {
        resumeSetup = yield* prepareResumeSetup(deps, sessionId);
      } catch (setupErr) {
        // 续跑准备阶段（创建 controller 之后）抛错：回收本次新建 controller，避免永久 streaming
        const current = deps.sessionAbortControllers.get(sessionId);
        if (current && current !== previousAbortController) {
          deps.sessionAbortControllers.delete(sessionId);
        }
        throw setupErr;
      }
      if (resumeSetup.kind === 'done') return resumeSetup.message;
      const {
        streamingCheckpoint,
        resumeEvents,
        session,
        suspensionProbe,
        orderedApiMessages,
        sessionModel,
        activeClient,
        toolDefinitions,
        accumulatedContent,
        remainingToolCalls,
        generatorState,
      } = resumeSetup;
      machineStarted = resumeSetup.machineStarted;
      streamAbortController = resumeSetup.streamAbortController;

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
        ) => {
          const base = msgs as Record<string, unknown>[];
          const built = deps.buildToolRoundMessages(
            base,
            am,
            tcs as ParsedToolCall[],
            prs as Array<{
              normalizedToolCall: ParsedToolCall;
              result: ToolResult;
            }>
          );
          // #2823：重放调用的声明已在历史 assistant 中，禁止重复追加声明；结果按声明顺序归位。
          return appendReplayResultsWithoutDuplicateAssistant(
            base,
            built,
            (tcs as ParsedToolCall[]).map((tc) => tc.id)
          ) as Record<string, unknown>[];
        },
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
