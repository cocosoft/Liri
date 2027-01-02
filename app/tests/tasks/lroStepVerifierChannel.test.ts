/**
 * #2977：executeSingleStep 为 LRO 步骤的 TAORLoop 注入独立验证器通道（不覆盖显式配置）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LongRunningTaskOrchestrator } from '../../src/tasks/LongRunningTaskOrchestrator';
import { taskOrchestrator } from '../../src/tasks/TaskOrchestrator';
import type { Plan, PlanStep } from '../../src/tasks/TaskOrchestrator';
import type { ExecutorFn } from '../../src/tasks/lro/contracts';
import type { LroVerifierCallModel } from '../../src/tasks/lro/verifierCallModel';

taskOrchestrator.setPlansDir(mkdtempSync(join(tmpdir(), 'plans-verifier-')));
const dataDir = mkdtempSync(join(tmpdir(), 'lro-verifier-channel-'));
const previousDataDir = process.env.LIRI_DATA_DIR;
process.env.LIRI_DATA_DIR = dataDir;

afterAll(async () => {
  const { closePdcaCheckpointStore } =
    await import('../../src/tasks/PdcaWorkItemBridge');
  closePdcaCheckpointStore();
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
});

type OrchestratorUnderTest = {
  planId: string | null;
  isolation: { workspace: string };
  executeSingleStep: (step: PlanStep, plan: Plan) => Promise<void>;
  setTAORLoopFactory: (
    f: (sessionId: string, opts?: unknown) => unknown
  ) => void;
};

describe('#2977 executeSingleStep 验证器通道接线', () => {
  it('步骤工厂 loop 收到独立验证器 fallback；调用时 executor 不带工具', async () => {
    const executorCalls: Array<Parameters<ExecutorFn>[0]> = [];
    const executor: ExecutorFn = async (params) => {
      executorCalls.push(params);
      return { content: '{"verdict":"APPROVE"}' };
    };
    const o = new LongRunningTaskOrchestrator(
      `verifier-channel-${Date.now()}`,
      executor
    ) as unknown as OrchestratorUnderTest;
    const plan = taskOrchestrator.createPlan(
      '验证通道接线',
      ['步骤A'],
      'session-verifier-channel'
    );
    o.planId = plan.id;
    const step = plan.steps[0];
    if (!step) throw new Error('计划缺少步骤');

    let injected: LroVerifierCallModel | undefined;
    const fakeLoop = {
      config: { sessionId: '' },
      injectSteering: () => {},
      setVerifierModelFallback: (fn: LroVerifierCallModel) => {
        injected = fn;
        return true;
      },
      runCollect: async () => ({ turnCount: 1, totalTokens: 1 }),
    };
    o.setTAORLoopFactory(() => fakeLoop);

    await o.executeSingleStep(step, plan);
    expect(injected).toBeDefined();
    if (!injected) throw new Error('未注入验证器 fallback');
    for await (const _chunk of injected(
      [
        { role: 'system', content: '独立审查提示词' },
        { role: 'user', content: '验证步骤证据' },
      ],
      new AbortController().signal
    )) {
      /* 仅验证通道调用 */
    }

    expect(executorCalls).toHaveLength(1);
    expect(executorCalls[0]).toMatchObject({
      systemPrompt: '独立审查提示词',
      userPrompt: '[user] 验证步骤证据',
      tools: [],
      taskType: 'chat',
      roleId: 'verifier',
    });
  });
});
