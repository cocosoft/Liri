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
 * streamMessagePreSendCompaction — 发送前上下文压缩阶段（自 streamMessageFlow.ts 抽出以缩小 runStreamMessage）。
 */
import { STATUS_TYPE } from '@shared/types';
import { getLogger } from '@openliri/infra/monitoring';
import { compactionOrchestrator } from '@modules/context';
import type { ChatOrchestratorHost } from './ChatOrchestratorHost.js';
import type { PreparedStream } from './streamMessagePrepare';
import type { StreamMessageOptions } from '@modules/session/types/message.js';
import type { ChatMessage } from '@modules/ai';
import type { ChatStreamChunk } from '@modules/runtime/api/CoreAPI.js';
import { resolveCompactionFailureAttribution } from './streamMessageHelpers.js';
import { commitCompactionToSession } from './compactionCommit.js';

const logger = getLogger('chat:streamFlow');

export async function* runPreSendCompaction(
  host: ChatOrchestratorHost,
  session: PreparedStream['session'],
  turnModel: string | undefined,
  options?: StreamMessageOptions
): AsyncGenerator<ChatStreamChunk, boolean, unknown> {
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
  return preCompacted;
}
