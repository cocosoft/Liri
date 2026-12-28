/**
 * #1617：内置工具加载期 fail-loud —— 缺 outputJsonSchema 直接拒绝加载。
 */
import { describe, expect, it } from 'bun:test';
import { ToolFactory } from '../../src/tools/ToolFactory';
import {
  getAllBuiltinToolLoaders,
  loadTools,
} from '../../src/tools/utils/ToolManagerUtils';
import { ToolRegistry } from '../../src/tools/ToolRegistry';
import type { Tool } from '../../src/tools/types/Tool';

function fakeTool(name: string, outputJsonSchema?: Record<string, unknown>): Tool {
  return {
    name,
    description: 'probe',
    params: [],
    outputJsonSchema,
    getInfo: () => ({
      name,
      description: 'probe',
      params: [],
      outputJsonSchema,
    }),
  } as unknown as Tool;
}

describe('loadTools 出参 schema fail-loud', () => {
  it('缺少 outputJsonSchema ⇒ 抛出显式错误', () => {
    expect(() =>
      loadTools(new ToolFactory(), [() => fakeTool('bad_probe_tool')])
    ).toThrow(/outputJsonSchema/);
    expect(() =>
      loadTools(new ToolFactory(), [() => fakeTool('bad_probe_tool')])
    ).toThrow(/bad_probe_tool/);
  });

  it('动态注册 opt-in strictOutputSchema：缺失拒绝且不落注册表，已声明可注册', () => {
    const registry = new ToolRegistry();
    expect(() =>
      registry.registerTool(fakeTool('bad_probe_tool'), {
        strictOutputSchema: true,
      })
    ).toThrow(/outputJsonSchema/);
    expect(registry.getTool('bad_probe_tool')).toBeUndefined();

    expect(() =>
      registry.registerTool(
        fakeTool('ok_probe_tool', { type: 'string' }),
        { strictOutputSchema: true }
      )
    ).not.toThrow();
    expect(registry.getTool('ok_probe_tool')).toBeDefined();

    // 默认兼容路径仍允许无 schema 的动态桩工具
    expect(() => registry.registerTool(fakeTool('compat_probe_tool'))).not.toThrow();
  });

  it('已声明 outputJsonSchema ⇒ 正常加载；真实内置工具全部通过', () => {
    expect(
      loadTools(new ToolFactory(), [
        () => fakeTool('ok_probe_tool', { type: 'string' }),
      ])
    ).toHaveLength(1);
    const builtins = loadTools(
      new ToolFactory(),
      getAllBuiltinToolLoaders()
    );
    expect(builtins.length).toBeGreaterThan(50);
  });
});
