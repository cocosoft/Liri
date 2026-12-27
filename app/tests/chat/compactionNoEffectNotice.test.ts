/**
 * S4/B2（2026-11-30，INV-EC-B2）：**压缩单调有效 + no_effect 达阈值显式告知**。
 *
 * 用户裁定（2026-11-30）：达阈值只**告知、不中断** —— 保留既有指数退避与稳态跳过，
 * 不改熔断/截断行为；同一连击只告知一次，压缩成功（计数清零）后额度复位。
 *
 * 另一条：`isCompactionReduction` 是"采纳 ⇒ after < before"的单一判据（同一估值器），
 * 相等也算未生效。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { runBeforeReasoning } from '../../src/chat/agentPreReasoning.js';
import type { AgentPreReasoningDeps } from '../../src/chat/agentPreReasoning.js';
import { isCompactionReduction } from '../../src/context/compaction/CompactionOrchestrator';
import {
  compactionOrchestrator,
  type CompactionOutcome,
} from '@modules/context';
import type { LiriEvent } from '@modules/session/types/events.js';
import { addLogHandler } from '@openliri/infra/monitoring/logs/Logger';
import type { StructuredLogEntry } from '@openliri/infra/monitoring/logs/types';

type CapturedEvent = { type: string; data: Record<string, unknown> };

/** 捕获结构化日志（B4：决策日志必须标明用的是哪把尺子） */
function captureLogs(): {
  entries: StructuredLogEntry[];
  stop: () => void;
} {
  const entries: StructuredLogEntry[] = [];
  const stop = addLogHandler((entry) => entries.push(entry));
  return { entries, stop };
}

const singleton = compactionOrchestrator as unknown as {
  compact: (...args: unknown[]) => Promise<CompactionOutcome>;
};
const originalCompact = singleton.compact;

afterEach(() => {
  singleton.compact = originalCompact;
  delete process.env['REACT_LAYER_WINDOW_TOKENS'];
});

/** 只走到"路径① 分层窗口压缩"：checkBeforeRequest 恒 skip、不触发二次评估 */
function makeDeps(options: {
  state: AgentPreReasoningDeps['loopState'];
  events: CapturedEvent[];
  threshold?: number;
  /** B4：让"统一评估"路径也触发（默认 skip，只走分层窗口路径） */
  evalDecision?: 'skip' | 'trigger' | 'warn';
  evalRatio?: number;
}): AgentPreReasoningDeps {
  const { state, events } = options;
  return {
    sessionId: 'sess-s4-b2',
    loopState: state,
    config: { maxIterations: 30 },
    session: { id: 'sess-s4-b2', messages: [] } as never,
    saveCheckpointWithData: async () => ({}),
    // 估值恒超分层窗口，确保路径①触发（真实压缩结果由 stub 决定）
    estimateMessagesTokens: () => 100_000,
    checkBeforeRequest: async () => ({
      decision: options.evalDecision ?? ('skip' as const),
      rawInputTokens: 200_000,
      uncalibratedTotal: 200_000,
      calibratedTotal: 200_000,
      estimateLowerBound: false,
      maxTokens: 200_000,
      ratio: options.evalRatio ?? 0.9,
    }),
    options: { model: 'test-model' },
    queueSteering: () => {},
    resolveDynamicMaxIterations: () => ({ max: 30, breakdown: {} }),
    publishToolTurnBudget: () => {},
    isConvergeSteeringPrompted: () => true,
    setConvergeSteeringPrompted: () => {},
    // R3：本用例关注压缩告知，中期结论置为已提示（不干扰）
    isMidtermConclusionPrompted: () => true,
    setMidtermConclusionPrompted: () => {},
    getLastLayerCompactAt: () => 0,
    setLastLayerCompactAt: () => {},
    consts: {
      convergeWindow: 5,
      layerCompactBackoffCapMs: 1_000,
      compactSteadyRatio: 0.8,
      compactNoEffectSkipThreshold: options.threshold ?? 1,
    },
    appendStreamEvent: async (_sessionId: string, event: LiriEvent) => {
      events.push({
        type: event.type,
        data: (event.data ?? {}) as Record<string, unknown>,
      });
      return { ok: true, tailSeq: events.length };
    },
  };
}

/** 只取"压缩无效告知"的结构化事件 */
function noEffectEvents(events: CapturedEvent[]): CapturedEvent[] {
  return events.filter(
    (e) => e.type === 'context/compaction' && e.data['reason'] === 'no_effect'
  );
}

describe('INV-EC-B2：采纳判据（同一估值器，相等也算未生效）', () => {
  test('after < before 才算生效', () => {
    expect(isCompactionReduction(1000, 999)).toBe(true);
    expect(isCompactionReduction(1000, 1000)).toBe(false);
    expect(isCompactionReduction(1000, 1001)).toBe(false);
  });
});

describe('INV-EC-B2：no_effect 达阈值 ⇒ 告知一次（不中断）', () => {
  test('达阈值且占用吃紧 ⇒ 事件 + 状态块各一次；同一连击不重复', async () => {
    process.env['REACT_LAYER_WINDOW_TOKENS'] = '10';
    singleton.compact = async () => ({ messages: [], applied: false });

    const events: CapturedEvent[] = [];
    const state = {
      messages: [{ role: 'user', content: 'x'.repeat(400) }],
      toolTurnCount: 1,
      lastCompactRatio: 0.9,
    };
    const deps = makeDeps({ state, events });

    await runBeforeReasoning(deps);
    const notices = noEffectEvents(events);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.data['phase']).toBe('failed');
    expect(Number(notices[0]?.data['noEffectCount'])).toBeGreaterThanOrEqual(1);
    // 用户可见：对话内状态块（派生器按 assistant/status 合成）
    expect(events.filter((e) => e.type === 'assistant/status')).toHaveLength(1);

    await runBeforeReasoning(deps);
    expect(noEffectEvents(events)).toHaveLength(1);
  });

  test('warn 阶段 protected-only 预期无操作 ⇒ 不计 no_effect、不发告知', async () => {
    process.env['REACT_LAYER_WINDOW_TOKENS'] = '0';
    singleton.compact = async () => ({
      messages: [],
      applied: false,
      noopReason: 'protected_only',
    });

    const events: CapturedEvent[] = [];
    const state: AgentPreReasoningDeps['loopState'] = {
      messages: [{ role: 'user', content: 'x' }],
      toolTurnCount: 1,
      lastCompactRatio: 0.9,
    };
    const deps = makeDeps({
      state,
      events,
      evalDecision: 'warn',
      evalRatio: 0.9,
    });
    await runBeforeReasoning(deps);
    expect(state.consecutiveCompactNoEffect ?? 0).toBe(0);
    expect(noEffectEvents(events)).toHaveLength(0);
    expect(events.filter((e) => e.type === 'assistant/status')).toHaveLength(0);
  });

  test('占用不紧张 ⇒ 不打扰用户（与稳态跳过同口径）', async () => {
    process.env['REACT_LAYER_WINDOW_TOKENS'] = '10';
    singleton.compact = async () => ({ messages: [], applied: false });

    const events: CapturedEvent[] = [];
    const state = {
      messages: [{ role: 'user', content: 'x'.repeat(400) }],
      toolTurnCount: 1,
      lastCompactRatio: 0.1,
    };
    const deps = makeDeps({ state, events, threshold: 1 });

    await runBeforeReasoning(deps);
    expect(noEffectEvents(events)).toHaveLength(0);
  });

  test('压缩成功 ⇒ 计数与告知额度复位，下一次连击可再告知', async () => {
    process.env['REACT_LAYER_WINDOW_TOKENS'] = '10';
    const events: CapturedEvent[] = [];
    const state = {
      messages: [{ role: 'user', content: 'x'.repeat(400) }],
      toolTurnCount: 1,
      lastCompactRatio: 0.9,
      consecutiveCompactNoEffect: 5,
      noEffectNoticeEmitted: true,
    };
    const deps = makeDeps({ state, events });

    // ① 压缩成功 ⇒ 计数/额度清零
    singleton.compact = async () => ({ messages: [], applied: true });
    await runBeforeReasoning(deps);
    expect(state.consecutiveCompactNoEffect).toBe(0);
    expect(state.noEffectNoticeEmitted).toBe(false);

    // ② 新的连击达阈值 ⇒ 再次告知（重置消息，确保路径①再次触发）
    state.messages = [{ role: 'user', content: 'x'.repeat(400) }];
    singleton.compact = async () => ({ messages: [], applied: false });
    await runBeforeReasoning(deps);
    expect(noEffectEvents(events)).toHaveLength(1);
  });
});

describe('INV-EC-B4：压缩决策日志标明所用尺子', () => {
  test('分层窗口触发 ⇒ layer；统一评估 ⇒ model（两把尺子不混算）', async () => {
    process.env['REACT_LAYER_WINDOW_TOKENS'] = '10';
    singleton.compact = async () => ({ messages: [], applied: false });

    const capture = captureLogs();
    try {
      const state = {
        messages: [{ role: 'user', content: 'x'.repeat(400) }],
        toolTurnCount: 1,
        lastCompactRatio: 0.9,
      };
      await runBeforeReasoning(
        makeDeps({
          state,
          events: [],
          // 阈值抬高，避免本用例触发告知（只验日志标注）
          threshold: 3,
          evalDecision: 'trigger',
        })
      );
    } finally {
      capture.stop();
    }

    const byMessage = (needle: string): StructuredLogEntry[] =>
      capture.entries.filter((e) => e.message.includes(needle));

    const layered = byMessage('分层窗口压缩触发');
    expect(layered).toHaveLength(1);
    expect(layered[0]?.data?.['windowBasis']).toBe('layer');

    const evaluated = byMessage('工具轮内压缩评估触发');
    expect(evaluated).toHaveLength(1);
    expect(evaluated[0]?.data?.['windowBasis']).toBe('model');
  });
});
