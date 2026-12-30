/**
 * T3：office-mcp stdio server 与 Liri office pack 接入。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createOfficeMcpServer } from '@openliri/office-mcp/server';
import {
  executeOfficeMcpTool,
  getOfficeMcpToolDefinitions,
  OFFICE_MCP_TOOL_NAMES,
} from '@openliri/office-mcp/tools';
import {
  OFFICE_MCP_PROMPTS,
  OFFICE_MCP_RESOURCES,
  buildOfficePrompt,
  readOfficeResource,
} from '@openliri/office-mcp/content';
import { ToolFactory } from '../../src/tools/ToolFactory';
import {
  getAllBuiltinToolLoaders,
  loadTools,
} from '../../src/tools/utils/ToolManagerUtils';
import { capabilityPackRegistry } from '../../src/tools/packs/CapabilityPackRegistry';
import { getRuntimeToolMeta } from '../../src/tools/runtimeToolMeta';
import { getToolRegistry } from '../../src/tools/ToolRegistry';

const tempDirs: string[] = [];

function contentText(result: { content?: unknown }): string {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  if (first && typeof first === 'object' && 'text' in first) {
    return String((first as { text?: unknown }).text ?? '');
  }
  return '';
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const id of capabilityPackRegistry.listLoaded()) {
    await capabilityPackRegistry.unload(id);
  }
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('office-mcp server（T3）', () => {
  it('暴露 doc_generate / office_edit / pdf / file_convert / document_render，描述受预算约束', () => {
    const defs = getOfficeMcpToolDefinitions();
    expect(defs.map((d) => d.name)).toEqual([...OFFICE_MCP_TOOL_NAMES]);
    for (const def of defs) {
      expect(def.description?.length ?? 0).toBeLessThanOrEqual(800);
      expect(def.inputSchema.type).toBe('object');
      expect(typeof def.inputSchema.properties).toBe('object');
    }
    expect(typeof createOfficeMcpServer).toBe('function');
  });

  it('resources / prompts 可独立读取且不依赖 app 模块', () => {
    expect(OFFICE_MCP_RESOURCES.length).toBeGreaterThan(0);
    expect(OFFICE_MCP_PROMPTS.map((p) => p.name)).toEqual([
      'office-edit',
      'office-render',
    ]);
    for (const resource of OFFICE_MCP_RESOURCES) {
      expect(readOfficeResource(resource.uri)).toBeTruthy();
    }
    expect(buildOfficePrompt('office-edit', { file_path: 'a.docx' })).toContain(
      'a.docx'
    );
    expect(readOfficeResource('office://missing')).toBeNull();
  });

  it('拒绝越界绝对路径（结构化 workspace_escape，不写任意路径）', async () => {
    const dir = makeTempDir('office-mcp-escape-');
    const result = await executeOfficeMcpTool(
      'file_convert',
      { file_path: join(tmpdir(), 'outside-workspace.docx') },
      { workspaceRoot: dir }
    );
    expect(result.isError).toBe(true);
    const payload = JSON.parse(contentText(result)) as {
      failureKind?: string;
    };
    expect(payload.failureKind).toBe('workspace_escape');
  });

  it('doc_generate 输出落到工作区 artifact 路径，不返回 base64', async () => {
    const dir = makeTempDir('office-mcp-doc-');
    const result = await executeOfficeMcpTool(
      'doc_generate',
      { title: 'MCP Doc', content: '# Hello\nMCP', type: 'docx' },
      { workspaceRoot: dir }
    );
    expect(result.isError).not.toBe(true);
    const text = contentText(result);
    const payload = JSON.parse(text) as {
      ok: boolean;
      data?: { filePath?: string };
      artifacts?: string[];
    };
    expect(payload.ok).toBe(true);
    expect(payload.data?.filePath).toBeDefined();
    expect(existsSync(payload.data!.filePath!)).toBe(true);
    expect(payload.data!.filePath!.startsWith(dir)).toBe(true);
    expect(text).not.toContain('base64');
  });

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
