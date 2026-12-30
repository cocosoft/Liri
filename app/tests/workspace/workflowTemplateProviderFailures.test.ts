/**
 * WorkflowTemplateProvider 失败识别/可重试/非法模板隔离回归
 * （issue #2579 / #2567 / #2545）。
 */
import { describe, expect, it } from 'bun:test';
import {
  WorkflowTemplateProvider,
  WORKFLOW_TEMPLATE_PROVIDER_ID,
} from '../../src/workspace/WorkflowTemplateProvider';
import { templateWorkflowName } from '../../src/workspace/workflowTemplateAssembly';
import type { WorkflowTemplate, WorkflowStep } from '../../src/workspace/types';

const allPure = () => 'none' as const;

function step(id: string, extra: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    id,
    name: id,
    description: `step ${id}`,
    type: 'auto',
    tool: 'x:y',
    ...extra,
  };
}

function template(id: string, steps: WorkflowStep[]): WorkflowTemplate {
  return {
    id,
    name: id,
    description: id,
    category: 'custom',
    steps,
    author: 'user',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

async function invokeWithResult(output: unknown) {
  const provider = new WorkflowTemplateProvider(
    () => [template('t', [step('a')])],
    async () => output,
    allPure
  );
  const def = provider.listWorkflows()[0]!;
  try {
    await provider.invokeStep(def.steps[0]!, {
      runId: 'r1',
      params: {},
      outputs: {},
    });
    return null;
  } catch (err) {
    return err as Error & { nonRetryable?: boolean };
  }
}

describe('WorkflowTemplateProvider 失败语义（issue #2579 / #2567）', () => {
  it('success:true 但同时带 status:FAILURE/error 仍判失败，且普通工具失败可重试', async () => {
    const err1 = await invokeWithResult({
      success: true,
      status: 'FAILURE',
      error: 'boom',
    });
    expect(err1).not.toBeNull();
    expect(err1!.message).toContain('boom');
    expect(err1!.nonRetryable).not.toBe(true);

    const err2 = await invokeWithResult({
      success: true,
      error: 'network timeout',
    });
    expect(err2).not.toBeNull();
    expect(err2!.nonRetryable).not.toBe(true);
  });

  it('权限/审批类确定性失败仍标记 nonRetryable', async () => {
    const err = await invokeWithResult({
      success: false,
      error: 'permission denied',
      metadata: { reason: 'permission_denied' },
    });
    expect(err).not.toBeNull();
    expect(err!.nonRetryable).toBe(true);

    const err2 = await invokeWithResult({
      success: false,
      error: 'blocked',
      failureKind: 'permission_denied',
    });
    expect(err2!.nonRetryable).toBe(true);
  });

  it('单条非法模板被跳过，不影响合法模板进入目录', () => {
    const bad = template('bad', [step('a'), step('a')]);
    const good = template('good', [step('b')]);
    const provider = new WorkflowTemplateProvider(
      () => [bad, good],
      async () => ({ ok: true }),
      allPure
    );
    expect(provider.providerId).toBe(WORKFLOW_TEMPLATE_PROVIDER_ID);
    expect(provider.listWorkflows().map((d) => d.name)).toEqual([
      templateWorkflowName('good'),
    ]);
  });
});
