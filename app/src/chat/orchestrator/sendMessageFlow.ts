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
 * sendMessageFlow — 非流式消息编排阶段管线（ChatManager 拆分第 4 步）
 *
 * 从 ChatManager.sendMessage（~890 行）提取的阶段函数。
 * 每个阶段为纯函数，通过 SendMessageContext 共享数据，
 * 编排顺序由 ChatOrchestrator.sendMessage 控制。
 */

import { join, isAbsolute, resolve } from 'path';
import { existsSync } from 'fs';
import { getLogger } from '@openliri/infra/monitoring';
import { normalizeToolResultImages } from '@openliri/infra/utils/toolContract';
import {
  handleError,
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error';
import {
  estimateMessagesTokens,
  estimateMessagesTokensCooperative,
} from '@modules/ai';
import type { ImageOffloadNotice } from '@modules/ai';
import {
  resolveMaxContextTokens,
  resolveEffectiveTurnModel,
} from '../services/ChatHelper';
import {
  repairImageUrls,
  TOOL_RESULT_MAX_LENGTH,
  truncateToolResult,
  isEmptyAssistantWithoutToolCalls,
} from '../services/ChatHelper';
import {
  ensureThinkResponseTags,
  stripThinkResponseTags,
  stripOrphanToolTags,
} from '../services/context/thinkTags';
import { computePaginationPoint } from '../services/context/contextTruncation';
import { pruneCrossRoundToolExchanges } from '../pipeline/crossRoundToolCleanup.js';
// 2026-11-18（§48 拆分批 2）：分层开关与切窗提示已外移
import {
  contextLayeringEnabled,
  LAYERING_HINT,
  LAYERING_HINT_CODE,
  isCodeContextMessage,
} from '../services/context/contextLayering';
import { stripBareExploration } from '../services/bareExplorationStripper';
import { formatAttachedImagesBlock } from '../services/ImageContextService';
import { buildImageMultimodalParts } from '../services/imageMultimodalParts';
import type { LiriEvent } from '@modules/session/types/events';
import { composeSystemPrompt } from '../services/systemPromptComposition';
import { StreamingToolCallScrubber } from '@openliri/service/streaming';
import { validatePathsInOutput } from '../services/PathGuardService';
import { trackUsage, extractModelFromResponse } from '@modules/ai';
import { getModelPricing } from '@openliri/infra/cost';
import { startRequest, endRequest } from '../services/requestBoundary';
import { REQUEST_END_OUTCOME } from '@modules/session/types/eventPayloads';
// G-2/B（2026-10-11）：非流式路径的日预算闸门 —— 与流式同源（单例 + 单一收口判定）。
import { getDailyBudget } from '@modules/query/DailyBudgetManager.js';
import {
  checkDailyBudget,
  formatBudgetExhausted,
} from '@modules/query/dailyBudgetGate.js';

import { calculateTotalCost } from '@openliri/infra/cost';
import { compactionOrchestrator } from '@modules/context';
import { resolveOutputDir } from '@openliri/infra/environment';
import { agentTelemetry } from '@modules/agent';
import type { ToolAwareClient } from '@modules/ai';
import type { ChatMessage, ToolDefinition, ParsedToolCall } from '@modules/ai';
import type {
  Message,
  SendMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatSession } from '@modules/session/types/session.js';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';

const logger = getLogger('chat:sendFlow');

/* ===================================================================
 *  编排上下文 — sendMessage 全流程共享
 * =================================================================== */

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
 *  阶段 1：构建 API 消息列表
 * =================================================================== */

export async function prepareApiMessages(
  ctx: SendMessageContext
): Promise<Record<string, unknown>[]> {
  const { session, options } = ctx;
  // C 阶段（P0/P2-a，2026-09-02，C 详设 §3/§5）：map 前置分页切点——超窗大会话先丢
  // 头部旧轮次（token 动态 + C-3 用户轮次/工具配对对齐），map 只处理幸存窗口，
  // 构建期内存 O(全量)→O(窗口)。切窗生效时标记 ctx.windowed（供取回工具注入判定）
  // 并向保留段首条 user 注入"可取回"提示。语义不变：预算/尾保护区与 truncate
  // 同口径，最终输入仍由 compact/truncate 决定（对本窗口大概率早退）。
  let baseMessages = session.messages;
  let cutIndex = 0;
  // 窗口/估价类归属（2026-09-27）：自发轮次不带 options.model ⇒ 空模型回落硬编码
  // 128k。按请求侧同源链解析一次，供分页切窗与图片直连（本轮模型）复用（只读，零额外模型调用）。
  const turnModel = await resolveEffectiveTurnModel({
    explicitModel: options?.model,
    client: ctx.host.getClientForModel(options?.model),
    sessionId: session.id,
  });
  if (session.messages.length > 2) {
    const point = await computePaginationPoint(
      session.messages as Array<{ role: string; content: unknown }>,
      resolveMaxContextTokens(turnModel),
      options?.maxTokens
    );
    cutIndex = point.cutIndex;
    if (cutIndex > 0) {
      baseMessages = session.messages.slice(cutIndex);
      ctx.windowed = true;
      logger.info('send:build 分页切点生效（C 阶段）', {
        totalMessages: session.messages.length,
        cutIndex,
        keptMessages: baseMessages.length,
      });
    }
  }
  const messages = baseMessages;

  // §5.3: 排除 isTaskMessage 消息
  // 空正文且无 tool_calls 的 assistant 消息也跳过（工具循环中间空消息，避免污染上下文）
  let apiMessages = messages
    .filter(
      (msg) =>
        msg.metadata?.isTaskMessage !== true &&
        !isEmptyAssistantWithoutToolCalls(msg)
    )
    .map((msg) => {
      let content =
        typeof msg.content === 'string'
          ? msg.content
          : JSON.stringify(msg.content);

      if (
        msg.role === 'tool' &&
        typeof content === 'string' &&
        content.length > TOOL_RESULT_MAX_LENGTH
      ) {
        content = truncateToolResult(content);
      }

      const chatMessage: Record<string, unknown> = {
        role: msg.role,
        content,
      };

      if (msg.role === 'tool') {
        const tcId =
          msg.toolCallId ||
          (msg.metadata?.toolCallId as string) ||
          (msg.metadata?.tool_call_id as string);
        if (tcId) {
          chatMessage.tool_call_id = tcId;
        }
        // T-11 Phase B1：历史重放保留工具结果图片引用（由 provider 能力门决定是否转图片块）
        const toolResultImages = normalizeToolResultImages(
          msg.metadata?.toolResultImages
        );
        if (toolResultImages) {
          chatMessage.toolResultImages = toolResultImages;
        }
      }

      if (msg.role === 'assistant' && msg.metadata?.tool_calls) {
        const toolCalls = msg.metadata.tool_calls as Record<string, unknown>[];
        chatMessage.tool_calls = toolCalls.map(
          (tc: Record<string, unknown>) => {
            if (tc.type && tc.function) return tc;
            return {
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name || 'unknown',
                arguments:
                  typeof tc.arguments === 'string'
                    ? tc.arguments
                    : JSON.stringify(tc.arguments || {}),
              },
            };
          }
        );
      }

      return chatMessage;
    });

  // 防止跨轮 tool_calls 污染
  let lastUserMsgIdx = -1;
  for (let i = apiMessages.length - 1; i >= 0; i--) {
    if (apiMessages[i].role === 'user') {
      lastUserMsgIdx = i;
      break;
    }
  }
  // 日志刷屏修复（2026-08-14 排查）：原实现循环内逐条 info（历史 100+ 条时每轮刷屏），
  // 改为计数后单条 debug 汇总（历史清理属常规内部操作，非用户可见事件）
  // 2026-11-20：与 streamMessageFlow **同源**改为声明+结果成对清理（原实现只删声明 ⇒
  // 结果成孤儿、被 transport 剥离并刷 warn）；见 `pipeline/crossRoundToolCleanup.ts`
  const crossRound = pruneCrossRoundToolExchanges(apiMessages, lastUserMsgIdx);
  if (
    crossRound.clearedAssistantDeclarations > 0 ||
    crossRound.removedPairedToolResults > 0
  ) {
    logger.debug('清除旧轮次工具交换（声明+结果成对），防止跨轮污染', {
      cleanedCount: crossRound.clearedAssistantDeclarations,
      removedToolResults: crossRound.removedPairedToolResults,
    });
  }

  // P2-a（2026-09-02，C 详设 §5.2）：切窗生效 → 保留段首条 user 注入"可取回"提示
  if (cutIndex > 0 && contextLayeringEnabled()) {
    const firstUser = apiMessages.find(
      (m: Record<string, unknown>) =>
        m.role === 'user' && typeof m.content === 'string'
    );
    if (firstUser) {
      // D5②（2026-09-02）：代码/长文档会话用更强取回提示
      const hint = isCodeContextMessage(
        session.messages as Array<{ role: string; content: unknown }>
      )
        ? LAYERING_HINT_CODE
        : LAYERING_HINT;
      firstUser.content = `${hint}\n${firstUser.content}`;
    }
  }

  // 附带图片路径 → 多模态直连主模型（不满足条件回落文本路径块 + image_analysis）
  if (options?.images && options.images.length > 0) {
    const imagesRoot = join(resolveOutputDir(), 'images');
    const lastUserMsg = [...apiMessages]
      .reverse()
      .find((m: Record<string, unknown>) => m.role === 'user');
    if (lastUserMsg && typeof lastUserMsg.content === 'string') {
      const imagePaths = options.images
        .map((img) => {
          const absolutePath = isAbsolute(img.path)
            ? img.path
            : resolve(imagesRoot, img.path);
          if (existsSync(absolutePath)) return absolutePath;
          return null;
        })
        .filter(Boolean) as string[];
      if (imagePaths.length > 0) {
        const delivery = await buildImageMultimodalParts(
          imagePaths,
          turnModel,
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
    const absoluteImagePaths = options.images.map((img) =>
      isAbsolute(img.path) ? img.path : resolve(imagesRoot, img.path)
    );
    ctx.host.imageContextService.registerImagePaths(
      options.sessionId || '',
      absoluteImagePaths
    );
  }

  // 从用户消息文本提取文件路径
  {
    const lastUserMsgForPath = [...apiMessages]
      .reverse()
      .find(
        (m: Record<string, unknown>) =>
          m.role === 'user' && typeof m.content === 'string'
      );
    if (lastUserMsgForPath && options?.sessionId) {
      const textContent = lastUserMsgForPath.content as string;
      const extractedPaths = ctx.host.extractFilePathsFromText(textContent);
      if (extractedPaths.length > 0) {
        ctx.host.imageContextService.registerImagePaths(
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

  return apiMessages;
}

/* ===================================================================
 *  阶段 2：组装系统提示（无 system 消息时）
 * =================================================================== */

export async function assembleSystemPrompt(
  ctx: SendMessageContext
): Promise<Record<string, unknown>[]> {
  const { host, session, options, content } = ctx;
  const hasSystemMessage = ctx.apiMessages.some((m) => m.role === 'system');
  if (hasSystemMessage) return ctx.apiMessages;

  const assembled = await host.getOrAssembleSystemPrompt(session, content, {
    ptcToolDefinitions: ctx.toolDefinitions,
  });
  // 2026-10-17：与 `StreamPipeline` 共用同一拼装函数（基础 → 自定义 → 运行时补充）
  const sysPrompt = composeSystemPrompt({
    assembled,
    customPrompt: options?.systemPrompt,
    runtimeNote: options?.runtimeSystemNote,
  });
  ctx.apiMessages.unshift({ role: 'system', content: sysPrompt });
  return ctx.apiMessages;
}

/* ===================================================================
 *  阶段 3：共享上下文注入（CombinedSessionGateway）
 * =================================================================== */

export async function loadSharedContext(
  ctx: SendMessageContext
): Promise<Record<string, unknown>[]> {
  const { options, session } = ctx;
  if (!options?.useSharedContext) return ctx.apiMessages;
  try {
    const { getDIContainer } = await import('@openliri/kernel');
    const container = getDIContainer();
    if (container.has('combinedSessionGateway')) {
      const combinedGateway = container.resolve<{ getMessages: Function }>(
        'combinedSessionGateway'
      );
      if (typeof combinedGateway.getMessages === 'function') {
        const sharedMessages = await combinedGateway.getMessages(
          'shared-context',
          { limit: 100 }
        );
        if (sharedMessages && sharedMessages.length > 0) {
          const sharedApiMessages = sharedMessages.map(
            (msg: { role: string; content: string | unknown[] }) => ({
              role: msg.role === 'user' ? 'user' : 'assistant',
              content:
                typeof msg.content === 'string'
                  ? msg.content
                  : JSON.stringify(msg.content),
            })
          );
          const sysMsgIndex = ctx.apiMessages.findIndex(
            (m: Record<string, unknown>) => m.role === 'system'
          );
          if (sysMsgIndex >= 0) {
            ctx.apiMessages.splice(sysMsgIndex + 1, 0, ...sharedApiMessages);
          } else {
            ctx.apiMessages.unshift(...sharedApiMessages);
          }
        }
      }
    }
  } catch (err) {
    await handleError(err, {
      module: 'chat:manager',
      action: 'sharedContext_load',
    });
  }
  return ctx.apiMessages;
}

/* ===================================================================
 *  阶段 4：上下文压缩（CompactionOrchestrator 三级渐进）
 * =================================================================== */

/**
 * T5（2026-08-30）：技能块注入辅助——在未经过 truncateApiMessages 的发送路径
 * 补一次注入（BUG-3）。复用 SkillInjectionService（幂等，T1 保证恒 1 块）。
 */
async function injectSkillsBlock(
  apiMessages: Record<string, unknown>[]
): Promise<void> {
  try {
    const { skillInjectionService } = await import('@modules/skills');
    await skillInjectionService.ensureFresh();
    const injected = skillInjectionService.injectSkillsIntoMessageHistory(
      apiMessages as Array<{
        role: string;
        content: string;
        metadata?: Record<string, unknown>;
      }>
    );
    apiMessages.length = 0;
    for (const msg of injected)
      apiMessages.push(msg as Record<string, unknown>);
  } catch {
    // @ignore-catch — 注入失败不阻塞主流程（与 truncateApiMessages 内行为一致）
  }
}

export async function compactContext(
  ctx: SendMessageContext
): Promise<Record<string, unknown>[]> {
  const { options, session, host } = ctx;
  // 窗口/估价类归属（2026-09-27）：与 prepareApiMessages 同理——自发轮次不带
  // options.model ⇒ 空模型使下方窗口判定回落硬编码 128k（按错误窗口追加截断）。
  // 解析一次供两个分支（压缩后校验 / 未压缩截断）复用。
  const turnModel = await resolveEffectiveTurnModel({
    explicitModel: options?.model,
    client: host.getClientForModel(options?.model),
    sessionId: session.id,
  });
  const beforeCompact = estimateMessagesTokens(ctx.apiMessages);
  // 耗时日志：发送路径压缩入口（skipTier3Sync 模式应毫秒级返回，不含 Tier3）
  const ctxStart = Date.now();
  logger.info('compaction:ctx_start — 发送路径压缩开始', {
    sessionId: session.id,
    model: options?.model || '',
    messageCount: ctx.apiMessages.length,
    estimatedTokens: beforeCompact,
    skipTier3Sync: true,
  });
  const compResult = await compactionOrchestrator.compact(
    ctx.apiMessages as unknown as ChatMessage[],
    { model: turnModel || '', sessionId: session.id },
    // 异步压缩（2026-08-14 补充落地）：发送路径不阻塞等待 Tier3（LLM 摘要），
    // 仅同步 Tier1/2；Tier3 由发送后 compactSessionInBackground 后台执行写回
    { skipTier3Sync: true }
  );
  if (compResult.applied) {
    ctx.apiMessages = compResult.messages as unknown as Record<
      string,
      unknown
    >[];
    // C5 修复（压缩链路排查 2026-08-13）：压缩 applied 后仍校验是否 ≤ 窗口——
    // Tier3 内部仅保证 afterTokens < beforeTokens，不保证 ≤ 窗口；压缩后仍超限
    // 直接发送会 400 context 超限。追加截断兜底（原实现仅"不 applied"才走截断）。
    const afterTokens = estimateMessagesTokens(ctx.apiMessages);
    const postMaxCtx = resolveMaxContextTokens(turnModel);
    if (postMaxCtx > 0 && afterTokens > postMaxCtx) {
      logger.warn('compaction:post_check — 压缩后仍超窗口，追加截断', {
        sessionId: session.id,
        afterTokens,
        maxCtx: postMaxCtx,
      });
      await host.truncateApiMessages(
        ctx.apiMessages,
        postMaxCtx,
        session.id,
        options?.maxTokens
      );
    } else {
      // T5（2026-08-30）：压缩成功且未超限 → 不经过 truncateApiMessages（技能注入缺失，
      // BUG-3）。补一次注入；T1 幂等保证历史中恒 1 块，不重复。
      await injectSkillsBlock(ctx.apiMessages);
    }
  } else {
    const maxCtx = resolveMaxContextTokens(turnModel);
    await host.truncateApiMessages(
      ctx.apiMessages,
      maxCtx,
      session.id,
      options?.maxTokens
    );
  }

  const applied = compResult.applied;
  const afterTokens = estimateMessagesTokens(ctx.apiMessages);
  const savedPercent =
    afterTokens > 0 ? Math.round((1 - afterTokens / beforeCompact) * 100) : 0;
  if (savedPercent > 0) {
    const displayMsg = `上下文已压缩: ${beforeCompact} → ${afterTokens} tokens（节省 ${savedPercent}%）`;
    // B19 P1-A：与 ctx_done 同源字段（applied/savedPercent 同值），不得互相矛盾。
    logger.info('compaction:completed', {
      sessionId: session.id,
      before: beforeCompact,
      after: afterTokens,
      savedPercent,
      applied,
    });
    options?.onProgress?.({
      stage: 'generating',
      message: displayMsg,
    });
    // 1.8 修复：压缩提示不再落盘为系统消息——context_state 是流式过程事件
    // （SSE 层仅作进度提示转发），落盘会污染会话内容与导出文件；压缩记录由
    // logger + unifiedTracker.recordCompaction 保留，不依赖会话消息。
    host.unifiedTracker.recordCompaction(beforeCompact, afterTokens);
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
    afterTokens: estimateMessagesTokens(ctx.apiMessages),
    skipTier3Sync: true,
    tier3SyncBlocked: ctxElapsed > 5000,
  });

  // 校准：压缩后 checkBeforeRequest 设定 baselineInputTokens
  if (options?.model) {
    await host.unifiedTracker.checkBeforeRequest(
      ctx.apiMessages as unknown as {
        role?: string;
        content?: string | unknown;
      }[],
      options.model,
      options?.maxTokens
    );
  }

  return ctx.apiMessages;
}

/* ===================================================================
 *  阶段 5：调用 LLM（非流式）
 * =================================================================== */

export async function invokeLlm(
  ctx: SendMessageContext,
  activeClient: ToolAwareClient
): Promise<{
  response: import('@modules/ai').ChatResponse;
  llmStartTime: number;
}> {
  const { options, session, host } = ctx;
  const llmStartTime = Date.now();

  if (host.ENABLE_TELEMETRY) {
    try {
      agentTelemetry.startTurn(
        session.id,
        options?.model ?? '',
        host.toolRoundCount + 1
      );
    } catch (err) {
      logger.debug('Telemetry recording skipped', {
        error: err instanceof Error ? err.message : String(err),
      });
      // @ignore-catch — handleError已处理，telemetry非关键路径
      handleError(err, {
        module: 'chat:ChatManager',
        action: 'telemetry',
      }).catch(() => {});
    }
  }
  logger.debug('准备调用 activeClient.sendMessage', {
    constructor: activeClient?.constructor?.name as string,
    providerId: activeClient?.getProviderId(),
  });

  // G-2/B（2026-10-11，Spec §1.2 G-2 / §5-D-1 B）：**非流式路径补闸门**。
  //
  // 此前硬闸门只挂**流式**路径（`preSendContextProtection`）⇒ 非流式 `chat()`（HTTP 非流式 /
  // 通道 / A2A / 工作流等入口）可绕过日预算，把额度跑穿。此处与流式**同口径**：
  //   估算（`estimateMessagesTokensCooperative`，纯本地、与流式同一助手）→ 单一收口判定
  //   （`checkDailyBudget`）→ 拒绝即抛业务异常（`DAILY_BUDGET_EXCEEDED`，附快照上下文），
  //   由 `llmChatOps.chat` 的 catch 透出真实码、由 HTTP 层映射为**结构化可操作响应**。
  //
  // T14 补漏（2026-10-11）：**补原子预扣**（R16）—— 判定通过后把本轮估算记入**在途**，
  // 使并发的非流式请求立刻看到该预留（闭合 check→record 的 TOCTOU 窗口；流式路径本就如此）。
  // 为免"无 usage 回显 ⇒ 记账点不结算 ⇒ 预留永久残留、把用户更早拦下"，本函数对**三条出口**
  // 都做了收口：① 有 usage ⇒ 由 `recordChatResponseUsage` 多退少补；② 无 usage ⇒ 显式
  // `settleFor(session, 0)` 释放；③ 调用抛错 ⇒ 同②释放后再上抛。
  // 判定必须在 `startRequest` **之前**：拒绝时不留任何请求边界事件。
  const estimatedTokens = await estimateMessagesTokensCooperative(
    ctx.apiMessages
  );
  const dailyBudget = getDailyBudget();
  const budgetMode = dailyBudget.getMode();
  const decision = checkDailyBudget({
    sessionId: session.id,
    estimatedTokens,
  });
  if (!decision.allowed) {
    logger.warn('sendMessage:budget — 非流式前置检查拒绝', {
      sessionId: session.id,
      // 诊断字段不做 'unknown' 回落（守卫 `usageModelAttribution` 的防漂移口径；记账点另经
      // `extractModelFromResponse` 取 provider 回显）。
      model: options?.model,
      todayUsed: budgetMode.todayUsed,
      projectedUsed: budgetMode.projectedUsed,
      dailyLimit: budgetMode.dailyLimit,
      estimateThisRound: estimatedTokens,
      mode: budgetMode.mode,
    });
    throw new AppError(
      `${formatBudgetExhausted(decision.snapshot)}，为避免超额，本次未调用模型。请明日再试，或调高每日预算上限。`,
      ErrorCategory.RESOURCE,
      ErrorSeverity.MEDIUM,
      'DAILY_BUDGET_EXCEEDED',
      {
        sessionId: session.id,
        todayUsed: decision.snapshot.used,
        dailyLimit: decision.snapshot.limit,
        projectedUsed: budgetMode.projectedUsed,
        estimateThisRound: estimatedTokens,
      }
    );
  }

  // T14：放行后**立即预扣**（在途 = 本轮估算；结算见下方三条出口）
  dailyBudget.reserveFor(session.id, estimatedTokens);

  // P1-16（2026-10-05）：非流式请求发出**前**落 `request/start`（一次请求一条），
  // 返回其 seq 作 requestId，透传到下方用量条 ⇒ 非流式路径请求区间可闭合。
  // 复用 `chat/services/requestBoundary` 唯一实现；落盘失败 ⇒ undefined（不伪造）。
  const requestId = await startRequest(
    (sid, ev) => host.appendStreamEvent(sid, ev),
    session.id,
    { model: options?.model, reason: 'chat' }
  );

  let response: Awaited<ReturnType<ToolAwareClient['sendMessage']>>;
  try {
    response = await activeClient.sendMessage(
      ctx.apiMessages as unknown as ChatMessage[],
      {
        ...options,
        tools:
          ctx.toolDefinitions.length > 0
            ? (ctx.toolDefinitions as unknown as ToolDefinition[])
            : undefined,
        onImageOffload: (notice: ImageOffloadNotice) => {
          const event: LiriEvent<'context/image-offload'> = {
            type: 'context/image-offload',
            schemaVersion: 1,
            seq: 0,
            time: Date.now(),
            sessionId: session.id,
            data: notice,
          };
          void host.appendStreamEvent(session.id, event).catch(() => {});
        },
      }
    );
  } catch (err) {
    // T14 出口③：调用失败 ⇒ 释放本轮预扣（在途不得残留），再上抛原错误
    dailyBudget.settleFor(session.id, 0);
    // L3（2026-12-12）：本请求以失败收口 —— 每条 start 必配一条 end（INV-EC-O6）
    await endRequest(
      (sid, ev) => host.appendStreamEvent(sid, ev),
      session.id,
      requestId,
      { outcome: REQUEST_END_OUTCOME.error }
    );
    throw err;
  }

  // L3（2026-12-12）：本请求以成功收口（非流式同样可配对；与上方失败分支成对）
  await endRequest(
    (sid, ev) => host.appendStreamEvent(sid, ev),
    session.id,
    requestId,
    { outcome: REQUEST_END_OUTCOME.success }
  );

  // 成本 0/0 修复（2026-08-14 复检 #5）：usage 缺失/为空时跳过空记录（与
  // ReActToolLoop._reportUsage / StreamPipeline.recordUsage 对齐），避免 0/0 污染
  const usage = response.usage as
    | { prompt_tokens?: number; completion_tokens?: number }
    | undefined;
  if (
    usage &&
    (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0) > 0
  ) {
    // 债四「换算接线」（2026-11-09）：非流式主链此前**漏传第 4 参 `model`** ⇒
    // `recordTurnCostUsd` 拿不到模型名 ⇒ 按 Q-U5 口径跳过金额记账（`dailyBudget:usd_skip`）
    // ⇒ `usedUsd` 在非流式路径出现缺口。与 `StreamPipeline`（2026-10-15 已修）同类：
    // 调用点漏传，而非账本本身错。与下方 `trackUsage` 用**同一表达式**（数出同源）。
    const turnModel = extractModelFromResponse(
      response,
      options?.model || 'unknown'
    );

    // T14 出口①：`recordChatResponseUsage` 内部 `settleFor(session, 真实用量)` ⇒ 多退少补、清在途
    host.recordChatResponseUsage(
      session.id,
      response.usage,
      requestId,
      turnModel
    );

    // 异步记录使用量
    trackUsage(response, {
      // 2026-09-27 修 `LLM call recorded: unknown`（同 §三处记账点）：优先 provider 回显的
      // 真实模型名，回落 options.model → 'unknown'。复用既有助手，不新增实现。
      model: turnModel,
      providerId: activeClient.getProviderId(),
      latencyMs: 0,
      isStreaming: false,
      sessionId: session.id,
    }).catch((err) => {
      logger.warn('用量记录失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  } else {
    // T14 出口②：无 usage 回显 ⇒ 记账点不会结算 ⇒ **显式释放**预扣（只清在途、不入账）
    dailyBudget.settleFor(session.id, 0);
  }

  return { response, llmStartTime };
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
