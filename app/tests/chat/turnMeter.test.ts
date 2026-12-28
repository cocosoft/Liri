// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-1（2026-12-28 / issue #1816）：每轮上下文计量表（context/meter）
 *
 * 钉死三件事：
 * 1. 纯函数格式化（只报数字不给建议；缺失字段整段省略；无可用数据返回 null）；
 * 2. 注入顺序契约（§1.6：先落 `context/meter` 事件、成功后再 push 消息；失败不注入）；
 * 3. 去重 / 开关默认关 / sanitize 清理 / TAOR helper 同一契约。
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  buildTurnMeter,
  buildTurnMeterEventData,
  buildTurnMeterMessage,
  renderTurnMeterLine,
} from '@modules/context-engine/meter/turnMeter';
import {
  CONTEXT_METER_SETTINGS_KEY,
  normalizeContextMeterSetting,
} from '@openliri/infra/config/contextMeterSetting';
import { configManager } from '@openliri/infra/config';
import {
  runBeforeReasoning,
  sanitizeForNewTask,
} from '../../src/chat/agentPreReasoning.js';
import type { AgentPreReasoningDeps } from '../../src/chat/agentPreReasoning.js';
import { mergeSessionTokenUsage } from '../../src/chat/manager/usageAccounting';
import { injectTaorTurnMeter } from '@modules/query/taor/turnMeter';
import { SkillInjectionService } from '@modules/skills/services/SkillInjectionService';

// 隔离全局技能注入状态：其他用例可能激活技能，注入块会让消息数 +1。
let restoreSkillInjection: Array<() => void> = [];
beforeEach(() => {
  restoreSkillInjection = [
    spyOn(SkillInjectionService.prototype, 'ensureFresh').mockImplementation(
      async () => {}
    ),
    spyOn(
      SkillInjectionService.prototype,
      'injectSkillsIntoMessageHistory'
    ).mockImplementation(function (messages) {
      return messages;
    }),
  ].map((spy) => () => spy.mockRestore());
});
afterEach(() => {
  for (const restore of restoreSkillInjection) restore();
  restoreSkillInjection = [];
});

type CapturedEvent = {
  type: string;
  data: Record<string, unknown>;
  messagesAtEvent: number;
};

describe('turnMeter 纯函数：格式化与省略规则', () => {
  test('完整字段：输出单行、含千分位/占比/成本/耗时（不含建议）', () => {
    const meter = buildTurnMeter({
      turn: 4,
      contextTokens: 45678,
      contextWindow: 200000,
      inputTokens: 123456,
      cachedTokens: 45678,
      outputTokens: 6789,
      costUsd: 0.042,
      costStatus: 'estimated',
      elapsedMs: 192000,
    });
    expect(meter).not.toBeNull();
    expect(meter?.text).toBe(
      'turn 4 | context 45,678 / 200,000 (22.8%) | in 123,456 (cached 45,678) out 6,789 | $0.042 | 3.2 min'
    );
    // 只报数：不含任何行为建议词
    expect(meter?.text).not.toMatch(/建议|should|compact now/i);
    expect(meter?.snapshot).toEqual({
      turn: 4,
      contextTokens: 45678,
      contextWindow: 200000,
      inputTokens: 123456,
      cachedTokens: 45678,
      outputTokens: 6789,
      costUsd: 0.042,
      costStatus: 'estimated',
      elapsedMs: 192000,
    });
  });

  test('costStatus=unknown ⇒ 省略 $ 段（不造值）', () => {
    const meter = buildTurnMeter({
      turn: 2,
      contextTokens: 1000,
      contextWindow: 10000,
      inputTokens: 500,
      outputTokens: 100,
      costUsd: 0.5,
      costStatus: 'unknown',
    });
    expect(meter?.text).toBe(
      'turn 2 | context 1,000 / 10,000 (10.0%) | in 500 out 100'
    );
    expect(meter?.snapshot.costUsd).toBeUndefined();
    expect(meter?.snapshot.costStatus).toBeUndefined();
  });

  test('缺失字段整段省略：无窗口/无缓存/无耗时', () => {
    const meter = buildTurnMeter({
      turn: 1,
      contextTokens: 2048,
      inputTokens: 1000,
      outputTokens: 50,
      elapsedMs: 30000,
    });
    expect(meter?.text).toBe(
      'turn 1 | context 2,048 | in 1,000 out 50 | 0.5 min'
    );
    expect(meter?.snapshot.contextWindow).toBeUndefined();
    expect(meter?.snapshot.cachedTokens).toBeUndefined();
  });

  test('无任何可用数字（仅 turn）或非法 turn ⇒ null', () => {
    expect(buildTurnMeter({ turn: 1 })).toBeNull();
    expect(buildTurnMeter({ turn: -1, contextTokens: 10 })).toBeNull();
    expect(buildTurnMeter({ turn: Number.NaN, contextTokens: 10 })).toBeNull();
  });

  test('消息与事件载荷：text 为实际注入整行（含 [METER] 前缀），消息带结构化标记', () => {
    const meter = buildTurnMeter({
      turn: 3,
      contextTokens: 1000,
      contextWindow: 8000,
      elapsedMs: 60000,
    })!;
    const line = renderTurnMeterLine(meter);
    expect(line).toBe(
      '[METER] turn 3 | context 1,000 / 8,000 (12.5%) | 1.0 min'
    );
    expect(buildTurnMeterEventData(meter).text).toBe(line);
    const msg = buildTurnMeterMessage(meter);
    expect(msg).toEqual({
      role: 'user',
      content: line,
      fragmentKind: 'meter',
    });
  });
});

describe('settings.contextMeter 读取侧归一化（默认关）', () => {
  test('布尔 / 对象 / 缺省 / 非法值', () => {
    expect(normalizeContextMeterSetting(true)).toBe(true);
    expect(normalizeContextMeterSetting(false)).toBe(false);
    expect(normalizeContextMeterSetting({ enabled: true })).toBe(true);
    expect(normalizeContextMeterSetting({ enabled: false })).toBe(false);
    expect(normalizeContextMeterSetting(undefined)).toBe(false);
    expect(normalizeContextMeterSetting(null)).toBe(false);
    expect(normalizeContextMeterSetting('yes')).toBe(false);
    expect(normalizeContextMeterSetting({ enabled: 'true' })).toBe(false);
  });
});

describe('usageAccounting：metadata.tokenUsage 实时累计（兼修 FH-PRE-1）', () => {
  test('累计 in/out/cache/cost/lastPromptTokens，并保留口径', () => {
    const metadata: Record<string, unknown> = {};
    mergeSessionTokenUsage(
      metadata,
      {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 300,
        cacheCreationTokens: 40,
        lastPromptTokens: 1000,
      },
      0.02
    );
    mergeSessionTokenUsage(
      metadata,
      {
        inputTokens: 500,
        outputTokens: 100,
        cacheReadTokens: 50,
        lastPromptTokens: 500,
      },
      0
    );
    expect(metadata.tokenUsage).toEqual({
      inputTokens: 1500,
      outputTokens: 300,
      cacheReadTokens: 350,
      cacheCreationTokens: 40,
      reasoningTokens: 0,
      totalTokens: 1800,
      estimatedCostUsd: 0.02,
      costStatus: 'estimated',
      lastPromptTokens: 500,
    });
  });
});

/** 构造 runBeforeReasoning 的最小 deps（对齐 compactionNoEffectNotice.test.ts 口径） */
function makeDeps(options: {
  state: AgentPreReasoningDeps['loopState'];
  events: CapturedEvent[];
  metadata?: Record<string, unknown>;
  appendResult?: { ok: boolean; tailSeq: number };
  contextTokensEstimate?: number;
}): AgentPreReasoningDeps {
  const { state, events } = options;
  const metadata = options.metadata ?? {
    model: 'test-model',
    tokenUsage: {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 50,
      cacheCreationTokens: 10,
      reasoningTokens: 0,
      totalTokens: 1200,
      estimatedCostUsd: 0.05,
      costStatus: 'estimated',
      lastPromptTokens: 900,
    },
    totalTokens: 1200,
    totalCost: 0.05,
  };
  return {
    sessionId: 'sess-meter',
    loopState: state,
    config: { maxIterations: 30 },
    session: { id: 'sess-meter', messages: [], metadata } as never,
    saveCheckpointWithData: async () => ({}),
    estimateMessagesTokens: () => options.contextTokensEstimate ?? 5000,
    checkBeforeRequest: async () => ({
      decision: 'skip' as const,
      rawInputTokens: 4000,
      uncalibratedTotal: 4000,
      calibratedTotal: 4000,
      estimateLowerBound: false,
      maxTokens: 200_000,
      ratio: 0.02,
    }),
    options: { model: 'test-model' },
    queueSteering: () => {},
    resolveDynamicMaxIterations: () => ({ max: 30, breakdown: {} }),
    publishToolTurnBudget: () => {},
    isConvergeSteeringPrompted: () => true,
    setConvergeSteeringPrompted: () => {},
    isMidtermConclusionPrompted: () => true,
    setMidtermConclusionPrompted: () => {},
    getLastLayerCompactAt: () => 0,
    setLastLayerCompactAt: () => {},
    startedAt: Date.now() - 60_000,
    consts: {
      convergeWindow: 5,
      layerCompactBackoffCapMs: 1000,
      compactSteadyRatio: 0.8,
      compactNoEffectSkipThreshold: 1,
    },
    appendStreamEvent: async (_sessionId, event) => {
      events.push({
        type: event.type,
        data: (event.data ?? {}) as Record<string, unknown>,
        messagesAtEvent: state.messages.length,
      });
      return options.appendResult ?? { ok: true, tailSeq: events.length };
    },
  };
}

describe('ReAct：runBeforeReasoning 注入计量表', () => {
  let prevSetting: unknown;
  let prevLayerWindow: string | undefined;
  beforeEach(() => {
    prevSetting = configManager.getConfigValue(CONTEXT_METER_SETTINGS_KEY);
    prevLayerWindow = process.env.REACT_LAYER_WINDOW_TOKENS;
    // 隔离主机内存压力导致的自动分层压缩（会改写消息数组，干扰事件时序断言）。
    process.env.REACT_LAYER_WINDOW_TOKENS = '0';
  });
  afterEach(() => {
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, prevSetting);
    if (prevLayerWindow === undefined)
      delete process.env.REACT_LAYER_WINDOW_TOKENS;
    else process.env.REACT_LAYER_WINDOW_TOKENS = prevLayerWindow;
  });

  test('开关打开：先落 context/meter 事件、后 push 消息；同轮重入不重复', async () => {
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, true);
    const events: CapturedEvent[] = [];
    const state: AgentPreReasoningDeps['loopState'] = {
      messages: [{ role: 'user', content: 'hi' }] as Record<string, unknown>[],
      toolTurnCount: 1,
    };
    const deps = makeDeps({ state, events });

    await runBeforeReasoning(deps);

    const meterEvents = events.filter((e) => e.type === 'context/meter');
    expect(meterEvents).toHaveLength(1);
    const data = meterEvents[0]!.data;
    expect(data.turn).toBe(1);
    expect(data.contextTokens).toBe(5000);
    expect(data.contextWindow).toBe(200_000);
    expect(data.inputTokens).toBe(1000);
    expect(data.cachedTokens).toBe(50);
    expect(data.outputTokens).toBe(200);
    expect(data.costUsd).toBe(0.05);
    expect(data.costStatus).toBe('estimated');
    // 事件先于注入：事件回调发生时消息尚未 push
    expect(meterEvents[0]!.messagesAtEvent).toBe(1);

    const last = state.messages[state.messages.length - 1] as Record<
      string,
      unknown
    >;
    expect(last.role).toBe('user');
    expect(last.fragmentKind).toBe('meter');
    expect(last.content).toBe(data.text);
    expect(String(last.content)).toContain('[METER] turn 1');
    expect(String(last.content)).toContain('context 5,000 / 200,000 (2.5%)');
    expect(String(last.content)).toContain('in 1,000 (cached 50) out 200');
    expect(String(last.content)).toContain('$0.050');
    expect(state.lastMeterTurn).toBe(1);

    // 同轮重入（如校验重试）：不重复注入
    await runBeforeReasoning(deps);
    expect(events.filter((e) => e.type === 'context/meter')).toHaveLength(1);
    expect(state.messages).toHaveLength(2);

    // 下一工具轮：再次注入
    state.toolTurnCount = 2;
    await runBeforeReasoning(deps);
    const allMeters = events.filter((e) => e.type === 'context/meter');
    expect(allMeters).toHaveLength(2);
    expect(allMeters[1]!.data.turn).toBe(2);
    expect(state.messages).toHaveLength(3);
  });

  test('开关默认关 ⇒ 不落事件、不注入（零行为变更）', async () => {
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, false);
    const events: CapturedEvent[] = [];
    const state = {
      messages: [{ role: 'user', content: 'hi' }] as Record<string, unknown>[],
      toolTurnCount: 1,
    };
    await runBeforeReasoning(makeDeps({ state, events }));
    expect(events.filter((e) => e.type === 'context/meter')).toHaveLength(0);
    expect(state.messages).toHaveLength(1);
  });

  test('事件落盘失败（ok:false）⇒ 不注入（不产生不可重建的模型可见输入）', async () => {
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, true);
    const events: CapturedEvent[] = [];
    const state: AgentPreReasoningDeps['loopState'] = {
      messages: [{ role: 'user', content: 'hi' }] as Record<string, unknown>[],
      toolTurnCount: 1,
    };
    await runBeforeReasoning(
      makeDeps({ state, events, appendResult: { ok: false, tailSeq: 0 } })
    );
    // 尝试写事件一次，但落盘失败 ⇒ 不注入消息、不更新去重标记
    expect(events.filter((e) => e.type === 'context/meter')).toHaveLength(1);
    expect(state.messages).toHaveLength(1);
    expect(state.lastMeterTurn).toBeUndefined();
  });

  test('首轮（无工具结果）不注入', async () => {
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, true);
    const events: CapturedEvent[] = [];
    const state = {
      messages: [{ role: 'user', content: 'hi' }] as Record<string, unknown>[],
      toolTurnCount: 0,
    };
    await runBeforeReasoning(makeDeps({ state, events }));
    expect(events.filter((e) => e.type === 'context/meter')).toHaveLength(0);
    expect(state.messages).toHaveLength(1);
  });

  test('sanitizeForNewTask 清理旧任务残留的 meter 消息', () => {
    const state = {
      messages: [
        { role: 'user', content: 'old' },
        {
          role: 'user',
          content: '[METER] turn 1 | context 1 / 2 (50.0%)',
          fragmentKind: 'meter',
        },
        { role: 'assistant', content: 'ok' },
      ] as Record<string, unknown>[],
      toolTurnCount: 0,
    };
    sanitizeForNewTask({
      sessionId: 'sess-meter',
      loopState: state,
    } as never);
    expect(state.messages.some((m) => m.fragmentKind === 'meter')).toBe(false);
  });
});

describe('TAOR：injectTaorTurnMeter 同一契约', () => {
  let prevSetting: unknown;
  beforeEach(() => {
    prevSetting = configManager.getConfigValue(CONTEXT_METER_SETTINGS_KEY);
  });
  afterEach(() => {
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, prevSetting);
  });

  test('开关打开：先落事件后 push 消息，载荷与消息一致', async () => {
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, true);
    const events: CapturedEvent[] = [];
    const messages: Array<Record<string, unknown>> = [];
    const ok = await injectTaorTurnMeter({
      messages: messages as never,
      sessionId: 'taor-sess',
      turn: 1,
      contextTokens: 12000,
      contextWindow: 128000,
      elapsedMs: 90000,
      appendStreamEvent: async (_sid, event) => {
        events.push({
          type: event.type,
          data: event.data,
          messagesAtEvent: messages.length,
        });
        return { ok: true };
      },
    });
    expect(ok).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('context/meter');
    expect(events[0]!.messagesAtEvent).toBe(0);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.fragmentKind).toBe('meter');
    expect(messages[0]!.content).toBe(
      '[METER] turn 1 | context 12,000 / 128,000 (9.4%) | 1.5 min'
    );
    expect(events[0]!.data.text).toBe(messages[0]!.content);
  });

  test('无事件通道 / turn<=0 / 开关关闭 ⇒ 不注入', async () => {
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, true);
    const messages: Array<Record<string, unknown>> = [];
    expect(
      await injectTaorTurnMeter({
        messages: messages as never,
        sessionId: 's',
        turn: 1,
        contextTokens: 10,
      })
    ).toBe(false);
    let called = 0;
    expect(
      await injectTaorTurnMeter({
        messages: messages as never,
        sessionId: 's',
        turn: 0,
        contextTokens: 10,
        appendStreamEvent: async () => {
          called++;
          return { ok: true };
        },
      })
    ).toBe(false);
    expect(called).toBe(0);
    configManager.setConfigValue(CONTEXT_METER_SETTINGS_KEY, false);
    expect(
      await injectTaorTurnMeter({
        messages: messages as never,
        sessionId: 's',
        turn: 1,
        contextTokens: 10,
        appendStreamEvent: async () => {
          called++;
          return { ok: true };
        },
      })
    ).toBe(false);
    expect(called).toBe(0);
    expect(messages).toHaveLength(0);
  });
});
