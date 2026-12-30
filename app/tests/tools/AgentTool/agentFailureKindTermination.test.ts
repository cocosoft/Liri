/**
 * AgentTool 透传 terminationReason，取消归因 failureKind=aborted 回归（issue #2588）。
 */
import { describe, expect, test, afterEach } from 'bun:test';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

describe('AgentTool failureKind 归因（issue #2588）', () => {
  afterEach(() => {
    // no-op；工具实例独立
  });

  test('引擎返回 terminationReason=aborted ⇒ 结果 failureKind=aborted', async () => {
    const tool = new AgentTool();
    Reflect.set(tool, 'engine', {
      execute: async () => ({
        output: '',
        completed: false,
        error: 'stopped',
        terminationReason: 'aborted',
        timedOut: false,
      }),
    });
    const result = await tool.execute({
      description: '长任务',
      prompt: 'x'.repeat(600),
      subagent_type: 'general',
    });
    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect(result.failureKind).toBe('aborted');
  });
});
