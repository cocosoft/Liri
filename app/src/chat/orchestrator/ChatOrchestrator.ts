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
 * ChatOrchestrator — 消息编排门面（ChatManager 拆分第 4 步）
 *
 * 从 ChatManager.ts 提取：sendMessage / streamMessage 编排核心。
 * 与 ChatManager 共享状态（Map 引用 + currentSessionId 端口），
 * 其余依赖通过委托回调注入（与 SessionLifecycleManager / ToolLoopRunner 同模式）。
 */

import { getLogger } from '@openliri/infra/monitoring';
// 2026-10-22：`type:'prompt'` 的斜杠命令（security-review / plan / review …）展开为
// 本轮运行时补充提示词，而不是回一段用法文案（见 promptCommand.ts 头注）。
import { expandPromptCommand, mergeRuntimeNote } from './promptCommand.js';
// BUG-C（2026-10-27 真机长程任务）：发送链入口归一输出预算（DB 的 max_output_tokens），
// 避免下游各处硬编码 4096（实测大文件写入被整点截断）
import { withTurnBudget } from '../services/ChatHelper.js';
// P1（2026-11-04）：chatMode → 模型档位 / 工具集的唯一映射（纯函数）
import {
  filterToolSchemasByChatMode,
  resolveChatModePolicy,
} from '../chatModePolicy.js';
// P0-1② 覆盖面补齐（2026-10-04，final-output-guard-no-tool-turns.md）：非流式无工具回合终稿校验
import { guardFinalOutput } from '../finalOutputGuard.js';
// BUG-E 补口（2026-10-27 真机复验）：TAOR 路径末轮无可见文本时补同源兜底
import {
  SYSTEM_ABORTED_SUFFIX,
  USER_ABORTED_SUFFIX,
  buildEmptyReplyFallback,
  buildTaorTerminalNotice,
  hasVisibleAssistantText,
  isEmptyOutputFallbackMessage,
  shouldSuppressUserAbortNotice,
} from '../terminationOutput.js';
// P3-2/T1（2026-11-16）：「等待审批」提示的唯一写入口（本轮扫描去重）
import { ensureAwaitingApprovalNotice } from './awaitingApprovalNotice.js';
// 2026-11-20（残留 2）：tool_calls 声明形状唯一入口（嵌套形，CS01 归一化）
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
// 2026-12-11：预期中断判据（单一事实源；与骨架/`handleError` 同一实现）
import { isAbortReason } from '@openliri/infra/error/abortReason';
import { getOutputGuardRegistry } from '@openliri/infra/security/outputGuardRegistry';
import { SimpleMutex } from '@openliri/kernel';
// PC-1（2026-10-07）：护栏命中 ⇒ 下发前端（消息级"已打码/已阻断"标注，不再静默改写）
import {
  appendOutputGuardAudit,
  notifyOutputGuardResult,
} from '../outputGuards/index.js';
// A5（2026-10-05）：跨会话资源治理（非流式路径准入点）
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
// 2026-12-06（P1）：非流式 TAOR 也必须有 turn 边界（此前整轮无 turn/start/end）
import {
  beginTurn,
  endTurn,
  resolveTurnFinishReason,
  TURN_FINISH_REASONS,
} from '../services/turnRuntime.js';

const logger = getLogger('chat:orchestrator');

/** T-⑥11：静默心跳哨兵 —— 区分「计时器到点」与「生成器产出」（`IteratorResult` 恒为对象，不会与之混淆） */
const STREAM_HEARTBEAT = Symbol('stream-heartbeat');

/**
 * T-⑥11：等待 `pending`（`gen.next()`），超过 `ms` 无产出则返回 `STREAM_HEARTBEAT` 哨兵。
 *
 * **不消费也不丢弃 `pending`**：计时到点后调用方仍持有**同一个** Promise 继续等待，
 * 否则会丢失已就绪但尚未取走的 chunk。计时器在返回前清理，无泄漏。
 */
async function raceStreamHeartbeat<T>(
  pending: Promise<IteratorResult<T>>,
  ms: number
): Promise<IteratorResult<T> | typeof STREAM_HEARTBEAT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<typeof STREAM_HEARTBEAT>((resolve) => {
        timer = setTimeout(() => resolve(STREAM_HEARTBEAT), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 2026-10-19（CI 断环）：宿主端口已下沉到叶子模块 `./ChatOrchestratorHost`。
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import { createScopedStreamHost } from './scopedStreamHost';
import {
  advanceSessionEpoch,
  createExecutionScope,
  withActiveExecutionScope,
} from '../manager/sessionExecutionScope';
// T3（2026-11-17）：阶段函数的编排上下文类型（`type` 导入，运行时零依赖）
import type { SendMessageContext } from './sendMessageFlow.js';

export type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';

/**
 * ChatOrchestrator 门面依赖
 */
export interface ChatOrchestratorDeps {
  host: ChatOrchestratorHost;
}

/**
 * ChatOrchestrator — 消息编排门面
 *
 * 提供 sendMessage（非流式）/ streamMessage（流式）编排入口。
 * 大段阶段逻辑委托给 sendMessageFlow / streamMessageFlow 函数模块，
 * 本类保持薄编排（< 800 行），满足 R04-001。
 */
export class ChatOrchestrator {
  private readonly host: ChatOrchestratorHost;
  /** P3-5：空闲降载监控实例（惰性启动，见 _ensureIdleScaleMonitor） */
  private idleScaleMonitor: { start(): void; poke(): void } | null = null;

  constructor(deps: ChatOrchestratorDeps) {
    this.host = deps.host;
  }

  /**
   * P3-5（2026-09-02，对标 Hermes scale_to_zero idle 判定）：
   * 惰性启动空闲降载监控——活跃会话流（sessionMutexes 持有数）> 0 视为不空闲；
   * 空闲超过阈值触发默认降载（清理过期临时文件），新消息（inbound）自动 poke 复位。
   */
  private async _ensureIdleScaleMonitor(): Promise<void> {
    if (this.idleScaleMonitor) return;
    const { IdleScaleMonitor } = await import('@openliri/infra/runtimeHost');
    const { cleanupStaleTempFiles } =
      await import('@openliri/infra/runtimeHost');
    const monitor = new IdleScaleMonitor({
      activeWorkCount: () => {
        let count = 0;
        for (const mutex of this.host.sessionMutexes.values()) {
          // 2026-10-19：按**持有位**判活跃（原 `getHeldDurationMs() > 0` 在同毫秒 acquire 时误判为空闲）
          if (mutex.isLocked()) count++;
        }
        return count;
      },
      onIdle: (idleSeconds) => {
        logger.info('系统空闲触发降载（P3-5）', { idleSeconds });
        void cleanupStaleTempFiles();
        // D4（2026-09-25，`.trae/specs/memory-dedup-blocking-rootfix.md`）：
        // 记忆库**全库相似度去重**已从写入热路径移到空闲期 —— 原实现每轮对话同步跑一次
        // （实测 576 条库 = **41.9 秒**事件循环冻结 ⇒ HTTP 响应被推迟、看门狗误判）。
        // 此处用分片让出版本（`runMaintenancePass` → `findDuplicatesChunked`），
        // 且 `IdleScaleMonitor.onIdle` 每次空闲只触发一次（`idleFired` 守卫）⇒ 无需重入保护。
        void (async () => {
          try {
            const { getMemoryManager } = await import('@openliri/infra/memory');
            const mm = getMemoryManager();
            const r = await mm.runMaintenancePass();
            if (r.removed > 0) {
              logger.info('记忆维护：空闲期全库去重完成', {
                scanned: r.total,
                removed: r.removed,
                elapsedMs: r.elapsedMs,
              });
            }
          } catch (err) {
            await handleError(err, {
              module: 'chat:orchestrator',
              action: 'idleMemoryMaintenance',
            });
          }
        })();

        // U4（2026-10-06，`.trae/specs/online-quality-evaluation.md`）：空闲期**在线质量评估**。
        //
        // - 主链**零调用**（`streamMessageFlow` / `TAORLoop` 都不碰）⇒ 不增 TTFB；
        // - 读写句柄**全部经 host 注入** ⇒ 评估器不接触任何存储实现
        //   （`EventLogStorage` 由 chat 持有，同 `_wireCodeRunnerDeps` 手法）；
        // - 幂等：以事件水位为准 ⇒ 同一批轮次不重复评分。
        //
        // 覆盖范围（2026-10-06 收口）：**本进程已加载的会话**（`host.chatSessions`）
        // ∪ **磁盘层最近更新的 N 个会话**（`host.listRecentSessionIds`）⇒ 历史会话不再漏评。
        //
        // 边界（如实）：① 更早的会话**不在梦境视野内**（梦境的会话来源本就是"最近被触碰"），
        // 故不为它们付费读事件；② 未配置"任务分工 → verifier"时复核**整体跳过**并记
        // `reviewSkipped:'no-model'` —— 刻意**暴露**"没评"这个事实，不伪造"已复核"。
        void (async () => {
          try {
            const { runTurnQualityPass } = await import('@modules/evals');
            // D3（2026-10-06）：**可疑轮的 LLM 复核**（复用 VerifierAgent，见该模块头注）。
            // 模型**只**取"任务分工 → verifier"（`resolveRole('verifier')`）；未配置 ⇒ 工厂返回
            // `null` ⇒ 评估器记 `reviewSkipped:'no-model'`（**不**回退选模型，`model-usage.md`）。
            const { createVerifierTurnReviewer } =
              await import('../quality/turnQualityReviewer');
            const reviewer = await createVerifierTurnReviewer({
              resolveVerifierModelName: async () => {
                const { modelRouter } = await import('@modules/ai');
                return modelRouter.resolveRole('verifier');
              },
              getClientForModel: (modelName) =>
                this.host.getClientForModel(modelName),
            });

            // 历史会话补评（2026-10-06 收口）：并**磁盘层**"最近更新"的会话。
            // 原先只评本进程已加载的 `chatSessions` ⇒ 磁盘上更早的会话**永不评分**。
            // 上限 = 成本护栏；口径与消费方同源（梦境只处理"最近被触碰的会话"）。
            const MAX_QUALITY_SCAN_SESSIONS = 30;
            const sessionIds = new Set(this.host.chatSessions.keys());
            try {
              const recent = await this.host.listRecentSessionIds(
                MAX_QUALITY_SCAN_SESSIONS
              );
              for (const id of recent) sessionIds.add(id);
            } catch (err) {
              // 降级（真实场景：会话存储读失败）⇒ 只用本进程已加载的会话，不中断本次评估
              await handleError(err, {
                module: 'chat:orchestrator',
                action: 'idleTurnQuality:listSessions',
              });
            }

            const r = await runTurnQualityPass(
              {
                readEvents: (sid, query) =>
                  this.host.readSessionEvents(sid, query),
                appendEvent: async (sid, ev) => {
                  await this.host.appendStreamEvent(sid, {
                    type: ev.type,
                    schemaVersion: 1,
                    // seq 0 ⇒ 原子分配（空闲期复核与用户新一轮并发，tail+1 会撞号被丢弃）
                    seq: 0,
                    time: Date.now(),
                    sessionId: sid,
                    data: ev.data,
                  });
                },
                ...(reviewer ? { reviewTurn: reviewer } : {}),
              },
              { sessionIds: [...sessionIds] }
            );
            if (r.scored > 0 || r.errors.length > 0) {
              logger.info('空闲期在线质量评估完成（U4）', {
                sessions: r.sessions,
                scored: r.scored,
                reviewed: r.reviewed,
                skippedReviews: r.skippedReviews,
                elapsedMs: r.elapsedMs,
                errors: r.errors.length,
              });
            }
            for (const e of r.errors) {
              await handleError(new Error(e.message), {
                module: 'chat:orchestrator',
                action: 'idleTurnQuality',
                context: { sessionId: e.sessionId },
              });
            }
          } catch (err) {
            await handleError(err, {
              module: 'chat:orchestrator',
              action: 'idleTurnQuality',
            });
          }
        })();
      },
    });
    monitor.start();
    this.idleScaleMonitor = monitor;
  }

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

  /**
   * T3（2026-11-17）：本轮**工具集 / 模型档位**装配。
   *
   * 从 `sendMessage` 的 `mutex.run` 回调**原样搬出**（零行为变更），用于把该回调的圈复杂度
   * 降到阈值内：
   * ① 按会话 `metadata.chatMode` 过滤工具集（只有 `creative` 做减法）；
   * ② 落"本轮工具清单"事件（§1.6，落**过滤后**的清单）；
   * ③ 未显式选模型时按模式档位解析（`deep`/`code` 走 coding 档，其余 chat 档）；
   * ④ 有工具历史 / 分页切窗时注入 `get_tool_result`、`list_tool_calls`、`session_lookup`。
   */
  private async _assembleSendTurnTools(
    ctx: SendMessageContext,
    session: ChatSession
  ): Promise<void> {
    const chatModePolicy = resolveChatModePolicy(
      (session.metadata as Record<string, unknown> | undefined)?.chatMode
    );
    // #1619：普通轮消费统一路由决策派生专用预设（提示词片段 + 工具面收窄 + 模型档位）
    const { resolveRouteDecision } = await import('../manager/routing');
    const { filterToolSchemasByRoutePreset, resolveRouteTaskPreset } =
      await import('@shared/utils/routeTaskPreset');
    const routeDecision = resolveRouteDecision(ctx.content);
    const routePreset = resolveRouteTaskPreset(routeDecision.taskCategory);
    if (routePreset.promptFragment) {
      ctx.options = {
        ...ctx.options,
        runtimeSystemNote: ctx.options?.runtimeSystemNote
          ? `${ctx.options.runtimeSystemNote}\n\n${routePreset.promptFragment}`
          : routePreset.promptFragment,
      };
    }
    // #1618：会话 metadata 处于 Plan 模式时注入规划/修订反馈提示（避免仅 HTTP 层注入）
    const {
      applyWorkModeToSystemPrompt,
      resolveWorkModeFromMetadata,
    } = await import('../workMode');
    const { resolvePlanArtifactFromMetadata } = await import(
      '@openliri/infra/utils/contracts/planArtifact'
    );
    const metaWorkMode = resolveWorkModeFromMetadata(session.metadata);
    const metaPlanArtifact = resolvePlanArtifactFromMetadata(session.metadata);
    if (metaWorkMode === 'plan') {
      const alreadyPrompted =
        `${ctx.options?.systemPrompt ?? ''}\n${ctx.options?.runtimeSystemNote ?? ''}`.includes(
          '【工作模式：Plan'
        );
      if (!alreadyPrompted) {
        const planNote = applyWorkModeToSystemPrompt(undefined, 'plan', {
          ...(metaPlanArtifact ? { planArtifact: metaPlanArtifact } : {}),
        });
        if (planNote) {
          ctx.options = {
            ...ctx.options,
            runtimeSystemNote: ctx.options?.runtimeSystemNote
              ? `${ctx.options.runtimeSystemNote}\n\n${planNote}`
              : planNote,
          };
        }
      }
    }
    const registry = this.host.getToolRegistry();
    const visibleSchemas = registry
      ? filterToolSchemasByRoutePreset(
          filterToolSchemasByChatMode(
            registry.getToolSchemas(),
            chatModePolicy
          ),
          routePreset
        )
      : [];
    ctx.toolDefinitions = registry
      ? this.host.buildToolDefinitions(visibleSchemas)
      : [];
    // TR-12-B（2026-09-22）：本轮工具清单落事件（引用式去重）——§1.6 红线。
    // P1：落**过滤后**的清单（模型可见 ⇔ 已落盘）。
    if (registry && visibleSchemas.length > 0) {
      this.host.recordToolsSnapshot(session.id, visibleSchemas);
    }

    // 模型档位（P1）：用户显式选过模型 ⇒ 尊重（`options.model` 非空即跳过）；
    // 未选（服务端自发轮次）⇒ 按模式档位解析：`deep`/`code` 走 coding 档，其余 chat 档。
    if (ctx.options && !ctx.options.model) {
      const { resolveModelRoute, RouteKey } =
        await import('../../ai/router/resolveModelRoute');
      // #1619：预设模型覆盖优先（否则沿用 chatMode 档位）
      const presetRouteKey = routePreset.modelOverride?.routeKey;
      const route =
        presetRouteKey === 'coding' || chatModePolicy.routeKey === 'coding'
          ? RouteKey.CODING
          : routeDecision.modelTaskType === 'agent'
            ? RouteKey.AGENT
            : RouteKey.CHAT;
      const routedModel =
        routePreset.modelOverride?.model ??
        (await resolveModelRoute(route, {
          message: ctx.content,
          sessionId: session.id,
        }));
      if (routedModel) ctx.options.model = routedModel;
    }

    // 注入注册表查询工具（有工具历史 或 C 阶段切窗发生时）
    const { toolResultRegistry } =
      await import('@modules/tool/ToolResultRegistry');
    if (
      toolResultRegistry.getRoundCount(session.id) > 0 ||
      ctx.windowed === true
    ) {
      ctx.toolDefinitions.push(GET_TOOL_RESULT_TOOL, LIST_TOOL_CALLS_TOOL);
    }
    // C 阶段（P1）：分页切窗生效 → 提供 session_lookup 取回被切原文
    if (ctx.windowed === true) {
      const lookupTool = this.host.getSessionLookupTool?.();
      if (lookupTool) {
        ctx.toolDefinitions.push(lookupTool);
        logger.info('send:注入 session_lookup（分页切窗生效，C 阶段）', {
          sessionId: session.id,
        });
      }
    }
  }

  /**
   * T3（2026-11-17）：**无工具回合**的终稿 mermaid 校验 + 有界修复。
   *
   * 从 `sendMessage` 的 `mutex.run` 回调**原样搬出**（零行为变更）。非流式返回值尚未交给
   * 调用方 ⇒ 可直接替换，无需 supersede；有工具回合仍由工具循环内的原钩子负责（本条不介入）。
   */
  private async _guardNoToolFinalOutput(
    ctx: SendMessageContext,
    session: ChatSession,
    response: ChatResponse,
    assistantMessage: Message,
    activeClient: ToolAwareClient,
    invokeLlm: typeof import('./sendMessageFlow.js').invokeLlm
  ): Promise<void> {
    if (response.tool_calls && response.tool_calls.length > 0) return;
    const guardResult = await guardFinalOutput(
      String(assistantMessage.content ?? ''),
      {
        lint: lintMermaidBlocks,
        // 13-P2-1：统一输出护栏（默认空注册 ⇒ 行为与原状一致）
        outputGuards: getOutputGuardRegistry().list(),
        renderInstruction: (issues) =>
          renderGoalTemplate('mermaid_repair', {
            issues: formatMermaidIssues(issues),
          }),
        emitValidationInjected: async (issues, instruction) => {
          await this.host.appendStreamEvent(session.id, {
            type: 'validation/injected',
            schemaVersion: 1,
            seq: 0,
            time: Date.now(),
            sessionId: session.id,
            data: {
              kind: 'mermaid',
              issues,
              channel: 'steering',
              text: instruction,
            },
          });
        },
        repair: async (instruction) => {
          // 同源修复：复用同一 `invokeLlm`（CS01：不另起第二套装配）
          const repairCtx = {
            ...ctx,
            apiMessages: [
              ...ctx.apiMessages,
              {
                role: 'user',
                content: renderFragment(
                  createFragment({ kind: 'steering', text: instruction })
                ),
              },
            ],
          };
          const { response: repairResp } = await invokeLlm(
            repairCtx as typeof ctx,
            activeClient
          );
          return repairResp.content ?? null;
        },
      }
    );
    if (guardResult.blocked) {
      // 13-P2-1：统一护栏阻断 ⇒ 以安全替代文本作为终稿（不再做 mermaid 修复）
      assistantMessage.content = guardResult.text;
      response.content = guardResult.text;
      // S0（2026-12-11）：blocks 回写同样经投影事件（不再直调持久化）
      await this.host.emitMessageProjection({
        type: 'message/blocks',
        sessionId: session.id,
        messageId: assistantMessage.id,
        blocks: [{ type: 'text', content: guardResult.text }],
        text: guardResult.text,
      });
      logger.warn('sendMessage:no_tool_final_output_blocked', {
        sessionId: session.id,
        reason: guardResult.blockReason,
      });
    } else if (guardResult.repaired || guardResult.redacted) {
      assistantMessage.content = guardResult.text;
      response.content = guardResult.text;
      // S0（2026-12-11）：blocks 回写同样经投影事件（不再直调持久化）
      await this.host.emitMessageProjection({
        type: 'message/blocks',
        sessionId: session.id,
        messageId: assistantMessage.id,
        blocks: [{ type: 'text', content: guardResult.text }],
        text: guardResult.text,
      });
      logger.info('sendMessage:no_tool_final_output_repaired', {
        sessionId: session.id,
        issueCount: guardResult.issues.length,
        repaired: guardResult.repaired,
        redacted: guardResult.redacted === true,
        guardIssueCount: guardResult.guardIssues?.length ?? 0,
      });
    }
    // PC-1：护栏命中（打码/阻断）⇒ 下发前端（未命中 ⇒ 内部不下发）
    notifyOutputGuardResult(session.id, assistantMessage.id, guardResult);
    // P4：改写**持久留痕**（默认仅元数据；原文需 `OUTPUT_GUARD_KEEP_ORIGINAL=true`）
    await appendOutputGuardAudit(
      (event) => this.host.appendStreamEvent(session.id, event),
      session.id,
      assistantMessage.id,
      guardResult
    );
  }

  /**
   * T3（2026-11-17）：N-42 首轮 ACT —— 外部已产生的工具调用交给 TAOR。
   *
   * `ParsedToolCall.arguments` 是 JSON 字符串，需转对象（与降级路径同法）；
   * 非法 JSON 交工具自身校验报错，不阻断委托。原样搬出，零行为变更。
   */
  private _seedTAORPendingToolCalls(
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
  ): void {
    taorLoop.seedPendingToolCalls(
      toolCalls.map((tc) => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed =
            typeof tc.arguments === 'string'
              ? (JSON.parse(tc.arguments) as Record<string, unknown>)
              : ((tc.arguments ?? {}) as Record<string, unknown>);
        } catch {
          // @ignore-catch 非法 JSON 参数交工具自身校验报错，不阻断委托
        }
        return { id: tc.id, name: tc.name, input: parsed };
      })
    );
  }

  /** T3（2026-11-17）：`ctx.apiMessages` → TAOR `ChatMessage[]`（原样搬出，零行为变更） */
  private _toTaorMessages(
    apiMessages: Record<string, unknown>[]
  ): ChatMessage[] {
    return apiMessages.map((m) => ({
      role: (m.role as ChatMessage['role']) || 'user',
      content:
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      // 图片直连：多模态内容块随消息进入 TAOR，工具循环第二轮起图片不丢
      ...(Array.isArray(m.multimodal)
        ? { multimodal: m.multimodal as ChatMessage['multimodal'] }
        : {}),
      // T-11 Phase B1：工具结果图片引用随消息进入 TAOR（请求构建层能力门决定是否转图片块）
      ...(Array.isArray(m.toolResultImages)
        ? {
            toolResultImages:
              m.toolResultImages as ChatMessage['toolResultImages'],
          }
        : {}),
      ...(m.tool_call_id ? { tool_call_id: m.tool_call_id as string } : {}),
      ...(m.tool_calls
        ? { tool_calls: m.tool_calls as ChatMessage['tool_calls'] }
        : {}),
    }));
  }

  /**
   * T3（2026-11-17）：把本轮会话取消源桥接到 TAOR —— 客户端断开 / 看门狗中止时，
   * 循环不再继续「模型→工具」空转（此前只有工具内部拿到 signal，循环照跑）。
   *
   * 返回解绑函数（循环结束后移除监听）。原样搬出，零行为变更。
   */
  private _bridgeTaorAbort(
    taorLoop: { abort(saveCheckpoint?: boolean): Promise<void> },
    turnAbort: AbortController | undefined
  ): () => void {
    const onTurnAbort = () => {
      void taorLoop.abort();
    };
    if (turnAbort) {
      if (turnAbort.signal.aborted) {
        onTurnAbort();
      } else {
        turnAbort.signal.addEventListener('abort', onTurnAbort, {
          once: true,
        });
      }
    }
    return () => turnAbort?.signal.removeEventListener('abort', onTurnAbort);
  }

  /**
   * T3（2026-11-17）：TAOR 收尾的**用户可见补文案**（三选一，优先级不可颠倒）。
   *
   * 从 `sendMessage` 的 `mutex.run` 回调**原样搬出**（零行为变更）：
   * ① 审批暂停 ⇒ 补"等待审批"提示（判据经 `ensureAwaitingApprovalNotice` 本轮扫描）；
   * ② 本轮被中止且末条 assistant 无可见正文 ⇒ 补同源中止文案；
   * ③ 末轮无可见文本（BUG-E）⇒ 补同源兜底文案（幂等）。
   */
  private _settleTaorTurnOutput(args: {
    session: ChatSession;
    updatedSession: ChatSession | undefined;
    lastAssistant: Message | undefined;
    assistantMessage: Message;
    taorResult: { stopReason: string; terminationReason?: string };
    turnAbort: AbortController | undefined;
  }): Message {
    const { session, updatedSession, lastAssistant, taorResult, turnAbort } =
      args;
    const awaitingApproval =
      taorResult.terminationReason === 'awaiting_approval';
    let assistantMessage = args.assistantMessage;

    // 2026-11-09：取消 ≠ 生成失败 —— 非流式本轮被中止（连接中断 / 会话关闭 / 按请求
    // 停止）时，若末条 assistant 无可见正文，补一条与流式**同源**的收尾文案
    //（`terminationOutput.ts` 的导出常量，CS01），不得落 BUG-E「本次未能生成回复」兜底。
    // Q5（2026-11-30）：用户点停止与新消息同刻到达 ⇒ 旧轮不补「已停止」提示
    //（否则它会显示在新消息之后）。
    const suppressUserAbort =
      taorResult.stopReason === 'aborted' &&
      shouldSuppressUserAbortNotice({
        terminationReason: 'aborted',
        messages: updatedSession?.messages ?? session.messages,
        assistantMessageId: assistantMessage?.id ?? lastAssistant?.id,
      });
    const cancelledSuffix = turnAbort?.signal.aborted
      ? SYSTEM_ABORTED_SUFFIX
      : taorResult.stopReason === 'aborted' && !suppressUserAbort
        ? USER_ABORTED_SUFFIX
        : undefined;
    // 2026-12-06（INV-EC-C2）：轮次上限 / 预算耗尽 / 断路器是**系统侧**终止，
    // 不得拼成"已按你的请求停止"（真机 session_mxaxhbevc6e723c708 的 60 轮即此）。
    const terminalNotice = cancelledSuffix
      ? undefined
      : buildTaorTerminalNotice(
          taorResult.terminationReason ?? taorResult.stopReason
        );

    // 2026-11-06（审批根因簇 P0-2）：TAOR 在"工具已提交审批"时立即收尾，
    // 但 finalize 不产出消息 ⇒ 不补一条用户可见提示的话，用户只看到一片空白
    //（且会被下方 BUG-E 兜底误报成"本次未能生成回复"）。文案与流式路径同源。
    //
    // P3-2/T1（2026-11-16）：判据收敛到 `awaitingApprovalNotice` 的**本轮扫描**。
    // 原「只看末条 assistant 的 finishReason」会被续跑先落的 assistant(tool_calls)
    // 绕过 ⇒ 真机 `session_mwgj38hv0f7434c756` 写了 79 条同提示。
    if (awaitingApproval) {
      const notice = ensureAwaitingApprovalNotice({
        messages: updatedSession?.messages,
        sessionId: session.id,
        currentId: assistantMessage?.id,
        createAssistantMessage: (content, options) =>
          this.host.messageService.createAssistantMessage(content, options),
        // S0（2026-12-11）：提示消息同样经投影总线落盘（编排层不再直调持久化）
        addAndPersistMessage: (sessionId, message) => {
          void this.host.emitMessageProjection({
            type: 'message/append',
            sessionId,
            message,
          });
        },
      });
      if (notice) assistantMessage = notice;
    } else if (
      cancelledSuffix &&
      !hasVisibleAssistantText(
        lastAssistant?.content as
          | string
          | Array<{ type: string; value?: unknown }>
          | undefined
      )
    ) {
      const cancelMsg = this.host.messageService.createAssistantMessage(
        cancelledSuffix.trim(),
        { sessionId: session.id }
      );
      cancelMsg.metadata = {
        ...(cancelMsg.metadata ?? {}),
        finishReason: turnAbort?.signal.aborted ? 'system_aborted' : 'aborted',
      };
      // S0（2026-12-11）：只 emit 投影事件
      void this.host.emitMessageProjection({
        type: 'message/append',
        sessionId: session.id,
        message: cancelMsg,
      });
      assistantMessage = cancelMsg;
    } else if (
      terminalNotice &&
      !hasVisibleAssistantText(
        lastAssistant?.content as
          | string
          | Array<{ type: string; value?: unknown }>
          | undefined
      )
    ) {
      // 2026-12-06：如实说明"为什么停"（轮次上限/预算/熔断），并给出可执行出路。
      const noticeMsg = this.host.messageService.createAssistantMessage(
        terminalNotice,
        { sessionId: session.id }
      );
      // P1-C2（2026-12-11，已核实**合规**）：这里的 `finishReason` 是**消息级**的
      // 「这条终态回执为什么被单独落盘」，值域就是原因码（`awaiting_approval` /
      // `max_turns` / `no_progress` / 收敛码 …），与前端 `TERMINAL_ASSISTANT_REASONS`
      // 同一份词表；**不是** `turn/end.finishReason`（后者已由
      // `resolveTurnFinishReason` 在上方走唯一判定点）。不要把它改写成 stop/tool_use/error。
      noticeMsg.metadata = {
        ...(noticeMsg.metadata ?? {}),
        finishReason: taorResult.terminationReason ?? taorResult.stopReason,
      };
      // S0（2026-12-11）：只 emit 投影事件
      void this.host.emitMessageProjection({
        type: 'message/append',
        sessionId: session.id,
        message: noticeMsg,
      });
      assistantMessage = noticeMsg;
    } else if (
      !cancelledSuffix &&
      // Q5（2026-11-30）：中止提示被"新消息已到"抑制时，旧轮保持无提示即可 ——
      // 不得落入 BUG-E 空输出兜底（否则旧消息拿到「本次未能生成回复」，比原提示更误导）。
      !suppressUserAbort &&
      !isEmptyOutputFallbackMessage(lastAssistant)
    ) {
      // BUG-E 补口（2026-10-27 真机复验）：TAOR 的 finalize 不产出消息 ⇒ 末轮
      // "无可见文本"时返回值 content 为空（实测 13:57:17Z `stopReason=diminishing_returns`
      // + HTTP `contentLength=0`，用户零答复）。与 ReAct 路径同源兜底（同一常量/判据）。
      // 已是兜底消息则不重复追加（幂等）。
      const emptyFallback = buildEmptyReplyFallback(
        lastAssistant?.content as
          | string
          | Array<{ type: string; value?: unknown }>
          | undefined
      );
      if (emptyFallback) {
        const fallbackMsg = this.host.messageService.createAssistantMessage(
          emptyFallback.content,
          { sessionId: session.id }
        );
        fallbackMsg.metadata = {
          ...(fallbackMsg.metadata ?? {}),
          ...emptyFallback.metadata,
        };
        // S0（2026-12-11）：只 emit 投影事件
        void this.host.emitMessageProjection({
          type: 'message/append',
          sessionId: session.id,
          message: fallbackMsg,
        });
        assistantMessage = fallbackMsg;
      }
    }
    return assistantMessage;
  }

  /**
   * P2-7（2026-11-10）：`chat.pre-message` hook 前置 —— 允许 hook 改写本轮用户内容。
   *
   * 从 `sendMessage` 的 `mutex.run` 回调中**原样搬出**（零行为变更），用于把该回调的
   * 圈复杂度从 102 降到棘轮阈值（≥100）之内。
   */
  private async _applyPreMessageHooks(
    session: ChatSession,
    content: string
  ): Promise<string> {
    let safeContent = content;
    const preMsgResult = await this.host.hookChainManager.execute('chat', {
      event: 'chat.pre-message',
      data: { message: safeContent, sessionId: session.id },
      sessionId: session.id,
    });
    for (const hr of preMsgResult.before) {
      if (
        hr.data &&
        typeof hr.data === 'object' &&
        'message' in (hr.data as Record<string, unknown>)
      ) {
        safeContent = (hr.data as Record<string, string>).message;
      }
    }
    return safeContent;
  }

  /**
   * P2-7（2026-11-10）：用户消息 + 轮次计数 + 持久化（前端写前落盘后按 id 复用，避免重复持久化）。
   *
   * 同上：从 `mutex.run` 回调原样搬出，仅降低圈复杂度。
   */
  private _prepareOutgoingUserMessage(
    session: ChatSession,
    safeContent: string,
    options?: SendMessageOptions
  ): Message {
    const prePersisted = options?.messageId
      ? (session.messages.find((m) => m.id === options.messageId) as
          | Message
          | undefined)
      : undefined;
    const prevRoundCount = session.metadata.roundCount ?? 0;
    session.metadata.roundCount = prevRoundCount + 1;
    const fromInternal = options?._fromInternal === true;
    if (!fromInternal) {
      // Buddy 成长：用户发起对话才计数（内部调用不计入，精确"用户真实对话轮数"）
      void import('@modules/buddy')
        .then(({ recordUserSession }) => recordUserSession())
        .catch((err) =>
          logger.warn('Buddy 用户对话轮次埋点失败', { error: String(err) })
        );
    }
    if (fromInternal) {
      // 现场调试断点：内部调用触发时醒目提示（默认日志级别可见）
      logger.info(
        '[内部调用断点] _fromInternal=true，本轮不计入 userSessions',
        {
          sessionId: session.id,
          roundCountFrom: prevRoundCount,
          roundCountTo: session.metadata.roundCount,
          source: options?._fromInternalSource ?? 'unknown',
        }
      );
    }
    logger[fromInternal ? 'debug' : 'info']('用户对话轮次+1（非流式）', {
      sessionId: session.id,
      roundCountFrom: prevRoundCount,
      roundCountTo: session.metadata.roundCount,
      model: options?.model ?? null,
      contentLength: safeContent.length,
      prePersisted: !!prePersisted,
      messageId: options?.messageId ?? null,
      _fromInternal: options?._fromInternal ?? false,
      source: fromInternal ? 'internal' : 'user',
    });
    if (prePersisted) return prePersisted;
    const userMessage = this.host.messageService.createUserMessage(
      safeContent,
      {
        sessionId: session.id,
        metadata: options?.metadata,
      }
    );
    // S0（2026-12-11）：用户消息同样经投影总线（写盘入口唯一）
    void this.host.emitMessageProjection({
      type: 'message/append',
      sessionId: session.id,
      message: userMessage,
    });
    return userMessage;
  }

  /**
   * 斜杠命令 → **prompt 型**展开后的提示词；其余情况返回 `null`（调用方沿用命令短路）。
   *
   * 判定与展开全在 `promptCommand.ts`（纯函数，可单测）；此处只做依赖注入与失败日志：
   * 展开失败 ⇒ 记 warning 并按普通命令处理（不阻断本轮对话）。
   */
  private async _expandPromptCommand(content: string): Promise<string | null> {
    const { getCommandManager } = await import('../../commands/index.js');
    const result = await expandPromptCommand(content, {
      getCommand: (name) => getCommandManager().getCommand(name),
    });
    if (result.ok) return result.prompt;
    if (result.error) {
      logger.warning('prompt 型命令展开失败，按普通命令处理', {
        command: result.name,
        error: result.error,
      });
    }
    return null;
  }

  /** 命令处理（/ 前缀） */
  private async _handleCommand(
    content: string,
    options?: SendMessageOptions
  ): Promise<Message> {
    const cmdSessionId =
      options?.sessionId || this.host.currentSessionIdRef.get();
    const cmdSession = cmdSessionId
      ? await this.host.sessionLifecycle.getOrLoadSession(
          cmdSessionId,
          options?.metadata
        )
      : undefined;

    const parts = content.slice(1).split(' ');
    const [commandName, ...args] = parts;

    let commandResult = '';
    const { commandExecutor, formatCommandResult } =
      await import('../../commands/index.js');
    const { resolveProjectRoot } = await import('@openliri/infra/environment');
    const result = await commandExecutor.execute(
      `/${commandName} ${args.join(' ')}`,
      {
        sessionId: options?.sessionId || 'chat-session',
        cwd: resolveProjectRoot(),
        messages: cmdSession?.messages || [],
        // #1618：/plan off|<message> 等会话级命令经宿主端口读写会话 metadata/事件
        chatManager: {
          getSessions: () => Array.from(this.host.chatSessions.values()),
          persistSessionMetadata: (session: ChatSession) =>
            this.host.persistSessionMetadata(session),
          appendStreamEvent: (sid: string, event: unknown) =>
            this.host.appendStreamEvent(sid, event as never),
        },
      }
    );
    // ③（2026-10-16）：取值口径收敛到 `formatCommandResult`（单一实现）。原实现只取
    // `message || value` ⇒ 未注册命令（`{success:false, error:'Command not found: …'}`，
    // 不抛）会落成**空正文**：聊天里回一条空消息，既不报错也无提示。
    commandResult = formatCommandResult(result).text;

    const commandMessage = this.host.messageService.createAssistantMessage(
      commandResult,
      {
        sessionId: options?.sessionId,
        metadata: {
          isCommand: true,
          command: commandName,
        },
      }
    );

    const resultSession = cmdSessionId
      ? await this.host.sessionLifecycle.getOrLoadSession(
          cmdSessionId,
          options?.metadata
        )
      : undefined;
    if (resultSession) {
      void this.host.emitMessageProjection({
        type: 'message/append',
        sessionId: resultSession.id,
        message: commandMessage,
      });
    }
    return commandMessage;
  }

  /** 流式消息编排入口（委托 streamMessageFlow） */
  async *streamMessage(
    content: string,
    options?: StreamMessageOptions
  ): AsyncGenerator<string | ChatStreamChunk, Message, unknown> {
    // ③（2026-10-16）：斜杠命令**短路** —— 与非流式 `sendMessage` **同一判据 + 同一实现**
    //（`_handleCommand`）。此前只有非流式路径派发命令，而客户端聊天（`chatService` 恒
    // `stream:true`）与渠道（2026-08-20 流式并轨）都走本入口 ⇒ 聊天里打 `/budget status`
    // 会被当普通消息送进模型（真机实测：模型自述「该斜杠命令由应用层处理…当前消息落到了
    // 我这里」）。命令不耗 token、不入模型请求 ⇒ 在会话互斥/预算准入**之前**短路，
    // 与非流式命令分支位置一致（`sendMessage` 亦在 estop / 互斥之前判命令）。
    if (content.startsWith('/')) {
      // 2026-10-22：prompt 型命令不短路 —— 展开后的提示词作为本轮运行时补充
      // （同 app/src/chat/orchestrator/promptCommand.ts 头注）。
      const expanded = await this._expandPromptCommand(content);
      if (expanded === null) {
        const message = await this._handleCommand(content, options);
        const text = typeof message.content === 'string' ? message.content : '';
        if (text !== '') {
          yield {
            type: 'text',
            content: text,
            sessionId: message.sessionId ?? options?.sessionId ?? '',
          } as ChatStreamChunk;
        }
        return message;
      }
      options = {
        ...options,
        runtimeSystemNote: mergeRuntimeNote(
          options?.runtimeSystemNote,
          expanded
        ),
      };
    }

    // 会话准入闸门：后台来源（系统续跑/自唤醒/计划续跑）在有待审批卡时不得进入，
    // 不得取代挂起轮或作废其审批卡（用户输入与审批后续跑不受影响）。
    const streamAdmissionSource = admissionSourceFromEntry(options);
    if (isBackgroundAdmissionSource(streamAdmissionSource)) {
      // options 未带 sessionId 时回落当前会话（与 _prepareStreamSession 同口径）
      const admissionSessionId =
        options?.sessionId ?? this.host.currentSessionIdRef.get() ?? undefined;
      const admission = await inspectSessionAdmission(
        admissionSessionId,
        streamAdmissionSource
      );
      if (!admission.admissible) {
        logger.info('streamMessage: 会话等待审批中，后台入口跳过', {
          sessionId: admissionSessionId,
          source: streamAdmissionSource,
          pendingApprovals: admission.pendingApprovals,
        });
        yield {
          type: 'status',
          statusType: STATUS_TYPE.TASK_ALL_DONE,
          content: `仍在等待审批（${admission.pendingApprovals} 张待审批卡），本次自动进入已跳过`,
          sessionId: admissionSessionId ?? '',
        } as ChatStreamChunk;
        return null as unknown as Message;
      }
    }

    const { runStreamMessage } = await import('./streamMessageFlow.js');

    // P3-3（2026-09-02）：turn 卡死看门狗（对标 Hermes turn_liveness）——
    // 每次 yield 视为活动，无产出超过阈值触发中断（覆盖"模型返回 tool_calls 后
    // 工具执行前卡死"、"LLM 流静默挂起"等 loopGuard/withToolTimeout 之外的兜底）。
    const watchdog = new TurnLivenessWatchdog({
      timeoutMs: resolveLivenessTimeout(),
      pollMs: resolveLivenessPoll(),
      onStall: (snapshot) => this._handleTurnStall(snapshot),
    });

    // T-⑥11（2026-10-03）：静默心跳。长任务（工具执行 / 模型长时间无 token）期间生成器
    // 可能数十秒~数分钟无任何 chunk，用户感知"卡住"（实测静默样本 11s~1254s，36 条用户
    // 消息中 19 条是催促）。此处按固定间隔补发一条 status chunk 作为"仍在运行"提示——
    // 纯前端可见：不落库、不入模型请求、不占通道配额。
    // ⚠ 心跳**不调用** `watchdog.touch()`：心跳是"计时"而非"进度"，若复位空闲计时，
    // 10 分钟静默熔断将永不触发（安全网失效）。真卡死的 turn 仍由看门狗中断。
    const heartbeatMs = resolveStreamHeartbeatMs();

    // BUG-C（2026-10-27）：未显式给 maxTokens ⇒ 用 DB 的该模型 max_output_tokens
    //（工具轮同用副本里的 model 名解析，保持一致；取不到则原样，保留下游 4096 兜底）
    const streamOptions = await withTurnBudget(
      options,
      this.host.getClientForModel(options?.model)
    );
    const scopedStreamHost = createScopedStreamHost(
      this.host,
      options?.sessionId ?? this.host.currentSessionIdRef.get() ?? undefined
    );
    const gen = runStreamMessage(scopedStreamHost.host, content, streamOptions);
    let started = false;
    /**
     * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：sessionId **在 turn 开始即可取得**。
     *
     * 旧实现只在第一个 chunk 到达后赋值 ⇒ 首包前的心跳分支被 `sessionId !== undefined`
     * 拦住、看门狗也尚未启动；模型首包慢/挂起时用户零反馈（实测 turn 2 静默 300s）。
     * 这里先从 `options.sessionId` 播种，首包到达后再以 chunk 携带值为准校准。
     */
    let sessionId: string | undefined = options?.sessionId;
    /** 最近一次真实 chunk 产出时刻（供心跳文案计算"已 N 秒无新输出"） */
    let lastActivityAt = Date.now();
    // 视窗开始就有 sessionId ⇒ 看门狗立即生效（首包挂起同样受安全网约束）
    if (sessionId) watchdog.start(sessionId);
    // turn 收尾保底（2026-09-25，P3-3「看门狗孤儿条目」修复）：
    // 原先 `watchdog.stop()` 只在 `while` **正常走完**时执行，两条路径会跳过它 ——
    //   ① `await gen.next()` 抛错（中止/异常从流中向上传播，实测见
    //      `.trae/specs/system-abort-reason-hardening.md`：栈落 `ChatOrchestrator.ts:985`）；
    //   ② 消费方提前终止（客户端断线 ⇒ 生成器被 `.return()`，其后代码不执行）。
    // 跳过即定时器常驻 ⇒ `timeoutMs`（默认 10 分钟）后对**已结束的 turn** 触发
    // onStall（"尝试中断"误报 + 定时器/闭包泄漏）。改 try/finally 让三条路径统一收尾。
    try {
      // 2026-12-06：首包前的**立即反馈**。此前首个 chunk 之前聊天区完全静默，
      // 用户无法区分"在等模型"与"已经挂了"。纯前端可见，不落库、不入模型请求。
      if (sessionId) {
        yield {
          type: 'status',
          content: `⏳ 已收到，正在准备本轮请求${
            options?.model ? `（${options.model}）` : ''
          }…`,
          sessionId,
        } as ChatStreamChunk;
      }
      let pending = gen.next();
      while (true) {
        // 等待下一个 chunk；期间每 heartbeatMs 无产出 ⇒ 补发一条心跳（继续等待同一 pending）
        let next: IteratorResult<string | ChatStreamChunk, Message>;
        for (;;) {
          const raced = await raceStreamHeartbeat(pending, heartbeatMs);
          if (raced !== STREAM_HEARTBEAT) {
            next = raced;
            break;
          }
          if (sessionId !== undefined) {
            const silentSeconds = Math.round(
              (Date.now() - lastActivityAt) / 1000
            );
            // 首包前用"等待模型响应"，首包后用"仍在运行"（便于用户区分慢与挂）
            yield {
              type: 'status',
              content: started
                ? `⏳ 仍在运行…（已 ${silentSeconds} 秒无新输出）`
                : `⏳ 仍在等待模型响应…（已 ${silentSeconds} 秒）`,
              sessionId,
            } as ChatStreamChunk;
          }
        }

        if (next.done) return next.value;

        if (!started) {
          // 首个 chunk 可能携带更准确的 sessionId ⇒ 以 chunk 值为准（不覆盖为 undefined）
          const chunk = next.value as { sessionId?: string };
          const chunkSessionId =
            typeof chunk === 'object' && chunk !== null
              ? chunk.sessionId
              : undefined;
          if (chunkSessionId) sessionId = chunkSessionId;
          watchdog.start(sessionId);
          started = true;
        }
        watchdog.touch();
        lastActivityAt = Date.now();
        yield next.value;
        pending = gen.next();
      }
    } finally {
      watchdog.stop();
      // 内层生成器必须显式关闭（2026-09-25，spec §6.7「内层生成器未关闭风险」）：
      // 消费方提前 `.return()` 或异常从 `await gen.next()` 抛出时，本层若只停看门狗而
      // **不关内层**，`runStreamMessage` 会**被遗弃在挂起点** ⇒ 其 `finally`（**唯一**
      // `mutex.release()` 点 + `endInteractionSpan` + 兜底检查点落盘 + `endSpan`）
      // **永不执行**（实测：Bun 下遗弃的 async generator 即使 3× 强制 GC 也不补跑 finally）。
      // 与上游 `CoreAPIImpl.chatStream` / `chat-handlers` 的 `generator.return()` 形成闭环。
      // 挂 noop catch 防孤儿 rejection（KB-INTERRUPT-ORPHAN 同口径）；正常完成时 `.return()`
      // 对已结束的生成器是 no-op。
      void gen
        .return(undefined as never)
        .catch(() => {})
        .finally(() => scopedStreamHost.dispose());
    }
  }

  /** P3-3：turn 卡死回调——日志 + 中止会话流（复用既有 abortSessionStream 路径） */
  private _handleTurnStall(snapshot: LivenessSnapshot): void {
    logger.error(
      '会话 turn 卡死看门狗触发，尝试中断（对标 Hermes turn_liveness）',
      {
        sessionId: snapshot.sessionId ?? null,
        idleSeconds: snapshot.idleSeconds,
      }
    );
    if (snapshot.sessionId) {
      this.host.abortSessionStream?.(snapshot.sessionId);
    }
  }
}
