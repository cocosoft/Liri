/**
 * AgentTool 输入字段类型 fail-closed 校验回归（issue #786）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import { ToolExecutionStatus } from '../../../src/tools/types/ToolResult';

const base = { description: '任务', prompt: '做点事' };

describe('AgentTool 输入字段类型校验（issue #786）', () => {
  test('顶层非法类型 ⇒ validateInput 失败并给出字段名', () => {
    const tool = new AgentTool();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ subagent_type: 123 }, 'subagent_type'],
      [{ subagent_type: '   ' }, 'subagent_type'],
      [{ model: {} }, 'model'],
      [{ name: 5 }, 'name'],
      [{ run_in_background: 'true' }, 'run_in_background'],
      [{ mode: 'oops' }, 'mode'],
      [{ isolation: 'vm' }, 'isolation'],
      [{ allowedTools: [1] }, 'allowedTools'],
      [{ deniedTools: 5 }, 'deniedTools'],
    ];
    for (const [patch, field] of cases) {
      const result = tool.validateInput({ ...base, ...patch });
      expect(result.result).toBe(false);
      if (result.result) throw new Error(`expected failure for ${field}`);
      expect(String(result.message)).toContain(field);
    }
  });

  test('tasks 元素非法类型 ⇒ validateInput 失败并给出 tasks[i].field 路径', () => {
    const tool = new AgentTool();
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ subagent_type: 123 }, 'tasks[0].subagent_type'],
      [{ model: {} }, 'tasks[0].model'],
      [{ name: 5 }, 'tasks[0].name'],
    ];
    for (const [patch, field] of cases) {
      const result = tool.validateInput({
        ...base,
        tasks: [{ description: '子任务', prompt: 'p', ...patch }],
      });
      expect(result.result).toBe(false);
      if (result.result) throw new Error(`expected failure for ${field}`);
      expect(String(result.message)).toContain(field);
    }
  });

  test('非法 subagent_type 在 execute 返回 FAILURE，不抛 TypeError', async () => {
    const tool = new AgentTool();
    const result = await tool.execute({ ...base, subagent_type: 123 });
    expect(result.status).toBe(ToolExecutionStatus.FAILURE);
    expect(String(result.error)).toContain('subagent_type');
  });
});
