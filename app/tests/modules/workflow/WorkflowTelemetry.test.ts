/**
 * WorkflowTelemetry（Phase 3 Task 3-2）：
 * run/step 指标计数、耗时、合成结算计数与失败归因。
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { getMetricsService } from '@openliri/infra/monitoring';
import {
  WorkflowEngine,
  WORKFLOW_METRICS,
  type WorkflowDefinition,
  type WorkflowProvider,
} from '@openliri/workflow';

function makeDefinition(name: string): WorkflowDefinition {
  return {
    name,
    description: name,
    steps: [{ id: 'a', description: 'A', tool: 't' }],
  };
}

function makeProvider(
  definition: WorkflowDefinition,
  execute: WorkflowProvider['execute']
): WorkflowProvider {
  return {
    providerId: 'test:telemetry',
    listWorkflows: () => [definition],
    execute,
  };
}

describe('WorkflowTelemetry', () => {
  beforeEach(() => {
    getMetricsService().clearMetrics();
  });

  it('run 完成：计数 + 耗时 + 步骤计数（正常结算）', async () => {
    const definition = makeDefinition('telemetry-ok');
    const engine = new WorkflowEngine();
    engine.registerProvider(
      makeProvider(definition, async (_def, _params, _signal, reporter) => {
        reporter?.onStepStart?.({
          stepId: 'a',
          tool: 't',
          description: 'A',
          startedAt: Date.now(),
        });
        reporter?.onStepEnd?.({ stepId: 'a', outcome: 'completed' });
        return { stopReason: 'completed', completedSteps: ['a'] };
      })
    );

    const result = await engine.execute('telemetry-ok', {}, { observer: {} });
    expect(result.stopReason).toBe('completed');

    const metrics = getMetricsService();
    expect(
      metrics
        .getMetric(WORKFLOW_METRICS.runsTotal, {
          workflow: 'telemetry-ok',
          providerId: 'test:telemetry',
          stopReason: 'completed',
        })
        ?.get()
    ).toBe(1);
    expect(
      metrics
        .getMetric(WORKFLOW_METRICS.runDurationMs, {
          workflow: 'telemetry-ok',
          providerId: 'test:telemetry',
        })
        ?.get().count
    ).toBe(1);
    expect(
      metrics
        .getMetric(WORKFLOW_METRICS.stepsTotal, {
          workflow: 'telemetry-ok',
          outcome: 'completed',
          synthesized: 'false',
        })
        ?.get()
    ).toBe(1);
    expect(
      metrics
        .getMetric(WORKFLOW_METRICS.stepDurationMs, {
          workflow: 'telemetry-ok',
          outcome: 'completed',
        })
        ?.get().count
    ).toBe(1);
  });

  it('Provider 未上报结束：账本 close() 合成结算计入 synthesized=true', async () => {
    const definition = makeDefinition('telemetry-synth');
    const engine = new WorkflowEngine();
    engine.registerProvider(
      makeProvider(definition, async (_def, _params, _signal, reporter) => {
        reporter?.onStepStart?.({
          stepId: 'a',
          tool: 't',
          description: 'A',
          startedAt: Date.now(),
        });
        return { stopReason: 'completed', completedSteps: ['a'] };
      })
    );

    await engine.execute('telemetry-synth', {}, { observer: {} });
    const metrics = getMetricsService();
    expect(
      metrics
        .getMetric(WORKFLOW_METRICS.stepsTotal, {
          workflow: 'telemetry-synth',
          outcome: 'completed',
          synthesized: 'true',
        })
        ?.get()
    ).toBe(1);
  });

  it('失败 run：stopReason=error 计入独立计数', async () => {
    const definition = makeDefinition('telemetry-fail');
    const engine = new WorkflowEngine();
    engine.registerProvider(
      makeProvider(definition, async () => ({
        stopReason: 'error',
        completedSteps: [],
        error: 'boom',
      }))
    );

    const result = await engine.execute('telemetry-fail', {});
    expect(result.stopReason).toBe('error');
    expect(
      getMetricsService()
        .getMetric(WORKFLOW_METRICS.runsTotal, {
          workflow: 'telemetry-fail',
          providerId: 'test:telemetry',
          stopReason: 'error',
        })
        ?.get()
    ).toBe(1);
  });
});
