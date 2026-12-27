/**
 * AgentTool 模型可见 tasks 参数 schema 回归（issue #505）：
 * Swarm 并行分支必须能被模型看到并调用。
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentTool } from '@openliri/tool-agent/AgentTool/AgentTool';
import { ToolRegistry } from '../../../src/tools/ToolRegistry';

const PROMPTS_ROOT = join(import.meta.dir, '../../../prompts');

function toolSchemaOf(tool: AgentTool) {
  const registry = new ToolRegistry();
  registry.registerTool(tool);
  return registry.getToolSchemas()[0]!;
}

describe('AgentTool 模型可见 tasks 参数（issue #505）', () => {
  test('AgentTool.params 声明 tasks（array<object>）及子字段', () => {
    const tool = new AgentTool();
    const tasks = tool.params.find((p) => p.name === 'tasks');

    expect(tasks).toBeDefined();
    expect(tasks?.type).toBe('array');
    expect(tasks?.required).toBe(false);
    expect(tasks?.items?.type).toBe('object');
    expect(tasks?.items?.required ?? []).toEqual(
      expect.arrayContaining(['description', 'prompt'])
    );
    const props = tasks?.items?.properties ?? {};
    expect(Object.keys(props).sort()).toEqual(
      ['description', 'id', 'model', 'name', 'prompt', 'subagent_type'].sort()
    );
    expect(props['description']?.required).toBe(true);
    expect(props['prompt']?.required).toBe(true);
    expect(props['subagent_type']?.type).toBe('string');
  });

  test('getToolSchemas() 下发 tasks 的 items 结构（不再让 goal/verify/synthesize 悬空）', () => {
    const schema = toolSchemaOf(new AgentTool());
    const props = schema.input_schema.properties as Record<
      string,
      {
        type?: string;
        required?: boolean;
        items?: {
          type?: string;
          required?: string[];
          properties?: Record<string, { type?: string }>;
        };
      }
    >;

    expect(props['goal']).toBeDefined();
    expect(props['verify']).toBeDefined();
    expect(props['synthesize']).toBeDefined();
    expect(props['tasks']).toBeDefined();
    expect(props['tasks']?.type).toBe('array');
    expect(props['tasks']?.items?.type).toBe('object');
    expect(props['tasks']?.items?.required ?? []).toEqual(
      expect.arrayContaining(['description', 'prompt'])
    );
    const itemProps = props['tasks']?.items?.properties ?? {};
    expect(itemProps['subagent_type']?.type).toBe('string');
    expect(itemProps['description']?.type).toBe('string');
    expect(itemProps['prompt']?.type).toBe('string');
  });

  test('zh-CN / en-US 参数资源均包含 agent.tasks 及其 items 键', () => {
    const requiredKeys = [
      'agent.tasks',
      'agent.tasks.items',
      'agent.tasks.items.description',
      'agent.tasks.items.id',
      'agent.tasks.items.model',
      'agent.tasks.items.name',
      'agent.tasks.items.prompt',
      'agent.tasks.items.subagent_type',
    ];
    for (const locale of ['zh-CN', 'en-US']) {
      const file = JSON.parse(
        readFileSync(join(PROMPTS_ROOT, locale, 'tool-params.json'), 'utf8')
      ) as { params?: Record<string, string> };
      for (const key of requiredKeys) {
        expect(file.params?.[key]).toBeTruthy();
      }
    }
  });
});
