/**
 * Swarm gated 汇总未投递任务可见性回归（issue #935）。
 */
import { describe, expect, test } from 'bun:test';
import { buildGatedAggregatedOutput } from '@openliri/tool-agent/AgentTool/swarmPath';

describe('Swarm gated 汇总未投递任务（issue #935）', () => {
  test('verify/synthesize 模式下未产出 worker 的 task 仍逐项标注', () => {
    const out = buildGatedAggregatedOutput({
      allPassed: false,
      verifyPassed: 1,
      verifyFailed: 0,
      verifySkipped: 0,
      workers: [
        {
          id: 't1',
          description: 'A',
          output: 'ok',
          success: true,
          timedOut: false,
          verify: 'passed',
          ok: true,
        },
      ],
      summaryTextByWorkerId: new Map([['t1', 'ok']]),
      tasks: [
        { id: 't1', description: 'A' },
        { id: 't2', description: 'B' },
        { id: 't3', description: 'C' },
      ],
    } as never);

    expect(out).toContain('[OK] t1: ok');
    expect(out).toContain('[FAIL] t2: 未执行（批次取消或未投递）');
    expect(out).toContain('[FAIL] t3: 未执行（批次取消或未投递）');
  });
});
