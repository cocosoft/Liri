/**
 * #1617 运行期契约补齐回归：
 * - 启动加载路径（ToolManager）对缺 outputJsonSchema fail-loud；
 * - 运行期注册工具（workflow:manage-template / agent 控制面）声明出参 schema；
 * - ToolManager/HTTP 执行入口出参违规 fail-closed；
 * - outputSchema 缺省时用 outputJsonSchema 做运行期校验（模型可见与执行期同源）；
 * - 出站工具定义保留 oneOf / output_schema。
 */
import { describe, expect, it } from 'bun:test';
import { ToolFactory } from '../../src/tools/ToolFactory';
import { ToolManager } from '../../src/tools/ToolManager';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';
import { createWorkflowTemplateManageTool } from '../../src/workspace/workflowTemplateManageTool';
import { createWorkflowTemplateTool } from '../../src/workspace/workflowTemplateTool';
import { createAgentControlTools } from '../../src/tools/agentControlTools';
import {
  validateToolOutputShape,
  TOOL_OUTPUT_SCHEMA_ERROR_CODE,
} from '@openliri/infra/utils/toolContract/outputSchemaValidation';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';

function baseInfo(name: string, outputJsonSchema?: Record<string, unknown>) {
  return {
    name,
    description: 'probe',
    params: [],
    enabled: true,
    readOnly: true,
    destructive: false,
    concurrencySafe: false,
    deferred: false,
    alwaysLoad: false,
    interruptBehavior: 'block' as const,
    outputJsonSchema,
  };
}

function fakeTool(
  name: string,
  options: {
    outputJsonSchema?: Record<string, unknown>;
    outputSchema?: {
      safeParse(data: unknown): { success: boolean; error?: unknown };
    };
    data?: unknown;
  } = {}
): Tool {
  return {
    name,
    description: 'probe',
    params: [],
    outputJsonSchema: options.outputJsonSchema,
    outputSchema: options.outputSchema,
    isEnabled: () => true,
    isReadOnly: () => true,
    isDestructive: () => false,
    isConcurrencySafe: () => false,
    async execute() {
      return {
        status: ToolExecutionStatus.SUCCESS,
        success: true,
        data: options.data ?? { ok: true },
        output: 'ok',
        executionTime: 0,
      };
    },
    getInfo: () => baseInfo(name, options.outputJsonSchema),
  } as unknown as Tool;
}

describe('#1617 启动加载路径 outputJsonSchema fail-loud', () => {
  it('ToolManager 加载缺 outputJsonSchema 的内置工具 ⇒ 显式抛错', () => {
    const manager = new ToolManager({
      loadBuiltinTools: false,
      registry: new ToolRegistry(),
      factory: new ToolFactory(),
    });
    manager.setToolLoaders([() => fakeTool('bad_startup_probe')]);
    expect(() => manager.loadBuiltinTools()).toThrow(/outputJsonSchema/);
  });

  it('声明了 outputJsonSchema 的工具可正常加载', () => {
    const manager = new ToolManager({
      loadBuiltinTools: false,
      registry: new ToolRegistry(),
      factory: new ToolFactory(),
    });
    manager.setToolLoaders([
      () =>
        fakeTool('ok_startup_probe', {
          outputJsonSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
            required: ['ok'],
          },
        }),
    ]);
    expect(() => manager.loadBuiltinTools()).not.toThrow();
    expect(manager.getTool('ok_startup_probe')).toBeDefined();
  });

  it('真实内置工具全部通过 ToolManager 启动期 schema 校验', () => {
    const manager = new ToolManager({
      loadBuiltinTools: false,
      registry: new ToolRegistry(),
      factory: new ToolFactory(),
    });
    expect(() => manager.loadBuiltinTools()).not.toThrow();
    expect(manager.getAllTools().length).toBeGreaterThan(50);
  });

  it('运行期注册工具均声明 outputJsonSchema（workflow manage/run + agent 控制面）', () => {
    const tools: Tool[] = [
      createWorkflowTemplateManageTool(),
      createWorkflowTemplateTool(),
      ...createAgentControlTools(),
    ];
    for (const tool of tools) {
      const declared =
        tool.getInfo?.().outputJsonSchema ?? tool.outputJsonSchema;
      expect(declared, `${tool.name} missing outputJsonSchema`).toBeDefined();
      expect((declared as { type?: unknown }).type).toBe('object');
    }
  });
});

describe('#1617 出参校验 fail-closed（ToolManager + outputJsonSchema）', () => {
  it('outputSchema 缺省时按 outputJsonSchema 校验，违规返回结构化失败', () => {
    const tool = fakeTool('schema_fallback_probe', {
      outputJsonSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
      },
    });
    const detail = validateToolOutputShape(tool, {
      data: { ok: 'not-bool' },
    } as never);
    expect(detail).not.toBeNull();
    expect(String(detail)).toContain('ok');
  });

  it('ToolManager.executeTool 出参违规 ⇒ success:false + TOOL_OUTPUT_SCHEMA_INVALID', async () => {
    const registry = new ToolRegistry();
    const manager = new ToolManager({
      loadBuiltinTools: false,
      registry,
      factory: new ToolFactory(),
    });
    manager.registerTool(
      fakeTool('bad_output_probe', {
        outputJsonSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
        data: { ok: 'not-bool' },
      })
    );
    const result = await manager.executeTool('bad_output_probe', {}, {
      sessionId: 'issue1617-session',
      policyContext: {
        userId: 'u',
        userRole: 'owner',
        sessionId: 'issue1617-session',
        permissionAuthorized: true,
      },
    } as never);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(result.metadata?.errorCode).toBe(TOOL_OUTPUT_SCHEMA_ERROR_CODE);
  });

  it('ToolManager.executeTool 正常出参按 outputJsonSchema 通过', async () => {
    const registry = new ToolRegistry();
    const manager = new ToolManager({
      loadBuiltinTools: false,
      registry,
      factory: new ToolFactory(),
    });
    manager.registerTool(
      fakeTool('ok_output_probe', {
        outputJsonSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
        },
        data: { ok: true },
      })
    );
    const result = await manager.executeTool('ok_output_probe', {}, {
      sessionId: 'issue1617-session',
      policyContext: {
        userId: 'u',
        userRole: 'owner',
        sessionId: 'issue1617-session',
        permissionAuthorized: true,
      },
    } as never);
    expect(result.success).not.toBe(false);
  });
});

describe('#1617 模型可见 schema 不丢约束', () => {
  it('buildToolDefinitions 保留 input_schema.oneOf 与 output_schema', async () => {
    const { buildToolDefinitions } =
      await import('@openliri/tool/toolDefinitions');
    const defs = buildToolDefinitions([
      {
        name: 'file_edit',
        description: 'edit',
        input_schema: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            patch: { type: 'string' },
            old_string: { type: 'string' },
            new_string: { type: 'string' },
          },
          required: ['file_path'],
          oneOf: [
            { required: ['patch'] },
            { required: ['old_string', 'new_string'] },
          ],
        },
        output_schema: {
          type: 'object',
          properties: {
            filePath: { type: 'string' },
            replaced: { type: 'boolean' },
          },
          required: ['filePath', 'replaced'],
        },
      },
    ] as never);
    expect(defs).toHaveLength(1);
    const fn = defs[0] as {
      function: {
        parameters: Record<string, unknown>;
      };
    };
    expect(Array.isArray(fn.function.parameters.oneOf)).toBe(true);
    expect(
      (fn as unknown as { function: { output_schema?: unknown } }).function
        .output_schema
    ).toBeDefined();
  });
});
