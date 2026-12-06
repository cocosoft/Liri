// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：压缩**收敛**回归。
 *
 * 现场：2 小时内 161 次 trigger、150 次 Tier2 applied（每次只省 2%–22%）、
 * 5 次 Tier3 60s 超时；同一会话 182 次压缩锁获取。根因是"消息数 > 50"兜底强制
 * 触发 Tier3 + 无收敛态 + 后台压缩可重叠启动。
 *
 * 本文件钉住三件事：
 * 1. 连续 trigger 未应用 ⇒ 进入降级冷却，冷却期内不再调用 LLM 压缩；
 * 2. 后台压缩单飞：同会话在途时重复调用复用同一 Promise；
 * 3. 降级事件文案可行动（不是"Tier1/2/3 均无效果"）。
 */
import { describe, expect, it } from 'bun:test';
import type { ChatMessage } from '../../src/ai/models/types';
import {
  CompactionOrchestrator,
  type CompactionOutcome,
} from '../../src/context/compaction/CompactionOrchestrator';
import { resolveCompactionFailureAttribution } from '../../src/chat/orchestrator/streamMessageHelpers';

const SID = `sess-convergence-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

function triggerPreEvaluated() {
  return {
    decision: 'trigger' as const,
    rawInputTokens: 1_000,
    uncalibratedTotal: 1_000,
    calibratedTotal: 1_000,
    estimateLowerBound: false,
    maxTokens: 1,
    ratio: 1_000,
  };
}

describe('压缩收敛：连续未应用 ⇒ 降级冷却（不再每轮跑 LLM 压缩）', () => {
  it('前两次 trigger 未应用，第三次直接降级跳过（LLM 只被调用两次）', async () => {
    const orch = new CompactionOrchestrator();
    const priv = orch as unknown as {
      isStillOverBudget: (...args: unknown[]) => Promise<boolean>;
      _runFullCompactionWithTimeout: (
        ...args: unknown[]
      ) => Promise<CompactionOutcome>;
    };
    // 强制进入 Tier3 分支；Tier3 返回"未应用"（模拟摘要超时/无效果）
    priv.isStillOverBudget = async () => true;
    let tier3Calls = 0;
    const original = priv._runFullCompactionWithTimeout;
    priv._runFullCompactionWithTimeout = async (msgs: unknown) => {
      tier3Calls++;
      return {
        messages: msgs as ChatMessage[],
        applied: false,
        failure: {
          reason: 'exception',
          message: 'Tier3 摘要请求超时（60s 未返回）',
          probePhase: null,
          elapsedMs: 60_000,
        },
      };
    };

    const messages: ChatMessage[] = [
      { role: 'user', content: '任务' },
      { role: 'assistant', content: '短回复' },
    ];
    const compact = () =>
      orch.compact(
        messages,
        { model: 'test-model', sessionId: SID },
        {
          preEvaluated: triggerPreEvaluated(),
        }
      );

    try {
      const first = await compact();
      expect(first.applied).toBe(false);
      expect(first.degraded).toBeUndefined();
      const second = await compact();
      expect(second.applied).toBe(false);
      expect(second.degraded).toBeUndefined();
      // 两次未应用 ⇒ 进入降级冷却
      const third = await compact();
      expect(third.applied).toBe(false);
      expect(third.degraded?.reason).toBe('consecutive_no_effect');
      expect(third.degraded?.until).toBeGreaterThan(Date.now());
      // 第三次没有再调用 Tier3
      expect(tier3Calls).toBe(2);
    } finally {
      priv._runFullCompactionWithTimeout = original;
    }
  });
});

describe('压缩收敛：后台压缩单飞', () => {
  it('同会话在途时重复调用复用同一 Promise，底层只执行一次', async () => {
    const orch = new CompactionOrchestrator();
    const priv = orch as unknown as {
      _compactSessionInBackground: (...args: unknown[]) => Promise<boolean>;
    };
    let calls = 0;
    let resolveRun!: (v: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      resolveRun = resolve;
    });
    const original = priv._compactSessionInBackground;
    priv._compactSessionInBackground = async () => {
      calls++;
      return pending;
    };

    const get = () => [{ role: 'user', content: 'x' } as ChatMessage];
    const set = () => {};
    const ctx = { model: 'm', sessionId: `${SID}-sf` };

    try {
      const p1 = orch.compactSessionInBackground(get, set, ctx);
      const p2 = orch.compactSessionInBackground(get, set, ctx);
      // async 方法会各自包一层 Promise（不保证引用相等）⇒ 以"底层只执行一次"为准
      expect(calls).toBe(1);
      resolveRun(true);
      await expect(p1).resolves.toBe(true);
      await expect(p2).resolves.toBe(true);
      expect(calls).toBe(1);
      // 完成后释放单飞标记 ⇒ 下一次可重新启动
      await expect(
        orch.compactSessionInBackground(get, set, ctx)
      ).resolves.toBe(true);
      expect(calls).toBe(2);
    } finally {
      priv._compactSessionInBackground = original;
    }
  });
});

describe('压缩降级：文案可行动（不误报"均无效果"）', () => {
  it('degraded ⇒ 说明跳过 LLM 压缩并给出换模型出路', () => {
    const attribution = resolveCompactionFailureAttribution({
      reason: 'consecutive_no_effect',
    });
    expect(attribution.reason).toBe('no_effect');
    expect(attribution.message).toContain('压缩已降级');
    expect(attribution.message).toContain('任务分工');
    expect(attribution.message).not.toContain('Tier1/2/3 均无效果');
  });
});
