/**
 * T3/T4：Liri office pack 集成回归（MCP Server 实现已迁至 openliri/liri-office-mcp）。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { ToolFactory } from '../../src/tools/ToolFactory';
import {
  getAllBuiltinToolLoaders,
  loadTools,
} from '../../src/tools/utils/ToolManagerUtils';
import { capabilityPackRegistry } from '../../src/tools/packs/CapabilityPackRegistry';
import { getRuntimeToolMeta } from '../../src/tools/runtimeToolMeta';
import { getToolRegistry } from '../../src/tools/ToolRegistry';

afterEach(async () => {
  for (const id of capabilityPackRegistry.listLoaded()) {
    await capabilityPackRegistry.unload(id);
  }
});

describe('office pack 集成（T3/T4）', () => {
  it('Liri office pack 在 MCP 不可用时降级内置 fallback，并保留风险元数据', async () => {
    const previousCommand = process.env['LIRI_OFFICE_MCP_COMMAND'];
    const previousAuto = process.env['LIRI_OFFICE_MCP_AUTOSTART'];
    delete process.env['LIRI_OFFICE_MCP_COMMAND'];
    delete process.env['LIRI_OFFICE_MCP_AUTOSTART'];
    try {
      expect(await capabilityPackRegistry.load('office-doc')).toBe(true);
      for (const name of [
        'doc_generate',
        'pdf',
        'file_convert',
        'office:edit',
      ]) {
        expect(getToolRegistry().getTool(name)).toBeDefined();
      }
      expect(getRuntimeToolMeta('doc_generate')?.pack).toBe('office-doc');
      expect(getRuntimeToolMeta('doc_generate')?.riskClass).toBe('write');
    } finally {
      if (previousCommand === undefined)
        delete process.env['LIRI_OFFICE_MCP_COMMAND'];
      else process.env['LIRI_OFFICE_MCP_COMMAND'] = previousCommand;
      if (previousAuto === undefined)
        delete process.env['LIRI_OFFICE_MCP_AUTOSTART'];
      else process.env['LIRI_OFFICE_MCP_AUTOSTART'] = previousAuto;
    }
  });

  it('内置 fallback 工具仍在全量声明面中（供生成器/门禁）', () => {
    const names = loadTools(new ToolFactory(), getAllBuiltinToolLoaders()).map(
      (t) => t.name
    );
    expect(names).toContain('doc_generate');
    expect(names).toContain('pdf');
    expect(names).toContain('file_convert');
  });
});
