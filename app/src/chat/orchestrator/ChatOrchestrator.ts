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
import { STREAM_INNER_CLOSE_TIMEOUT_MS } from '@openliri/infra/constants';
// PC-1（2026-10-07）：护栏命中 ⇒ 下发前端（消息级"已打码/已阻断"标注，不再静默改写）
import {
  appendOutputGuardAudit,
  notifyOutputGuardResult,
} from '../outputGuards/index.js';
// A5（2026-10-05）：跨会话资源治理（非流式路径准入点）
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
import { isUserVisibleStreamActivity } from './streamActivityVisibility';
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
const CHAT_STREAM_HEARTBEAT = Symbol('stream-heartbeat');

/**
 * T-⑥11：等待 `pending`（`gen.next()`），超过 `ms` 无产出则返回 `CHAT_STREAM_HEARTBEAT` 哨兵。
 *
 * **不消费也不丢弃 `pending`**：计时到点后调用方仍持有**同一个** Promise 继续等待，
 * 否则会丢失已就绪但尚未取走的 chunk。计时器在返回前清理，无泄漏。
 */
async function raceStreamHeartbeat<T>(
  pending: Promise<IteratorResult<T>>,
  ms: number
): Promise<IteratorResult<T> | typeof CHAT_STREAM_HEARTBEAT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<typeof CHAT_STREAM_HEARTBEAT>((resolve) => {
        timer = setTimeout(() => resolve(CHAT_STREAM_HEARTBEAT), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 关闭内层生成器并等待其 finally 收尾；超过上限返回 `true`（由调用方记录告警并释放作用域）。
 * 绝不向外抛错（孤儿 rejection 已消费）。
 */
async function closeInnerStream<T>(
  gen: AsyncGenerator<unknown, T, unknown>,
  timeoutMs: number
): Promise<{ timedOut: boolean; error?: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      gen.return(undefined as never).then(
        () => ({ timedOut: false }),
        (error: unknown) => ({ timedOut: false, error })
      ),
      new Promise<{ timedOut: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }),
    ]);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 2026-10-19（CI 断环）：宿主端口已下沉到叶子模块 `./ChatOrchestratorHost`。
import type {
  ChatOrchestratorDeps,
  ChatOrchestratorHost,
} from './ChatOrchestratorHost.js';
import { createScopedStreamHost } from './scopedStreamHost';
import {
  advanceSessionEpoch,
  createExecutionScope,
  withActiveExecutionScope,
} from '../manager/sessionExecutionScope';
// T3（2026-11-17）：阶段函数的编排上下文类型（`type` 导入，运行时零依赖）
import type { SendMessageContext } from './sendMessageFlow.js';

import { ChatOrchestratorSendBase } from './chatOrchestratorSendBase';
export type {
  ChatOrchestratorDeps,
  ChatOrchestratorHost,
} from './ChatOrchestratorHost.js';

/**
 * ChatOrchestrator — 消息编排门面
 *
 * 提供 sendMessage（非流式）/ streamMessage（流式）编排入口。
 * 大段阶段逻辑委托给 sendMessageFlow / streamMessageFlow 函数模块，
 * 本类保持薄编排（< 800 行），满足 R04-001。
 */
export class ChatOrchestrator extends ChatOrchestratorSendBase {
  constructor(deps: ChatOrchestratorDeps) {
    super(deps);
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
  protected async _assembleSendTurnTools(
    ctx: SendMessageContext,
    session: ChatSession
  ): Promise<void> {
    const chatModePolicy = resolveChatModePolicy(
      (session.metadata as Record<string, unknown> | undefined)?.chatMode
    );
    // #1619：普通轮消费统一路由决策派生专用预设（提示词片段 + 工具面收窄 + 模型档位）
    const { resolveRouteDecision } = await import('../manager/routing');
    const {
      filterToolSchemasByRoutePreset,
      resolvePresetModelTaskType,
      resolveRouteTaskPreset,
    } = await import('@shared/utils/routeTaskPreset');
    const { recordRouteDecision } =
      await import('@openliri/infra/utils/contracts/routeDecisionRecorder');
    const routeDecision = resolveRouteDecision(ctx.content);
    // #1872：普通聊天轮同样记录 route/decision（与决策输入同源）
    void recordRouteDecision({
      sessionId: session.id,
      text: ctx.content,
      source: 'chat',
    });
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
    const { applyWorkModeToSystemPrompt, resolveWorkModeFromMetadata } =
      await import('../workMode');
    const { resolvePlanArtifactFromMetadata } =
      await import('@openliri/infra/utils/contracts/planArtifact');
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
      // #2975：显式预设 routeKey 优先；缺省才回落到模式档位 / 派生任务类型。
      const fallbackTaskType =
        chatModePolicy.routeKey === 'coding'
          ? 'coding'
          : routeDecision.modelTaskType === 'agent'
            ? 'agent'
            : 'chat';
      const effectiveTaskType = resolvePresetModelTaskType(
        routePreset,
        fallbackTaskType
      );
      const route =
        effectiveTaskType === 'coding'
          ? RouteKey.CODING
          : effectiveTaskType === 'agent'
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
  protected async _guardNoToolFinalOutput(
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
  protected _seedTAORPendingToolCalls(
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
  protected _toTaorMessages(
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
  protected _bridgeTaorAbort(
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
   * P2-7（2026-11-10）：`chat.pre-message` hook 前置 —— 允许 hook 改写本轮用户内容。
   *
   * 从 `sendMessage` 的 `mutex.run` 回调中**原样搬出**（零行为变更），用于把该回调的
   * 圈复杂度从 102 降到棘轮阈值（≥100）之内。
   */
  protected async _applyPreMessageHooks(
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
  protected _prepareOutgoingUserMessage(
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
  protected async _expandPromptCommand(
    content: string
  ): Promise<string | null> {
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
    /**
     * P1（#2975）：最近一次**用户可见**活动时刻。
     *
     * 工具轮的 `execution_phase`（浮动进度栏）与瞬态状态块不算对话输出，不能复位
     * 可见心跳计时；否则长工具轮中"已 N 秒无新输出"的提示永远不会发出。
     */
    let lastVisibleActivityAt = Date.now();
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
          // #2820：结构化标记为内部过渡状态（AI_THINKING），前端据此丢弃、不落盘
          statusType: STATUS_TYPE.AI_THINKING,
          sessionId,
        } as ChatStreamChunk;
      }
      let pending = gen.next();
      while (true) {
        // 等待下一个 chunk；期间每 heartbeatMs 无产出 ⇒ 补发一条心跳（继续等待同一 pending）
        let next: IteratorResult<string | ChatStreamChunk, Message>;
        for (;;) {
          const raced = await raceStreamHeartbeat(pending, heartbeatMs);
          if (raced !== CHAT_STREAM_HEARTBEAT) {
            next = raced;
            break;
          }
          if (sessionId !== undefined) {
            const silentSeconds = Math.round(
              (Date.now() - lastVisibleActivityAt) / 1000
            );
            // 首包前用"等待模型响应"，首包后用"仍在运行"（便于用户区分慢与挂）
            yield {
              type: 'status',
              content: started
                ? `⏳ 仍在运行…（已 ${silentSeconds} 秒无新输出）`
                : `⏳ 仍在等待模型响应…（已 ${silentSeconds} 秒）`,
              sessionId,
            } as ChatStreamChunk;
            lastVisibleActivityAt = Date.now();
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
        // P1（#2975）：内层持续产出 execution_phase（每 5s）时，race 永远等不到心跳超时；
        // 在真实 chunk 到达后补一次"距上次可见输出"判定，让长工具轮也能每 45s 给用户反馈。
        const chunkVisible = isUserVisibleStreamActivity(next.value);
        if (
          sessionId !== undefined &&
          !chunkVisible &&
          Date.now() - lastVisibleActivityAt >= heartbeatMs
        ) {
          const silentSeconds = Math.round(
            (Date.now() - lastVisibleActivityAt) / 1000
          );
          yield {
            type: 'status',
            content: `⏳ 仍在运行…（已 ${silentSeconds} 秒无新输出）`,
            sessionId,
          } as ChatStreamChunk;
          lastVisibleActivityAt = Date.now();
        }
        if (chunkVisible) lastVisibleActivityAt = Date.now();
        watchdog.touch();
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
      // #2745：不能 fire-and-forget（消费方会立刻返回，旧 finalize 仍在写事件/持锁）；
      // 这里 await 内层 finally 有界完成，超时才记录告警并释放作用域。
      const controllerBeforeClose = sessionId
        ? this.host.sessionAbortControllers.get(sessionId)
        : undefined;
      try {
        const closeResult = await closeInnerStream(
          gen,
          STREAM_INNER_CLOSE_TIMEOUT_MS
        );
        if (closeResult.timedOut) {
          logger.warn('streamMessage: 内层生成器关闭超时，已释放作用域', {
            sessionId,
            timeoutMs: STREAM_INNER_CLOSE_TIMEOUT_MS,
          });
          // 仅在“锁未持有且 controller 仍是本次快照”时兜底清理，避免误删新流
          const current = sessionId
            ? this.host.sessionAbortControllers.get(sessionId)
            : undefined;
          const mutex = sessionId
            ? this.host.sessionMutexes.get(sessionId)
            : undefined;
          const locked =
            typeof mutex?.isLocked === 'function' && mutex.isLocked();
          if (
            sessionId &&
            controllerBeforeClose &&
            current === controllerBeforeClose &&
            !locked
          ) {
            this.host.sessionAbortControllers.delete(sessionId);
          }
        } else if (closeResult.error) {
          logger.warn('streamMessage: 内层生成器关闭失败', {
            sessionId,
            error:
              closeResult.error instanceof Error
                ? closeResult.error.message
                : String(closeResult.error),
          });
        }
      } finally {
        scopedStreamHost.dispose();
      }
    }
  }

  /** P3-3：turn 卡死回调——日志 + 中止会话流（复用既有 abortSessionStream 路径） */
  protected _handleTurnStall(snapshot: LivenessSnapshot): void {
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
