/**
 * 审批通过后重试失败标记 nonRetryable 回归（issue #2568）。
 */
import { describe, expect, it } from 'bun:test';
import { WorkflowTemplateProvider } from '../../src/workspace/WorkflowTemplateProvider';
import type { WorkflowTemplate, WorkflowStep } from '../../src/workspace/types';

const step: WorkflowStep = {
  id: 'a',
  name: 'a',
  description: 'a',
  type: 'auto',
  tool: 'x:y',
};
const template: WorkflowTemplate = {
  id: 't',
  name: 't',
  description: 't',
  category: 'custom',
  steps: [step],
  author: 'user',
  isPublic: false,
  usageCount: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('WorkflowTemplateProvider 审批重试失败（issue #2568）', () => {
  it('审批通过后重试仍失败时抛 nonRetryable Error', async () => {
    let calls = 0;
    const provider = new WorkflowTemplateProvider(
      () => [template],
      async () => {
        calls++;
        if (calls === 1) {
          return {
            success: false,
            error: 'need approval',
            metadata: { pendingApproval: true, inboxId: 'inbox-1' },
          };
        }
        return { success: false, error: 'still denied' };
      },
      () => 'none',
      undefined,
      { waitForResolution: async () => 'approved' }
    );
    const def = provider.listWorkflows()[0]!;
    let caught: (Error & { nonRetryable?: boolean }) | null = null;
    try {
      await provider.invokeStep(def.steps[0]!, {
        runId: 'r1',
        params: {},
        outputs: {},
      });
    } catch (err) {
      caught = err as Error & { nonRetryable?: boolean };
    }
    expect(calls).toBe(2);
    expect(caught).not.toBeNull();
    expect(caught!.nonRetryable).toBe(true);
  });
});
