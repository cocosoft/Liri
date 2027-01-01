/**
 * #2823 真机根因回归：恢复/续跑 seeded 工具直通轮在调用 LLM 前执行 beforeReasoning，
 * 配对清理会因「待重放调用的结果尚未回填」删掉 owner assistant 及其已完成结果，
 * 导致模型重调已完成工具。seeded 轮必须跳过消息级上下文守卫。
 */
import { describe, expect, it } from 'bun:test';
import { runBeforeReasoning } from '../../src/chat/agentPreReasoning';

function makeDeps(messages: Array<Record<string, unknown>>) {
  return {
    sessionId: 'sess-seeded',
    loopState: { messages, toolTurnCount: 0 },
    config: { maxIterations: 30 },
    session: { id: 'sess-seeded', metadata: {}, messages: [] },
    saveCheckpointWithData: async () => {},
    estimateMessagesTokens: () => 10,
    checkBeforeRequest: async () => ({
      decision: 'skip',
      rawInputTokens: 10,
      uncalibratedTotal: 10,
      calibratedTotal: 10,
      estimateLowerBound: false,
      maxTokens: 1000,
      ratio: 0.01,
    }),
    options: {},
    queueSteering: () => {},
    resolveDynamicMaxIterations: () => ({ max: 30, breakdown: {} }),
    publishToolTurnBudget: () => {},
    isConvergeSteeringPrompted: () => false,
    setConvergeSteeringPrompted: () => {},
    isMidtermConclusionPrompted: () => false,
    setMidtermConclusionPrompted: () => {},
    getLastLayerCompactAt: () => 0,
    setLastLayerCompactAt: () => {},
    consts: {
      convergeWindow: 5,
      layerCompactBackoffCapMs: 1000,
      compactSteadyRatio: 0.6,
      compactNoEffectSkipThreshold: 2,
    },
  } as never;
}

describe('#2823 seeded 续跑轮上下文守卫', () => {
  it('skipContextGuards=true：待重放调用缺结果时不删除 owner assistant 与已完成结果', async () => {
    const messages: Array<Record<string, unknown>> = [
      { role: 'user', content: 'verify' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'c-done',
            type: 'function',
            function: { name: 'powershell', arguments: '{}' },
          },
          {
            id: 'c-pending',
            type: 'function',
            function: { name: 'todo_write', arguments: '{}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c-done', content: 'ps-ok' },
    ];
    const deps = makeDeps(messages) as {
      loopState: { messages: Array<Record<string, unknown>> };
      skipContextGuards: boolean;
    };
    deps.skipContextGuards = true;
    await runBeforeReasoning(deps as never);
    expect(deps.loopState.messages).toHaveLength(3);
    expect(
      deps.loopState.messages.filter((m) => m.role === 'assistant')
    ).toHaveLength(1);
    expect(
      deps.loopState.messages.find((m) => m.role === 'tool')
    ).toMatchObject({ tool_call_id: 'c-done', content: 'ps-ok' });
  });
});
