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
 * toolReasonRound —— 推理轮（`ReActToolLoop.reason()`）主体（S4 切分第 2 片）
 *
 * **来源**：`chat/ReActToolLoop.ts#reason()`（循环检测短路 → A-path 首轮工具直通 →
 * 流式/非流式 LLM 调用 → 残缺工具调用重试 → 截断归因 → 助手消息更新/新建与投影）。
 * 方法体、注释、日志文案**逐字保留**，仅把宿主状态改为经 `ToolReasonHost` 读取。
 *
 * 日志 module 名仍为 `chat:reactToolLoop`（与拆分前一致，日志检索口径不变）。
 */

import { getLogger } from '@openliri/infra/monitoring';
import type { ChatResponse } from '@modules/ai';
import type { ReasonResult, ReActEvent, ToolCallEntry } from '@modules/query';
import type { Message } from '@modules/session/types/message.js';
import { getToolCallName } from '@modules/session/types/tool.js';
import type { ToolLoopContext, ToolLoopInput } from './ToolLoopRunner.js';
import { attributeReasonRound } from './agentReasonAttribution';
import { stripBareExploration } from './services/bareExplorationStripper';
import {
  mergeResponseToolCalls,
  toToolCallDeclarations,
} from './utils/toolCallDeclarations.js';
import { safeStringify } from './toolResultPostProcess.js';
// L3（2026-12-12）：本轮是否带 tool_calls 的**唯一判定口径**（单一 step 原语）
import { hasStepToolCalls } from './stepRequest.js';
import type { StreamingLlm } from './streamingLlm.js';

const logger = getLogger('chat:reactToolLoop');

/** 残缺工具调用检测：LLM 输出尾部残留未闭合的标签 */
const TRUNCATED_TAG_RE =
  /<\/?(?:parameter|invoke|tool_call|tool_calls)\b[^>]*>\s*$/i;

/**
 * 一期 F1-2（2026-09-23 修复计划）："provider 未报结束原因"的统一哨兵值。
 *
 * 此前同一事实在三个位置有不同取值（诊断日志 `?? 'unknown'`、助手消息落库
 * `|| 'stop'`），噪声污染可观测性；现收敛为单一取值。取 `'unknown'` 而非 `'stop'`
 * ——后者会把"未知"谎报为"正常结束"（与 AB-3 既有修复方向一致）。
 */
const UNKNOWN_FINISH_REASON = 'unknown';

/** 推理轮所需的最小循环状态面（超集由 `ReActToolLoopState` 结构满足） */
export interface ToolReasonLoopState {
  assistantMessage: Message | null;
  toolTurnCount: number;
  loopDetected: { detector: string; message: string } | null;
}

/** `runToolReasonRound` 的宿主依赖（每次调用重建；纯读或薄闭包） */
export interface ToolReasonHost {
  ctx: ToolLoopContext;
  loopState: ToolReasonLoopState;
  streamingLlm: StreamingLlm;
  /** 骨架轮次（日志归因用；调用时快照） */
  iteration: number;
  setLastRoundHadThinking(value: boolean): void;
  emitProjection(message: Message): void;
  setOrderFlushedMessageId(id: string | null): void;
}

export async function* runToolReasonRound(
  input: ToolLoopInput,
  context: ToolLoopContext | undefined,
  host: ToolReasonHost
): AsyncGenerator<ReActEvent, ReasonResult<ToolLoopContext>, unknown> {
  const { ctx, loopState, streamingLlm } = host;
  // 本轮 thinking 标记重置（reasoning-only 检测用，对标 openclaw 2026-09-01）
  host.setLastRoundHadThinking(false);

  // 4. 循环检测已触发 → 不再调 LLM，直接结束
  if (loopState.loopDetected) {
    return { text: '', toolCalls: [], finishReason: 'stop', context };
  }

  // A. 首轮已有待执行工具（流式主路径：主回复 LLM 已产出 tool_calls）→ 直接执行，不再调 LLM。
  //    对齐旧类 run()：currentToolCalls.length > 0 时跳过初始 LLM 调用直接进工具循环。
  if (
    loopState.toolTurnCount === 0 &&
    !input.needsInitialLlmCall &&
    input.currentToolCalls.length > 0
  ) {
    const toolCalls: ToolCallEntry[] = input.currentToolCalls.map((tc) => ({
      id: tc.id,
      name:
        getToolCallName(tc as { name?: string; function?: string }) || tc.name,
      input: tc.arguments ?? {},
    }));
    return {
      // 主回复流已显示该文本，A-path 不再重复输出（转换层 reasoning_end 会跳过空文本）
      text: '',
      toolCalls,
      finishReason: 'tool_calls',
      context,
    };
  }

  // LLM 调用（M4 方案 A）：流式路径逐 chunk 增量 yield（reasoning_delta/thinking_delta，P0-C 恢复）；
  // 非流式路径整段返回。
  let response: ChatResponse;
  let cleanContent = '';
  if (input.nonStreaming) {
    response = await streamingLlm.callLlmNonStreaming();
    cleanContent = response.content ?? '';
  } else {
    response = yield* streamingLlm.consumeStreamingLlm(false);
    cleanContent = response.content ?? '';
  }

  // 1. 残缺工具调用重试：流式输出尾部残留未闭合标签且无 tool_calls → 重试一次
  if (
    !hasStepToolCalls(response) &&
    TRUNCATED_TAG_RE.test(cleanContent.trimEnd())
  ) {
    logger.warn('reactToolLoop:truncated_tool_call_retry', {
      sessionId: ctx.session.id,
      contentTail: cleanContent.slice(-160),
    });
    // 5. 残缺重试时 maxTokens 加倍（对齐旧类 _streamLlmRound L868-870），提高完整输出概率
    if (input.nonStreaming) {
      response = await streamingLlm.callLlmNonStreaming();
    } else {
      response = yield* streamingLlm.consumeStreamingLlm(true);
    }
    cleanContent = response.content ?? '';
  }

  const toolCalls: ToolCallEntry[] = (response.tool_calls ?? []).map((tc) => ({
    id: tc.id,
    name:
      getToolCallName(tc as { name?: string; function?: string }) || tc.name,
    input: tc.arguments ?? {},
  }));

  // N-1 / N-13（2026-11-06）：截断归因（半截工具调用 + 推理占比）。只读取证，**不执行**。
  // 外移到 `agentReasonAttribution`（本文件逼近 R04-001 的 2000 行上限）。
  const { partialToolCalls, thinkingRatio, hadReasoning } =
    attributeReasonRound(response, streamingLlm.lastRoundChunkStats());
  // 2026-11-09：非流式没有 thinking chunk ⇒ 用响应体 reasoning 补本轮思考标记（与流式同口径）
  if (hadReasoning) host.setLastRoundHadThinking(true);

  // 排查锚点：每轮推理产出的工具调用默认可见。circuit_breaker 触发时，
  // 配合 onToolCall end 和工具自身失败日志，可完整还原"AI 决策 → 工具执行 → 失败"链路。
  // 参数 JSON 化后截断 200 字符（命令类工具如 powershell/bash 必须能看到命令内容）。
  if (toolCalls.length > 0) {
    logger.info('reactToolLoop:reason_tool_calls', {
      sessionId: ctx.session.id,
      iteration: host.iteration,
      toolCallCount: toolCalls.length,
      toolCalls: toolCalls.map((tc) => ({
        name: tc.name,
        argsPreview: safeStringify(tc.input).slice(0, 200),
      })),
      finishReason:
        (response as { finishReason?: string }).finishReason ??
        (response as { stop_reason?: string }).stop_reason ??
        UNKNOWN_FINISH_REASON,
    });
  }

  // D. 对齐旧类 _prepareNextRound：清洗叙述 + tool_calls metadata + 助手消息落盘
  // 2026-12-08：只在**本轮确有工具调用**时剥离裸探索段。纯文本轮是最终回答，
  // 任何"探索句"判定都可能误删正文（真机 session_mwimnz3w19d293532a：0 工具调用的
  // 幂等回答被删掉 3 句结论）。
  const repairedContent =
    toolCalls.length > 0 ? stripBareExploration(cleanContent) : cleanContent;
  const resp = response as unknown as {
    finishReason?: string;
    stop_reason?: string;
  };

  // P0-fix: 如果 assistantMessage 已存在（流式主路径已创建），更新它而不是创建新消息
  // 这解决了重复消息问题：streamMessageFlow.ts 创建第一条后，ReActToolLoop 不应再创建第二条
  // 注意：不调用 addAndPersistMessage，因为 _finalizeStreamMessage 会在最后统一持久化
  if (loopState.assistantMessage) {
    const existingMsg = loopState.assistantMessage;
    existingMsg.content = repairedContent;
    existingMsg.finishReason =
      resp.finishReason || resp.stop_reason || UNKNOWN_FINISH_REASON;
    if (response.tool_calls?.length) {
      // 2026-11-20：跨步复用同一消息 ⇒ **合并**声明（旧实现整表覆盖 ⇒ 其余 tool 结果成孤儿）
      existingMsg.metadata = {
        ...existingMsg.metadata,
        tool_calls: mergeResponseToolCalls(
          existingMsg.metadata,
          response.tool_calls
        ),
      };
    }
    logger.debug('reactToolLoop:reason updated existing assistantMessage', {
      sessionId: ctx.session.id,
      messageId: existingMsg.id,
      contentLength: repairedContent.length,
    });
  } else {
    const assistantMsg = ctx.messageService.createAssistantMessage(
      repairedContent,
      {
        sessionId: ctx.session.id,
        // P1-3：复用工具轮入口预分配的 id（A3），保证 chunk 事件与落盘 id 一致
        id: streamingLlm.activeToolRoundMessageId(),
      }
    );
    assistantMsg.finishReason =
      resp.finishReason || resp.stop_reason || UNKNOWN_FINISH_REASON;
    if (response.tool_calls?.length) {
      assistantMsg.metadata = {
        ...assistantMsg.metadata,
        tool_calls: toToolCallDeclarations(response.tool_calls),
      };
    }
    host.emitProjection(assistantMsg);
    host.setOrderFlushedMessageId(assistantMsg.id);
    loopState.assistantMessage = assistantMsg;
  }

  // LoopDetector 的 no_tool_call 连击只由 TAOR 判定（run 内可跨轮累计）；
  // 流式路径一旦"无工具调用"即收尾，连击结构上不可能累积 ⇒ 不再写该计数。
  return {
    text: cleanContent,
    toolCalls,
    // 修复（2026-09-03）：保留真实终止原因而非无 tool_calls 一律改写 'stop'——
    // 输出被 max_tokens 截断时上层（onIncompleteTurn）依赖该信号决定"续接重试"，
    // 改写为 'stop' 会让"截断中断"伪装成"正常结束"，任务半途而废（用户感知"才提要求就中断"）。
    // 一期 F1-2（2026-09-23）：**取消"有 tool_calls 就覆盖"的分支优先级**——那种覆盖
    // 恰恰吃掉了上面这条修复要保住的截断信号（"被截断 + 只吐出半个 tool_calls"是最常见
    // 形态）。现约定：provider 真实值优先（不覆盖）；"本轮是否有工具调用"由
    // `toolCalls.length` 独立表达，无需借 finishReason 承载；原始值另存
    // rawFinishReason，信息不销毁（不参与控制流）。
    finishReason:
      ((resp.finishReason ??
        resp.stop_reason) as ReasonResult<ToolLoopContext>['finishReason']) ??
      (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
    rawFinishReason:
      resp.finishReason ?? resp.stop_reason ?? UNKNOWN_FINISH_REASON,
    // N-1（2026-11-06）：半截工具调用只作归因，不进 `toolCalls` ⇒ 不会被执行
    ...(partialToolCalls.length > 0 ? { partialToolCalls } : {}),
    // N-13（2026-11-06）：推理占流式分片比例（无分片计数时缺省）
    ...(thinkingRatio !== undefined ? { thinkingRatio } : {}),
    context,
  };
}
