import { describe, expect, it } from 'bun:test';
import type { ToolParam } from '@openliri/infra/utils/toolContract/Tool';
import { TOOL_INPUT_INVALID_ERROR_CODE } from '@openliri/tool-base/utils/ToolUtils';
import { TOOL_ERROR_CODES } from '@openliri/infra/utils/toolContract/toolErrorCodes';
import { ToolExecutor } from '../../src/tools/ToolExecutor';
import { ToolManager } from '../../src/tools/ToolManager';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';

const PARAMS: ToolParam[] = [
  {
    name: 'mode',
    type: 'string',
    description: '模式',
    required: true,
    enum: ['fast', 'safe'],
  },
  {
    name: 'count',
    type: 'integer',
    description: '数量',
    required: false,
    minimum: 1,
    maximum: 3,
  },
  {
    name: 'tags',
    type: 'array',
    description: '标签',
    required: false,
    items: { type: 'string' },
  },
];

function inputProbeTool(executed: { count: number }): Tool {
  return {
    name: 'input_probe_tool',
    description: 'input schema probe',
    params: PARAMS,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => false,
    isEnabled: () => true,
    execute: async () => {
      executed.count += 1;
      return { success: true, data: { ok: true } };
    },
    getInfo: () => ({
      name: 'input_probe_tool',
      description: 'input schema probe',
      params: PARAMS,
      enabled: true,
      readOnly: true,
      destructive: false,
      concurrencySafe: false,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
    }),
  } as unknown as Tool;
}

const registryContext = {
  sessionId: 'sess-input',
  policyContext: {
    userId: 'user-1',
    userRole: 'owner',
    sessionId: 'sess-input',
  },
} as never;

describe('统一入参 schema 校验：ToolRegistry', () => {
  it('模型 schema 与运行期声明一致（enum/type/min/max）', () => {
    const registry = new ToolRegistry();
    registry.registerTool(inputProbeTool({ count: 0 }));
    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'input_probe_tool');
    const props = schema?.input_schema.properties as
      | Record<string, Record<string, unknown>>
      | undefined;
    expect(props?.mode?.enum).toEqual(['fast', 'safe']);
    expect(props?.count?.type).toBe('integer');
    expect(props?.count?.minimum).toBe(1);
    expect(props?.count?.maximum).toBe(3);
  });

  it('enum/范围/数组元素违规 ⇒ 不执行且带 TOOL_INPUT_INVALID 错误码', async () => {
    const calls = { count: 0 };
    const registry = new ToolRegistry();
    registry.registerTool(inputProbeTool(calls));

    const badEnum = await registry.executeTool(
      { toolName: 'input_probe_tool', input: { mode: 'bad' } },
      registryContext
    );
    expect(badEnum.success).toBe(false);
    expect(badEnum.failureKind).toBe('tool_error');
    expect(badEnum.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
    expect(String(badEnum.error)).toContain('mode');

    const badRange = await registry.executeTool(
      { toolName: 'input_probe_tool', input: { mode: 'fast', count: 4 } },
      registryContext
    );
    expect(badRange.success).toBe(false);
    expect(badRange.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
    expect(String(badRange.error)).toContain('count');

    const badItem = await registry.executeTool(
      {
        toolName: 'input_probe_tool',
        input: { mode: 'fast', tags: ['ok', 1] },
      },
      registryContext
    );
    expect(badItem.success).toBe(false);
    expect(badItem.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
    expect(calls.count).toBe(0);
  });

  it('合法入参 ⇒ 正常执行', async () => {
    const calls = { count: 0 };
    const registry = new ToolRegistry();
    registry.registerTool(inputProbeTool(calls));
    const result = await registry.executeTool(
      {
        toolName: 'input_probe_tool',
        input: { mode: 'safe', count: 2, tags: ['a', 'b'] },
      },
      registryContext
    );
    expect(result.success).not.toBe(false);
    expect(calls.count).toBe(1);
  });
});

describe('统一入参 schema 校验：ToolManager', () => {
  it('validateToolInput 预检与 executeTool 执行前均拒绝 schema 违规', async () => {
    const calls = { count: 0 };
    const manager = new ToolManager({
      loadBuiltinTools: false,
      registry: new ToolRegistry(),
    });
    manager.registerTool(inputProbeTool(calls));

    const pre = manager.validateToolInput('input_probe_tool', {
      mode: 'bad',
    }) as {
      success?: boolean;
      metadata?: { errorCode?: string };
    } | null;
    expect(pre?.success).toBe(false);
    expect(pre?.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);

    const executed = (await manager.executeTool(
      'input_probe_tool',
      { mode: 'fast', count: 0 },
      { sessionId: 'sess-input' } as never
    )) as {
      success?: boolean;
      failureKind?: string;
      metadata?: { errorCode?: string };
    };
    expect(executed.success).toBe(false);
    expect(executed.failureKind).toBe('tool_error');
    expect(executed.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
    expect(calls.count).toBe(0);
  });
});

describe('统一入参 schema 校验：嵌套对象 schema', () => {
  function nestedTool(calls: { count: number }): Tool {
    const params: ToolParam[] = [
      {
        name: 'options',
        type: 'object',
        description: '选项',
        required: true,
        additionalProperties: false,
        properties: {
          mode: {
            name: 'mode',
            type: 'string',
            description: '模式',
            required: true,
            enum: ['a', 'b'],
          },
          limit: {
            name: 'limit',
            type: 'integer',
            description: '上限',
            required: false,
            minimum: 1,
          },
        },
      },
    ] as ToolParam[];
    return {
      name: 'nested_probe_tool',
      description: 'nested probe',
      params,
      isReadOnly: () => true,
      isDestructive: () => false,
      isConcurrencySafe: () => false,
      isEnabled: () => true,
      execute: async () => {
        calls.count += 1;
        return { success: true, data: { ok: true } };
      },
      getInfo: () => ({
        name: 'nested_probe_tool',
        description: 'nested probe',
        params,
      }),
    } as unknown as Tool;
  }

  it('模型 schema 投影包含嵌套 properties/required/additionalProperties', () => {
    const registry = new ToolRegistry();
    registry.registerTool(nestedTool({ count: 0 }));
    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'nested_probe_tool');
    const props = schema?.input_schema.properties as
      | Record<string, Record<string, unknown>>
      | undefined;
    const options = props?.options as
      | {
          type?: string;
          properties?: Record<string, Record<string, unknown>>;
          required?: string[];
          additionalProperties?: boolean;
        }
      | undefined;
    expect(options?.type).toBe('object');
    expect(options?.required).toEqual(['mode']);
    expect(options?.additionalProperties).toBe(false);
    expect(options?.properties?.mode?.enum).toEqual(['a', 'b']);
    expect(options?.properties?.limit?.minimum).toBe(1);
  });

  it('运行期拒绝未知嵌套键并带 TOOL_INPUT_INVALID', async () => {
    const calls = { count: 0 };
    const registry = new ToolRegistry();
    registry.registerTool(nestedTool(calls));
    const bad = await registry.executeTool(
      {
        toolName: 'nested_probe_tool',
        input: { options: { mode: 'a', extra: 1 } },
      },
      registryContext
    );
    expect(bad.success).toBe(false);
    expect(bad.failureKind).toBe('tool_error');
    expect(bad.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
    expect(String(bad.error)).toContain('extra');
    expect(calls.count).toBe(0);

    const ok = await registry.executeTool(
      {
        toolName: 'nested_probe_tool',
        input: { options: { mode: 'a', limit: 2 } },
      },
      registryContext
    );
    expect(ok.success).not.toBe(false);
    expect(calls.count).toBe(1);
  });
});

describe('统一入参 schema 校验：oneOf 互斥分组', () => {
  function oneOfTool(calls: { count: number }): Tool {
    const params: ToolParam[] = [
      { name: 'patch', type: 'string', description: '', required: false },
      { name: 'old_string', type: 'string', description: '', required: false },
      { name: 'new_string', type: 'string', description: '', required: false },
    ];
    return {
      name: 'oneof_probe_tool',
      description: 'oneof probe',
      params,
      oneOf: [['patch'], ['old_string', 'new_string']],
      isReadOnly: () => true,
      isDestructive: () => false,
      isConcurrencySafe: () => false,
      isEnabled: () => true,
      execute: async () => {
        calls.count += 1;
        return { success: true, data: { ok: true } };
      },
      getInfo: () => ({
        name: 'oneof_probe_tool',
        description: 'oneof probe',
        params,
        oneOf: [['patch'], ['old_string', 'new_string']],
      }),
    } as unknown as Tool;
  }

  it('模型 schema 投影 oneOf 分组', () => {
    const registry = new ToolRegistry();
    registry.registerTool(oneOfTool({ count: 0 }));
    const schema = registry
      .getToolSchemas()
      .find((s) => s.name === 'oneof_probe_tool');
    const input = schema?.input_schema as {
      oneOf?: Array<{ required: string[] }>;
    };
    expect(input?.oneOf).toEqual([
      { required: ['patch'] },
      { required: ['old_string', 'new_string'] },
    ]);
  });

  it('运行期要求恰好满足一组：两组同给/全缺拒绝，单组通过', async () => {
    const calls = { count: 0 };
    const registry = new ToolRegistry();
    registry.registerTool(oneOfTool(calls));
    for (const input of [
      {},
      { patch: 'p', old_string: 'a', new_string: 'b' },
      { old_string: 'a' },
    ]) {
      const bad = await registry.executeTool(
        { toolName: 'oneof_probe_tool', input },
        registryContext
      );
      expect(bad.success).toBe(false);
      expect(bad.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
      expect(String(bad.error)).toContain('Exactly one');
    }
    expect(calls.count).toBe(0);
    for (const input of [
      { patch: 'p' },
      { old_string: 'a', new_string: 'b' },
      { old_string: 'a', new_string: '' },
    ]) {
      const ok = await registry.executeTool(
        { toolName: 'oneof_probe_tool', input },
        registryContext
      );
      expect(ok.success).not.toBe(false);
    }
    expect(calls.count).toBe(3);
  });
});

describe('结构化错误码：未知工具 / Plan 拒绝', () => {
  it('ToolRegistry 未知工具带 TOOL_NOT_FOUND', async () => {
    const registry = new ToolRegistry();
    const missing = await registry.executeTool(
      { toolName: 'missing_tool_x', input: {} },
      registryContext
    );
    expect(missing.success).toBe(false);
    expect(missing.failureKind).toBe('not_found');
    expect(missing.metadata?.errorCode).toBe(TOOL_ERROR_CODES.NOT_FOUND);
  });

  it('ToolManager Plan Mode 拒绝带 PLAN_MODE_READ_ONLY errorCode', async () => {
    const manager = new ToolManager({
      loadBuiltinTools: false,
      registry: new ToolRegistry(),
    });
    manager.registerTool({
      name: 'plan_write_probe',
      description: 'probe',
      params: [],
      isReadOnly: () => false,
      isDestructive: () => false,
      isConcurrencySafe: () => false,
      execute: async () => ({ success: true, data: { ok: true } }),
      getInfo: () => ({
        name: 'plan_write_probe',
        description: 'probe',
        params: [],
      }),
    } as unknown as Tool);
    const denied = (await manager.executeTool(
      'plan_write_probe',
      {},
      { sessionId: 's-plan', policyContext: { workMode: 'plan' } } as never
    )) as {
      failureKind?: string;
      metadata?: { errorCode?: string };
    };
    expect(denied.failureKind).toBe('permission_denied');
    expect(denied.metadata?.errorCode).toBe('PLAN_MODE_READ_ONLY');
  });
});

describe('统一入参 schema 校验：ToolExecutor', () => {
  it('validateInput 拒绝 schema 违规并接受合法入参', async () => {
    const executor = new ToolExecutor(undefined, undefined, false, false);
    const tool = inputProbeTool({ count: 0 });

    const bad = await executor.validateInput(
      tool,
      { mode: 'fast', count: 4 },
      {} as never
    );
    expect(bad.valid).toBe(false);
    expect(bad.error).toContain('count');

    const ok = await executor.validateInput(
      tool,
      { mode: 'fast', count: 1 },
      {} as never
    );
    expect(ok.valid).toBe(true);
  });

  it('缺必填与 ToolExecutor 执行前校验均返回 TOOL_INPUT_INVALID 结构化失败', async () => {
    const calls = { count: 0 };
    const registry = new ToolRegistry();
    registry.registerTool(inputProbeTool(calls));
    const missing = await registry.executeTool(
      { toolName: 'input_probe_tool', input: {} },
      registryContext
    );
    expect(missing.success).toBe(false);
    expect(missing.failureKind).toBe('tool_error');
    expect(missing.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);

    const executor = new ToolExecutor(undefined, undefined, false, false);
    const tool = inputProbeTool(calls);
    const out = await executor.execute(
      tool,
      { mode: 'fast', count: 9 },
      {
        options: {},
        readFileState: {},
        getAppState: () => ({}),
        setAppState: () => {},
      } as never
    );
    expect(out.success).toBe(false);
    expect(out.failureKind).toBe('tool_error');
    expect(
      (out.metadata as { errorCode?: string } | undefined)?.errorCode
    ).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
    expect(String(out.error)).toContain('count');
    expect(calls.count).toBe(0);
  });
});
