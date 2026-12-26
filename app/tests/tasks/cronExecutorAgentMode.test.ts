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

  it('显式 executionMode=lightweight ⇒ 走纯模型路径（优先于 target）', async () => {
    const { provider, calls } = makeProvider();
    const executor = createCronExecutor(provider, {
      runSession: async () => {
        throw new Error('lightweight 不应走会话路径');
      },
      runAgent: async () => {
        throw new Error('lightweight 不应走 Agent 路径');
      },
    });

    const result = await executor(
      makeJob({
        executionMode: 'lightweight',
        target: { kind: 'new_once' },
      })
    );

    expect(result.success).toBe(true);
    expect(result.output).toBe('pure-model-output');
    expect(calls).toHaveLength(1);
  });

  it('缺少 target/agentId/executionMode ⇒ 如实失败，不静默降级纯模型', async () => {
    const { provider, calls } = makeProvider();
    const executor = createCronExecutor(provider, {
      runAgent: async () => {
        throw new Error('不应走 Agent 路径');
      },
    });

    const result = await executor(makeJob());

    expect(result.success).toBe(false);
    expect(result.code).toBe('cron/execution-mode-missing');
    expect(result.error).toContain('executionMode=lightweight');
    expect(calls).toHaveLength(0);
  });
});
