/**
 * `workflow:run-template` 可达性收口（2026-11-29）
 *
 * 背景：11-26 盘点 §10.3 —— Provider 与工具原先**只在** `BootPipelineIntegrator` Phase 5
 * 注册，而该管道未被生产启动接线 ⇒ 工具运行期不可达、`/v1/tools` 无此名。
 *
 * 覆盖：
 * ① 两段一起接入（Provider + 工具），返回值如实透传；
 * ② 任一段失败不阻断另一段（与 Phase 5 原设计一致）；
 * ③ 启动链回归锁：生产 bootstrap（`entrypoints/init.ts`）必须调用同一入口
 *    （避免"实现还在、接线又丢"）。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  WORKFLOW_TEMPLATE_TOOL_NAME,
  createWorkflowTemplateTool,
  registerWorkflowTemplateDomain,
  registerWorkflowTemplateTool,
} from '../../src/workspace/workflowTemplateTool';
import {
  getRuntimeToolMeta,
  unregisterRuntimeToolMeta,
} from '../../src/tools/runtimeToolMeta';
import { getToolRegistry } from '../../src/tools/ToolRegistry';
import { resolveToolVisibilityReport } from '../../src/tools/toolVisibilityReport';

describe('registerWorkflowTemplateDomain', () => {
  it('两段都注册 ⇒ provider=true / tool=true', async () => {
    const calls: string[] = [];
    const result = await registerWorkflowTemplateDomain({
      registerProvider: async () => {
        calls.push('provider');
        return true;
      },
      registerTool: () => {
        calls.push('tool');
        return true;
      },
    });

    expect(result).toEqual({ provider: true, tool: true });
    expect(calls).toEqual(['provider', 'tool']);
  });

  it('幂等结果如实透传（已存在 ⇒ false，不算失败）', async () => {
    const result = await registerWorkflowTemplateDomain({
      registerProvider: async () => false,
      registerTool: () => false,
    });
    expect(result).toEqual({ provider: false, tool: false });
  });

  it('Provider 失败 ⇒ 工具仍注册（不互相阻断）', async () => {
    const result = await registerWorkflowTemplateDomain({
      registerProvider: async () => {
        throw new Error('seam down');
      },
      registerTool: () => true,
    });
    expect(result).toEqual({ provider: false, tool: true });
  });

  it('工具注册失败 ⇒ Provider 结果保留（不互相阻断）', async () => {
    const result = await registerWorkflowTemplateDomain({
      registerProvider: async () => true,
      registerTool: () => {
        throw new Error('registry locked');
      },
    });
    expect(result).toEqual({ provider: true, tool: false });
  });
});

describe('治理声明（2026-12-02 复核）', () => {
  it('按动作分档：list=只读 / run=写（此前恒 write、risk undeclared）', () => {
    const tool = createWorkflowTemplateTool({
      listRunnableTemplates: () => [],
      runTemplate: async () => ({ result: {} as never }),
    });
    expect(tool.riskClassFor!({ action: 'list' })).toBe('read');
    expect(tool.isReadOnly!({ action: 'list' })).toBe(true);
    expect(tool.riskClassFor!({ action: 'run' })).toBe('write');
    expect(tool.isReadOnly!({ action: 'run' })).toBe(false);
  });

  it('注册后登记 RuntimeToolMeta ⇒ 可见性报表可见且风险已声明', () => {
    // 测试隔离：本用例会真实注册工具；若此前不存在，结束后一并注销，避免污染其他用例的工具计数。
    const registry = getToolRegistry();
    const existed = Boolean(registry.getTool(WORKFLOW_TEMPLATE_TOOL_NAME));
    registerWorkflowTemplateTool();
    try {
      expect(getRuntimeToolMeta(WORKFLOW_TEMPLATE_TOOL_NAME)?.riskClass).toBe(
        'write'
      );
      expect(
        getRuntimeToolMeta(WORKFLOW_TEMPLATE_TOOL_NAME)?.riskPerAction
      ).toBe(true);
      const row = resolveToolVisibilityReport({ taskType: 'chat' }).find(
        (r) => r.name === WORKFLOW_TEMPLATE_TOOL_NAME
      );
      expect(row).toBeDefined();
      expect(row!.registration).toBe('registered');
      expect(row!.risk).toBe('medium');
      expect(row!.riskPerAction).toBe(true);
    } finally {
      unregisterRuntimeToolMeta(WORKFLOW_TEMPLATE_TOOL_NAME);
      if (!existed) registry.unregisterTool(WORKFLOW_TEMPLATE_TOOL_NAME);
    }
  });
});

describe('启动链回归锁（可达性）', () => {
  it('生产 bootstrap 与 benchmark 管道都经同一入口接入', () => {
    const read = (relative: string): string =>
      readFileSync(resolve(import.meta.dir, relative), 'utf-8');

    expect(read('../../src/entrypoints/init.ts')).toContain(
      'registerWorkflowTemplateDomain('
    );
    expect(
      read('../../src/bootstrap/pipeline/BootPipelineIntegrator.ts')
    ).toContain('registerWorkflowTemplateDomain(');
  });
});
