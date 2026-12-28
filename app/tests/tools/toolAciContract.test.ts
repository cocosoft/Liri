/**
 * #1617：工具 ACI 契约样例套件（CI 随 bun test 执行）。
 *
 * 覆盖：
 * ① 完整内置工具面：描述、入参声明/必填/oneOf、模型可见出参 shape 均存在且一致；
 * ② 代表工具 file_edit：成功 patch、上下文未命中边界、非法 oneOf（主入口结构化拒绝）；
 * ③ 代表工具 plan：成功 create/list 出参结构、非法 action 拒绝。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileEditTool } from '@openliri/tool-workspace';
import { PlanTool } from '@openliri/tool-task';
import { createWorkflowTemplateManageTool } from '../../src/workspace/workflowTemplateManageTool';
import { TOOL_INPUT_INVALID_ERROR_CODE } from '@openliri/tool-base/utils/ToolUtils';
import { ToolFactory } from '../../src/tools/ToolFactory';
import {
  getAllBuiltinToolLoaders,
  loadTools,
} from '../../src/tools/utils/ToolManagerUtils';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { ToolUseContext } from '../../src/tools/types/ToolUseContext';

const dir = mkdtempSync(join(tmpdir(), 'tool-aci-contract-'));
const fileContext = {
  sessionId: 'aci-contract-session',
  options: { cwd: dir },
} as unknown as ToolUseContext;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('内置工具 ACI 契约（全量声明一致性）', () => {
  const tools = loadTools(new ToolFactory(), getAllBuiltinToolLoaders());

  it('所有内置工具：描述 / 入参 schema / oneOf / 出参 schema 声明齐全且一致', () => {
    expect(tools.length).toBeGreaterThan(50);
    const registry = new ToolRegistry();
    for (const tool of tools) registry.registerTool(tool);
    const schemaByName = new Map(
      registry.getToolSchemas().map((schema) => [schema.name, schema])
    );
    let runtimeShapeChecked = 0;

    for (const tool of tools) {
      const info = tool.getInfo();
      expect(info.description.trim().length).toBeGreaterThan(0);

      const outputSchema = info.outputJsonSchema ?? tool.outputJsonSchema;
      expect(outputSchema).toBeDefined();
      const rawOutputType = (outputSchema as { type?: unknown }).type;
      const outputTypes = Array.isArray(rawOutputType)
        ? rawOutputType
        : [rawOutputType];
      expect(outputTypes.length).toBeGreaterThan(0);
      for (const outputType of outputTypes) {
        expect(['object', 'array', 'string', 'number', 'boolean']).toContain(
          outputType
        );
      }
      if (outputTypes.includes('object')) {
        expect(
          typeof (outputSchema as { properties?: unknown }).properties
        ).toBe('object');
      }

      const schema = schemaByName.get(tool.name);
      expect(schema).toBeDefined();
      expect(schema!.output_schema).toEqual(outputSchema);
      const props = schema!.input_schema.properties;
      for (const param of info.params) {
        expect(props).toHaveProperty(param.name);
      }
      expect([...schema!.input_schema.required].sort()).toEqual(
        info.params
          .filter((param) => param.required)
          .map((param) => param.name)
          .sort()
      );
      const oneOf = info.oneOf ?? tool.oneOf;
      if (oneOf) {
        const projected = (
          schema!.input_schema as {
            oneOf?: Array<{ required: string[] }>;
          }
        ).oneOf;
        expect(projected).toEqual(
          oneOf.map((group) => ({ required: [...group] }))
        );
        for (const group of oneOf) {
          for (const name of group) {
            expect(props).toHaveProperty(name);
          }
        }
      }

      // 运行期 zod outputSchema 与模型可见 outputJsonSchema 顶层键集防漂移
      const runtimeOutput = (
        tool as {
          outputSchema?: { shape?: Record<string, unknown> };
        }
      ).outputSchema;
      const runtimeKeys =
        runtimeOutput?.shape && typeof runtimeOutput.shape === 'object'
          ? Object.keys(runtimeOutput.shape).sort()
          : null;
      if (
        runtimeKeys &&
        runtimeKeys.length > 0 &&
        outputTypes.includes('object')
      ) {
        const modelKeys = Object.keys(
          (outputSchema as { properties?: Record<string, unknown> })
            .properties ?? {}
        ).sort();
        expect(modelKeys).toEqual(runtimeKeys);
        runtimeShapeChecked++;
      }
    }
    expect(runtimeShapeChecked).toBeGreaterThan(0);
  });
});

describe('代表工具 ACI 样例：file_edit', () => {
  it('成功 patch → 上下文未命中边界 → 主入口非法入参结构化拒绝', async () => {
    const name = `aci-${Date.now()}.txt`;
    writeFileSync(join(dir, name), 'first\nold\nlast\n', 'utf-8');
    const tool = new FileEditTool();

    const ok = await tool.execute(
      {
        file_path: name,
        patch: '@@ -1,3 +1,3 @@\n first\n-old\n+NEW\n last\n',
      },
      fileContext
    );
    expect(ok.success).not.toBe(false);
    const data = ok.data as Record<string, unknown>;
    expect(typeof data.filePath).toBe('string');
    expect(typeof data.replaced).toBe('boolean');
    expect(data.replaced).toBe(true);
    expect(readFileSync(join(dir, name), 'utf-8')).toBe('first\nNEW\nlast\n');

    const mismatch = await tool.execute(
      {
        file_path: name,
        patch: '@@ -1,1 +1,1 @@\n-missing\n+new\n',
      },
      fileContext
    );
    expect(mismatch.success).toBe(false);
    expect(mismatch.failureKind).toBe('tool_error');
    expect(String(mismatch.error)).toContain('hunk');
    expect(readFileSync(join(dir, name), 'utf-8')).toBe('first\nNEW\nlast\n');

    const registry = new ToolRegistry();
    registry.registerTool(tool);
    const invalid = await registry.executeTool(
      { toolName: 'file_edit', input: { file_path: name } },
      {
        sessionId: 'aci-contract-session',
        policyContext: {
          userId: 'u',
          userRole: 'owner',
          sessionId: 'aci-contract-session',
        },
      } as never
    );
    expect(invalid.success).toBe(false);
    expect(invalid.failureKind).toBe('tool_error');
    expect(invalid.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
  });
});

describe('代表工具 ACI 样例：file_read / file_write / grep / glob', () => {
  const tools = new Map(
    loadTools(new ToolFactory(), getAllBuiltinToolLoaders()).map((tool) => [
      tool.name,
      tool,
    ])
  );

  it('file_write → file_read → grep/glob 往返', async () => {
    const name = `aci-roundtrip-${Date.now()}.txt`;
    const marker = 'ACI_ROUNDTRIP_MARKER';
    const writeResult = await tools
      .get('file_write')!
      .execute(
        { file_path: name, content: `line one\n${marker}\nline three\n` },
        fileContext
      );
    expect(writeResult.success).not.toBe(false);

    const readResult = await tools
      .get('file_read')!
      .execute({ file_path: name }, fileContext);
    expect(readResult.success).not.toBe(false);
    expect(JSON.stringify(readResult.data)).toContain(marker);

    const grepResult = await tools.get('grep')!.execute(
      {
        pattern: marker,
        searchPath: dir,
        outputMode: 'content',
        headLimit: 10,
      },
      fileContext
    );
    expect(grepResult.success).not.toBe(false);
    expect(JSON.stringify(grepResult.data)).toContain(marker);

    const globResult = await tools
      .get('glob')!
      .execute({ pattern: 'aci-roundtrip-*.txt', path: dir }, fileContext);
    expect(globResult.success).not.toBe(false);
    expect(JSON.stringify(globResult.data)).toContain(name);
  });

  it('缺必填参数在 ToolRegistry 统一返回 TOOL_INPUT_INVALID', async () => {
    const registry = new ToolRegistry();
    for (const name of ['file_read', 'file_write', 'grep', 'glob']) {
      registry.registerTool(tools.get(name)!);
    }
    for (const name of ['file_read', 'file_write', 'grep', 'glob']) {
      const result = await registry.executeTool({ toolName: name, input: {} }, {
        sessionId: 'aci-contract-session',
        policyContext: {
          userId: 'u',
          userRole: 'owner',
          sessionId: 'aci-contract-session',
        },
      } as never);
      expect(result.success).toBe(false);
      expect(result.failureKind).toBe('tool_error');
      expect(result.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
    }
  });
});

describe('代表工具 ACI 样例：plan', () => {
  it('create/list 成功出参结构与非法 action 拒绝', async () => {
    const tool = new PlanTool();
    const created = await tool.execute(
      {
        action: 'create',
        name: 'ACI plan',
        steps: [
          {
            id: 's1',
            name: 'Step 1',
            description: 'read',
            type: 'tool',
            params: {},
          },
        ],
      },
      {} as never
    );
    expect(created.success).not.toBe(false);
    const createdData = created.data as {
      success?: boolean;
      plan?: { id?: string; name?: string; status?: string };
    };
    expect(createdData.success).toBe(true);
    expect(createdData.plan).toMatchObject({
      name: 'ACI plan',
      status: 'draft',
    });
    expect(typeof createdData.plan?.id).toBe('string');

    const listed = await tool.execute({ action: 'list' }, {} as never);
    const listedData = listed.data as {
      success?: boolean;
      plans?: Array<{ id?: string }>;
    };
    expect(listedData.success).toBe(true);
    expect(Array.isArray(listedData.plans)).toBe(true);
    expect(listedData.plans?.length).toBeGreaterThan(0);

    const bad = await tool.execute({ action: 'bogus' as never }, {} as never);
    expect(bad.success).toBe(false);
    expect(bad.failureKind).toBe('tool_error');
  });
});

describe('代表工具 ACI 样例：bash / agent / workflow:manage-template', () => {
  const tools = new Map(
    loadTools(new ToolFactory(), getAllBuiltinToolLoaders()).map((tool) => [
      tool.name,
      tool,
    ])
  );

  it('bash：缺必填 command 经主入口结构化拒绝，出参 schema 已声明', async () => {
    const tool = tools.get('bash')!;
    expect(tool).toBeDefined();
    const outputSchema =
      tool.getInfo().outputJsonSchema ?? tool.outputJsonSchema;
    expect(outputSchema).toBeDefined();
    const registry = new ToolRegistry();
    registry.registerTool(tool);
    const result = await registry.executeTool({ toolName: 'bash', input: {} }, {
      sessionId: 'aci-bash',
      policyContext: { userId: 'u', userRole: 'owner', sessionId: 'aci-bash' },
    } as never);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(result.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
  });

  it('agent：声明入参/出参 schema，缺必填参数结构化拒绝', async () => {
    const tool = tools.get('agent')!;
    expect(tool).toBeDefined();
    expect(tool.getInfo().params.length).toBeGreaterThan(0);
    const outputSchema =
      tool.getInfo().outputJsonSchema ?? tool.outputJsonSchema;
    expect(outputSchema).toBeDefined();
    const registry = new ToolRegistry();
    registry.registerTool(tool);
    const result = await registry.executeTool(
      { toolName: 'agent', input: {} },
      {
        sessionId: 'aci-agent',
        policyContext: {
          userId: 'u',
          userRole: 'owner',
          sessionId: 'aci-agent',
        },
      } as never
    );
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('tool_error');
    expect(result.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
  });

  it('workflow:manage-template：list 成功样例 + 缺 action 非法输入拒绝', async () => {
    const tool = createWorkflowTemplateManageTool({
      list: async () => [],
      get: async () => null,
      upsert: async (template) => template,
      updateIfUnchanged: async () => true,
      remove: async () => true,
    });
    const ok = await tool.execute({ action: 'list' }, {
      sessionId: 'aci-workflow',
    } as never);
    expect(ok.success).not.toBe(false);
    expect(Array.isArray((ok.data as { templates?: unknown }).templates)).toBe(
      true
    );

    const registry = new ToolRegistry();
    registry.registerTool(tool);
    const invalid = await registry.executeTool(
      { toolName: 'workflow:manage-template', input: {} },
      {
        sessionId: 'aci-workflow',
        policyContext: {
          userId: 'u',
          userRole: 'owner',
          sessionId: 'aci-workflow',
        },
      } as never
    );
    expect(invalid.success).toBe(false);
    expect(invalid.failureKind).toBe('tool_error');
    expect(invalid.metadata?.errorCode).toBe(TOOL_INPUT_INVALID_ERROR_CODE);
  });
});
