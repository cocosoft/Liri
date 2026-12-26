/**
 * 工作流运行历史派生纯函数单测（Phase 1 Task 1-4）
 */
import { describe, expect, it } from 'bun:test';
import { deriveWorkflowRuns } from '@openliri/service/runtime/api/workflowRuns';

describe('deriveWorkflowRuns', () => {
  it('start + end 配对派生摘要；缺 start 的 end 不建摘要', () => {
    const runs = deriveWorkflowRuns('s1', [
      {
        type: 'assistant/workflow_run_start',
        data: {
          runId: 'wf_1',
          workflow: 'template:a',
          providerId: 'workspace:workflow-templates',
          startedAt: 1000,
        },
      },
      {
        type: 'assistant/workflow_run_end',
        data: {
          runId: 'wf_1',
          workflow: 'template:a',
          providerId: 'workspace:workflow-templates',
          stopReason: 'completed',
          completedSteps: ['x', 'y'],
          durationMs: 120,
        },
      },
      {
        type: 'assistant/workflow_run_end',
        data: {
          runId: 'wf_orphan',
          stopReason: 'error',
          completedSteps: [],
          durationMs: 1,
        },
      },
    ]);
    expect(runs).toEqual([
      {
        runId: 'wf_1',
        sessionId: 's1',
        workflow: 'template:a',
        providerId: 'workspace:workflow-templates',
        startedAt: 1000,
        stopReason: 'completed',
        completedSteps: 2,
        durationMs: 120,
      },
    ]);
  });

  it('未收尾的 run 保持 running', () => {
    const runs = deriveWorkflowRuns('s2', [
      {
        type: 'assistant/workflow_run_start',
        data: {
          runId: 'wf_2',
          workflow: 'template:b',
          providerId: 'p',
          startedAt: 5,
        },
      },
    ]);
    expect(runs[0]).toMatchObject({
      runId: 'wf_2',
      stopReason: 'running',
      completedSteps: 0,
    });
  });
});
