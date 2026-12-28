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
 * streamMessageFlow — 流式消息编排阶段管线（ChatManager 拆分第 4 步）
 *
 * 从 ChatManager.streamMessage（~620 行）+ _prepareStreamSession（~145 行）
 * + _finalizeStreamMessage（~226 行）提取。
 * 编排顺序由 runStreamMessage 控制，各阶段为纯函数。
 */

import { STATUS_TYPE } from '@shared/types';
import { getLogger } from '@openliri/infra/monitoring';
import {
  resolveMaxContextTokens,
  resolveEffectiveTurnModel,
} from '../services/ChatHelper';
// K4（2026-09-06）：项目执行意图判定 —— P2-1i 后由 `selectToolsForTurn` 消费。
// G18（2026-10-11）：`lastUserMessageText` 的消费点随"工具集选择块"外移，本文件不再直接引用。
import {
  logTokenSnapshot,
  applyPreSendProtection,
  // S4/B3（2026-11-30）：截断落事件 + 状态块统一出口（外移，缩小主生成器）
  yieldContextStatus,
} from './preSendContextProtection.js';
import { compactionOrchestrator } from '@modules/context';
import { agentTelemetry } from '@modules/agent';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import {
  filterToolSchemasByChatMode,
  resolveChatModePolicy,
} from '../chatModePolicy.js';
// P2-1b（2026-10-10，`.trae/specs/stream-message-flow-split.md` §3-S1）：请求准备阶段外移为具名模块
import { prepareStream } from './streamMessagePrepare.js';
// P2-1c（2026-10-10，同上 §3-S4）：事件持久化收敛为单一 append 入口 + 单一失败留痕实现
import { makeEventEmitter } from './streamMessageEvents.js';
// P2-1e（2026-10-10，同上 §3-S2/S7）：所有权释放（唯一释放点）随终态提交片段外移
// `./streamMessageFinalize`（U-18/S7，2026-10-18）⇒ 本文件不再直接引用。
// P2-1h/1d-3（S4，2026-12-11）：水位上报 / 截断决策 / chunk 间等待 / turn 边界循环
// 随尝试循环外移 `./streamMessageAttempts`，再经 L3 P3 下移 `./attempt/stepAttempt`。
// P2-1i（2026-10-10，同上 §3-S3）：本轮工具集选择（任务类型判定 + 裁剪；动作留在本函数）
// G18（2026-10-11）：本轮"工具集选择 + 工具面观测"（原 63 行内联块）外移为具名模块
import { selectAndObserveToolDefinitions } from './streamMessageToolSelectionFlow.js';
// P2-1j（2026-10-10，同上 §3-S3）：工具轮上下文装配 —— 随工具轮主体一并外移
// （`buildToolLoopContext` 现由 `./streamMessageToolLoop` 消费）。
// U-18/S1（2026-10-17）：工具轮主体外移为内层 async generator（`yield*` 逐帧转发）
import { runStreamToolLoop } from './streamMessageToolLoop.js';
// S4（2026-12-11）：turn 边界（尝试/重试循环）外移为内层 async generator
import {
  createStreamOwnership,
  runStreamAttemptsTracked,
} from './streamMessageAttempts.js';
// S4（2026-12-11）：本轮响应收口段（turn/end → 用量观测 → 助手消息 → 终稿护栏 → 检查点）
import { commitStreamResponse } from './streamMessageResponseCommit.js';
// U-18/S7（2026-10-18）：终态提交片段（资源释放 → 兜底检查点 → span 结束 → 中止补齐）
import { finalizeStreamFlow } from './streamMessageFinalize.js';
// P2-1n（2026-10-10，同上 §3-S4/S6）：后台压缩水位状态块构造（未达阈值 ⇒ null；yield 留下）
import { buildBackgroundCompactionNotice } from './streamMessageBackgroundCompaction.js';
// P1 收口（2026-11-05）：流式路径按会话 `chatMode` 裁剪工具集（与非流式 sendMessage 同一实现）
import {
  filterToolSchemasByRoutePreset,
  resolveRouteTaskPreset,
  type RouteTaskPreset,
} from '@shared/utils/routeTaskPreset';
import { resolveRouteDecision } from '../manager/routing';
import {
  applyWorkModeToSystemPrompt,
  resolveWorkModeFromMetadata,
} from '../workMode';
import { resolvePlanArtifactFromMetadata } from '@openliri/infra/utils/contracts/planArtifact';
import type {
  Message,
  StreamMessageOptions,
} from '@modules/session/types/message.js';
import type { ChatResponse } from '@modules/session/types/message.js';
import type { LiriEventMap } from '@modules/session/types/eventPayloads.js';
import type { ChatMessage, ToolDefinition } from '@modules/ai';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';

// 大文件拆分（spec file-size-debt-partition-plan §43）：顶层纯助手外迁 `./streamMessageHelpers`；
// 3 个 `export` 助手由本文件 re-export ⇒ 3 个测试导入路径**零改动**。
import {
  resolveCompactionFailureAttribution,
  buildCompactionDoneData,
  createHistorySanitizeReporter,
} from './streamMessageHelpers.js';
// 2026-12-03：压缩提交（事件溯源 + 投影持久化）收敛为单一实现，预压缩与后台压缩共用
import { commitCompactionToSession } from './compactionCommit.js';
// P2-1o（U-18 收尾切片，2026-10-17）：apiMessages 构建段（切窗 + 心跳 + 超时 + 清洗）
import { buildStreamApiMessages } from './streamMessageApiMessagesBuild.js';
export {
  isStreamedContentSuperset,
  resolveCompactionFailureAttribution,
  buildCompactionDoneData,
} from './streamMessageHelpers.js';

const logger = getLogger('chat:streamFlow');

// （`isStreamedContentSuperset` / `resolveCompactionFailureAttribution` / `buildCompactionDoneData` /
//  `_DEGRADE_CONVERGE_HINT` / `sleep` / `extractSummaryKeywords` 已外迁 `./streamMessageHelpers`，spec §43）

// 归一化（CS01）：压缩区间合并统一复用 EventMessageDeriver.mergeCompactionRanges
// （写路径持久化 metadata 与读路径派生共用，避免两处重复维护）。

/**
 * 流式编排入口 — 由 ChatOrchestrator.streamMessage 委托
 */
export async function* runStreamMessage(
  host: ChatOrchestratorHost,
  content: string,
  options?: StreamMessageOptions
): AsyncGenerator<string | ChatStreamChunk, Message, unknown> {
  const {
    _buildApiMessagesForStream,
    _createStreamPipeline,
    _finalizeStreamMessage,
  } = host;

  // === S1 请求准备（P2-1b：打包为单一 `PreparedStream`，编排函数内仅一次解构）===
  const {
    ctx,
    session,
    streamStartedAt,
    assistantMessageId,
    plainTextCheckpoint,
    interactionTracing,
  } = await prepareStream(host, content, options);

  const streamSpan = ctx.streamSpan;
  // #1619：本轮统一路由决策（普通聊天轮消费同一份决策派生专用预设）
  const routeDecision = resolveRouteDecision(ctx.content);
  const routePreset = resolveRouteTaskPreset(routeDecision.taskCategory);
  if (routePreset.promptFragment) {
    options = {
      ...options,
      runtimeSystemNote: options?.runtimeSystemNote
        ? `${options.runtimeSystemNote}\n\n${routePreset.promptFragment}`
        : routePreset.promptFragment,
    };
  }
  // #1618：会话 metadata 处于 Plan 模式时注入规划/修订反馈提示（HTTP 层已注入时跳过，避免重复）
  const sessionWorkMode = resolveWorkModeFromMetadata(session.metadata);
  const sessionPlanArtifact = resolvePlanArtifactFromMetadata(session.metadata);
  if (sessionWorkMode === 'plan') {
    const alreadyPrompted =
      `${options?.systemPrompt ?? ''}\n${options?.runtimeSystemNote ?? ''}`.includes(
        '【工作模式：Plan'
      );
    if (!alreadyPrompted) {
      const planNote = applyWorkModeToSystemPrompt(undefined, 'plan', {
        ...(sessionPlanArtifact ? { planArtifact: sessionPlanArtifact } : {}),
      });
      if (planNote) {
        options = {
          ...options,
          runtimeSystemNote: options?.runtimeSystemNote
            ? `${options.runtimeSystemNote}\n\n${planNote}`
            : planNote,
        };
      }
    }
  }
  // #4（2026-11-15，`self-verify-turn-surface.md`）：轮首验证线路判定（门控默认开，可回退）
  host.applyVerifyRecipeForTurn?.(session.id, ctx.content);
  const streamAbortController = ctx.streamAbortController;
  const streamingCheckpoint = ctx.streamingCheckpoint;
  const mutex = ctx.mutex;
  const userMessage = ctx.userMessage;

  // === S4 事件持久化（P2-1c）：单一 append 入口 + 单一失败留痕实现 ===
  // 失败**永不抛错**、不阻断主流程（CS03）；留痕实现见 `streamMessageEvents.ts`。
  // 注：需按 `reason` 分支 / 读 `tailSeq` / 改变控制流的追加点**不外移**（见该模块头注边界）。
  const emitEvent = makeEventEmitter(host, session.id);

  // BUG-1 修复：互斥锁持有标记必须在 try 外声明——finally 与 try Block 平行，看不到 try 内 let。
  // S4（2026-12-11）：尝试循环外移后返回值在**中止路径不交付**，而 finally 仍需释放 ⇒ 改共享对象。
  const attemptOwnership = createStreamOwnership();

  // A5（2026-10-05）：跨会话资源治理 —— 与互斥锁同生命周期（准入一次、释放一次）。
  // 开关关闭时治理器内部为 no-op（见 `resourceGovernor/index.ts` 头注）。

  // 中止补齐（2026-10-16，真机取证「切走会话杀长任务 ⇒ 切回呈现假空闲」）：
  // `turn/start` ↔ `turn/end` 必须成对（崩溃恢复期由 `EventLogRepair` 以 `canceled` 补闭合），
  // 但**客户端中止**（切走 / 关页 / 断连 ⇒ 消费方 `.return()` 关闭本生成器）会跳过正常路径的
  // `turn/end` 写入 ⇒ 该轮**无终态**：事件派生拿不到 `finishReason` ⇒ 切回会话时前端不显示
  // "该回复已中断"、也无任何终态（用户看到进度冻结的假空闲，且 Console 无 warn/error）。
  // 与 `mutexHeld` 同理：holder 必须在 try **外**声明，最外层 finally 才看得到
  // （finally 与 try Block 平行，看不到 try 内声明的 let —— 见上方 BUG-1 注）。
  const turnTrace = { started: false, turnNo: 0, ended: false };

  try {
    // 本轮有效模型（2026-10-23 前移到入口）：诊断日志统一复用，避免 `model:'unknown'`。
    const turnModel = await resolveEffectiveTurnModel({
      explicitModel: options?.model,
      client: host.getClientForModel(options?.model),
      sessionId: session.id,
    });
    streamSpan.addEvent('streamMessage.start', {
      'session.id': session.id,
      model: turnModel ?? 'unknown',
      'content.length': ctx.content.length,
    });

    // === TRAE 式上下文准备（2026-08-19）：回合开始先读上下文，达到压缩条件则先压缩再构建 ===
    // 1) 发射"读取上下文"状态块（前端可见，类似工具调用），大历史准备期间用户能感知处理进度
    yield {
      type: 'status',
      statusType: STATUS_TYPE.COMPACTION,
      phase: 'compacting',
      content: '正在读取上下文...',
      sessionId: session.id,
    } as ChatStreamChunk;

    // 2) 协作式评估原始历史是否达到压缩条件（Fix C：先压缩再构建，
    //    避免 ~100 万 token 全量构建；evaluateAsync 分批让出事件循环不阻塞）
    // 耗时日志（2026-08-19 超时排查）：记录评估开始/结束 + 决策快照，
    // 与 TokenEstimator 的 estimate:cooperative_total_done（debug）串联定位评估耗时
    const preEvalStart = Date.now();
    logger.info('compaction:pre_eval_start', {
      sessionId: session.id,
      model: turnModel ?? 'unknown',
      messageCount: session.messages.length,
    });
    const preCompactEval = await host.unifiedTracker.checkBeforeRequest(
      session.messages as unknown as ChatMessage[],
      turnModel ?? options?.model ?? ''
    );
    logger.info('compaction:pre_eval_done', {
      sessionId: session.id,
      elapsedMs: Date.now() - preEvalStart,
      decision: preCompactEval.decision,
      rawInputTokens: preCompactEval.rawInputTokens,
      maxTokens: preCompactEval.maxTokens,
      ratio: Number(preCompactEval.ratio.toFixed(3)),
      messageCount: session.messages.length,
    });
    let preCompacted = false;
    if (preCompactEval.decision !== 'skip') {
      // 2026-11-18（G2-P2）：只报比例（唯一可跨口径比较）；绝对 K 值是校准总量、非输入 tokens，故移除。详见 token-accounting-unification.md
      yield {
        type: 'status',
        statusType: STATUS_TYPE.COMPACTION,
        phase: 'compacting',
        content: `上下文水位 ${Math.round(preCompactEval.ratio * 100)}%（估算），正在压缩历史...`,
        sessionId: session.id,
      } as ChatStreamChunk;
      // 耗时日志：预压缩执行（Tier1/2 应毫秒级，Tier3 已被 skipTier3Sync 推迟后台）
      const preCompactStart = Date.now();
      logger.info('compaction:pre_compact_start', {
        sessionId: session.id,
        messageCount: session.messages.length,
        decision: preCompactEval.decision,
        skipTier3Sync: true,
      });
      const preCompactResult = await compactionOrchestrator.compact(
        session.messages as unknown as ChatMessage[],
        {
          model: turnModel ?? options?.model ?? '',
          sessionId: session.id,
        },
        { skipTier3Sync: true, preEvaluated: preCompactEval }
      );
      logger.info('compaction:pre_compact_done', {
        sessionId: session.id,
        elapsedMs: Date.now() - preCompactStart,
        applied: preCompactResult.applied,
        beforeMessageCount: session.messages.length,
        afterMessageCount: preCompactResult.messages.length,
      });
      // P1-3（2026-08-27）：trigger 决策下压缩未应用 → 写 failed 事件。
      // 压缩锁已由 CompactionLockStore 磁盘锁覆盖崩溃残留检测；本项补齐"失败尝试
      // 以事件可见"（对标 dsh compaction/end(error)）——压缩触发但未降体积/异常时
      // 可从事件溯源判定，而非仅 warn 日志。
      if (!preCompactResult.applied && preCompactEval.decision === 'trigger') {
        // O3-1（2026-09-24「会话暴露问题分析与优化方案」§五）：**失败归因**。
        // 原实现把两种成因合并成一句"未降体积或异常" ⇒ 事件溯源无法区分"压不动"与"压缩异常"。
        // 归因与文案由 `resolveCompactionFailureAttribution()` **单一来源**给出
        //（来源是 `CompactionOutcome.failure.reason` 结构化归因，机器可读，非文案判别）。
        const attribution = resolveCompactionFailureAttribution(
          preCompactResult.failure ?? preCompactResult.degraded
        );
        try {
          // P3-7a: seq 由 append 原子分配（seq: 0）
          await host.appendStreamEvent(session.id, {
            type: 'context/compaction',
            schemaVersion: 1,
            seq: 0,
            time: Date.now(),
            sessionId: session.id,
            data: {
              phase: 'failed',
              reason: attribution.reason,
              ...(attribution.failureMessage
                ? { failureMessage: attribution.failureMessage }
                : {}),
              beforeTokens: preCompactEval.rawInputTokens,
              // D-245（2026-10-07）：**failed 分支故意不写 `afterTokens`**。
              // 本分支的定义就是 `!preCompactResult.applied`（`:287`，压缩**未写回**）⇒
              // `session.messages` **原样未变**；此时若用 `estimateMessagesTokens(session.messages)`
              // 填 `afterTokens`，测到的是**压缩前**那批消息、且与 `beforeTokens`
              //（`unifiedTracker.checkBeforeRequest` 快照，`:240`）**不同源** ⇒ 两数**不可相减**。
              // 实测后果（21 会话 / 47 条真实事件）：同一事件里 `reason:'no_effect'`（文案"未降体积"）
              // 与"降了 44%~79%"并存 ⇒ 轨迹面板据此展示了**并不存在**的"减少比例"。
              // ⇒ 该字段在本分支**语义上无定义**，如实**不写**（前端 `TrajectoryDetail` 的
              // "减少比例"行要求两字段皆为数字 ⇒ 缺 `afterTokens` 时自动不展示，无需改前端）。
              message: attribution.message,
            },
          });
        } catch (err) {
          // @ignore-catch — 失败事件写入失败不阻断主流程（CS03）
          logger.warn('compaction:failed 事件写入失败', {
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (preCompactResult.applied) {
        const commit = await commitCompactionToSession({
          host,
          session,
          beforeMessages: session.messages,
          afterMessages: preCompactResult.messages,
          summaryEnvelope: preCompactResult.summaryEnvelope,
        });
        preCompacted = commit.committed;
        if (preCompacted) {
          const savedPercent =
            commit.beforeTokens > 0
              ? Math.round((1 - commit.afterTokens / commit.beforeTokens) * 100)
              : 0;
          yield {
            type: 'status',
            statusType: STATUS_TYPE.COMPACTION,
            phase: 'done',
            content: `上下文已压缩: ${commit.beforeTokens.toLocaleString()} → ${commit.afterTokens.toLocaleString()} tokens（节省 ${savedPercent}%）`,
            sessionId: session.id,
          } as ChatStreamChunk;
        }
      }
    }

    // 3) 构建 API 格式消息列表（Fix C：基于可能已压缩的历史）
    // 2026-08-19 根因①修复：构建改为异步（内部批量让出事件循环），避免大会话阻塞；
    // 构建期间每 10s 心跳保活（Fix A），同内容状态块前端去重只保留一条，但每次收到
    // 数据都会重置前端空闲超时计时器
    // 耗时日志（2026-08-19 超时排查）：构建开始/结束 + 心跳次数——若构建阻塞
    // 事件循环，心跳会被拖慢，heartbeatCount 能反映"阻塞了几轮 10s"辅助定位
    let apiMessages: Array<Record<string, unknown>>;
    // P2-1o：构建段外移为内层 generator，`yield*` 逐帧转发 status chunk（顺序等价）。
    apiMessages = yield* buildStreamApiMessages({
      sessionId: session.id,
      messages: session.messages,
      preCompacted,
      maxContextTokens: resolveMaxContextTokens(turnModel),
      maxTokens: options?.maxTokens,
      buildApiMessages: _buildApiMessagesForStream,
      onSanitized: createHistorySanitizeReporter(host, session.id),
    });
    // 诊断日志：压缩前 token 基线
    await logTokenSnapshot(
      'API 消息构建后（压缩前）',
      session.id,
      turnModel ?? 'unknown',
      apiMessages
    );

    // 管线 — 图片路径注册 + 文件路径提取
    const pipeline = _createStreamPipeline(session, ctx.content, options);
    pipeline.ctx.apiMessages = apiMessages;
    await pipeline.registerImages();
    streamSpan.addEvent('streamMessage.pipeline.imagesRegistered');
    host.sanitizeApiMessages(apiMessages);

    // P0-1（2026-08-26）：流中断续写——前端重试时携带已生成内容（continueFrom），
    // 注入"已生成 assistant 内容 + 请继续"到请求消息，模型从断点继续而非从头重发
    if (options?.continueFrom?.content) {
      apiMessages = [
        ...apiMessages,
        { role: 'assistant', content: options.continueFrom.content },
        {
          role: 'user',
          content:
            '输出已中断。请从中断处继续刚才的回答，不要重复已生成的内容。',
        },
      ];
      pipeline.ctx.apiMessages = apiMessages;
      // P2（2026-08-26）：恢复路径可观测性——与前端 [streamMessage-outer] 日志可关联
      streamSpan.addEvent('streamMessage.continue', {
        'continueFrom.contentLength': options.continueFrom.content.length,
        'continueFrom.messageId': options.continueFrom.messageId ?? '',
        'message.count': apiMessages.length,
      });
      logger.info('streamMessage:continue_from 注入续写', {
        sessionId: session.id,
        contentLength: options.continueFrom.content.length,
      });
    }

    // 工具定义（按会话 chatMode + 路由预设工具面裁剪 + 落本轮工具清单）
    const { visibleSchemas, toolDefinitions } = prepareStreamTools(
      host,
      session,
      routePreset
    );
    if (toolDefinitions.length === 0) {
      // 诊断埋点：工具定义为空时明确记录，区分"注册表缺失" vs "注册表内无工具"，
      // 避免"模型想调工具却无工具可用 → think-only"被静默掩盖
      logger.warn('streamMessage: 工具定义为空，模型无法调用任何工具', {
        sessionId: session.id,
        registryPresent: !!host.getToolRegistry(),
        schemaCount: host.getToolRegistry()?.getToolSchemas().length ?? 0,
      });
    }
    // Step 3（2026-08-22）：按任务裁剪工具集——全量工具定义（50+ 个，~10K tokens）
    // 在小上下文（llama.cpp 8K）下放不进，preSendProtection 只能整体移除 → 模型无工具可用。
    // 任务类型优先级：调用方显式 metadata.taskType > 本地 LLM 端点（llama.cpp/ollama，工具
    // 能力弱）→ 'local' 只读轻量集 > undefined（default 保底集）。
    // G18（2026-10-11）：上述判据 / 三条观测日志 / S2-6 Entropy / `toolDefinitions` 原地替换，
    // 整体外移为 `selectAndObserveToolDefinitions`（原 63 行内联块；`lint:fn-size` 棘轮只允许缩小）。
    // 语义逐字不变（含日志文案与"原地替换"数组身份）。
    if (toolDefinitions.length > 0) {
      selectAndObserveToolDefinitions({
        toolDefinitions,
        session,
        options,
        host,
        apiMessages,
      });
    }
    // C 阶段（P1）session_lookup 取回工具。FIX-12（2026-10-27）：必须**排在本轮任务裁剪
    // 之后** —— 它未登记 `TOOL_CATEGORIES`（落 misc），放裁剪前会被 `filterToolsByTask`
    // 裁掉，而提示词仍让模型调用它（真机 08:59:49「工具未登记类别」告警即此路径）。
    if (host.isLastStreamBuildWindowed?.() === true) {
      const lookupTool = host.getSessionLookupTool?.();
      if (lookupTool) {
        toolDefinitions.push(lookupTool);
        logger.info('stream:注入 session_lookup（分页切窗生效，C 阶段）', {
          sessionId: session.id,
          toolCount: toolDefinitions.length,
        });
      }
    }

    // 触发 ChatPreStream Hook
    await pipeline.preStreamHook();

    const hasSystemMessage = apiMessages.some(
      (m: Record<string, unknown>) => m.role === 'system'
    );
    if (!hasSystemMessage) {
      await pipeline.assembleSystemPrompt(
        host.getOrAssembleSystemPrompt.bind(host)
      );
    }

    // 由 `commitStreamResponse` 构建（先赋值后使用；无工具/工具轮都复用同一实例）
    let assistantMessage: Message;
    /**
     * TB-16（2026-09-24）：本轮**主循环的终止判定**（`getTerminationReason()` 口径）。
     *
     * 提升到此处是因为工具循环的 `loop` 实例只在更内层作用域可见，而 `turn/end` 在方法
     * 出口统一写入（事件顺序要求，见文件末尾注释）。无工具调用（单次回复）时保持 `undefined`
     * ⇒ `turn/end` 不含 `terminationReason`（该字段语义是"主循环为何停下"，不臆造）。
     */
    let toolLoopTermination: string | undefined;

    if (!host.getLLMClient()) {
      throw new Error('LLM client not initialized');
    }
    const activeClient = host.getClientForModel(options?.model);

    // 管线 — 上下文压缩
    const compactInfo = await pipeline.compactContext();
    // BUG 修复：compactContext 内部可能替换 this.ctx.apiMessages 引用（压缩后新数组），
    // 局部 apiMessages 变量仍是旧引用，必须重新同步，否则发送的仍是未压缩的完整历史
    // （llama.cpp 等小上下文模型会因 15408 > n_ctx 4096 直接 400）。
    apiMessages = pipeline.ctx.apiMessages;
    // S4/B3（2026-11-30，INV-EC-B3）：有损截断留痕 + 压缩完成状态块，统一出口。
    yield* yieldContextStatus({
      host,
      sessionId: session.id,
      preCompacted,
      compactInfo,
    });
    // 诊断日志：压缩后 token 变化
    await logTokenSnapshot(
      '上下文压缩后',
      session.id,
      turnModel ?? 'unknown',
      apiMessages
    );
    streamSpan.addEvent('streamMessage.pipeline.contextCompacted', {
      'message.count': apiMessages.length,
    });

    // 发送前上下文保护（估算截断 + llama.cpp 精确截断 + 工具预算检查）
    await applyPreSendProtection({
      host,
      apiMessages,
      toolDefinitions,
      activeClient,
      options,
      session,
    });
    // 诊断日志：发送前强制截断后的 token（兜底保护结果）
    await logTokenSnapshot(
      '发送前兜底截断后',
      session.id,
      turnModel ?? 'unknown',
      apiMessages
    );

    // Phase 2: Telemetry + Trajectory THINK 开始
    const streamLlmStartTime = Date.now();
    if (host.ENABLE_TELEMETRY) {
      try {
        agentTelemetry.startTurn(
          session.id,
          turnModel ?? '',
          host.toolRoundCount + 1
        );
      } catch (err) {
        logger.debug('Telemetry recording skipped', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // 缺陷 C 修复: 推理前容量预检
    if (options?.model) {
      const preCheck = await host.unifiedTracker.checkBeforeRequest(
        apiMessages as unknown as readonly {
          role?: string;
          content?: string | unknown;
        }[],
        options.model,
        options?.maxTokens
      );
      if (preCheck.decision !== 'skip') {
        logger.warn('compaction:preemptive_check', {
          sessionId: session.id,
          decision: preCheck.decision,
          rawInputTokens: preCheck.rawInputTokens,
        });
        if (preCheck.decision === 'trigger') {
          options?.onProgress?.({
            stage: 'generating',
            message: `上下文空间不足（预计 ${preCheck.calibratedTotal.toLocaleString()} tokens，估算），建议手动压缩`,
          });
        }
      }
    }

    // === turn 边界：零手写循环，只委托（S4 第 1 片 2026-12-11；L3 P3 2026-12-12 再下移）===
    // 尝试/重试循环（降级 / max_tokens 续写 / TTFB 与 chunk 间等待 / chunk 泵）现归 step 原语
    // `../attempt/stepAttempt`（`streamMessageAttempts` 只做准备与终态提交）；本处 `yield*` 逐帧转发。
    // `attemptOwnership` 在 try 外声明：客户端中止时返回值不交付，外层 finally 仍需释放互斥锁 /
    // 治理准入；**尝试收口追踪同在此对象**（`Tracked` 只置 `threw`：非中止异常 ⇒ error，中止 ⇒ aborted）。
    const attempts = yield* runStreamAttemptsTracked({
      host,
      session,
      options,
      turnModel,
      assistantMessageId,
      streamSpan,
      streamAbortController,
      mutex,
      activeClient,
      toolDefinitions,
      apiMessages,
      emitEvent,
      turnTrace,
      ownership: attemptOwnership,
    });
    apiMessages = attempts.apiMessages;
    // 终稿护栏（无工具回合）改写正文时会回写 ⇒ 需 let
    let accumulatedContent = attempts.accumulatedContent;
    const finalResponse = attempts.finalResponse;
    const streamErrorDetail = attempts.streamErrorDetail;
    const currentTurnNo = attempts.currentTurnNo;
    const currentRequestId = attempts.currentRequestId;
    const retryState = attempts.retryState;
    const streamStats = attempts.streamStats;

    // === 本轮响应收口（S4 切分第 2 片，2026-12-11）===
    // turn/end（无工具回合）→ 用量/延迟观测 → 管线内容修复与用量记录 → 助手消息构建
    // → 无工具回合终稿护栏 → 后处理与轻量检查点。整段外移为具名阶段（无 yield）。
    const responseCommit = await commitStreamResponse({
      host,
      session,
      options,
      turnModel,
      pipeline,
      pipelineContent: ctx.content,
      streamStartedAt,
      assistantMessageId,
      plainTextCheckpoint,
      emitEvent,
      streamSpan,
      turnTrace,
      finalResponse,
      apiMessages,
      accumulatedContent,
      retryState,
      streamAbortController,
      activeClient,
      toolDefinitions,
      currentTurnNo,
      currentRequestId,
      streamErrorDetail,
      streamStats,
      streamLlmStartTime,
    });
    accumulatedContent = responseCommit.accumulatedContent;
    assistantMessage = responseCommit.assistantMessage;

    // 处理工具调用 — 流式工具执行循环
    // U-18/S1（2026-10-17）：工具轮主体（回滚轮次 / 上下文装配 / 事件消费 / 心跳 /
    // todo 落盘 / 终止副作用与跨轮预算持久化）外移为**内层 async generator**
    // （`./streamMessageToolLoop`），`yield*` 逐帧转发 chunk
    // （先例 P2-1o：chunk 顺序与心跳语义不变）。
    if (attempts.hasToolCalls && finalResponse) {
      const loopResult = yield* runStreamToolLoop({
        host,
        session,
        options,
        streamAbortController,
        streamingCheckpoint,
        activeClient,
        toolDefinitions,
        apiMessages,
        finalResponse,
        assistantMessage,
        assistantMessageId,
        accumulatedContent,
        pipelineContent: ctx.content,
        userMessageId: userMessage.id,
        emitEvent,
        streamSpan,
      });
      assistantMessage = loopResult.assistantMessage;
      toolLoopTermination = loopResult.terminationReason;
    }

    // P0-fix-3（2026-08-23）：工具调用轮次的 turn/end 不在本处写入——
    // assistant 消息的 tool_call 事件由 _finalizeStreamMessage 落盘时才生成，
    // 若在此补写 turn/end，tool_call 事件会落在 turn/end 之后（仍无 turn 包裹）。
    // 统一由 ChatManager._finalizeStreamMessage 在落盘 assistant 消息后补写，
    // 保证 events.jsonl 顺序：turn/start → text/thinking → tool/result → assistant/tool_call → turn/end。
    // BUG-1 修复：此处不再 release 互斥锁。
    // 锁在首轮 acquire 后（mutexHeld）由最外层 finally 统一释放一次。
    // 原实现双重 release（内层 + 外层 finally）非幂等：队列为空时第二次
    // release 会把 locked 清零，导致并发请求穿透"同一会话串行"保证。

    streamSpan.addEvent('streamMessage.toolLoop.done', {
      'toolTurns.completed': host.toolRoundCount,
    });

    // 项1（2026-08-13）：发送完成后后台预压缩（结果写回会话，下轮窗口更小；
    // fire-and-forget 不阻塞本轮；长度守卫防覆盖并发新增）。
    // 2026-12-02（真机 session_mwq5ookl21aa28ea96）：**必须在 _finalizeStreamMessage 之后启动** ——
    // 旧顺序快照到流式中间态，finalize 改写最后一条 assistant ⇒ 指纹不一致 ⇒ CAS 误判
    // "并发修改" ⇒ 同一快照被完整 Tier3 重压两遍（实测 7+7 批 / 108s）；顺序即契约。
    // 前端可见性（2026-08-19）：水位接近阈值时发射"后台压缩进行中"状态块（P2-1n 判定外移
    // 为 `buildBackgroundCompactionNotice`；未达阈值返回 `null`）。
    const bgCompactionNotice = buildBackgroundCompactionNotice({
      messages: session.messages,
      model: turnModel,
      sessionId: session.id,
    });
    if (bgCompactionNotice) {
      yield bgCompactionNotice;
    }

    // P2-3.5: 资源清理 + 持久化 + 构建返回消息
    // 工具调用轮次的 `turn/end` 由 `_finalizeStreamMessage` 落盘后补写（见上方 P0-fix-3），
    // 故该处**正常返回**即代表终态已写 ⇒ 置位以阻止 finally 兜底重复补写。
    const finalized = await _finalizeStreamMessage(
      session,
      ctx.content,
      accumulatedContent,
      assistantMessage,
      finalResponse,
      streamAbortController,
      streamSpan,
      options,
      // TB-16（2026-09-24）：主循环终止判定（无工具调用时为 undefined）
      toolLoopTermination
    );
    turnTrace.ended = true;

    void compactionOrchestrator // 2026-12-02：必须在 finalize 之后（防 CAS 误判重压，见上）
      .compactSessionInBackground(
        () => session.messages as unknown as ChatMessage[],
        (messages) => {
          session.messages = messages as unknown as typeof session.messages;
        },
        { model: turnModel || '', sessionId: session.id },
        {
          commit: async (before, after, envelope) =>
            (
              await commitCompactionToSession({
                host,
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
    return finalized;
  } finally {
    // U-18/S7（2026-10-18）：终态提交片段外移 `./streamMessageFinalize`（逐字搬迁）——
    // 资源释放（唯一释放点）→ 结束 interaction span → 兜底检查点 → 结束 stream span →
    // 中止补齐 `turn/end(canceled)`。顺序即契约，详见该模块头注。
    await finalizeStreamFlow({
      host,
      session,
      mutex,
      ownership: attemptOwnership,
      turnTrace,
      emitEvent,
      streamSpan,
      streamAbortController,
      plainTextCheckpoint,
      interactionTracing,
    });
  }
}

/**
 * 流式路径工具准备（自 streamMessageFlow.ts 抽出，降低行数棘轮压力）
 */

/**
 * 流式路径的**工具准备**（P1 收口，2026-11-05）：按会话 `chatMode` 裁剪后构建工具定义。
 *
 * 边界：只做"哪些工具对模型可见"的减法；权限判定（`PermissionChecker` / 审批 / 路径边界）
 * 完全不受影响 —— 被裁掉的工具即便被模型点名，也仍由权限链决定是否执行。
 */
export function prepareStreamTools(
  host: Pick<
    ChatOrchestratorHost,
    'getToolRegistry' | 'buildToolDefinitions' | 'recordToolsSnapshot'
  >,
  session: { id?: string; metadata?: unknown },
  routePreset?: RouteTaskPreset
): { visibleSchemas: { name: string }[]; toolDefinitions: ToolDefinition[] } {
  const registry = host.getToolRegistry();
  const modeFiltered = filterToolSchemasByChatMode(
    registry?.getToolSchemas() ?? [],
    resolveChatModePolicy(
      (session.metadata as Record<string, unknown> | undefined)?.['chatMode']
    )
  );
  // #1619：任务类别预设工具面收窄（只做减法；不改变权限判定）
  const visibleSchemas = filterToolSchemasByRoutePreset(
    modeFiltered,
    routePreset
  );
  // TR-12-B（2026-09-22）／§1.6 红线：本轮工具清单落事件，且必须是**过滤后**清单
  //（模型可见 ⇔ 已落盘）。空清单不落（与改造前同一条件）。
  if (session.id && visibleSchemas.length > 0) {
    host.recordToolsSnapshot(session.id, visibleSchemas);
  }
  return {
    visibleSchemas,
    // 注册表缺失 ⇒ 无工具可用（与改造前一致的告警分支由调用方处理）
    toolDefinitions: registry ? host.buildToolDefinitions(visibleSchemas) : [],
  };
}
