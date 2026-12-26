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
        steps: [],
      },
    ]);
  });

  it('派生步骤明细（耗时/尝试/错误）与根因候选；缺 start 的 step_end 不建摘要', () => {
    const runs = deriveWorkflowRuns('s3', [
      {
        type: 'assistant/workflow_run_start',
        data: {
          runId: 'wf_3',
          workflow: 'template:c',
          providerId: 'p',
          startedAt: 200,
        },
      },
      {
        type: 'assistant/workflow_step_start',
        data: {
          runId: 'wf_3',
          stepId: 'fetch',
          tool: 'web:fetch',
          description: '抓取页面',
          startedAt: 201,
        },
      },
      {
        type: 'assistant/workflow_step_end',
        data: {
          runId: 'wf_3',
          stepId: 'fetch',
          tool: 'web:fetch',
          description: '抓取页面',
          outcome: 'failed',
          durationMs: 30,
          attempts: 3,
          synthesized: true,
          error: 'timeout',
        },
      },
      {
        type: 'assistant/workflow_step_end',
        data: {
          runId: 'wf_3',
          stepId: 'orphan',
          tool: 'x',
          description: 'x',
          outcome: 'completed',
          durationMs: 1,
        },
      },
      {
        type: 'assistant/workflow_step_start',
        data: {
          runId: 'wf_3',
          stepId: 'never_ended',
          tool: 'web:fetch',
          description: '未结束',
          startedAt: 232,
        },
      },
      {
        type: 'assistant/workflow_run_end',
        data: {
          runId: 'wf_3',
          workflow: 'template:c',
          providerId: 'p',
          stopReason: 'error',
          completedSteps: [],
          failedStep: 'fetch',
          error: 'timeout',
          durationMs: 40,
          rootCauseCandidates: [
            {
              nodeId: 'fetch',
              score: 0.8,
              distance: 0,
              pathEvidenceRefs: ['run:wf_3#step:fetch'],
            },
            {
              nodeId: 'bad',
              score: 0.1,
              distance: 1,
              pathEvidenceRefs: [],
            },
          ],
        },
      },
    ]);
    expect(runs).toEqual([
      {
        runId: 'wf_3',
        sessionId: 's3',
        workflow: 'template:c',
        providerId: 'p',
        startedAt: 200,
        stopReason: 'error',
        completedSteps: 0,
        failedStep: 'fetch',
        error: 'timeout',
        durationMs: 40,
        steps: [
          {
            stepId: 'fetch',
            tool: 'web:fetch',
            description: '抓取页面',
            outcome: 'failed',
            durationMs: 30,
            attempts: 3,
            synthesized: true,
            error: 'timeout',
          },
        ],
        rootCauseCandidates: [
          {
            nodeId: 'fetch',
            score: 0.8,
            distance: 0,
            pathEvidenceRefs: ['run:wf_3#step:fetch'],
          },
        ],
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
