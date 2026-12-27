/**
 * sendMessage 非流式后处理阶段与编排上下文（P2 切片 15 / issue #1549 自 sendMessageFlow.ts 抽出）
 */
import { getLogger } from '@openliri/infra/monitoring';
import { StreamingToolCallScrubber } from '@openliri/service/streaming';
import type { ToolDefinition, ParsedToolCall, ChatResponse } from '@modules/ai';
import type {
  Message,
  SendMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import { repairImageUrls } from '../services/ChatHelper';
import {
  ensureThinkResponseTags,
  stripThinkResponseTags,
  stripOrphanToolTags,
} from '../services/context/thinkTags';
import { stripBareExploration } from '../services/bareExplorationStripper';
import { validatePathsInOutput } from '../services/PathGuardService';
import { trackUsage, extractModelFromResponse } from '@modules/ai';
import { getModelPricing, calculateTotalCost } from '@openliri/infra/cost';
import { agentTelemetry } from '@modules/agent';

const logger = getLogger('chat:sendFlow');
export interface SendMessageContext {
  host: ChatOrchestratorHost;
  content: string;
  options?: SendMessageOptions;
  session: ChatSession;
  sessionId: string;
  apiMessages: Record<string, unknown>[];
  toolDefinitions: ToolDefinition[];
  /** C 阶段（2026-09-02）：本请求是否发生分页切窗（超窗大会话，供取回工具注入判定） */
  windowed?: boolean;
}

/* ===================================================================
 *  阶段 6：构建助手消息 + 持久化
 * =================================================================== */

export function buildAssistantMessage(
  ctx: SendMessageContext,
  response: import('@modules/ai').ChatResponse
): Message {
  const { session, host } = ctx;
  const rawContent =
    typeof response.content === 'string'
      ? response.content
      : JSON.stringify(response.content);

  let assistantMessageContent = repairImageUrls(rawContent);
  // AB-12 修复：非流式与流式管线对齐（StreamPipeline.repairContent 同款 5 步）——
  // 此前非流式缺 ensureThinkResponseTags/裸探索剥离/scrubber/orphan 清理，
  // 同一模型输出走两条路径落盘内容不一致。
  assistantMessageContent = stripThinkResponseTags(
    ensureThinkResponseTags(assistantMessageContent)
  );
  // 2026-12-08：仅当本轮有工具调用时剥离裸探索段；纯文本最终回答不得被内容正则误删。
  const explorationStripped =
    (response.tool_calls?.length ?? 0) > 0
      ? stripBareExploration(assistantMessageContent)
      : assistantMessageContent;
  const scrubber = new StreamingToolCallScrubber();
  const scrubbed = scrubber.scrub({
    content: explorationStripped,
    isComplete: true,
  });
  const residual = scrubber.flush();
  assistantMessageContent = stripOrphanToolTags(scrubbed.content + residual);

  const assistantMsg = host.messageService.createAssistantMessage(
    assistantMessageContent,
    { sessionId: session.id }
  );
  assistantMsg.sessionId = session.id;
  // D5 消息级模型落盘：携带本次请求实际使用的模型（response.model）
  assistantMsg.metadata = {
    ...assistantMsg.metadata,
    model: response.model || session.metadata.model || undefined,
  };
  if (response.tool_calls && response.tool_calls.length > 0) {
    const toolCallsData = response.tool_calls.map((tc: ParsedToolCall) => ({
      id: tc.id,
      type: 'function',
      function: {
        name: tc.name,
        arguments:
          typeof tc.arguments === 'string'
            ? tc.arguments
            : JSON.stringify(tc.arguments || {}),
      },
    }));
    assistantMsg.metadata = {
      ...assistantMsg.metadata,
      tool_calls: toolCallsData,
    };
  }
  // S0（2026-12-11）：只 emit 投影事件（写盘细节由订阅者决定）
  void host.emitMessageProjection({
    type: 'message/append',
    sessionId: session.id,
    message: assistantMsg,
  });
  return assistantMsg;
}

/* ===================================================================
 *  阶段 7：通知 LLM 用量（onUsage 回调 + telemetry 收尾）
 * =================================================================== */

export function notifyUsage(
  ctx: SendMessageContext,
  response: import('@modules/ai').ChatResponse,
  llmDuration: number
): void {
  const { options, session, host } = ctx;
  if (options?.onUsage && response.usage) {
    const u = response.usage;
    const inputTokens = u.prompt_tokens ?? 0;
    const outputTokens = u.completion_tokens ?? 0;
    options.onUsage({
      inputTokens,
      outputTokens,
      cacheReadInputTokens: u.cache_read_input_tokens,
      cacheCreationInputTokens: u.cache_creation_input_tokens,
      totalTokens: inputTokens + outputTokens,
      estimatedCostUsd: (() => {
        try {
          return calculateTotalCost(
            getModelPricing(response.model ?? ''),
            inputTokens,
            outputTokens,
            u.cache_creation_input_tokens ?? 0,
            u.cache_read_input_tokens ?? 0
          );
        } catch {
          /* @ignore-catch — 计费估算失败返回 0，不影响消息发送 */
          return 0;
        }
      })(),
    });
  }

  if (host.ENABLE_TELEMETRY) {
    try {
      agentTelemetry.recordTokens(
        session.id,
        response.usage?.prompt_tokens ?? 0,
        response.usage?.completion_tokens ?? 0
      );
    } catch (err) {
      logger.debug('Telemetry recording skipped', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/* ===================================================================
 *  阶段 8：路径幻觉校验（dry-run）
 * =================================================================== */

export async function validateOutputPaths(
  ctx: SendMessageContext,
  content: string
): Promise<void> {
  const result = await validatePathsInOutput(
    content,
    ctx.host.imageContextService.confirmedPaths
  );
  if (result.corrections.length > 0) {
    // 当前 dry-run 模式，只记录不修改文本
  }
}

/* ===================================================================
 *  阶段 9：隐式 PDCA / 计划编排
 * =================================================================== */

export function shouldRunPlan(
  ctx: SendMessageContext,
  response: import('@modules/ai').ChatResponse
): boolean {
  return (
    !ctx.host.executingPlan &&
    (response.tool_calls?.some(
      // P1（2026-10-30）：`create_task_list` 并入 `task_list`（op=create）；旧名仍可能经 alias 出现
      (tc) => tc.name === 'task_list' || tc.name === 'create_task_list'
    ) ??
      false)
  );
}
