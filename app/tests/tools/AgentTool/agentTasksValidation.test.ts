/**
 * AgentTool.validateInput 对 tasks 结构的 fail-closed 校验回归（issue #582）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

const base = { description: '批次', prompt: '总任务' };

describe('AgentTool.tasks 输入校验（issue #582）', () => {
  test('tasks 非数组 / 元素非法 / 缺必填 / 重复 id ⇒ validateInput 失败并给出明确原因', () => {
    const tool = new AgentTool();

    const notArray = tool.validateInput({ ...base, tasks: 'oops' });
    expect(notArray.result).toBe(false);
    if (notArray.result) throw new Error('expected notArray failure');
    expect(notArray.message).toContain('tasks must be an array');

    const objectTasks = tool.validateInput({
      ...base,
      tasks: { description: 'a', prompt: 'p' },
    });
    expect(objectTasks.result).toBe(false);
    if (objectTasks.result) throw new Error('expected objectTasks failure');
    expect(objectTasks.message).toContain('tasks must be an array');

    const nullItem = tool.validateInput({ ...base, tasks: [null] });
    expect(nullItem.result).toBe(false);
    if (nullItem.result) throw new Error('expected nullItem failure');
    expect(nullItem.message).toContain('tasks[0]');

    const missingPrompt = tool.validateInput({
      ...base,
      tasks: [{ description: 'a' }],
    });
    expect(missingPrompt.result).toBe(false);
    if (missingPrompt.result) throw new Error('expected missingPrompt failure');
    expect(missingPrompt.message).toContain('tasks[0].prompt');

    const blankDescription = tool.validateInput({
      ...base,
      tasks: [{ description: '   ', prompt: 'p' }],
    });
    expect(blankDescription.result).toBe(false);
    if (blankDescription.result) {
      throw new Error('expected blankDescription failure');
    }
    expect(blankDescription.message).toContain('tasks[0].description');

    const duplicateExplicit = tool.validateInput({
      ...base,
      tasks: [
        { id: 'dup', description: 'a', prompt: 'p' },
        { id: 'dup', description: 'b', prompt: 'q' },
      ],
    });
    expect(duplicateExplicit.result).toBe(false);
    if (duplicateExplicit.result) {
      throw new Error('expected duplicateExplicit failure');
    }
    expect(duplicateExplicit.message).toContain('duplicate task id');

    const duplicateFallback = tool.validateInput({
      ...base,
      tasks: [
        { description: 'a', prompt: 'p' },
        { id: 'task-0', description: 'b', prompt: 'q' },
      ],
    });
    expect(duplicateFallback.result).toBe(false);
    if (duplicateFallback.result) {
      throw new Error('expected duplicateFallback failure');
    }
    expect(duplicateFallback.message).toContain('duplicate task id');

    // issue #2584：空白包裹的重复 id 也必须判重
    const duplicateTrimmed = tool.validateInput({
      ...base,
      tasks: [
        { id: ' a', description: 'a', prompt: 'p' },
        { id: 'a ', description: 'b', prompt: 'q' },
      ],
    });
    expect(duplicateTrimmed.result).toBe(false);
    if (duplicateTrimmed.result) {
      throw new Error('expected duplicateTrimmed failure');
    }
    expect(duplicateTrimmed.message).toContain('duplicate task id');

    const duplicateTrimmedFallback = tool.validateInput({
      ...base,
      tasks: [
        { description: 'a', prompt: 'p' },
        { id: ' task-0 ', description: 'b', prompt: 'q' },
      ],
    });
    expect(duplicateTrimmedFallback.result).toBe(false);
    if (duplicateTrimmedFallback.result) {
      throw new Error('expected duplicateTrimmedFallback failure');
    }
    expect(duplicateTrimmedFallback.message).toContain('duplicate task id');
  });

  test('合法 tasks 与缺省 tasks 保持通过；execute 非法 tasks 返回 FAILURE 且不进引擎', async () => {
    const tool = new AgentTool();

    expect(tool.validateInput(base).result).toBe(true);
    expect(
      tool.validateInput({
        ...base,
        tasks: [
          { id: 't1', description: 'a', prompt: 'p' },
          { description: 'b', prompt: 'q' },
        ],
      }).result
    ).toBe(true);

    const result = await tool.execute({ ...base, tasks: 'oops' });
    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect(String(result.error)).toContain('tasks must be an array');
  });
});
