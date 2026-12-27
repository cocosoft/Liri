/**
 * AgentToolPool.buildToolDefinitions 参数约束透传回归（issue #567）。
 */
import { describe, expect, test } from 'bun:test';
import { AgentToolPool } from '@openliri/tool-agent/AgentTool/agentToolPool';
import type { Tool, ToolParam } from '@openliri/infra/utils/toolContract/Tool';

function fakeTool(params: ToolParam[]): Tool {
  return {
    name: 'schema_probe',
    getInfo: () => ({
      name: 'schema_probe',
      description: 'schema probe tool',
      params,
    }),
  } as unknown as Tool;
}

function makePool(): AgentToolPool {
  return new AgentToolPool({
    getAllTools: () => [],
    getMaxSubagentDepth: () => 3,
    filterToolPool: (_allowed, _denied, pool) => pool,
  });
}

describe('AgentToolPool.buildToolDefinitions 参数约束（issue #567）', () => {
  test('透传 enum / minimum / maximum / items / minLength / maxLength', () => {
    const tool = fakeTool([
      {
        name: 'mode',
        type: 'string',
        description: '模式',
        required: true,
        enum: ['fast', 'deep'],
        default: 'fast',
      },
      {
        name: 'limit',
        type: 'number',
        description: '上限',
        required: false,
        minimum: 1,
        maximum: 20,
      },
      {
        name: 'queries',
        type: 'array',
        description: '子查询',
        required: false,
        items: { type: 'string', description: '单条查询' },
        minLength: 1,
        maxLength: 5,
      },
      {
        name: 'items',
        type: 'array',
        description: '条目数组',
        required: false,
        items: {
          type: 'object',
          description: '条目',
          properties: {
            name: {
              name: 'name',
              type: 'string',
              description: '名称',
              required: true,
            },
            kind: {
              name: 'kind',
              type: 'string',
              description: '类型',
              required: false,
              enum: ['a', 'b'],
              minimum: 0,
              maximum: 3,
            },
          },
          required: ['name'],
        },
      },
    ]);

    const [def] = makePool().buildToolDefinitions(undefined, undefined, [tool]);
    const props = def.parameters.properties as Record<
      string,
      Record<string, unknown>
    >;

    expect(def.name).toBe('schema_probe');
    expect(def.parameters.required).toEqual(['mode']);
    expect(props['mode']).toMatchObject({
      type: 'string',
      description: '模式',
      enum: ['fast', 'deep'],
      default: 'fast',
    });
    expect(props['limit']).toMatchObject({
      type: 'number',
      minimum: 1,
      maximum: 20,
    });
    expect(props['queries']).toMatchObject({
      type: 'array',
      minLength: 1,
      maxLength: 5,
      items: { type: 'string', description: '单条查询' },
    });
    expect(props['items']).toMatchObject({
      type: 'array',
      items: {
        type: 'object',
        description: '条目',
        properties: {
          name: { type: 'string', description: '名称' },
          kind: {
            type: 'string',
            description: '类型',
            enum: ['a', 'b'],
            minimum: 0,
            maximum: 3,
          },
        },
        required: ['name'],
      },
    });
  });
});
