import { describe, expect, it } from 'bun:test';
import { deriveMessagesFromEvents } from '@modules/session/storage/EventMessageDeriver';
import type { LiriEvent } from '@modules/session/types/events';
import { deriveWorkflowRuns } from '@openliri/service/runtime/api/workflowRuns';

const BASE = 1700000000000;
const SID = 's-wf-iter';
const RUN_ID = 'wf_iter';

function ev(
  type: LiriEvent['type'],
  seq: number,
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    schemaVersion: 1,
    seq,
    time: BASE + seq,
    sessionId: SID,
    data,
  } as unknown as LiriEvent;
}

const iterations = [
  { iteration: 1, ok: true, attempts: 1, durationMs: 5 },
  { iteration: 2, ok: true, attempts: 1, durationMs: 7, tokens: 9 },
];

const stepEndData = {
  runId: RUN_ID,
  stepId: 'loop',
  tool: 'loop',
  description: '循环步骤',
  outcome: 'completed',
  durationMs: 12,
  iterations,
};

describe('工作流迭代记录持久化投影（#1620 审查修复）', () => {
  it('事件派生消息（重载/历史）保留 workflow_step_end.iterations', () => {
    const events: LiriEvent[] = [
      ev('assistant/text', 1, { content: '正文', messageId: 'm1' }),
      ev('assistant/workflow_run_start', 2, {
        runId: RUN_ID,
        workflow: 'wf',
        providerId: 'p',
        steps: ['loop'],
        startedAt: BASE,
      }),
      ev('assistant/workflow_step_start', 3, {
        runId: RUN_ID,
        stepId: 'loop',
        tool: 'loop',
        description: '循环步骤',
        startedAt: BASE + 3,
      }),
      ev('assistant/workflow_step_end', 4, stepEndData),
      ev('assistant/workflow_run_end', 5, {
        runId: RUN_ID,
        workflow: 'wf',
        providerId: 'p',
        stopReason: 'completed',
        completedSteps: ['loop'],
        durationMs: 12,
      }),
    ];
    const messages = deriveMessagesFromEvents(events, []);
    const block = messages
      .flatMap((m) => (m.blocks ?? []) as Array<Record<string, unknown>>)
      .find((b) => b.type === 'workflow_run');
    const data = block?.workflowData as Record<string, unknown>;
    const steps = data.steps as Array<Record<string, unknown>>;
    expect(steps[0]?.iterations).toEqual(iterations);
  });

  it('运行历史 API 投影保留 workflow_step_end.iterations', () => {
    const runs = deriveWorkflowRuns(SID, [
      {
        type: 'assistant/workflow_run_start',
        data: {
          runId: RUN_ID,
          workflow: 'wf',
          providerId: 'p',
          startedAt: BASE,
        },
      },
      {
        type: 'assistant/workflow_step_start',
        data: {
          runId: RUN_ID,
          stepId: 'loop',
          tool: 'loop',
          description: '循环步骤',
          startedAt: BASE + 3,
        },
      },
      { type: 'assistant/workflow_step_end', data: stepEndData },
      {
        type: 'assistant/workflow_run_end',
        data: {
          runId: RUN_ID,
          workflow: 'wf',
          providerId: 'p',
          stopReason: 'completed',
          completedSteps: ['loop'],
          durationMs: 12,
        },
      },
    ]);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.steps[0]!.iterations).toEqual(iterations);
  });
});
