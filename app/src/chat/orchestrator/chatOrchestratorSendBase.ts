// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatOrchestrator 非流式发送基类（自 ChatOrchestrator.ts 按职责拆分）。
 *
 * 承载 sendMessage 编排主流程；辅助方法由 ChatOrchestrator 子类实现。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { expandPromptCommand, mergeRuntimeNote } from './promptCommand.js';
import { withTurnBudget } from '../services/ChatHelper.js';
import {
  filterToolSchemasByChatMode,
  resolveChatModePolicy,
} from '../chatModePolicy.js';
import { guardFinalOutput } from '../finalOutputGuard.js';
import {
  SYSTEM_ABORTED_SUFFIX,
  USER_ABORTED_SUFFIX,
  buildEmptyReplyFallback,
  buildTaorTerminalNotice,
  hasVisibleAssistantText,
  isEmptyOutputFallbackMessage,
  shouldSuppressUserAbortNotice,
} from '../terminationOutput.js';
import { ensureAwaitingApprovalNotice } from './awaitingApprovalNotice.js';
import { toToolCallDeclarations } from '../utils/toolCallDeclarations.js';
import { countTurnToolCalls } from '../utils/messages.js';
import {
  GET_TOOL_RESULT_TOOL,
  LIST_TOOL_CALLS_TOOL,
} from '../manager/toolDefinitions.js';
import {
  lintMermaidBlocks,
  formatMermaidIssues,
} from '@openliri/infra/utils/mermaidLint';
import { renderGoalTemplate } from '@openliri/infra/constants/goalTemplates';
import { createFragment, renderFragment } from '@modules/context';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { isAbortReason } from '@openliri/infra/error/abortReason';
import { getOutputGuardRegistry } from '@openliri/infra/security/outputGuardRegistry';
import { SimpleMutex } from '@openliri/kernel';
import {
  appendOutputGuardAudit,
  notifyOutputGuardResult,
} from '../outputGuards/index.js';
import { getResourceGovernor } from '@modules/resourceGovernor';
import { DEFAULT_REQUEST_PRIORITY } from '@modules/types/requestPriority';
import type { ToolAwareClient } from '@modules/ai';
import type { ToolRegistry } from '@modules/tools';
import type {
  ChatMessage,
  ChatResponse,
  ToolDefinition,
  ParsedToolCall,
} from '@modules/ai';
import type {
  ChatStreamChunk,
  QuestionData,
} from '@modules/runtime/api/CoreAPI.js';
import { compactionOrchestrator } from '@modules/context';
import { commitCompactionToSession } from './compactionCommit.js';
import { isEstopEngaged } from '@openliri/infra/runtimeHost';
import { STATUS_TYPE } from '@shared/types';
import {
  admissionSourceFromEntry,
  assertSessionAdmissible,
  inspectSessionAdmission,
  isBackgroundAdmissionSource,
} from '../services/sessionAdmission.js';
import {
  TurnLivenessWatchdog,
  resolveLivenessTimeout,
  resolveLivenessPoll,
  resolveStreamHeartbeatMs,
  type LivenessSnapshot,
} from '@modules/chat/services/TurnLivenessWatchdog';
import type {
  Message,
  SendMessageOptions,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { LiriEvent } from '@modules/session/types/events.js';
import type { EventLogQuery } from '@modules/session';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ToolResult } from '@modules/session/types/tool.js';
import type { SessionLifecycleManager } from '../services/SessionLifecycleManager.js';
import type { SessionCurrentIdPort } from '../services/SessionLifecycleManager.js';
import type { MessageService } from '../services/MessageService.js';
import type { UnifiedTokenTracker } from '@modules/tokenBudget';
import type { ImageContextService } from '../services/ImageContextService.js';
import type { HookChainManager } from '@modules/hooks';
import type { StreamingAutoCheckpoint } from '../services/StreamingAutoCheckpoint.js';
import type { MaxOutputRetryState } from '@modules/ai';
import type { DegradationState } from '@modules/ai';
import type { SessionMemoryManager } from '../services/SessionMemoryManager.js';
import type { SessionSummarizer } from '../services/SessionSummarizer.js';
import type { PdcaLauncher } from '../launchers/PdcaLauncher.js';
import type { Span } from '@opentelemetry/api';
import { securityService } from '../services/SecurityService.js';
import { recursivelySanitizeUnicode } from '@openliri/infra/utils/sanitization';
import { SensitiveErrorType } from '@openliri/infra/security';
import type { SessionCheckpointService } from '../services/SessionCheckpointService.js';
import type { ChatManagerTAORContext } from '@modules/query';
import type { LoopDetector } from '@modules/query';
import {
  beginTurn,
  endTurn,
  resolveTurnFinishReason,
  TURN_FINISH_REASONS,
} from '../services/turnRuntime.js';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import { createScopedStreamHost } from './scopedStreamHost';
import {
  advanceSessionEpoch,
  createExecutionScope,
  withActiveExecutionScope,
} from '../manager/sessionExecutionScope';
import type { SendMessageContext } from './sendMessageFlow.js';
import type { ChatOrchestratorDeps } from './ChatOrchestrator';
import { ChatOrchestratorCommandBase } from './chatOrchestratorCommandBase';

const logger = getLogger('chat:orchestrator');

export abstract class ChatOrchestratorSendBase extends ChatOrchestratorCommandBase {
  constructor(deps: ChatOrchestratorDeps) {
    super(deps.host);
  }
  protected abstract _applyPreMessageHooks(
    session: ChatSession,
    content: string
  ): Promise<string>;
  protected abstract _prepareOutgoingUserMessage(
    session: ChatSession,
    safeContent: string,
    options?: SendMessageOptions
  ): Message;
  protected abstract _assembleSendTurnTools(
    ctx: SendMessageContext,
    session: ChatSession
  ): Promise<void>;
  protected abstract _guardNoToolFinalOutput(
    ctx: SendMessageContext,
    session: ChatSession,
    response: ChatResponse,
    assistantMessage: Message,
    activeClient: ToolAwareClient,
    invokeLlm: typeof import('./sendMessageFlow.js').invokeLlm
  ): Promise<void>;
  protected abstract _seedTAORPendingToolCalls(
    taorLoop: {
      seedPendingToolCalls(
        calls: Array<{
          id: string;
          name: string;
          input: Record<string, unknown>;
        }>
      ): void;
    },
    toolCalls: ParsedToolCall[]
  ): void;
  protected abstract _toTaorMessages(
    apiMessages: Record<string, unknown>[]
  ): ChatMessage[];
  protected abstract _bridgeTaorAbort(
    taorLoop: { abort(saveCheckpoint?: boolean): Promise<void> },
    turnAbort: AbortController | undefined
  ): () => void;

  /**
   * 发送消息（非流式）— 主编排
   * 委托 sendMessageFlow 的阶段函数完成消息构建/压缩/LLM 调用/工具循环。
   */
  async sendMessage(
    content: string,
    options?: SendMessageOptions
  ): Promise<Message> {
    // 清理用户输入 + 脱敏（与原 sendMessage 行为一致）
    let safeContent = recursivelySanitizeUnicode(content) as string;
    const { validateInput, sanitize } = securityService;
    const validationResult = validateInput(safeContent);
    if (!validationResult.valid) {
      logger.warn('用户输入包含敏感数据，已自动脱敏处理', {
        module: 'chat:manager',
        action: 'sendMessage',
      });
      safeContent = sanitize(safeContent);
      securityService.logSecurityError({
        type: SensitiveErrorType.SENSITIVE_DATA_DETECTED,
        message: '用户输入包含敏感数据，已自动脱敏处理',
      });
    }

    // 检查是否是命令
    if (safeContent.startsWith('/')) {
      const expanded = await this._expandPromptCommand(safeContent);
      if (expanded === null) {
        return this._handleCommand(safeContent, options);
      }
      // prompt 型命令：本轮**不短路**，展开后的提示词作为运行时补充随请求注入；
      // 用户消息仍是用户敲的那条 `/security-review`（落库/回显不变）。
      options = {
        ...options,
        runtimeSystemNote: mergeRuntimeNote(
          options?.runtimeSystemNote,
          expanded
        ),
      };
    }

    // 获取或创建会话
    const sessionId = options?.sessionId || this.host.currentSessionIdRef.get();
    if (!sessionId) {
      // 缺 `session_id` 属**客户端输入错误**（不是服务端故障）：HTTP 边界据此回 400，
      // 而非 500。台账 2026-10-27 §10。
      throw new AppError(
        'No session id provided',
        ErrorCategory.VALIDATION,
        ErrorSeverity.HIGH,
        'MISSING_SESSION_ID'
      );
    }

    // P3-4（2026-09-02）：全局急停——暂停新消息（不杀进行中的，对标 Hermes estop）
    if (isEstopEngaged()) {
      throw new Error(
        '系统已进入全局暂停（ESTOP）。请先解除暂停后再发送新消息。'
      );
    }

    // P3-5（2026-09-02）：空闲降载监控——惰性启动 + 新消息视为 inbound 活动
    void this._ensureIdleScaleMonitor();
    this.idleScaleMonitor?.poke();
    const session = await this.host.sessionLifecycle.getOrLoadSession(
      sessionId,
      options?.metadata
    );
    if (!session) {
      throw new Error('No session found or created');
    }

    // 会话准入闸门：后台来源（系统续跑/自唤醒/计划续跑/内部任务）在有待审批卡时不得进入
    const sendSource = admissionSourceFromEntry(options);
    if (isBackgroundAdmissionSource(sendSource)) {
      await assertSessionAdmissible(session.id, sendSource);
    }

    // #4（2026-11-15，`.trae/specs/self-verify-turn-surface.md` §3.2）：**轮首**验证线路判定
    // （与流式入口同一实现；门控默认关 ⇒ 不建循环，命中意图时落 `turn_dispatch` 决策）
    this.host.applyVerifyRecipeForTurn?.(session.id, safeContent);

    // Session Mutex
    let mutex = this.host.sessionMutexes.get(sessionId);
    if (!mutex) {
      mutex = new SimpleMutex();
      this.host.sessionMutexes.set(sessionId, mutex);
    }

    // P17（2026-09-01）：会话级锁被占用 → 快速失败（友好提示），不等 30s acquire timeout。
    // 实测：长任务（工具循环 375 秒，如信息收集+生成 HTML）持锁期间，同会话重复请求
    // （前端重发/用户再发送）会等满 30s 后抛 "SimpleMutex: acquire timeout after 30000ms"，
    // 前端看到的是原始错误且无反馈。改为立即返回可读提示（chatStream 转 error chunk 透传）。
    // 2026-10-19（CI 修复）：判据由"持有时长 > 0"改为"锁被持有" —— 后者与时钟分辨率无关。
    // 原判据在 acquire 与本次判定落在同一毫秒时恒为 0 ⇒ 放行后等满 30s（macOS 实测超时）。
    if (mutex.isLocked()) {
      const heldSec = Math.round(mutex.getHeldDurationMs() / 1000);
      throw new Error(
        `上一条回复仍在生成中（已执行约 ${heldSec} 秒，可能是长任务或工具调用）。请等待其完成，或点击"停止"后再发送新消息。`
      );
    }

    // A5（2026-10-05）：准入登记（非流式路径；开关关闭时治理器内部 no-op）
    // P26-1 §9.4（D7=b）：超限且无可抢占候选 ⇒ 排队等待名额（超时 = D12「告警 + 放行」）
    await getResourceGovernor().acquire({
      sessionId: session.id,
      priority: options?.priority ?? DEFAULT_REQUEST_PRIORITY,
    });

    // 2026-11-09：非流式也登记**本轮**取消源。此前只有流式路径往
    // `_sessionAbortControllers` 放 controller ⇒ 非流式工具取不到会话级 signal
    //（`ToolExecutionService` 明确拒绝伪造"没人 abort 的 controller"），客户端断开 /
    // 看门狗中止都无法传导到工具内部。在互斥体内登记，已被在途流式占用时不覆盖。
    let turnAbort: AbortController | undefined;

    const sendPromise = mutex.run(async () => {
      // 非流式发送同样视为新执行代次：激活作用域，确保其消息持久化/投影写入
      // 受统一执行作用域保护，并在结束时释放活动作用域
      advanceSessionEpoch(session.id);
      const sendScope = createExecutionScope(session.id, 'send');
      return withActiveExecutionScope(sendScope, async () => {
        if (!this.host.sessionAbortControllers.has(session.id)) {
          turnAbort = new AbortController();
          this.host.sessionAbortControllers.set(session.id, turnAbort);
        }
        // hook 前置 + 用户消息准备
        // P2-7（2026-11-10）：两段**纯搬运**到私有方法 —— `mutex.run` 回调的圈复杂度原为 102
        // （`lint:complexity` ≥100 棘轮离群），提取后回到阈值内；行为逐字不变。
        safeContent = await this._applyPreMessageHooks(session, safeContent);
        const userMessage = this._prepareOutgoingUserMessage(
          session,
          safeContent,
          options
        );

        this.host.getSessionMachine(session.id).start('sendMessage');

        const { getOTelTracing } = await import('@openliri/infra/monitoring');
        const sendSpan = getOTelTracing().startSpanSafe('chat.sendMessage', {
          'session.id': session.id,
        });

        let response: import('@modules/ai').ChatResponse;
        let assistantMessage: Message;
        /**
         * 2026-12-11：状态机收尾理由**按实际结果**给出。
         *
         * 此前 `finally` 一律 `finish('sendMessage完成')` —— 异常/降级路径也会被审计成"完成"，
         * 与同轮已写的错误正文自相矛盾（和流式侧 `yielded` 记"本轮完成"同源）。
         * 目标态不变（仍是 `idle`），只让转移审计的理由如实。
         */
        let machineFinishReason = 'sendMessage完成';
        try {
          if (!this.host.getLLMClient()) {
            throw new Error('LLM client not initialized');
          }
          const activeClient = this.host.getClientForModel(options?.model);
          // BUG-C 第二轮复验（2026-10-27 14:07Z）：**非流式**同样归一出预算 —— 此前仅流式
          // `runStreamMessage` 走了 `withTurnBudget`，非流式 + TAOR 的 `outputTokens` 仍恒为
          // 4096（实测 deepseek-v4-pro）。`sendOptions` 同时供 `ctx.options`（invokeLlm 透传给
          // provider）与 TAOR 上下文（首轮 callModel 的 `...options`）使用。
          const sendOptions = await withTurnBudget(options, activeClient);

          // 构建编排上下文 + 阶段管线
          const {
            prepareApiMessages,
            assembleSystemPrompt,
            loadSharedContext,
            compactContext,
            invokeLlm,
            buildAssistantMessage,
            notifyUsage,
            validateOutputPaths,
            shouldRunPlan,
          } = await import('./sendMessageFlow.js');
          const ctx = {
            host: this.host,
            content: safeContent,
            // BUG-C：带有效输出预算的副本（invokeLlm 会 `...options` 传给 provider）
            options: sendOptions,
            session,
            sessionId: session.id,
            apiMessages: [] as Record<string, unknown>[],
            toolDefinitions: [] as ToolDefinition[],
          };

          // 阶段 1: 构建 API 消息
          ctx.apiMessages = await prepareApiMessages(ctx);

          // 工具定义（P1，2026-11-04）：按会话 `metadata.chatMode` 过滤工具集 ——
          // 目前只有 `creative` 做减法（去掉终端类工具）。缺失/脏值 ⇒ auto（零行为变更）。
          // T3（2026-11-17）：整块**原样搬运**到 `_assembleSendTurnTools`（圈复杂度外移）。
          await this._assembleSendTurnTools(ctx, session);

          // 阶段 2: 系统提示
          await assembleSystemPrompt(ctx);

          // 阶段 3: 共享上下文
          await loadSharedContext(ctx);

          // 阶段 4: 上下文压缩
          await compactContext(ctx);

          // 进度通知
          options?.onProgress?.({
            stage: 'analyzing',
            message: '正在分析问题...',
          });

          // 阶段 5: LLM 调用
          const { response: llmResponse, llmStartTime } = await invokeLlm(
            ctx,
            activeClient
          );
          response = llmResponse;

          // 阶段 6: 构建助手消息 + 持久化
          assistantMessage = buildAssistantMessage(ctx, response);

          // 路径幻觉校验（dry-run）
          await validateOutputPaths(ctx, assistantMessage.content as string);

          // P0-1② 覆盖面补齐（2026-10-04）：**无工具回合**的终稿 mermaid 校验。
          // 非流式：返回值尚未交给调用方 ⇒ 可直接替换，无需 supersede。
          // 有工具回合仍由工具循环内的原钩子负责（本条不介入）。
          // T3（2026-11-17）：整块**原样搬运**到 `_guardNoToolFinalOutput`（圈复杂度外移）。
          await this._guardNoToolFinalOutput(
            ctx,
            session,
            response,
            assistantMessage,
            activeClient,
            invokeLlm
          );

          // 阶段 7: 用量通知
          notifyUsage(ctx, response, Date.now() - llmStartTime);

          // 项1（会话排查 2026-08-13）：非流式发送完成后的后台预压缩——压缩结果写回
          // 会话，下一轮窗口更小。fire-and-forget 不阻塞本轮；长度守卫防覆盖
          // （若后续工具循环新增消息则放弃写回，安全）。
          void compactionOrchestrator
            .compactSessionInBackground(
              () => session.messages as unknown as ChatMessage[],
              (messages) => {
                session.messages =
                  messages as unknown as typeof session.messages;
              },
              { model: options?.model || '', sessionId: session.id },
              {
                commit: async (before, after, envelope) =>
                  (
                    await commitCompactionToSession({
                      host: this.host,
                      session,
                      beforeMessages: before,
                      afterMessages: after,
                      summaryEnvelope: envelope,
                    })
                  ).committed,
              }
            )
            .catch((err) =>
              logger.warn('compaction:bg_failed', {
                sessionId: session.id,
                error: err instanceof Error ? err.message : String(err),
              })
            );

          // 触发 ChatPostMessage Hook
          await this.host.hookChainManager.execute('chat', {
            event: 'chat.post-message',
            data: { message: safeContent, response, sessionId: session.id },
            sessionId: session.id,
          });

          // 工具调用 — TAORLoop / 降级路径
          if (response.tool_calls && response.tool_calls.length > 0) {
            if (this.host.shouldUseTAORLoop(session.id)) {
              logger.info('sendMessage 委托 TAORLoop 编排工具调用循环', {
                sessionId: session.id,
                toolCalls: response.tool_calls.length,
                toolNames: response.tool_calls.map((tc) => tc.name),
              });
              // P0-1 修复（2026-08-20 渠道排查）：invokeLlm 的响应（含 tool_calls）未写回
              // ctx.apiMessages 时，TAORLoop 拿到的上下文缺失"本轮已决定调用工具"的 assistant 消息。
              //
              // N-42 补正（2026-09-20，实测定位）：**仅补消息并不等于"从 ACT 续跑"** —— 骨架
              // （`ReActLoop.run`）只有 REASON→ACT 单一入口，首轮仍会调 LLM，于是把"带未答
              // tool_call 的历史"发给模型：`MessageProjector.repairToolResultPairing` 会为防
              // provider 400 注入 `[result truncated]` 占位 ⇒ 模型据**伪结果**直接作答 ⇒
              // `turns:1 completed`、**工具从未执行**（各渠道"只回一次 + 动作不执行"根因；
              // `sessions_yield` 被占位后既不执行也不登记）。故此处**两件事都要做**：
              // ① 补入 assistant 消息（供后续 tool 结果配对）；② 下方 `seedPendingToolCalls()`
              // 把该批调用显式作为**首轮 ACT**，绕过首轮 REASON。
              const assistantTurnMessage: Record<string, unknown> = {
                role: 'assistant',
                content: response.content ?? '',
                // 2026-11-20（残留 2）：统一为 `{type:'function',function:{…}}` 声明形状（CS01 归一化）——
                // 原先直接透传 `{id,name,arguments}` 扁平形，与流式/落盘侧的嵌套形并存，
                // 下游须同时兼容两形（见 ChatManagerTAORAdapter.fingerprintOf 的"两形状"注释）。
                tool_calls: toToolCallDeclarations(response.tool_calls),
              };
              ctx.apiMessages.push(assistantTurnMessage);
              logger.info('sendMessage 第一响应已补入 TAOR 上下文', {
                sessionId: session.id,
                appendedRole: 'assistant',
                hasToolCalls: true,
                toolCallCount: response.tool_calls.length,
                contentPreview: (response.content ?? '').slice(0, 50),
                apiMessagesTotal: ctx.apiMessages.length,
              });
              try {
                const { createChatManagerTAORDeps } =
                  await import('@modules/query/ChatManagerTAORAdapter');
                const taorLoop = this.host.getOrCreateTAORLoop(session.id) as {
                  reset(): void;
                  /** 2026-11-09：会话取消源桥接（见下方 onTurnAbort） */
                  abort(saveCheckpoint?: boolean): Promise<void>;
                  /** N-42：以外部已产生的工具调用作为首轮 ACT（跳过首轮 REASON） */
                  seedPendingToolCalls(
                    calls: Array<{
                      id: string;
                      name: string;
                      input: Record<string, unknown>;
                    }>
                  ): void;
                  runCollect(input: {
                    messages: import('@modules/ai').ChatMessage[];
                    deps: unknown;
                  }): Promise<{
                    turnCount: number;
                    totalTokens: number;
                    stopReason: string;
                    /** E1①：统一终止原因（审批暂停等骨架相位据此透出） */
                    terminationReason?: string;
                  }>;
                };
                // G-T3-1（2026-10-12）：续跑（`resumeSuspendedSession` 的 taor 分支）登记的
                // 一次性意图 ⇒ **跳过** `reset()`，否则刚恢复的 `turnCount` / `resumedFromCheckpoint`
                // / `steeringQueue` 被抹除、"续跑"退化为普通新一轮。非续跑 ⇒ 照常 reset（既有行为不变）。
                if (!this.host.consumePendingResumeIntent(session.id)) {
                  taorLoop.reset();
                }
                // N-42：把首响应的工具调用交给 TAOR 作**首轮 ACT** 执行
                // （`ParsedToolCall.arguments` 是 JSON 字符串，需转对象，与降级路径同法）
                // T3（2026-11-17）：解析分支**原样搬运**到 `_seedTAORPendingToolCalls`。
                this._seedTAORPendingToolCalls(taorLoop, response.tool_calls);
                const taorContext = this.host.buildTAORContext(
                  session.id,
                  ctx.toolDefinitions,
                  // BUG-C：带有效输出预算（TAOR 首轮 callModel 的 `...options` 依赖它）
                  sendOptions
                ) as ChatManagerTAORContext;
                // 2026-11-09：种子轮 assistant 已由上方以**清洗版**落盘 ⇒ 告知适配器按
                // tool_call id 判重，避免 TAOR 再把同一轮落一份（历史重复声明会让回放的
                // 工具结果错配、被 `MessageProjector` 当无主结果剥离）。
                taorContext.seedToolCallIds = (response.tool_calls ?? []).map(
                  (tc) => tc.id
                );
                const deps = createChatManagerTAORDeps(taorContext);
                // T3（2026-11-17）：消息映射**原样搬运**到 `_toTaorMessages`。
                const taorMessages: ChatMessage[] = this._toTaorMessages(
                  ctx.apiMessages
                );
                // 2026-11-09：把本轮会话取消源桥接到 TAOR —— 客户端断开 / 看门狗中止时，
                // 循环不再继续「模型→工具」空转（此前只有工具内部拿到 signal，循环照跑）。
                // T3（2026-11-17）：桥接/解绑**原样搬运**到 `_bridgeTaorAbort`。
                const detachAbort = this._bridgeTaorAbort(taorLoop, turnAbort);
                // 2026-12-06（P1）：非流式 TAOR 也必须有 turn 边界 —— 此前整轮没有
                // `turn/start`/`turn/end`，回放无归属、收尾无 finishReason（真机
                // session_mxaxhbevc6e723c708 的 60 轮 TAOR 轮即如此）。
                const turnHandle = await beginTurn(this.host, session.id);
                let taorResult: Awaited<ReturnType<typeof taorLoop.runCollect>>;
                try {
                  taorResult = await taorLoop
                    .runCollect({ messages: taorMessages, deps })
                    .finally(detachAbort);
                } catch (taorErr) {
                  // 异常也要闭合 turn（否则崩溃恢复会把这段当"未闭合 turn"合成 canceled）
                  // P1-9：endTurn 自身失败不得覆盖/触发 TAOR 降级重放（工具已执行，重放会重复副作用）
                  try {
                    await endTurn(this.host, session.id, turnHandle, {
                      finishReason: TURN_FINISH_REASONS.error,
                      errorCode: 'TAOR_THROWN',
                      error:
                        taorErr instanceof Error
                          ? taorErr.message
                          : String(taorErr),
                    });
                  } catch (endErr) {
                    logger.error('TAOR 异常收尾事件写入失败（保留原始错误）', {
                      sessionId: session.id,
                      error:
                        endErr instanceof Error
                          ? endErr.message
                          : String(endErr),
                    });
                  }
                  throw taorErr;
                }
                try {
                  await endTurn(this.host, session.id, turnHandle, {
                    finishReason: resolveTurnFinishReason(
                      taorResult.stopReason,
                      taorResult.terminationReason
                    ),
                    ...(taorResult.terminationReason
                      ? { terminationReason: taorResult.terminationReason }
                      : {}),
                  });
                } catch (endErr) {
                  // P1-9：TAOR 已成功执行，turn/end 写失败只显式告警，不降级重放全部工具
                  logger.error('TAOR turn/end 写入失败（不触发工具重放）', {
                    sessionId: session.id,
                    error:
                      endErr instanceof Error ? endErr.message : String(endErr),
                  });
                }
                logger.info('sendMessage TAORLoop 完成', {
                  sessionId: session.id,
                  turns: taorResult.turnCount,
                  tokens: taorResult.totalTokens,
                  reason: taorResult.stopReason,
                  terminationReason: taorResult.terminationReason,
                });
                this.host.onTurnEnd?.();
                // TAORLoop 已持久化消息，取会话最后一条 assistant 作为返回值
                const updatedSession = this.host.chatSessions.get(session.id);
                const lastAssistant = updatedSession
                  ? [...updatedSession.messages]
                      .reverse()
                      .find((m) => m.role === 'assistant')
                  : undefined;
                if (lastAssistant) assistantMessage = lastAssistant;

                // T3（2026-11-17）：收尾补文案三分支**原样搬运**到 `_settleTaorTurnOutput`。
                assistantMessage = this._settleTaorTurnOutput({
                  session,
                  updatedSession,
                  lastAssistant,
                  assistantMessage,
                  taorResult,
                  turnAbort,
                });
              } catch (err) {
                await handleError(err, {
                  module: 'chat:ChatManager',
                  action: 'sendMessage_TAORLoop_fallback',
                });
                logger.warn('TAORLoop 执行失败，降级到逐工具执行', {
                  sessionId: session.id,
                  error: err instanceof Error ? err.message : String(err),
                });
                assistantMessage = await this.host.sendMessageDowngradePath(
                  session,
                  response.tool_calls!,
                  ctx.apiMessages,
                  activeClient,
                  options
                );
              }
            }
          }

          // 响应后自动提取记忆（2026-12-03：搬到工具循环之后，取**最终**正文；
          // 原位置在工具循环前 ⇒ 工具轮助手正文尚未产生，记忆里写成"助手: 空"）
          await this.host.extractMemoryFromChat(
            safeContent,
            typeof assistantMessage.content === 'string'
              ? assistantMessage.content
              : '',
            session.id
          );

          // create_task_list 计划编排
          if (shouldRunPlan(ctx, response)) {
            await this.host.withExecutingPlan(true, () =>
              this.host.executePlanSteps(session, options)
            );
          }

          options?.onProgress?.({ stage: 'completed', message: '处理完成' });
        } catch (sendErr) {
          // 2026-12-11：收尾理由按**实际结果**区分（见 `machineFinishReason` 声明处）。
          // **中止 ≠ 失败**：客户端断开 / 用户停止都经本 catch 收口，若一律记"失败"，
          // 转移审计会把"已按请求停止"误报成"服务出错"（与流式侧同源口径）。
          // 判据取**预期中断**单一事实源（`isAbortReason`），并叠加本轮取消源实际状态 ——
          // 取消源已 abort 而底层抛出的不是 AbortError（如工具把中止折成普通错误）时同样算中止。
          machineFinishReason =
            turnAbort?.signal.aborted === true || isAbortReason(sendErr)
              ? 'sendMessage已中止'
              : 'sendMessage失败';
          await handleError(sendErr, {
            module: 'chat:ChatManager',
            action: 'sendMessage',
            context: { sessionId: session.id },
          });
          // G-2（2026-10-11，Spec §1.2 G-2 / §5-D-1）：**撞限必须保码上抛**。
          // 撞限是"本机环境状态"而非请求异常：若被本 catch 折成 `处理请求时发生错误: …` 的**正文**，
          // 传输层就拿不到 `errorCode` ⇒ 前端无法按码渲染限额卡片（T6）、HTTP 也只能回 200 假成功。
          // 故预算类业务异常**不折**，交由 `llmChatOps.chat` 的 catch 保真为 `errorCode`
          //（→ 429 + 放行入口的结构化响应；同 T8 契约）。
          if (
            sendErr instanceof AppError &&
            (sendErr.code === 'DAILY_BUDGET_EXCEEDED' ||
              // BUG-08（2026-10-22）：供应商未就绪（凭据缺失/停用）同属"本机配置状态"。
              // 折进正文会变成 HTTP 200 的"正常回复"，前端无法展示可操作错误。
              sendErr.code === 'AI_CRED_1001')
          ) {
            throw sendErr;
          }
          response = {
            content: `处理请求时发生错误: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`,
            stop_reason: 'stop' as const,
            tool_calls: [],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            model: options?.model ?? '',
          };
          assistantMessage = this.host.messageService.createAssistantMessage(
            response.content,
            { sessionId: session.id }
          );
        } finally {
          this.host.getSessionMachine(session.id).finish(machineFinishReason);
          getOTelTracing().endSpanSafe(sendSpan);
        }

        // S29（2026-10-08，任务计划 §8-14）:**刻意不与流式对齐** —— 流式收尾
        // （`ChatManager._finalizeStreamMessage`）会跑隐性引擎（`ImplicitEngineHook.persist`）
        // 并按意图长任务升级 PDCA（`_maybeLaunchPdca`）；**非流式路径不跑**
        // （实测：两处动作均仅经 `streamMessageFlow` 可达）。裁定 = **维持差异**，理由：
        //  ① 非流式消费者含**工具型 LLM 调用**（如 `handleDecomposeProject` 的合成 session +
        //     纯 JSON 期望）—— 在此自动建项目 + launch PDCA 是**明确错误**；
        //     另有 A2A 委派（裸会话、一次性 ⇒ 升级门几乎不触发，且与"单次委派回一条"相悖）；
        //  ② 主用户管线已全覆盖（client 走流式；渠道 2026-08-20 已并轨流式）。
        // 触发条件（重开）：出现"非流式入口确需 PDCA 方法论接管"的**真实诉求**；
        // 届时复用 `_maybeLaunchPdca`（含会话级 launch 锁 ⇒ 与流式并发亦不重复）。
        // 收尾：跨轮摘要 + memory 累计
        this.host.persistTurnSummary(session);
        this.host.memoryManager?.accumulate(
          session.id,
          safeContent,
          typeof assistantMessage.content === 'string'
            ? assistantMessage.content
            : '',
          response.usage?.prompt_tokens || 0,
          // 2026-12-03：按本轮实际工具结果计数（原取最终响应的声明，多轮循环下恒 0）
          countTurnToolCalls(session.messages)
        );

        // Council 辩论
        if (this.host.shouldTriggerCouncil(session, safeContent, options)) {
          this.host.triggerCouncilDebateAsync(session, safeContent, options);
          assistantMessage.content += `\n\n> 🏛️ 理事会正在讨论此议题，请切换到"理事会"标签页查看辩论过程。`;
        }

        this.host.endTurnTelemetry(
          session.id,
          true,
          assistantMessage.content as string
        );

        // 修复：非流式 sendMessage 完成后 turn 计数 +1，确保下次 turn 编号唯一
        this.host.incrementToolRoundCount();
        return assistantMessage;
      });
    });
    // A5（2026-10-05）：释放治理器名额（与请求同生命周期，成功/失败都释放）
    return sendPromise.finally(() => {
      getResourceGovernor().release(session.id);
      // 只清理**本轮自己**登记的条目（在途流式的 controller 不得被误删）
      if (
        turnAbort &&
        this.host.sessionAbortControllers.get(session.id) === turnAbort
      ) {
        this.host.sessionAbortControllers.delete(session.id);
      }
    });
  }
}
