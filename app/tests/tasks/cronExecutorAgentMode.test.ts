/**
 * Cron ⌈按角色执行⌋ 分派（P2-1，2026-12-03）
 *
 * 锁定：配置 `agentId` ⇒ 走 Agent 路径（不调用纯模型 provider）；未配置 ⇒ 保持纯模型。
 */
import { describe, expect, it } from 'bun:test';

import { createCronExecutor } from '@modules/tasks/cron/CronExecutor';
import type { CronJob } from '@modules/tasks/cron/types';
import type { AIProvider } from '@modules/ai';

function makeJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'cron-agent-1',
    name: '每日巡检',
    prompt: '检查磁盘占用',
    skills: [],
    schedule: { kind: 'cron', display: '每天', expr: '0 9 * * *' },
    repeat: { times: null, completed: 0 },
    enabled: true,
    state: 'scheduled',
    createdAt: new Date().toISOString(),
    deliver: 'none',
    model: 'pure-model',
    ...overrides,
  };
}

function makeProvider(): {
  provider: AIProvider;
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  const provider = {
    id: 'test-provider',
    chat: async (...args: unknown[]) => {
      calls.push(args);
      return { content: 'pure-model-output' };
    },
  } as unknown as AIProvider;
  return { provider, calls };
}

describe('createCronExecutor 执行模式分派', () => {
  it('配置 agentId ⇒ 走 Agent 路径，不调用纯模型', async () => {
    const { provider } = makeProvider();
    const seen: Array<{ jobId: string; timeoutMs: number }> = [];
    const executor = createCronExecutor(provider, {
      runAgent: async (job, opts) => {
        seen.push({ jobId: job.id, timeoutMs: opts.timeoutMs });
        return {
          success: true,
          output: 'agent-output',
          finalResponse: 'agent-output',
          durationMs: 5,
        };
      },
    });

    const result = await executor(makeJob({ agentId: 'reviewer' }));

    expect(result.success).toBe(true);
    expect(result.output).toBe('agent-output');
    expect(seen).toEqual([{ jobId: 'cron-agent-1', timeoutMs: 120_000 }]);
  });

  it('未配置 agentId ⇒ 保持纯模型路径', async () => {
    const { provider, calls } = makeProvider();
    const executor = createCronExecutor(provider, {
      runAgent: async () => {
        throw new Error('不应走 Agent 路径');
      },
    });

    const result = await executor(makeJob());

    expect(result.success).toBe(true);
    expect(result.output).toBe('pure-model-output');
    expect(calls).toHaveLength(1);
  });
});
