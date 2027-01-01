// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * #2930 / O0-3：SWARM_AGENT_STATUS 生产发布面。
 *
 * 锁定：
 *  1. worker 生命周期（start ⇒ success/failure）发布 per-worker 状态事件，
 *     载荷与 SWARM_DISPATCH/SWARM_COMPLETE 同 swarmSessionId，且含耗时与用量；
 *  2. verifier 回灌重试也发布状态事件（retry 标记），不制造"有执行无状态"；
 *  3. 失败/异常如实发布 error 状态。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { SwarmExecutor } from '@openliri/tasks/swarm/AgentSwarm';
import { AgentSwarm } from '@openliri/tasks/swarm/AgentSwarm';
import { getOrchestrationMetrics } from '@openliri/kernel/events/OrchestrationMetrics';
import { OrchestrationEventType } from '../../../src/types/orchestrationEvents';

const swarm = new AgentSwarm();
const metrics = getOrchestrationMetrics();
let spy: ReturnType<typeof spyOn> | null = null;

beforeEach(() => {
  // 其它用例可能 stopTracking（如 orchestrationMetrics.contract.test.ts afterAll）
  metrics.startTracking();
  spy = spyOn(metrics, 'recordEvent');
});

afterEach(() => {
  spy?.mockRestore();
  spy = null;
});

function statusPayloads(): Array<Record<string, unknown>> {
  const calls = spy!.mock.calls as unknown as Array<
    [string, unknown, unknown]
  >;
  return calls
    .filter((c) => c[0] === OrchestrationEventType.SWARM_AGENT_STATUS)
    .map((c) => c[2] as Record<string, unknown>);
}

describe('SWARM_AGENT_STATUS 生产发布（#2930 / O0-3）', () => {
  it('worker 完成：running ⇒ completed，带 swarmSessionId / agentId / durationMs / tokens', async () => {
    const executor: SwarmExecutor = async () => ({
      output: 'ok',
      ok: true,
      timedOut: false,
      tokens: 12,
    });
    const result = await swarm.run({
      tasks: [{ id: 't1', description: '分析文件', name: 'reader' }],
      goal: '测试目标',
      executor,
      enableVerify: false,
      enableSynthesize: false,
      sessionId: 'sess-1',
    });

    const statuses = statusPayloads();
    expect(statuses.map((p) => p.status)).toEqual(['running', 'completed']);
    for (const payload of statuses) {
      expect(payload.swarmSessionId).toBe(result.swarmSessionId);
      expect(payload.sessionId).toBe('sess-1');
      expect(payload.agentId).toBe('t1');
      expect(payload.agentName).toBe('reader');
    }
    const completed = statuses[1];
    expect(typeof completed.durationMs).toBe('number');
    expect(completed.durationMs as number).toBeGreaterThanOrEqual(0);
    expect(completed.tokens).toBe(12);
  });

  it('worker 抛错：running ⇒ error，带耗时与原因', async () => {
    const executor: SwarmExecutor = async () => {
      throw new Error('boom');
    };
    await swarm.run({
      tasks: [{ id: 't1', description: '分析文件' }],
      goal: '测试目标',
      executor,
      enableVerify: false,
      enableSynthesize: false,
    });

    const statuses = statusPayloads();
    expect(statuses.map((p) => p.status)).toEqual(['running', 'error']);
    expect(String(statuses[1].detail)).toContain('boom');
    expect(typeof statuses[1].durationMs).toBe('number');
  });

  it('verifier 回灌重试：发布 retry 状态（running ⇒ completed/error）并带重试用量', async () => {
    const executor: SwarmExecutor = async ({ userPrompt }) => {
      if (userPrompt.includes('上一轮未通过门禁')) {
        return { output: 'fixed', ok: true, timedOut: false, tokens: 15 };
      }
      if (userPrompt.includes('worker 输出')) {
        const passed = userPrompt.includes('worker 输出:\nfixed');
        return {
          output: JSON.stringify({
            pass: passed,
            explicit: true,
            feedback: passed ? '通过' : '缺少结论',
          }),
          ok: true,
          timedOut: false,
          tokens: 1,
        };
      }
      return { output: 'draft', ok: true, timedOut: false, tokens: 1 };
    };
    await swarm.run({
      tasks: [{ id: 'w1', description: '任务一' }],
      goal: 'g',
      executor,
      maxConcurrency: 1,
      enableVerify: true,
      enableVerifyRetry: true,
      verifyRetryTokenBudget: 100,
      enableSynthesize: false,
    });

    const statuses = statusPayloads();
    const retryStatuses = statuses.filter((p) => p.retry === true);
    expect(retryStatuses.length).toBeGreaterThanOrEqual(2);
    expect(retryStatuses[0].status).toBe('running');
    expect(
      retryStatuses.some((p) => p.status === 'completed' && p.tokens === 15)
    ).toBe(true);
  });
});
