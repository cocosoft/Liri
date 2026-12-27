// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * StreamPipeline — 流式消息前后处理管线
 *
 * P2（08-09）：从 ChatManager.streamMessage（~740 行）提取可独立的前后处理步骤，
 * 将 streamMessage 精简为管线编排 + LLM 调用 + ToolLoopRunner。
 *
 * 提取步骤（按顺序）：
 *   pre:  图片路径注册 → 系统提示组装 → 上下文压缩 → pre-stream hook
 *   post: 内容修复 → 助手消息创建 → 记忆提取 → post-stream hooks
 */

import { join } from 'path';
import { existsSync } from 'fs';
import { resolveOutputDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import {
  handleError,
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error';
import { getOTelTracing } from '@openliri/infra/monitoring/otel';
import { trackUsage, extractModelFromResponse } from '@modules/ai';
import { estimateMessagesTokens } from '@modules/ai';
// 2026-09-27：`resolveEffectiveTurnModel` —— 发送前解析"本轮实际会用的模型"
// （服务端自发轮次不带 options.model；只读、零额外模型调用）
import {
  resolveMaxContextTokens,
  resolveEffectiveTurnModel,
} from '../services/ChatHelper';
import {
  ensureThinkResponseTags,
  stripThinkResponseTags,
  stripOrphanToolTags,
} from '../services/context/thinkTags';
import { stripBareExploration } from '../services/bareExplorationStripper';
import { composeSystemPrompt } from '../services/systemPromptComposition';
import { repairImageUrls } from '../services/ChatHelper';
import { StreamingToolCallScrubber } from '@openliri/service/streaming';
import { getModelPricing } from '@openliri/infra/cost';
import { calculateTotalCost } from '@openliri/infra/cost';
import {
  compactionOrchestrator,
  DEFAULT_RETENTION_WARN_RATIO,
  measureRetention,
  type CompactionOutcome,
} from '@modules/context';
import { validatePathsInOutput } from '../services/PathGuardService';
// S0（2026-12-11）：投影事件类型（循环体写盘通道）
import type { MessageProjectionEvent } from '../manager/messageProjection';
import type { ChatSession } from '@modules/session/types/session.js';
import type {
  Message,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { LiriEventMap } from '@modules/session/types/eventPayloads.js';
import type {
  ChatResponse,
  ChatMessage,
  ToolDefinition,
  ParsedToolCall,
} from '@modules/ai';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import type { ImageContextService } from '../services/ImageContextService.js';
import { formatAttachedImagesBlock } from '../services/ImageContextService.js';
import { buildImageMultimodalParts } from '../services/imageMultimodalParts.js';

// 阶段标签（阻塞探针 P2 第二批，2026-09-22；依据 §8.9：`chat:pipeline` r=0.36）
import { withPhase } from '@openliri/infra/diagnostics';

const logger = getLogger('chat:pipeline');

export type {
  ContextTruncationRecord,
  PipelineContext,
} from './streamPipelineTypes';
import {
  messageText,
  type ContextTruncationRecord,
  type PipelineContext,
} from './streamPipelineTypes';
import {
  compactContextImpl,
  truncateApiMessages,
} from './streamPipelineCompact';
/* ===================================================================
 *  StreamPipeline
 * =================================================================== */

export class StreamPipeline {
  ctx: PipelineContext;

  constructor(ctx: PipelineContext) {
    this.ctx = ctx;
  }

  /* ===============================================================
   *  Pre-processing（LLM 调用前）
   * =============================================================== */

  /** 注册图片路径 + 提取文件路径 */
  async registerImages(): Promise<void> {
    const { options } = this.ctx;
    if (!options?.images?.length) {
      // 仅提取文件路径
      this._extractFilePathsFromText();
      return;
    }

    const imagesRoot = join(resolveOutputDir(), 'images');
    const lastUserMsg = [...this.ctx.apiMessages]
      .reverse()
      .find((m: Record<string, unknown>) => m.role === 'user');
    if (lastUserMsg && typeof lastUserMsg.content === 'string') {
      const imagePaths = options.images
        .map((img: { path: string }) => {
          const absolutePath = img.path.startsWith(imagesRoot)
            ? img.path
            : join(imagesRoot, img.path);
          if (existsSync(absolutePath)) return absolutePath;
          return null;
        })
        .filter(Boolean) as string[];

      if (imagePaths.length > 0) {
        const turnModel = await this._effectiveModel();
        const delivery = await buildImageMultimodalParts(
          imagePaths,
          turnModel || undefined,
          lastUserMsg.content
        );
        if (delivery.kind === 'native') {
          lastUserMsg.multimodal = delivery.parts;
        } else if (delivery.kind === 'fallback') {
          lastUserMsg.content =
            lastUserMsg.content + formatAttachedImagesBlock(imagePaths);
        } else {
          throw new AppError(
            delivery.reason,
            ErrorCategory.VALIDATION,
            ErrorSeverity.MEDIUM,
            'IMAGE_TOO_LARGE'
          );
        }
      }
    }

    const absoluteImagePaths = options.images.map((img: { path: string }) =>
      img.path.startsWith(imagesRoot) ? img.path : join(imagesRoot, img.path)
    );
    this.ctx.imageContextService.registerImagePaths(
      options.sessionId || '',
      absoluteImagePaths
    );

    this._extractFilePathsFromText();
  }

  private _extractFilePathsFromText(): void {
    const { options } = this.ctx;
    const lastUserMsg = [...this.ctx.apiMessages]
      .reverse()
      .find(
        (m: Record<string, unknown>) =>
          m.role === 'user' && typeof m.content === 'string'
      );
    if (lastUserMsg && options?.sessionId) {
      const extractedPaths = this.ctx.extractFilePathsFromText(
        lastUserMsg.content as string
      );
      if (extractedPaths.length > 0) {
        this.ctx.imageContextService.registerImagePaths(
          options.sessionId,
          extractedPaths
        );
        logger.info('从用户消息文本中提取并注册文件路径', {
          sessionId: options.sessionId,
          pathCount: extractedPaths.length,
        });
      }
    }
  }

  /** 组装系统提示 */
  async assembleSystemPrompt(
    getOrAssembleSystemPrompt: (
      session: ChatSession,
      content: string,
      options?: {
        ptcToolDefinitions?: readonly import('../services/context/ptcPromptSections').PtcToolDefinitionLike[];
      }
    ) => Promise<string>
  ): Promise<void> {
    // 阶段标签（2026-09-22）：每轮上下文组装的重段，属"阶段外"阻塞候选
    return withPhase('pipeline:assembleSystemPrompt', () =>
      this._assembleSystemPromptImpl(getOrAssembleSystemPrompt)
    );
  }

  private async _assembleSystemPromptImpl(
    getOrAssembleSystemPrompt: (
      session: ChatSession,
      content: string,
      options?: {
        ptcToolDefinitions?: readonly import('../services/context/ptcPromptSections').PtcToolDefinitionLike[];
      }
    ) => Promise<string>
  ): Promise<void> {
    const { options, session, content } = this.ctx;
    const hasSystemMessage = this.ctx.apiMessages.some(
      (m: Record<string, unknown>) => m.role === 'system'
    );
    if (hasSystemMessage) return;

    const assembled = await getOrAssembleSystemPrompt(session, content, {
      ptcToolDefinitions: this.ctx.toolDefinitions,
    });
    // 2026-10-17：与 `sendMessageFlow` 共用同一拼装函数（基础 → 自定义 → 运行时补充）
    const sysPrompt = composeSystemPrompt({
      assembled,
      customPrompt: options?.systemPrompt,
      runtimeNote: options?.runtimeSystemNote,
    });
    this.ctx.apiMessages.unshift({ role: 'system', content: sysPrompt });
  }

  /**
   * 本轮**实际会使用的模型**（只读，供发送前的窗口 / 压缩 / 预估决策）。
   *
   * 2026-09-27（服务端自发轮次的模型归属）：自发轮次不带 `options.model`，
   * 故改为走 `resolveEffectiveTurnModel`（显式 → provider 默认 → 路由"跳过 Judge"读取），
   * **零额外模型调用**；解析不出时返回 `''`（保持本文件既有回落口径 ⇒ 默认窗口）。
   */
  private async _effectiveModel(): Promise<string> {
    return (
      (await resolveEffectiveTurnModel({
        explicitModel: this.ctx.options?.model,
        client: this.ctx.activeClient,
        sessionId: this.ctx.session.id,
      })) ?? ''
    );
  }

  async compactContext(): Promise<{
    applied: boolean;
    beforeTokens: number;
    afterTokens: number;
    savedPercent: number;
    truncated?: ContextTruncationRecord;
  }> {
    return compactContextImpl({
      ctx: this.ctx,
      getEffectiveModel: () => this._effectiveModel(),
    });
  }

  private async _truncateApiMessages(
    maxTokens: number,
    sessionId: string,
    reason: ContextTruncationRecord['reason']
  ): Promise<ContextTruncationRecord | null> {
    const record = await truncateApiMessages(
      this.ctx,
      maxTokens,
      sessionId,
      reason
    );
    return record;
  }
  /** Pre-stream hook */
  async preStreamHook(): Promise<void> {
    await this.ctx.hookChainManager.execute('chat', {
      event: 'chat.pre-stream',
      data: { message: this.ctx.content, sessionId: this.ctx.session.id },
      sessionId: this.ctx.session.id,
    });
  }

  /* ===============================================================
   *  Post-processing（LLM 调用后）
   * =============================================================== */

  /** 修复内容 + 擦洗工具调用标签 */
  repairContent(): string {
    const repaired = ensureThinkResponseTags(
      repairImageUrls(this.ctx.accumulatedContent)
    );
    const stripped = stripThinkResponseTags(repaired);
    // P0 修复：剥离"裸探索段"（模型未走 thinking 通道、直接泄漏进正文的工具过程叙述）
    // 2026-12-08：仅当本轮有工具调用时剥离；纯文本最终回答不得被内容正则误删。
    const explorationStripped =
      (this.ctx.finalResponse?.tool_calls?.length ?? 0) > 0
        ? stripBareExploration(stripped)
        : stripped;
    const scrubber = new StreamingToolCallScrubber();
    const scrubbed = scrubber.scrub({
      content: explorationStripped,
      isComplete: true,
    });
    const residual = scrubber.flush();
    return stripOrphanToolTags(scrubbed.content + residual);
  }

  /** 记录用量 */
  recordUsage(): void {
    const { finalResponse, options, session } = this.ctx;
    // 成本 0/0 修复（2026-08-14 复检 #5）：finalResponse 缺失或其 usage 为空时跳过
    // 空记录（与 ReActToolLoop._reportUsage 对齐），避免 0/0 tokens 污染成本/LLMTracker
    const usage = finalResponse?.usage as
      | { prompt_tokens?: number; completion_tokens?: number }
      | undefined;
    if (
      !usage ||
      (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0) === 0
    ) {
      return;
    }
    // 债四「换算接线」（**2026-10-15 修复**）：本轮**实际模型**解析一次、**同一值**供两处使用
    // （金额台账 + 成本追踪）⇒ 数出同源（复用既有 `extractModelFromResponse`，不新增实现）。
    //
    // ⚠️ **原实现漏传第 4 参 `model`** ⇒ `ChatManager.recordChatResponseUsage` →
    // `recordTurnCostUsd` 拿不到模型名 ⇒ 按 Q-U5 口径**跳过金额记账**（`dailyBudget:usd_skip`）
    // ⇒ `usedUsd` 在**流式主链**（客户端主路径）出现缺口。该缺口在债四 **S3** 之后升级为
    // **闸门漏判**（USD 已成唯一硬闸门）——真机 E2E 实证（2026-10-15：本次 12,712 tokens 的
    // 真实调用 ⇒ 金额入账 $0，而 `todayUsed` 正确 +12,712）。与 `Chat.ts`（2026-10-15 已修）
    // 属**同类缺陷**：调用点漏传，而非账本本身错。
    const turnModel = extractModelFromResponse(
      finalResponse ?? {},
      options?.model || 'unknown'
    );
    this.ctx.recordChatResponseUsage(
      session.id,
      finalResponse?.usage,
      this.ctx.requestId,
      turnModel
    );

    trackUsage(finalResponse ?? {}, {
      // 2026-09-27 修 `LLM call recorded: unknown`：服务端自发轮次不带 `options.model`，
      // 原写法恒为 'unknown' ⇒ 归因丢失 + `getModelPricing` 回落兜底价（金额亦失真）。
      // 复用既有助手取 provider 回显的真实模型名；回落 options.model → 'unknown'。
      model: turnModel,
      providerId: this.ctx.activeClient.getProviderId(),
      latencyMs: 0,
      isStreaming: true,
      sessionId: session.id,
    }).catch((err) => {
      logger.warn('用量记录失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /** 创建助手消息 */
  createAssistantMessage(
    finalContent: string,
    opts?: { id?: string }
  ): Message {
    const { finalResponse, session } = this.ctx;
    const assistantMessage = this.ctx.messageService.createAssistantMessage(
      finalContent,
      { sessionId: session.id, id: opts?.id }
    );
    // 排查日志：确认自定义 id 是否被 createMessage 采用（params.id || generateMessageId）
    logger.debug('pipeline:createAssistantMessage', {
      sessionId: session.id,
      requestedId: opts?.id,
      finalId: assistantMessage.id,
      idAdopted: opts?.id ? assistantMessage.id === opts.id : false,
    });
    // P1 修复（AB-3）：优先用 finalResponse.finishReason（错误路径为 'error'），
    // 再回退 stop_reason / 'stop'——否则内部流错误（genIteration catch）落盘消息
    // 会被写成 'stop'，前端把失败流误判为成功
    // @modules/ai 的 ChatResponse 无 finishReason 字段（错误路径由 streamMessageFlow 注入）
    assistantMessage.finishReason =
      (finalResponse as { finishReason?: string } | null)?.finishReason ||
      finalResponse?.stop_reason ||
      'stop';

    if (finalResponse?.tool_calls?.length) {
      assistantMessage.metadata = {
        ...assistantMessage.metadata,
        tool_calls: finalResponse.tool_calls.map((tc: ParsedToolCall) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments:
              typeof tc.arguments === 'string'
                ? tc.arguments
                : JSON.stringify(tc.arguments || {}),
          },
        })),
      };
    }
    // S0（2026-12-11）：只 emit 投影事件（写盘细节由订阅者决定）
    void this.ctx.emitMessageProjection({
      type: 'message/append',
      sessionId: session.id,
      message: assistantMessage,
    });
    this.ctx.assistantMessage = assistantMessage;
    return assistantMessage;
  }

  /** 记忆提取 + 路径校验 + post-stream hooks */
  async postProcess(userContent: string): Promise<void> {
    // 阶段标签（2026-09-22）：流后处理（写盘/索引/记忆）—— 阻塞高发于"收尾"侧
    return withPhase('pipeline:postProcess', () =>
      this._postProcessImpl(userContent)
    );
  }

  private async _postProcessImpl(userContent: string): Promise<void> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('chat:pipeline:postProcess', {
      'session.id': this.ctx.session.id,
    });
    const { session, accumulatedContent, imageContextService } = this.ctx;

    try {
      span?.addEvent('postProcess.memoryExtraction');
      // 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：**工具轮跳过此处提取**。
      // 本方法在 `runStreamToolLoop` 之前执行，此时工具轮的最终正文尚未产生
      //（首响通常只有 tool_calls）⇒ 记忆里写成"助手: 空"。
      // 工具轮由 `streamMessageFlow` 在循环结束后用最终正文补一次。
      const hasToolCalls =
        (this.ctx.finalResponse?.tool_calls?.length ?? 0) > 0;
      if (!hasToolCalls) {
        await this.ctx.extractMemoryFromChat(
          userContent,
          accumulatedContent,
          session.id
        );
      }

      if (accumulatedContent.length > 0) {
        span?.addEvent('postProcess.pathValidation');
        await validatePathsInOutput(
          accumulatedContent,
          imageContextService.confirmedPaths
        );
      }

      span?.addEvent('postProcess.hooks');
      await this.ctx.hookChainManager.execute('chat', {
        event: 'chat.post-stream',
        data: {
          message: userContent,
          response: this.ctx.finalResponse,
          sessionId: session.id,
        },
        sessionId: session.id,
      });

      await this.ctx.hookChainManager.execute('chat', {
        event: 'chat.post-message',
        data: {
          message: userContent,
          response: this.ctx.finalResponse,
          sessionId: session.id,
        },
        sessionId: session.id,
      });
    } finally {
      try {
        otel.endSpanSafe(span);
      } catch {
        /* span 可能已结束 */
      }
    }
  }

  /** 通知 onUsage 回调 */
  notifyUsage(): void {
    const { options, finalResponse } = this.ctx;
    if (!options?.onUsage || !finalResponse?.usage) return;

    // 2026-09-27（模型归属）：预估价必须用**实际使用的模型**取价。自发轮次不带 `options.model`
    // ⇒ 原写法 `getModelPricing('')` 会回落**兜底价**（$3/M in、$15/M out），预估价失真。
    // 此处优先取 provider 回显的 `finalResponse.model`（回落 options.model → ''），与
    // `recordUsage()` / `ReActToolLoop._reportUsage` 同一口径。
    const priceModel = extractModelFromResponse(
      finalResponse,
      options?.model || ''
    );

    const u = finalResponse.usage as unknown as Record<string, number>;
    const inputTokens = u.prompt_tokens ?? u.inputTokens ?? 0;
    const outputTokens = u.completion_tokens ?? u.outputTokens ?? 0;
    options.onUsage({
      inputTokens,
      outputTokens,
      cacheReadInputTokens:
        u.prompt_cache_hit_tokens ??
        u.cache_read_input_tokens ??
        u.cacheReadInputTokens ??
        0,
      cacheCreationInputTokens:
        u.prompt_cache_miss_tokens ??
        u.cache_creation_input_tokens ??
        u.cacheCreationInputTokens ??
        0,
      totalTokens:
        u.total_tokens ?? u.totalTokens ?? inputTokens + outputTokens,
      estimatedCostUsd: (() => {
        try {
          return calculateTotalCost(
            getModelPricing(priceModel),
            inputTokens,
            outputTokens,
            u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? 0,
            u.cache_read_input_tokens ?? u.cacheReadInputTokens ?? 0
          );
        } catch (costErr) {
          // KB-COST-CALC（2026-08-29）：成本计算失败记 0 → 成本统计失真且无法追溯
          logger.warn('成本计算失败，按 0 处理', {
            model: priceModel,
            error: costErr instanceof Error ? costErr.message : String(costErr),
          });
          return 0;
        }
      })(),
    });
  }
}
