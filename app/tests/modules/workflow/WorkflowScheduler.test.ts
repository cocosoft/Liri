/**
 * 步骤调度器（Phase 1 Task 1-1/1-2）：
 * 并行/并发上限、重试与 attempts、超时、when→skipped、onError:'continue'、forEach 扇出、取消。
 */
import { describe, expect, it } from 'bun:test';
import {
  WorkflowEngine,
  type WorkflowDefinition,
  type WorkflowProvider,
  type WorkflowStepSpec,
} from '@openliri/workflow';

function makeProvider(
  invoke: (
    step: WorkflowStepSpec,
    ctx: {
      outputs: Record<string, unknown>;
      vars?: Record<string, unknown>;
      signal?: AbortSignal;
    }
  ) => Promise<{ output?: unknown }>
): WorkflowProvider {
  return {
    providerId: 'test:scheduler',
    listWorkflows: () => [],
    execute: async () => ({ stopReason: 'completed', completedSteps: [] }),
    invokeStep: async (step, ctx) => invoke(step, ctx),
  };
}

function runEngine(
  definition: WorkflowDefinition,
  provider: WorkflowProvider,
  options?: Parameters<WorkflowEngine['execute']>[2]
) {
  const engine = new WorkflowEngine();
  // 注册时以空定义列表通过校验，执行时按名查找直接注入定义
  const wrapped: WorkflowProvider = {
    ...provider,
    providerId: 'test:scheduler',
    listWorkflows: () => [definition],
  };
  engine.registerProvider(wrapped);
  return engine.execute(definition.name, {}, options);
}

describe('WorkflowScheduler', () => {
  it('独立步骤并行执行（maxConcurrency=2）；默认串行', async () => {
    let active = 0;
    let peak = 0;
    const make = (name: string): WorkflowDefinition => ({
      name,
      description: name,
      steps: [
        { id: 'a', description: 'A', tool: 't' },
        { id: 'b', description: 'B', tool: 't' },
      ],
    });
    const provider = makeProvider(async (step) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return { output: step.id };
    });

    const parallel = await runEngine(make('parallel'), provider, {
      maxConcurrency: 2,
    });
    expect(parallel.stopReason).toBe('completed');
    expect(peak).toBe(2);

    peak = 0;
    const serialDef: WorkflowDefinition = {
      ...make('serial'),
      steps: [
        { id: 'a', description: 'A', tool: 't' },
        { id: 'b', description: 'B', tool: 't' },
      ],
    };
    const serial = await runEngine(serialDef, provider);
    expect(serial.stopReason).toBe('completed');
    expect(peak).toBe(1);
  });

  it('retry：前两次失败第三次成功 ⇒ completed，step_end.attempts=3', async () => {
    let calls = 0;
    const definition: WorkflowDefinition = {
      name: 'retry',
      description: 'retry',
      steps: [
        {
          id: 'a',
          description: 'A',
          tool: 't',
          retry: { maxAttempts: 3, backoffMs: 1 },
        },
      ],
    };
    const attempts: Array<number | undefined> = [];
    const provider = makeProvider(async () => {
      calls++;
      if (calls < 3) throw new Error('flaky');
      return { output: 'ok' };
    });
    const result = await runEngine(definition, provider, {
      observer: {
        onStepEnd: (info) => attempts.push(info.attempts),
      },
    });
    expect(result.stopReason).toBe('completed');
    expect(result.completedSteps).toEqual(['a']);
    expect(calls).toBe(3);
    expect(attempts).toEqual([3]);
  });

  it('timeoutMs：步骤超时 ⇒ error 且 failedStep=a', async () => {
    const definition: WorkflowDefinition = {
      name: 'timeout',
      description: 'timeout',
      steps: [{ id: 'a', description: 'A', tool: 't', timeoutMs: 5 }],
    };
    const provider = makeProvider(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { output: 'late' };
    });
    const result = await runEngine(definition, provider);
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['a']);
    expect(result.error).toContain('超时');
  });

  it('when 不满足 ⇒ skipped（不调用工具，不计入 completedSteps）', async () => {
    const calls: string[] = [];
    const definition: WorkflowDefinition = {
      name: 'when',
      description: 'when',
      steps: [
        { id: 'seed', description: 'seed', tool: 't' },
        {
          id: 'branch',
          description: 'branch',
          tool: 't',
          dependsOn: ['seed'],
          when: { ref: 'steps.seed.output.flag', op: 'equals', value: false },
        },
        {
          id: 'after',
          description: 'after',
          tool: 't',
          dependsOn: ['branch'],
        },
      ],
    };
    const provider = makeProvider(async (step) => {
      calls.push(step.id);
      return { output: { flag: true } };
    });
    const outcomes: string[] = [];
    const result = await runEngine(definition, provider, {
      observer: {
        onStepEnd: (info) => outcomes.push(`${info.stepId}:${info.outcome}`),
      },
    });
    expect(result.stopReason).toBe('completed');
    expect(result.completedSteps).toEqual(['seed']);
    expect(result.skippedSteps).toEqual(['branch', 'after']);
    expect(calls).toEqual(['seed']);
    expect(outcomes).toEqual([
      'seed:completed',
      'branch:skipped',
      'after:skipped',
    ]);
  });

  it('onError:continue ⇒ 记录失败后继续无关分支；依赖失败步的步骤 skipped', async () => {
    const definition: WorkflowDefinition = {
      name: 'continue',
      description: 'continue',
      steps: [
        { id: 'a', description: 'A', tool: 't', onError: 'continue' },
        { id: 'b', description: 'B', tool: 't' },
        { id: 'c', description: 'C', tool: 't', dependsOn: ['a'] },
      ],
    };
    const provider = makeProvider(async (step) => {
      if (step.id === 'a') throw new Error('boom');
      return { output: step.id };
    });
    const result = await runEngine(definition, provider);
    expect(result.stopReason).toBe('error');
    expect(result.failedSteps).toEqual(['a']);
    expect(result.completedSteps).toEqual(['b']);
    expect(result.skippedSteps).toEqual(['c']);
  });

  it('forEach：按数组扇出（并发上限生效）并按索引归集输出', async () => {
    let active = 0;
    let peak = 0;
    const definition: WorkflowDefinition = {
      name: 'foreach',
      description: 'foreach',
      steps: [
        { id: 'list', description: 'list', tool: 't' },
        {
          id: 'map',
          description: 'map',
          tool: 't',
          dependsOn: ['list'],
          forEach: { ref: 'steps.list.output.items', concurrency: 2 },
          params: { current: { $ref: 'item' }, idx: { $ref: 'index' } },
        },
      ],
    };
    const provider = makeProvider(async (step, ctx) => {
      if (step.id === 'list') return { output: { items: [10, 20, 30] } };
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 8));
      active--;
      return { output: { value: ctx.vars?.item, index: ctx.vars?.index } };
    });
    const result = await runEngine(definition, provider, { maxConcurrency: 4 });
    expect(result.stopReason).toBe('completed');
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
    expect(result.value).toEqual({
      steps: ['list', 'map'],
      outputs: {
        list: { items: [10, 20, 30] },
        map: [
          { value: 10, index: 0 },
          { value: 20, index: 1 },
          { value: 30, index: 2 },
        ],
      },
    });
  });

  it('取消信号：中止后返回 cancelled', async () => {
    const controller = new AbortController();
    const definition: WorkflowDefinition = {
      name: 'cancel',
      description: 'cancel',
      steps: [
        { id: 'a', description: 'A', tool: 't' },
        { id: 'b', description: 'B', tool: 't', dependsOn: ['a'] },
      ],
    };
    const provider = makeProvider(async (_step, ctx) => {
      controller.abort();
      await new Promise((r) => setTimeout(r, 1));
      return { output: ctx.signal?.aborted ? 'aborted' : 'ok' };
    });
    const result = await runEngine(definition, provider, {
      signal: controller.signal,
      gracePeriodMs: 100,
    });
    expect(result.stopReason).toBe('cancelled');
    expect(result.completedSteps).not.toContain('b');
  });
});
