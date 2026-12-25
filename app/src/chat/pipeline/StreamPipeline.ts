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

/**
 * S4/B3（2026-11-30，INV-EC-B3）：一次上下文截断的可对账记录。
 *
 * 由 `_truncateApiMessages` 产出、`compactContext()` 透出；流式路径
 * （`streamMessageFlow`）据此落 `context/compaction{phase:'truncated'}` 事件——
 * 修复前截断只有 `logger.debug('截断消息')`，用户与模型都无法知道"丢了几条、丢了多少 token"。
 */
export interface ContextTruncationRecord {
  /** 实际丢弃的消息条数 */
  droppedMessages: number;
  /** 截断前 token（与 afterTokens 同一估值器，可直接相减） */
  beforeTokens: number;
  /** 截断后 token */
  afterTokens: number;
  /** 归因（写入事件的 `truncateReason`） */
  reason: NonNullable<LiriEventMap['context/compaction']['truncateReason']>;
}

/** 消息内容 → 保留度探针用纯文本（非字符串按 JSON 展平；空 ⇒ ''） */
function messageText(message: unknown): string {
  const content = (message as { content?: unknown } | null | undefined)
    ?.content;
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  return JSON.stringify(content);
}

/* ===================================================================
 *  PipelineContext — 管线共享上下文
 * =================================================================== */

export interface PipelineContext {
  content: string;
  session: ChatSession;
  options?: StreamMessageOptions;
  imageContextService: ImageContextService;
  llmClient: {
    chat(
      messages: ChatMessage[],
      options?: Record<string, unknown>
    ): Promise<ChatResponse>;
    streamMessage(
      messages: ChatMessage[],
      options: Record<string, unknown>
    ): AsyncGenerator<
      string | import('@modules/ai').ThinkingProviderChunk,
      ChatResponse
    >;
    getProviderId(): string;
    /**
     * provider 级默认模型（纯读；2026-09-27 用于发送前解析"本轮实际会用的模型"）。
     * 可选：测试替身可不实现 ⇒ 解析链自动跳过该步。
     */
    getConfiguredModel?: () => string | undefined;
  };
  activeClient: PipelineContext['llmClient'];
  unifiedTracker: {
    resetStreamTokens(): void;
    recordCompaction(before: number, after: number): void;
  };
  hookChainManager: {
    execute(domain: string, payload: Record<string, unknown>): Promise<void>;
  };
  extractFilePathsFromText: (text: string) => string[];
  /** S0（2026-12-11）：只投递投影事件（写盘细节由订阅者决定） */
  emitMessageProjection: (event: MessageProjectionEvent) => Promise<void>;
  /**
   * 用量记账（P2-2，2026-09-23：新增可选 `requestId` 透传，**不改用量字段口径**）。
   * `requestId` = 同请求 `request/start` 的 seq ⇒ 用量条与延迟条可归并为同一请求区间；
   * 缺省（工具轮 / 非流式路径等拿不到时）**不写**该字段。
   *
   * 债四「换算接线」（2026-10-13）：新增可选 `model`（本轮实际模型）⇒ 供**金额**台账
   * （`usedUsd`）取价换算；缺失 ⇒ 只记 token、不记金额（**不臆造金额**）。
   */
  recordChatResponseUsage: (
    sessionId: string,
    usage: unknown,
    requestId?: number,
    model?: string
  ) => void;
  extractMemoryFromChat: (
    userMsg: string,
    aiMsg: string,
    sessionId: string
  ) => Promise<void>;
  messageService: {
    createAssistantMessage(
      content: string,
      opts: { sessionId: string; id?: string }
    ): Message;
  };

  // 管线中间数据
  apiMessages: Record<string, unknown>[];
  toolDefinitions: ToolDefinition[];
  accumulatedContent: string;
  finalResponse: ChatResponse | null;
  /**
   * 本次请求的 requestId（= 同请求 `request/start` 的 seq）。
   * 由 `streamMessageFlow` 在 `recordUsage()` 前赋值（与 `finalResponse` 同一手法）；
   * 缺省 ⇒ 用量条不带 requestId（旧行为，读端视为无可配对区间）。
   */
  requestId?: number;
  assistantMessage?: Message;
}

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

  /** 上下文压缩（S4/B3：发生有损丢弃时额外透出 `truncated` 供调用方落事件） */
  async compactContext(): Promise<{
    applied: boolean;
    beforeTokens: number;
    afterTokens: number;
    savedPercent: number;
    truncated?: ContextTruncationRecord;
  }> {
    const otel = getOTelTracing();
    const span = otel.startSpanSafe('chat:pipeline:compactContext', {
      'session.id': this.ctx.session.id,
    });
    // 注：`options` 在本方法尾部仍用于进度回调（`options?.onProgress`），不可删
    const { session, options } = this.ctx;
    // 2026-09-27（服务端自发轮次的模型归属）：本轮**实际会用的模型** —— 自发轮次不带
    // `options.model`，若此处只读它，`resolveMaxContextTokens('')` 会回落硬编码 128k，
    // 导致按错误窗口压缩/截断（过压或欠保护）。此处解析一次，本方法内**全程复用**
    // （日志 / compact 决策 / 三处窗口判定），零额外模型调用（见 `resolveEffectiveTurnModel`）。
    const model = await this._effectiveModel();
    const beforeCompact = estimateMessagesTokens(this.ctx.apiMessages);
    // 耗时日志：发送路径压缩入口（skipTier3Sync 模式应毫秒级返回，不含 Tier3）
    const ctxStart = Date.now();
    logger.info('compaction:ctx_start — 发送路径压缩开始', {
      sessionId: session.id,
      model,
      messageCount: this.ctx.apiMessages.length,
      estimatedTokens: beforeCompact,
      skipTier3Sync: true,
      // INV-EC-B4（2026-12-01）：本路径按**模型窗口**判定（`resolveMaxContextTokens`），
      // 不是 45K 分层工作集窗口；两者不得混算节省率。
      windowBasis: 'model',
    });

    // 压缩结果（try 内赋值，供完成日志引用）；B3-3：含可选 `failure` 归因
    let compResult: CompactionOutcome | undefined;
    // S4/B3：本次调用是否发生**有损截断**（四条路径至多命中一条）
    let truncated: ContextTruncationRecord | null = null;

    try {
      compResult = await compactionOrchestrator.compact(
        this.ctx.apiMessages as unknown as ChatMessage[],
        { model, sessionId: session.id },
        // 异步压缩（2026-08-14 补充落地）：发送路径不阻塞等待 Tier3（LLM 摘要），
        // 仅同步 Tier1/2；Tier3 由发送后 compactSessionInBackground 后台执行写回
        { skipTier3Sync: true }
      );
      if (compResult.applied) {
        span?.addEvent('compaction.applied', {
          before: beforeCompact,
          after: estimateMessagesTokens(
            compResult.messages as unknown as ChatMessage[]
          ),
        });
        this.ctx.apiMessages = compResult.messages as unknown as Record<
          string,
          unknown
        >[];
        // C5 修复（压缩链路排查 2026-08-13）：压缩 applied 后仍校验是否 ≤ 窗口——
        // 与 sendMessageFlow 一致。Tier3 内部仅保证 afterTokens < beforeTokens，
        // 压缩后仍超限直接发送会 400 context 超限，追加截断兜底。
        const postAfter = estimateMessagesTokens(this.ctx.apiMessages);
        const postMaxCtx = resolveMaxContextTokens(model);
        if (postMaxCtx > 0 && postAfter > postMaxCtx) {
          logger.warn('compaction:post_check — 压缩后仍超窗口，追加截断', {
            sessionId: session.id,
            afterTokens: postAfter,
            maxCtx: postMaxCtx,
          });
          truncated =
            (await this._truncateApiMessages(
              postMaxCtx,
              session.id,
              'post_compaction_overflow'
            )) ?? truncated;
        }
      } else {
        // B3-3（2026-09-23）：压缩**失败**（编排器已结构化归因，`CompactionOutcome.failure`）
        // ⇒ 走本方法**既有**的失败通道（span 事件 `compaction.failed` + WARN，与下方 catch
        // 分支同口径），**不再误报为 skipped**。兜底行为不变：照旧转入截断策略。
        if (compResult.failure) {
          span?.addEvent('compaction.failed', {
            reason: compResult.failure.reason,
            error: compResult.failure.message,
            probePhase: compResult.failure.probePhase ?? '',
          });
          logger.warn('compaction:failed — 降级到截断策略（结构化归因）', {
            sessionId: session.id,
            reason: compResult.failure.reason,
            error: compResult.failure.message,
            probePhase: compResult.failure.probePhase,
            elapsedMs: compResult.failure.elapsedMs,
          });
        } else {
          span?.addEvent('compaction.skipped', {
            reason: 'orchestrator_not_applied',
          });
          logger.info('compaction:skipped — 未压缩，转入截断策略', {
            sessionId: session.id,
            beforeTokens: beforeCompact,
            afterTokens: estimateMessagesTokens(this.ctx.apiMessages),
            reason: 'orchestrator_not_applied',
          });
        }
        const maxCtx = resolveMaxContextTokens(model);
        const afterTokens = estimateMessagesTokens(this.ctx.apiMessages);
        // P1-4（2026-08-27）：context-overflow 强触发——常规评估未压缩但确认超窗口时，
        // 以 trigger 决策强制再跑一次 Tier1/2（毫秒级，仍 skipTier3Sync），
        // 截断仅作最后兜底，避免"确认溢出却只截断丢信息"（对标 dsh context-overflow trigger）。
        if (maxCtx > 0 && afterTokens > maxCtx) {
          const forced = await compactionOrchestrator.compact(
            this.ctx.apiMessages as unknown as ChatMessage[],
            { model, sessionId: session.id },
            {
              skipTier3Sync: true,
              preEvaluated: {
                decision: 'trigger' as const,
                // G2（2026-11-18）：本处 afterTokens 为原始估算，三值同源（未过 tracker）
                rawInputTokens: afterTokens,
                uncalibratedTotal: afterTokens,
                calibratedTotal: afterTokens,
                estimateLowerBound: false,
                maxTokens: maxCtx,
                ratio: maxCtx > 0 ? afterTokens / maxCtx : 0,
              },
            }
          );
          if (forced.applied) {
            this.ctx.apiMessages = forced.messages as unknown as Record<
              string,
              unknown
            >[];
            logger.warn(
              'compaction:context_overflow — 强制压缩生效（截断前压缩）',
              {
                sessionId: session.id,
                beforeTokens: afterTokens,
                afterTokens: estimateMessagesTokens(this.ctx.apiMessages),
                maxCtx,
              }
            );
          } else {
            logger.warn(
              'compaction:context_overflow — 强制压缩仍无效，执行截断兜底',
              {
                sessionId: session.id,
                tokens: afterTokens,
                maxCtx,
              }
            );
            truncated =
              (await this._truncateApiMessages(
                maxCtx,
                session.id,
                'forced_compaction_ineffective'
              )) ?? truncated;
          }
        } else {
          truncated =
            (await this._truncateApiMessages(
              maxCtx,
              session.id,
              'compaction_not_applied'
            )) ?? truncated;
        }
      }
    } catch (compErr) {
      span?.addEvent('compaction.failed', {
        error: compErr instanceof Error ? compErr.message : String(compErr),
      });
      logger.warn('compaction:failed — 降级到截断策略', {
        sessionId: session.id,
        error: compErr instanceof Error ? compErr.message : String(compErr),
      });
      const maxCtx = resolveMaxContextTokens(model);
      truncated =
        (await this._truncateApiMessages(
          maxCtx,
          session.id,
          'compaction_exception'
        )) ?? truncated;
      handleError(compErr, {
        module: 'chat:manager',
        action: 'compaction',
        context: { sessionId: session.id },
      }).catch(() => {});
    } finally {
      try {
        otel.endSpanSafe(span);
      } catch {
        /* span 可能已结束 */
      }
    }

    const applied = compResult?.applied ?? false;
    const afterTokens = estimateMessagesTokens(this.ctx.apiMessages);
    const savedPercent =
      afterTokens > 0 ? Math.round((1 - afterTokens / beforeCompact) * 100) : 0;
    if (savedPercent > 0) {
      // B19 P1-A：与 ctx_done 同源字段（applied/savedPercent/truncated 同值），
      // 消除"completed 省 91% + ctx_done applied:false"的自相矛盾日志。
      logger.info('compaction:completed', {
        sessionId: session.id,
        before: beforeCompact,
        after: afterTokens,
        savedPercent,
        applied,
        truncated: truncated !== null,
      });
      options?.onProgress?.({
        stage: 'generating',
        message: `上下文已压缩: ${beforeCompact} → ${afterTokens} tokens（节省 ${savedPercent}%）`,
      });
      // 1.8 修复：压缩提示不再落盘为系统消息（context_state 仅作流式进度提示，
      // 落盘会污染会话内容与导出文件）；压缩记录由 logger + unifiedTracker 保留。
      this.ctx.unifiedTracker.recordCompaction(beforeCompact, afterTokens);
    }

    // 耗时日志：发送路径压缩完成——elapsedMs 应毫秒级（Tier1/2 同步）；
    // 若接近 60s 说明 skipTier3Sync 未生效（Tier3 仍同步阻塞），据此确认异步化效果
    const ctxElapsed = Date.now() - ctxStart;
    logger.info('compaction:ctx_done — 发送路径压缩完成', {
      sessionId: session.id,
      elapsedMs: ctxElapsed,
      applied,
      savedPercent,
      beforeTokens: beforeCompact,
      afterTokens: estimateMessagesTokens(this.ctx.apiMessages),
      skipTier3Sync: true,
      tier3SyncBlocked: ctxElapsed > 5000,
    });

    // 返回压缩信息（供 streamMessageFlow 发射前端可见的压缩状态块）
    return {
      applied,
      beforeTokens: beforeCompact,
      afterTokens: estimateMessagesTokens(this.ctx.apiMessages),
      savedPercent,
      // S4/B3：有损丢弃必须可被上层落事件（无丢弃 ⇒ 不带该键，保持既有载荷形状）
      ...(truncated ? { truncated } : {}),
    };
  }

  /**
   * 把 apiMessages 丢到 `maxTokens` 以内（保留 system + 最新消息）。
   *
   * S4/B3（2026-11-30）：返回**可对账记录**（丢了几条 / 前后 token / 归因），
   * 由 `compactContext()` 透出、调用方落 `context/compaction{phase:'truncated'}`；
   * 无丢弃 ⇒ `null`（不产生噪音事件）。
   */
  private async _truncateApiMessages(
    maxTokens: number,
    sessionId: string,
    reason: ContextTruncationRecord['reason']
  ): Promise<ContextTruncationRecord | null> {
    const beforeTokens = estimateMessagesTokens(this.ctx.apiMessages);
    let totalTokens = beforeTokens;
    // 2026-10-17（M5 收口）：记录被丢弃消息原文，用于**保留度探针**（此前只有 token 体积，
    // 无法回答"关键文件路径/工具名是否被截没了"）。
    const removedTexts: string[] = [];
    while (totalTokens > maxTokens && this.ctx.apiMessages.length > 2) {
      // BUG-C 修复：从 index 1 起跳过 role === 'system' 的消息，
      // 避免截断误删系统提示（角色设定/工具定义/压缩摘要）。
      // 仅当头部之后全是 system 时（findIndex 返回 -1）停止截断。
      const idx = this.ctx.apiMessages.findIndex(
        (m, i) => i > 0 && (m as Record<string, unknown>).role !== 'system'
      );
      if (idx === -1) break;
      const [removed] = this.ctx.apiMessages.splice(idx, 1);
      removedTexts.push(messageText(removed));
      logger.debug('截断消息', {
        sessionId,
        removedRole: (removed as Record<string, unknown>)?.role,
        remainingTokens: estimateMessagesTokens(this.ctx.apiMessages),
      });
      totalTokens = estimateMessagesTokens(this.ctx.apiMessages);
    }
    // S4/B3：没有真的丢消息 ⇒ 不产生截断记录（也不落事件，避免噪音）
    if (removedTexts.length === 0) return null;

    // 保留度探针：只告警、不改行为（阈值与折叠区口径同源）
    const retention = measureRetention(
      removedTexts.join('\n'),
      this.ctx.apiMessages.map(messageText).join('\n')
    );
    if (retention.total > 0 && retention.ratio < DEFAULT_RETENTION_WARN_RATIO) {
      logger.warn('truncate:low_retention', {
        sessionId,
        removedCount: removedTexts.length,
        ratio: Number(retention.ratio.toFixed(3)),
        total: retention.total,
        retained: retention.retained,
        missing: retention.missing,
      });
    }

    const record: ContextTruncationRecord = {
      droppedMessages: removedTexts.length,
      beforeTokens,
      afterTokens: estimateMessagesTokens(this.ctx.apiMessages),
      reason,
    };
    logger.warn('truncate:applied — 上下文已显式截断', {
      sessionId,
      ...record,
    });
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
