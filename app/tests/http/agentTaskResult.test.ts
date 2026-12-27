/**
 * Agent 任务结果映射不泄露 outputFile 路径（issue #653）
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  {} as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

const { mapAgentTaskState } = await import(
  '../../src/infrastructure/http/handlers/agent1-handlers'
);

describe('mapAgentTaskState 结果映射（issue #653）', () => {
  test('completed 任务不把 outputFile 本地路径当作 result', () => {
    const mapped = mapAgentTaskState({
      id: 'task-1',
      status: 'completed',
      description: '任务',
      outputFile: '/home/user/.liri/output/task-1.log',
      metadata: { agentTask: true },
    });
    expect(mapped.result).toBeUndefined();
  });

  test('completed 任务优先返回 metadata.result 而不是 outputFile', () => {
    const mapped = mapAgentTaskState({
      id: 'task-1',
      status: 'completed',
      description: '任务',
      outputFile: '/home/user/.liri/output/task-1.log',
      metadata: { agentTask: true, result: '真实结果内容' },
    });
    expect(mapped.result).toBe('真实结果内容');
  });

  test('非 completed 状态不返回 result', () => {
    const mapped = mapAgentTaskState({
      id: 'task-1',
      status: 'running',
      description: '任务',
      outputFile: '/tmp/out.log',
      metadata: { agentTask: true, result: '中间结果' },
    });
    expect(mapped.result).toBeUndefined();
  });
});
