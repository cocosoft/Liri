// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B19 P1-A（2026-12-15）：压缩抖动收敛与口径同源回归。
 *
 * 现场：单会话 `compaction:applied` 164 次（97 次节省率 <5%）、Tier3 累计 793s / 60s 超时 9 次；
 * 分层窗口 45080 vs 45000（超 0.18%）即触发；`②完成` 同一对象 before<after 却 applied:true。
 */
import { describe, expect, it } from 'bun:test';
import type { ChatMessage } from '../../src/ai/models/types';
import {
  CompactionOrchestrator,
  type CompactionOutcome,
} from '../../src/context/compaction/CompactionOrchestrator';
import {
  LAYER_COMPACT_MIN_OVERFLOW_RATIO,
  shouldTriggerLayerCompaction,
} from '../../src/chat/agentPreReasoning';
import { resolveCompactionFailureAttribution } from '../../src/chat/orchestrator/streamMessageHelpers';
import { estimateMessagesTokens } from '@modules/ai';
import { addLogHandler } from '@openliri/infra/monitoring/logs/Logger';
import type { StructuredLogEntry } from '@openliri/infra/monitoring/logs/types';

let sidSeq = 0;
function uniqueSid(prefix: string): string {
  sidSeq += 1;
  return `sess-${prefix}-${process.pid}-${sidSeq}-${Math.random().toString(36).slice(2, 6)}`;
}

function triggerPreEvaluated(rawInputTokens = 1_000, maxTokens = 1) {
  return {
    decision: 'trigger' as const,
    rawInputTokens,
    uncalibratedTotal: rawInputTokens,
    calibratedTotal: rawInputTokens,
    estimateLowerBound: false,
    maxTokens,
    ratio: rawInputTokens / Math.max(1, maxTokens),
  };
}

describe('B19 P1-A：分层窗口最小超限比例', () => {
  it('45080 / 45000（超 0.18%）、47250（超 5%）、47489（真机 5.5%）不触发；达到 10% 才触发', () => {
    expect(LAYER_COMPACT_MIN_OVERFLOW_RATIO).toBe(0.1);
    expect(shouldTriggerLayerCompaction(45_080, 45_000)).toBe(false);
    expect(shouldTriggerLayerCompaction(45_000, 45_000)).toBe(false);
    expect(shouldTriggerLayerCompaction(47_250, 45_000)).toBe(false);
    expect(shouldTriggerLayerCompaction(47_489, 45_000)).toBe(false);
    expect(shouldTriggerLayerCompaction(49_500, 45_000)).toBe(true);
    expect(shouldTriggerLayerCompaction(45_080, 0)).toBe(false);
  });
});

describe('B19 P1-A：连续低收益压缩 ⇒ 降级冷却', () => {
  it('连续 2 次 trigger 节省 <5% ⇒ 第 3 次跳过且不调用压缩体', async () => {
    const orch = new CompactionOrchestrator();
    const sid = uniqueSid('low-saving');
    const priv = orch as unknown as {
      _doCompact: (...args: unknown[]) => Promise<CompactionOutcome>;
    };
    const original = priv._doCompact;
    const messages = [
      { role: 'system', content: 's'.repeat(2_000) },
      { role: 'user', content: 'u'.repeat(2_000) },
    ] as ChatMessage[];
    let calls = 0;
    priv._doCompact = async (msgs: unknown) => {
      calls++;
      const list = msgs as ChatMessage[];
      const next = list.map((m, index) =>
        index === list.length - 1 && typeof m.content === 'string'
          ? { ...m, content: m.content.slice(0, -60) }
          : m
      );
      return { messages: next, applied: true };
    };

    try {
      const ctx = { model: 'test-model', sessionId: sid };
      const pre = triggerPreEvaluated(4_000, 1);
      const first = await orch.compact(messages, ctx, { preEvaluated: pre });
      expect(first.applied).toBe(true);
      expect(first.degraded).toBeUndefined();

      const second = await orch.compact(messages, ctx, { preEvaluated: pre });
      expect(second.applied).toBe(true);

      const third = await orch.compact(messages, ctx, { preEvaluated: pre });
      expect(third.applied).toBe(false);
      expect(third.degraded?.reason).toBe('low_saving');
      expect(calls).toBe(2);
    } finally {
      priv._doCompact = original;
    }
  });
});

describe('B19 P1-A：发送路径 Tier2 低收益不进入降级冷却（#2797）', () => {
  it('连续两次 skipTier3Sync 低收益 trigger 后第 3 次仍调用压缩体且不返回 degraded', async () => {
    const orch = new CompactionOrchestrator();
    const sid = uniqueSid('low-saving-skip-tier3');
    const priv = orch as unknown as {
      _doCompact: (...args: unknown[]) => Promise<CompactionOutcome>;
    };
    const original = priv._doCompact;
    const messages = [
      { role: 'system', content: 's'.repeat(2_000) },
      { role: 'user', content: 'u'.repeat(2_000) },
    ] as ChatMessage[];
    let calls = 0;
    priv._doCompact = async (msgs: unknown) => {
      calls++;
      const list = msgs as ChatMessage[];
      const next = list.map((m, index) =>
        index === list.length - 1 && typeof m.content === 'string'
          ? { ...m, content: m.content.slice(0, -5) }
          : m
      );
      return { messages: next, applied: true };
    };

    try {
      const ctx = { model: 'test-model', sessionId: sid };
      const pre = triggerPreEvaluated(4_000, 1);
      for (let i = 0; i < 3; i++) {
        const result = await orch.compact(messages, ctx, {
          preEvaluated: pre,
          skipTier3Sync: true,
        });
        expect(result.applied).toBe(true);
        expect(result.degraded).toBeUndefined();
      }
      expect(calls).toBe(3);
    } finally {
      priv._doCompact = original;
    }
  });
});

describe('B19 P1-A：②完成 前后同口径（applied ⇒ after < before）', () => {
  it('beforeTokens 取全量实测（非 decision 下界），after < before 且 savingPercent 同源', async () => {
    const entries: StructuredLogEntry[] = [];
    const stop = addLogHandler((entry) => entries.push(entry));
    const orch = new CompactionOrchestrator();
    const sid = uniqueSid('done-log');
    const priv = orch as unknown as {
      _doCompact: (...args: unknown[]) => Promise<CompactionOutcome>;
    };
    const original = priv._doCompact;
    const messages = [
      { role: 'system', content: 'a'.repeat(2_000) },
      { role: 'user', content: 'b'.repeat(2_000) },
    ] as ChatMessage[];
    const shortened = [
      { role: 'system', content: 'a'.repeat(500) },
      { role: 'user', content: 'b'.repeat(500) },
    ] as ChatMessage[];
    priv._doCompact = async () => ({ messages: shortened, applied: true });

    try {
      const outcome = await orch.compact(
        messages,
        { model: 'test-model', sessionId: sid },
        // 决策侧 raw 故意远大于实测（模拟 estimateLowerBound/口径差）
        { preEvaluated: triggerPreEvaluated(999_999, 1_000) }
      );
      expect(outcome.applied).toBe(true);

      const done = entries.filter((e) =>
        e.message.includes('compaction:②完成')
      );
      expect(done.length).toBe(1);
      const data = done[0]!.data as Record<string, unknown>;
      const expectedBefore = estimateMessagesTokens(messages);
      const expectedAfter = estimateMessagesTokens(shortened);
      expect(data.beforeTokens).toBe(expectedBefore);
      expect(data.afterTokens).toBe(expectedAfter);
      expect(data.applied).toBe(true);
      expect(expectedAfter).toBeLessThan(expectedBefore);
      const expectedSaving = Number(
        (((expectedBefore - expectedAfter) / expectedBefore) * 100).toFixed(1)
      );
      expect(data.savingPercent).toBe(expectedSaving);
      expect(data.windowBasis).toBe('model');
    } finally {
      priv._doCompact = original;
      stop();
    }
  });
});

describe('B19 P1-A：estimateLowerBound 不直接触发 Tier3', () => {
  it('lower-bound 决策 trigger 但全量实测未超 maxTokens ⇒ isStillOverBudget=false', async () => {
    const orch = new CompactionOrchestrator();
    const priv = orch as unknown as {
      evaluateCompaction: (...args: unknown[]) => Promise<unknown>;
      isStillOverBudget: (
        messages: ChatMessage[],
        ctx: { model: string; sessionId?: string }
      ) => Promise<boolean>;
    };
    const messages = [{ role: 'user', content: '短消息' }] as ChatMessage[];
    const measured = estimateMessagesTokens(messages);
    const originalEval = priv.evaluateCompaction;
    priv.evaluateCompaction = async () => ({
      decision: 'trigger',
      rawInputTokens: measured,
      uncalibratedTotal: measured,
      calibratedTotal: measured,
      estimateLowerBound: true,
      maxTokens: measured + 100,
      ratio: 0.9,
    });
    try {
      await expect(
        priv.isStillOverBudget(messages, { model: 'test-model' })
      ).resolves.toBe(false);
      priv.evaluateCompaction = async () => ({
        decision: 'trigger',
        rawInputTokens: measured,
        uncalibratedTotal: measured,
        calibratedTotal: measured,
        estimateLowerBound: true,
        maxTokens: Math.max(1, measured - 1),
        ratio: 1.1,
      });
      await expect(
        priv.isStillOverBudget(messages, { model: 'test-model' })
      ).resolves.toBe(true);
    } finally {
      priv.evaluateCompaction = originalEval;
    }
  });

  it('分层窗口 maxTokens 覆盖：压缩后仍超决策窗口 ⇒ true（不被 model 窗口重评掩盖）', async () => {
    const orch = new CompactionOrchestrator();
    const priv = orch as unknown as {
      evaluateCompaction: (...args: unknown[]) => Promise<unknown>;
      isStillOverBudget: (
        messages: ChatMessage[],
        ctx: { model: string; sessionId?: string },
        maxTokensOverride?: number
      ) => Promise<boolean>;
    };
    const messages = [
      { role: 'user', content: '需求与设计约束'.repeat(40) },
    ] as ChatMessage[];
    const measured = estimateMessagesTokens(messages);
    const originalEval = priv.evaluateCompaction;
    // 模拟 model 窗口（128k）下评估为 skip：旧逻辑会据此误判「未超预算」
    priv.evaluateCompaction = async () => ({
      decision: 'skip',
      rawInputTokens: measured,
      uncalibratedTotal: measured,
      calibratedTotal: measured,
      estimateLowerBound: false,
      maxTokens: 128000,
      ratio: 0.01,
    });
    try {
      await expect(
        priv.isStillOverBudget(messages, { model: 'test-model' }, measured - 1)
      ).resolves.toBe(true);
      await expect(
        priv.isStillOverBudget(messages, { model: 'test-model' }, measured + 1)
      ).resolves.toBe(false);
    } finally {
      priv.evaluateCompaction = originalEval;
    }
  });
});

describe('B19 P1-A：降级归因新增 low_saving / lock_busy 可解释文案', () => {
  it('low_saving 与 lock_busy 各有可行动说明', () => {
    const low = resolveCompactionFailureAttribution({ reason: 'low_saving' });
    expect(low.reason).toBe('no_effect');
    expect(low.message).toContain('低于 5%');
    const busy = resolveCompactionFailureAttribution({ reason: 'lock_busy' });
    expect(busy.reason).toBe('no_effect');
    expect(busy.message).toContain('后台压缩');
  });
});
