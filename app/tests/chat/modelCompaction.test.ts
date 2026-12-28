// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-2（2026-12-28 / issue #1817）：模型主动的受控压缩与交接摘要
 *
 * 钉死：
 * 1. 工具只**登记**请求（校验体量/开关/会话），不直接改消息；
 * 2. `runBeforeReasoning` 消费请求 → 复用既有压缩编排 + 事件化提交
 *    → `context/compaction{requestedBy:'model'}` + 投影/请求侧同步；
 * 3. 摘要未缩减 ⇒ `applied:false` + failed 事件，不改会话/请求消息；
 * 4. 开关默认关 ⇒ 不执行、不注册工具（工具直接调用也拒绝）。
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { configManager } from '@openliri/infra/config';
import {
  MODEL_COMPACTION_SETTINGS_KEY,
  normalizeModelCompactionSetting,
} from '@openliri/infra/config/modelCompactionSetting';
import {
  clearAllModelCompactionRequestsForTest,
  peekModelCompactionRequest,
  registerModelCompactionRequest,
  takeModelCompactionRequest,
  MODEL_COMPACTION_REQUEST_TTL_MS,
  MODEL_COMPACTION_SUMMARY_MAX_CHARS,
} from '@modules/compaction/modelCompactionRequest';
import { runBeforeReasoning } from '../../src/chat/agentPreReasoning.js';
import type { AgentPreReasoningDeps } from '../../src/chat/agentPreReasoning.js';
import { ContextCompactTool } from '@openliri/tool-task';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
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

const SUMMARY =
  '## Goal\n修复登录缺陷\n## Progress\n### Done\n- 定位根因\n## Next Steps\n- 补测试并验证';

type CapturedEvent = { type: string; data: Record<string, unknown> };

function makeDeps(options: {
  sessionId: string;
  sessionMessages: Array<Record<string, unknown>>;
  loopMessages: Array<Record<string, unknown>>;
  events: CapturedEvent[];
  replaced: unknown[][];
  persisted?: { count: number };
}): AgentPreReasoningDeps {
  const { sessionId, sessionMessages, loopMessages, events, replaced } =
    options;
  const session = {
    id: sessionId,
    messages: sessionMessages,
    metadata: { model: 'test-model' },
  };
  const state: AgentPreReasoningDeps['loopState'] = {
    messages: loopMessages,
    toolTurnCount: 1,
  };
  return {
    sessionId,
    loopState: state,
    config: { maxIterations: 30 },
    session: session as never,
    saveCheckpointWithData: async () => ({}),
    estimateMessagesTokens: () => 8000,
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
    startedAt: Date.now() - 1000,
    consts: {
      convergeWindow: 5,
      layerCompactBackoffCapMs: 1000,
      compactSteadyRatio: 0.8,
      compactNoEffectSkipThreshold: 1,
    },
    appendStreamEvent: async (_sid, event) => {
      events.push({
        type: event.type,
        data: (event.data ?? {}) as Record<string, unknown>,
      });
      return { ok: true, tailSeq: events.length };
    },
    compactionCommitHost: {
      appendStreamEvent: async (sid, event) => {
        events.push({
          type: event.type,
          data: (event.data ?? {}) as Record<string, unknown>,
        });
        return { ok: true, tailSeq: events.length, sessionId: sid } as never;
      },
      replaceSessionMessages: async (_sid, messages) => {
        replaced.push(messages as unknown[]);
      },
      persistSessionMetadata: async () => {
        if (options.persisted) options.persisted.count++;
      },
      memoryManager: null,
    },
    flushPendingPersists: async () => {},
  };
}

/** 构造带 lastEventSeq 的历史消息（压缩折叠事件派生依赖它） */
function makeHistory(): Array<Record<string, unknown>> {
  const long = '历史工具输出与讨论细节。'.repeat(80);
  return [
    { id: 'u1', role: 'user', content: `first ${long}`, lastEventSeq: 1 },
    { id: 'a1', role: 'assistant', content: `answer ${long}`, lastEventSeq: 2 },
    { id: 'u2', role: 'user', content: 'please continue', lastEventSeq: 3 },
  ];
}

describe('modelCompactionSetting 归一化（默认关）', () => {
  test('布尔 / 对象 / 缺省 / 非法值', () => {
    expect(normalizeModelCompactionSetting(true)).toBe(true);
    expect(normalizeModelCompactionSetting(false)).toBe(false);
    expect(normalizeModelCompactionSetting({ enabled: true })).toBe(true);
    expect(normalizeModelCompactionSetting({ enabled: false })).toBe(false);
    expect(normalizeModelCompactionSetting(undefined)).toBe(false);
    expect(normalizeModelCompactionSetting('yes')).toBe(false);
  });
});

describe('modelCompactionRequest 登记表', () => {
  afterEach(() => clearAllModelCompactionRequestsForTest());

  test('登记后可 peek，take 消费一次；过期丢弃', () => {
    registerModelCompactionRequest('s-reg', {
      summary: SUMMARY,
      focus: '保持关键路径',
    });
    expect(peekModelCompactionRequest('s-reg')?.summary).toBe(SUMMARY);
    const first = takeModelCompactionRequest('s-reg');
    expect(first?.summary).toBe(SUMMARY);
    expect(first?.focus).toBe('保持关键路径');
    expect(takeModelCompactionRequest('s-reg')).toBeUndefined();

    registerModelCompactionRequest('s-exp', { summary: SUMMARY });
    const expired = takeModelCompactionRequest(
      's-exp',
      Date.now() + MODEL_COMPACTION_REQUEST_TTL_MS + 1
    );
    expect(expired).toBeUndefined();
  });
});

describe('ContextCompactTool：只登记、不直接改消息', () => {
  let prevSetting: unknown;
  beforeEach(() => {
    clearAllModelCompactionRequestsForTest();
    prevSetting = configManager.getConfigValue(MODEL_COMPACTION_SETTINGS_KEY);
  });
  afterEach(() => {
    configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, prevSetting);
    clearAllModelCompactionRequestsForTest();
  });

  test('开关关闭 ⇒ 拒绝登记；打开 ⇒ 登记成功（含摘要体量校验与会话校验）', async () => {
    const tool = new ContextCompactTool();
    const ctx = { sessionId: 'sess-tool' } as ToolUseContext;

    configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, false);
    const off = await tool.execute({ summary: SUMMARY }, ctx);
    expect(off.success).toBe(false);
    expect(peekModelCompactionRequest('sess-tool')).toBeUndefined();

    configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, true);
    const noSession = await tool.execute(
      { summary: SUMMARY },
      {} as ToolUseContext
    );
    expect(noSession.success).toBe(false);

    const tooLong = await tool.execute(
      { summary: 'x'.repeat(MODEL_COMPACTION_SUMMARY_MAX_CHARS + 1) },
      ctx
    );
    expect(tooLong.success).toBe(false);
    expect(peekModelCompactionRequest('sess-tool')).toBeUndefined();

    const ok = await tool.execute(
      { summary: SUMMARY, focus: '保留文件路径' },
      ctx
    );
    expect(ok.success).toBe(true);
    expect((ok.data as { status?: string }).status).toBe('registered');
    const pending = peekModelCompactionRequest('sess-tool');
    expect(pending?.summary).toBe(SUMMARY);
    expect(pending?.focus).toBe('保留文件路径');
  });
});

describe('ReAct：beforeReasoning 执行模型请求压缩（事件化提交）', () => {
  let prevSetting: unknown;
  let prevLayerWindow: string | undefined;
  beforeEach(() => {
    clearAllModelCompactionRequestsForTest();
    prevSetting = configManager.getConfigValue(MODEL_COMPACTION_SETTINGS_KEY);
    prevLayerWindow = process.env.REACT_LAYER_WINDOW_TOKENS;
    process.env.REACT_LAYER_WINDOW_TOKENS = '0';
  });
  afterEach(() => {
    configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, prevSetting);
    clearAllModelCompactionRequestsForTest();
    if (prevLayerWindow === undefined)
      delete process.env.REACT_LAYER_WINDOW_TOKENS;
    else process.env.REACT_LAYER_WINDOW_TOKENS = prevLayerWindow;
  });

  test('低于阈值仍强制压缩：落 context/compaction{requestedBy:model} + 同步会话与请求侧', async () => {
    configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, true);
    const sessionId = `sess-model-compact-${Date.now()}-ok`;
    registerModelCompactionRequest(sessionId, { summary: SUMMARY });
    const events: CapturedEvent[] = [];
    const replaced: unknown[][] = [];
    const persisted = { count: 0 };
    const history = makeHistory();
    const deps = makeDeps({
      sessionId,
      sessionMessages: history,
      loopMessages: history.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      events,
      replaced,
      persisted,
    });

    await runBeforeReasoning(deps);

    const compactEvents = events.filter((e) => e.type === 'context/compaction');
    const done = compactEvents.find((e) => e.data.phase === 'done');
    expect(done).toBeDefined();
    expect(done!.data.requestedBy).toBe('model');
    expect(String(done!.data.summary)).toContain('修复登录缺陷');
    expect(done!.data.compactedRange).toEqual({ startSeq: 1, endSeq: 3 });
    expect(typeof done!.data.summaryMessageId).toBe('string');

    // 会话投影与请求侧均被折叠为同一条摘要消息
    const session = deps.session as unknown as {
      messages: Array<Record<string, unknown>>;
    };
    expect(session.messages).toHaveLength(1);
    expect(session.messages[0]!.role).toBe('user');
    expect(String(session.messages[0]!.content)).toContain('修复登录缺陷');
    expect(session.messages[0]!.metadata).toEqual({ compactionSummary: true });
    expect(deps.loopState.messages).toHaveLength(1);
    expect(deps.loopState.messages[0]!.content).toBe(
      session.messages[0]!.content
    );
    expect(replaced).toHaveLength(1);
    expect(persisted.count).toBeGreaterThanOrEqual(1);

    // 请求已消费：再次调用不再重复压缩
    const eventCount = compactEvents.length;
    await runBeforeReasoning(deps);
    expect(
      events.filter(
        (e) => e.type === 'context/compaction' && e.data.phase === 'done'
      )
    ).toHaveLength(1);
    expect(events.filter((e) => e.type === 'context/compaction').length).toBe(
      eventCount
    );
  });

  test('摘要未缩减 ⇒ applied:false + failed 事件留痕，不改会话/请求消息', async () => {
    configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, true);
    const sessionId = `sess-model-compact-${Date.now()}-noop`;
    const hugeSummary = '太长的摘要'.repeat(400);
    registerModelCompactionRequest(sessionId, { summary: hugeSummary });
    const events: CapturedEvent[] = [];
    const replaced: unknown[][] = [];
    const history = makeHistory();
    const deps = makeDeps({
      sessionId,
      sessionMessages: history,
      loopMessages: history.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      events,
      replaced,
    });

    await runBeforeReasoning(deps);

    expect(
      events.filter(
        (e) => e.type === 'context/compaction' && e.data.phase === 'done'
      )
    ).toHaveLength(0);
    const failed = events.find(
      (e) => e.type === 'context/compaction' && e.data.phase === 'failed'
    );
    expect(failed).toBeDefined();
    expect(failed!.data.requestedBy).toBe('model');
    expect(failed!.data.reason).toBe('no_effect');
    const session = deps.session as unknown as {
      messages: Array<Record<string, unknown>>;
    };
    expect(session.messages).toHaveLength(history.length);
    expect(deps.loopState.messages).toHaveLength(history.length);
    expect(replaced).toHaveLength(0);
  });

  test('开关关闭 ⇒ 不消费请求、不压缩（零行为变更）', async () => {
    configManager.setConfigValue(MODEL_COMPACTION_SETTINGS_KEY, false);
    const sessionId = `sess-model-compact-${Date.now()}-off`;
    registerModelCompactionRequest(sessionId, { summary: SUMMARY });
    const events: CapturedEvent[] = [];
    const replaced: unknown[][] = [];
    const history = makeHistory();
    const deps = makeDeps({
      sessionId,
      sessionMessages: history,
      loopMessages: history.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      events,
      replaced,
    });

    await runBeforeReasoning(deps);
    expect(events.filter((e) => e.type === 'context/compaction')).toHaveLength(
      0
    );
    expect(
      (deps.session as unknown as { messages: unknown[] }).messages
    ).toHaveLength(history.length);
    // 未启用时请求保留在登记表（未被消费）
    expect(peekModelCompactionRequest(sessionId)?.summary).toBe(SUMMARY);
  });
});
