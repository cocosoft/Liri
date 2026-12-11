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
 * streamMessageResponseCommit —— 本轮响应的收口段（S4 切分第 2 片）
 *
 * **来源**：`streamMessageFlow.runStreamMessage` 中「尝试循环结束 → 工具轮开始」之间的
 * 整段（`turn/end` 写入 → 用量/延迟观测 → 管线内容修复与用量记录 → 助手消息构建 →
 * 无工具回合终稿护栏 → 轻量检查点）外移为具名阶段。
 *
 * **职责（单一：一次响应如何收口成助手消息）**：
 *   ① 无工具回合补写 `turn/end`（`decideTurnEnd` 唯一映射）
 *   ② `llm.done` span 事件 + 循环统计日志 + 发送前后 token 闭环诊断
 *   ③ 管线 `finalResponse` / `accumulatedContent` / `requestId` 接线 → 内容修复 → 用量记录
 *   ④ Telemetry + 用量通知 + 助手消息构建（复用入口预生成的 id）+ 流式落盘标记
 *   ⑤ 无工具回合终稿护栏（命中 ⇒ 投影事件回写 + 审计留痕 + 前端标注）
 *   ⑥ 记忆/路径后处理 + 轻量检查点
 *
 * **行为等价**：顺序、日志文案、事件载荷与「无工具回合才校验」的门控**逐字未变**；
 * 日志 module 名仍为 `chat:streamFlow`。本段**无 yield** ⇒ 普通 async 函数。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { StreamingThinkScrubber } from '@openliri/service/streaming';
import { getOutputGuardRegistry } from '@openliri/infra/security';
import { agentTelemetry } from '@modules/agent';
import { createFragment, renderFragment } from '@modules/context';
import {
  lintMermaidBlocks,
  formatMermaidIssues,
} from '@openliri/infra/utils/mermaidLint';
import { renderGoalTemplate } from '@openliri/infra/constants/goalTemplates';
import type { ChatResponse } from '@modules/session/types/message.js';
import type { Message } from '@modules/session/types/message.js';
import type { StreamMessageOptions } from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { MaxOutputRetryState, ToolAwareClient } from '@modules/ai';
import type { ToolDefinition } from '@modules/ai';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import type { makeEventEmitter } from './streamMessageEvents.js';
import type { PlainTextCheckpoint } from '../services/PlainTextCheckpoint.js';
import type { createStreamLoopStats } from './preSendContextProtection.js';
// 2026-12-11（单一判定点）：`turn/end.finishReason` 的唯一映射入口
import { decideTurnEnd } from '../services/turnRuntime.js';
import {
  extractUsageFromResponse,
  extractModelFromResponse,
} from '@modules/ai';
import {
  logInferenceUsage,
  logStreamLoopDone,
} from './preSendContextProtection.js';
import { savePlainTextCheckpoint } from './plainTextCheckpointSave.js';
// P0-1② 覆盖面补齐（2026-10-04，final-output-guard-no-tool-turns.md）：无工具回合终稿校验
import { guardFinalOutput } from '../finalOutputGuard.js';
// PC-1（2026-10-07）：护栏命中 ⇒ 下发前端（消息级"已打码/已阻断"标注，不再静默改写）
import {
  appendOutputGuardAudit,
  notifyOutputGuardResult,
} from '../outputGuards/index.js';
import {
  resolveStreamFinishReason,
  buildTurnEndData,
} from './streamMessageHelpers.js';

const logger = getLogger('chat:streamFlow');

type PreparedStreamCtx = Awaited<
  ReturnType<ChatOrchestratorHost['_prepareStreamSession']>
>;
type StreamPipelineSnapshot = ReturnType<
  ChatOrchestratorHost['_createStreamPipeline']
>;

export interface StreamResponseCommitInput {
  host: ChatOrchestratorHost;
  session: ChatSession;
  options?: StreamMessageOptions;
  /** 本轮有效模型（诊断日志用） */
  turnModel?: string;
  /** 管线（`_createStreamPipeline` 产物） */
  pipeline: StreamPipelineSnapshot;
  /** 管线用户正文（`ctx.content`，记忆提取/路径校验用） */
  pipelineContent: string;
  /** 流式开始时间（回填 `assistantMessage.startedAt`） */
  streamStartedAt: Date;
  /** 入口预生成的助手消息 id（与 chunk 事件 `messageId` 一致） */
  assistantMessageId: string;
  plainTextCheckpoint: PlainTextCheckpoint;
  /** 单一事件 append 入口（P2-1c） */
  emitEvent: ReturnType<typeof makeEventEmitter>;
  streamSpan: PreparedStreamCtx['streamSpan'];
  /** `turn/start` ↔ `turn/end` 配对追踪（与调用方共享同一对象） */
  turnTrace: { started: boolean; turnNo: number; ended: boolean };
  finalResponse: ChatResponse | null;
  /** 本轮 API 消息（终稿护栏修复轮复用同一装配） */
  apiMessages: Array<Record<string, unknown>>;
  /** 尝试循环累计正文（终稿护栏命中时会被改写） */
  accumulatedContent: string;
  retryState: MaxOutputRetryState;
  streamAbortController: AbortController;
  activeClient: ToolAwareClient;
  toolDefinitions: ToolDefinition[];
  currentTurnNo: number;
  /** 本请求（attempt）的 requestId：`request/start` 的 seq；取不到 ⇒ undefined（不硬凑） */
  currentRequestId?: number;
  streamErrorDetail?: string;
  streamStats: ReturnType<typeof createStreamLoopStats>;
  /** 本轮 LLM 计时基准（流式开始时刻，`streamLlmDuration` 用） */
  streamLlmStartTime: number;
}

export interface StreamResponseCommitResult {
  assistantMessage: Message;
  /** 终稿护栏命中后的正文（未命中 ⇒ 与入参一致） */
  accumulatedContent: string;
}

export async function commitStreamResponse(
  input: StreamResponseCommitInput
): Promise<StreamResponseCommitResult> {
  const {
    host,
    session,
    options,
    turnModel,
    pipeline,
    pipelineContent,
    streamStartedAt,
    assistantMessageId,
    plainTextCheckpoint,
    emitEvent,
    streamSpan,
    turnTrace,
    finalResponse,
    apiMessages,
    retryState,
    streamAbortController,
    activeClient,
    toolDefinitions,
    currentTurnNo,
    currentRequestId,
    streamErrorDetail,
    streamStats,
    streamLlmStartTime,
  } = input;
  let accumulatedContent = input.accumulatedContent;
  let assistantMessage: Message;

  // M1：正常结束追加 turn/end；有工具调用时延迟到工具循环后补写（P0-fix-3，防 tool/result 落 turn 外）。
  const hasToolCalls =
    Array.isArray(finalResponse?.tool_calls) &&
    finalResponse!.tool_calls.length > 0;
  if (!hasToolCalls) {
    // P3-7a: seq 由 append 原子分配（seq: 0）
    // 2026-12-11（单一判定点）：不再把 LLM 原生 `finishReason` 直接当 `turn/end.finishReason`
    //（词表不同：`length` 不是回合终态），统一交给 `decideTurnEnd` 映射。
    const finishReason = decideTurnEnd({
      stopReason: finalResponse?.finishReason,
    });
    // P2-1c：单一 append 入口（失败不阻断主流程 · CS03）
    await emitEvent({
      type: 'turn/end',
      seq: 0,
      time: Date.now(),
      sessionId: session.id,
      data: buildTurnEndData({
        // P0-fix-2：复用 turn/start 写入的编号（重启后从事件日志恢复，不重复）
        turn: currentTurnNo > 0 ? currentTurnNo : host.toolRoundCount + 1,
        finishReason,
        ...(streamErrorDetail ? { errorDetail: streamErrorDetail } : {}),
      }),
    });
    turnTrace.ended = true;
  }
  const responseUsage = extractUsageFromResponse(finalResponse);
  streamSpan.addEvent('streamMessage.llm.done', {
    'content.length': accumulatedContent.length,
    finishReason: resolveStreamFinishReason(finalResponse) ?? 'unknown',
    'toolCalls.count': finalResponse?.tool_calls?.length ?? 0,
    'usage.inputTokens': responseUsage?.inputTokens ?? 0,
    'usage.outputTokens': responseUsage?.outputTokens ?? 0,
  });

  logStreamLoopDone(
    streamStats,
    session.id,
    resolveStreamFinishReason(finalResponse) ?? 'unknown',
    finalResponse?.tool_calls?.length ?? 0,
    {
      model: turnModel ?? 'unknown',
      retryCount: retryState.retryCount,
      accumulatedContentLength: accumulatedContent.length,
    }
  );

  // 诊断日志：发送前估算 vs 发送后 API 返回真实 usage（闭环对比截断/压缩效果）
  await logInferenceUsage(
    session.id,
    // 2026-09-27（模型归属）：原为 `options?.model ?? 'unknown'` —— 自发轮次恒为 unknown。
    // 诊断日志同样应记**实际使用的模型**（provider 回显优先，回落本轮有效模型）。
    extractModelFromResponse(
      finalResponse ?? {},
      turnModel ?? options?.model ?? 'unknown'
    ),
    finalResponse,
    apiMessages,
    toolDefinitions
  );
  // R16：每日预算**记账**已收敛到 `ChatManager.recordChatResponseUsage`（每次模型响应即记，
  // 覆盖主/快速/流式路径）；此处不再记账（原 `recordDailyUsage(finalResponse)` 仅记**最后一次**调用）。
  // TB-11 修复（2026-09-23）：把本轮最终响应接进管线 ctx。
  // 该字段在 `ChatManager._createStreamPipeline` 里初始化为 `null` 后**全仓无赋值点**
  // （grep `ctx.finalResponse` 命中的全是读取），故流式路径下 `StreamPipeline` 的三个
  // 消费者恒读到 null：`recordUsage()`（用量事件不落盘）、`notifyUsage()`（前端 usage
  // chunk 不发）、`createAssistantMessage()`（finishReason 恒 'stop'，AB-3 修复空转）。
  // 非流式路径不经本管线（sendMessageFlow 直接调 `recordChatResponseUsage`），不受影响。
  pipeline.ctx.finalResponse = finalResponse;

  // 管线 — 内容修复 + 输出（repairContent 从 ctx.accumulatedContent 读取，须先同步局部累积）
  pipeline.ctx.accumulatedContent = accumulatedContent;
  // P2-2（2026-09-23）：把本请求的 requestId 接进管线 ctx（与上方 `finalResponse` 同一手法）
  // ⇒ `recordUsage()` 写**用量条**时带上同一 requestId，与**延迟条**归并为一个请求区间。
  pipeline.ctx.requestId = currentRequestId;
  const finalContent = pipeline.repairContent();
  options?.onStream?.(finalContent);
  // 管线 — 用量记录
  pipeline.recordUsage();

  // Phase 2: Telemetry + Trajectory THINK 完成
  const streamLlmDuration = Date.now() - streamLlmStartTime;
  if (host.ENABLE_TELEMETRY) {
    try {
      agentTelemetry.recordTokens(
        session.id,
        responseUsage?.inputTokens ?? 0,
        responseUsage?.outputTokens ?? 0
      );
    } catch (err) {
      logger.debug('Telemetry recording skipped', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // 通知外部：本次 LLM 响应的词元用量
  pipeline.notifyUsage();

  // 创建助手消息
  // P0 根治（2026-08-14）：复用前端透传的 assistantId（如存在），
  // 使前端 updateMessageBlocks(assistantId) 直接命中，不再依赖兜底取最后一条 assistant。
  // P1-2（2026-08-23）：缺失时复用入口预生成的 assistantMessageId（N3/A3），
  // 保证 chunk 事件 messageId 与落盘消息 id 一致。
  assistantMessage = pipeline.createAssistantMessage(finalContent, {
    id: assistantMessageId,
  });
  // 排查日志：确认助手消息 ID 来源（前端透传 vs 后端自动生成）与内容规模
  logger.debug('streamMessageFlow:assistantMessage created', {
    sessionId: session.id,
    messageId: assistantMessage.id,
    idSource: options?.assistantMessageId
      ? 'frontend_passthrough'
      : 'auto_generated',
    contentLength: finalContent.length,
  });
  assistantMessage.startedAt = streamStartedAt; // 1.6：回填流式开始时间（createdAt 为完成时间）
  // 关键修复：标记此消息已通过 appendStreamEvent 流式写入了 thinking/text/tool_call chunk。
  // ChatManager._appendEventsForMessage 将仅对带此标记的消息跳过 convertMessage 生成的完整
  // text/thinking 事件，避免流式 chunk 与完整正文双份写入。
  // 非流式生成的消息（如 ReAct reason 回填、非流式 API 返回、会话恢复重建）
  // 不会有此标记，必须完整写入 text/thinking 到 events.jsonl，
  // 否则前端回放时 content 为空 → 触发"生成中断"误报。
  assistantMessage.metadata = {
    ...(assistantMessage.metadata ?? {}),
    __streamedEventsWritten: true,
  };

  // P0-1② 覆盖面补齐（2026-10-04，`.trae/specs/final-output-guard-no-tool-turns.md`）：
  // **无工具回合**的终稿校验。原自纠钩子只在 ReAct 工具循环内生效，而循环被
  // `tool_calls>0` 门控（见本函数下方）⇒ 无工具回合**从不被校验**（运行时已证）。
  // 此处复用共享守卫：命中 ⇒ 先落 `validation/injected` ⇒ 同源一次修复
  // ⇒ 经 `updateMessageBlocks` **替换**已流出正文（与工具轮 supersede 同语义）。
  // 有工具回合仍由循环内的原钩子负责（本条**不介入**，避免双写）。
  if (!finalResponse?.tool_calls || finalResponse.tool_calls.length === 0) {
    const guardResult = await guardFinalOutput(accumulatedContent, {
      lint: lintMermaidBlocks,
      // 13-P2-1：统一输出护栏（默认空注册 ⇒ 行为与原状一致）
      outputGuards: getOutputGuardRegistry().list(),
      renderInstruction: (issues) =>
        renderGoalTemplate('mermaid_repair', {
          issues: formatMermaidIssues(issues),
        }),
      emitValidationInjected: async (issues, instruction) => {
        await host.appendStreamEvent(session.id, {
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
        // 同源修复：复用本轮同一 provider client 与消息装配（CS01：不另起第二套装配）。
        // 修复指令按既有 `steering` 片段渲染，与工具轮回喂形态一致。
        const repairStream = activeClient.streamMessage(
          [
            ...apiMessages,
            {
              role: 'user',
              content: renderFragment(
                createFragment({ kind: 'steering', text: instruction })
              ),
            },
          ] as unknown as Parameters<typeof activeClient.streamMessage>[0],
          {
            ...options,
            maxTokens: retryState.nextMaxTokens,
            signal: streamAbortController.signal,
          }
        );
        let repaired = '';
        // 与主流程同源擦洗（think 擦除 / response 标签剥离）——
        // 否则修复轮会把 <response> 等协议标签带进正文（实测泄漏）。
        const repairScrubber = new StreamingThinkScrubber();
        for await (const ch of repairStream) {
          if (typeof ch === 'string') {
            repaired += repairScrubber.scrub({
              content: ch,
              isComplete: false,
            }).content;
          }
        }
        return repaired;
      },
    });
    // S0（2026-12-11）：护栏改写正文后**统一**回写 blocks（只投递投影事件，不直调持久化）
    const finalTextRewritten =
      guardResult.blocked || guardResult.repaired || guardResult.redacted;
    if (finalTextRewritten) {
      accumulatedContent = guardResult.text;
      await host.emitMessageProjection({
        type: 'message/blocks',
        sessionId: session.id,
        messageId: assistantMessage.id,
        blocks: [{ type: 'text', content: guardResult.text }],
        text: guardResult.text,
      });
    }
    if (guardResult.blocked) {
      // 13-P2-1：统一护栏阻断 ⇒ 以安全替代文本覆盖已流出正文（不再做 mermaid 修复）
      logger.warn('streamMessage:no_tool_final_output_blocked', {
        sessionId: session.id,
        reason: guardResult.blockReason,
      });
    } else if (guardResult.repaired || guardResult.redacted) {
      logger.info('streamMessage:no_tool_final_output_repaired', {
        sessionId: session.id,
        issueCount: guardResult.issues.length,
        repaired: guardResult.repaired,
        redacted: guardResult.redacted === true,
        guardIssueCount: guardResult.guardIssues?.length ?? 0,
      });
    }
    // PC-1：护栏命中（打码/阻断）⇒ 下发前端，用户可见"已打码/已阻断"而非静默改写。
    // 未命中 ⇒ `notifyOutputGuardResult` 内部不下发（CS03：无命中零开销）。
    notifyOutputGuardResult(session.id, assistantMessage.id, guardResult);
    // P4：改写**持久留痕**（`validation/output_guard_applied`，log-only 不进消息 surface）。
    // 默认仅元数据（动作/护栏名/原文长度/原文 SHA-256）；原文需 `OUTPUT_GUARD_KEEP_ORIGINAL=true`。
    await appendOutputGuardAudit(
      (event) => host.appendStreamEvent(session.id, event),
      session.id,
      assistantMessage.id,
      guardResult
    );
  }

  // 管线 — 记忆提取 + 路径校验 + post hooks
  await pipeline.postProcess(pipelineContent);

  // P2（08-09）：普通对话轻量检查点
  savePlainTextCheckpoint({
    checkpoint: plainTextCheckpoint,
    session,
    trigger: 'main',
    finishReason: resolveStreamFinishReason(finalResponse) ?? 'unknown',
    contentLength: accumulatedContent.length,
    toolCalls: finalResponse?.tool_calls,
  });

  return { assistantMessage, accumulatedContent };
}
