// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * ChatOrchestrator 命令与终态收尾基类（自 ChatOrchestrator.ts 按职责拆分）。
 *
 * 承载 sendMessage 依赖的命令处理、TAOR 终态收尾方法；host 与空闲降载字段由基类共享，
 * 派生类（ChatOrchestratorSendBase / ChatOrchestrator）提供抽象辅助方法实现。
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
import { DEFAULT_REQUEST_PRIORITY } from '@shared/types/request-priority';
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

const logger = getLogger('chat:orchestrator');

/** T-⑥11：静默心跳哨兵 —— 区分「计时器到点」与「生成器产出」（`IteratorResult` 恒为对象，不会与之混淆） */
const STREAM_HEARTBEAT = Symbol('stream-heartbeat');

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

export abstract class ChatOrchestratorCommandBase {
  protected readonly host: ChatOrchestratorHost;
  protected idleScaleMonitor: { start(): void; poke(): void } | null = null;

  constructor(host: ChatOrchestratorHost) {
    this.host = host;
  }

  protected abstract _expandPromptCommand(
    content: string
  ): Promise<string | null>;
  protected abstract _handleTurnStall(snapshot: LivenessSnapshot): void;

  /** 命令处理（/ 前缀） */
  protected async _handleCommand(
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

  /**
   * T3（2026-11-17）：TAOR 收尾的**用户可见补文案**（三选一，优先级不可颠倒）。
   *
   * 从 `sendMessage` 的 `mutex.run` 回调**原样搬出**（零行为变更）：
   * ① 审批暂停 ⇒ 补"等待审批"提示（判据经 `ensureAwaitingApprovalNotice` 本轮扫描）；
   * ② 本轮被中止且末条 assistant 无可见正文 ⇒ 补同源中止文案；
   * ③ 末轮无可见文本（BUG-E）⇒ 补同源兜底文案（幂等）。
   */
  protected _settleTaorTurnOutput(args: {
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
   * P3-5（2026-09-02，对标 Hermes scale_to_zero idle 判定）：
   * 惰性启动空闲降载监控——活跃会话流（sessionMutexes 持有数）> 0 视为不空闲；
   * 空闲超过阈值触发默认降载（清理过期临时文件），新消息（inbound）自动 poke 复位。
   */
  protected async _ensureIdleScaleMonitor(): Promise<void> {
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
}
