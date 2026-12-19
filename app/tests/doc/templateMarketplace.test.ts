/**
 * 模板市场（OFF-20）：内置文档模板作为 MCP Resource 暴露 + 模板读取/搜索/安装校验
 */
import { describe, expect, it } from 'bun:test';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  TemplateEngine,
  BUILTIN_TEMPLATES,
} from '@openliri/office/doc/template/TemplateEngine';
import {
  TemplateMarketplace,
  TEMPLATE_RESOURCE_URI_PREFIX,
  type TemplateResource,
} from '@openliri/office/doc/template/TemplateMarketplace';
import { registerTemplateResourceHandlers } from '../../src/entrypoints/mcpTemplateResources.js';

function makeMarketplace(): {
  engine: TemplateEngine;
  marketplace: TemplateMarketplace;
} {
  const engine = new TemplateEngine();
  return { engine, marketplace: new TemplateMarketplace(engine) };
}

describe('TemplateMarketplace · 模板资源目录与读取', () => {
  it('registerBuiltinTemplates 真实校验资源；listResources 列出全部可读内置模板', () => {
    const { marketplace } = makeMarketplace();
    marketplace.registerBuiltinTemplates();
    const resources = marketplace.listResources();
    expect(resources.length).toBe(BUILTIN_TEMPLATES.length);
    for (const meta of BUILTIN_TEMPLATES) {
      const uri = TemplateMarketplace.resourceUri(meta);
      expect(uri.startsWith(TEMPLATE_RESOURCE_URI_PREFIX)).toBe(true);
      const resource = resources.find((r) => r.uri === uri) as
        | TemplateResource
        | undefined;
      expect(resource).toBeDefined();
      expect(resource!.mimeType).toBe('text/plain');
      expect(resource!.name.length).toBeGreaterThan(0);
      expect(resource!.description).toContain(meta.name);
    }
  });

  it('readResource 按 URI 返回模板源文件原文；未知/非法 URI 抛结构化错误', () => {
    const { engine, marketplace } = makeMarketplace();
    const uri = TemplateMarketplace.resourceUri({ name: 'weekly-report' });
    const resource = marketplace.readResource(uri);
    expect(resource.uri).toBe(uri);
    expect(resource.mimeType).toBe('text/plain');
    expect(resource.text).toContain('周报');
    expect(resource.text).toBe(engine.getTemplateSource('weekly-report')!);

    expect(() => marketplace.readResource('not-a-template-uri')).toThrow();
    let caught: unknown;
    try {
      marketplace.readResource(
        `${TEMPLATE_RESOURCE_URI_PREFIX}no-such-template`
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({ code: 'DOC_TEMPLATE_RESOURCE_NOT_FOUND' });
  });

  it('search 命中内置模板；install 校验存在并幂等注册，未知模板拒绝', async () => {
    const { marketplace } = makeMarketplace();
    const hits = await TemplateMarketplace.search('周报');
    expect(hits.map((t) => t.name)).toContain('weekly-report');

    const meta = await marketplace.install('prd');
    expect(meta.name).toBe('prd');
    expect(marketplace.installedCount).toBe(BUILTIN_TEMPLATES.length);

    await expect(marketplace.install('no-such-template')).rejects.toMatchObject(
      {
        code: 'DOC_TEMPLATE_RESOURCE_NOT_FOUND',
      }
    );
  });
});

describe('Liri MCP Server · 模板资源协议层（resources/list + resources/read）', () => {
  it('MCP Client 可列出并读取 office:template:* 资源', async () => {
    const server = new McpServer(
      { name: 'liri-test', version: '1.0.0' },
      { capabilities: { resources: {} } }
    );
    registerTemplateResourceHandlers(server);
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const listed = await client.listResources();
      expect(listed.resources.length).toBe(BUILTIN_TEMPLATES.length);
      expect(listed.resources.map((r) => r.uri)).toContain(
        'office:template:weekly-report'
      );

      const read = await client.readResource({
        uri: 'office:template:weekly-report',
      });
      const first = read.contents[0] as {
        uri?: string;
        mimeType?: string;
        text?: string;
      };
      expect(first.uri).toBe('office:template:weekly-report');
      expect(first.mimeType).toBe('text/plain');
      expect(first.text ?? '').toContain('周报');

      await expect(
        client.readResource({ uri: 'office:template:no-such-template' })
      ).rejects.toThrow();
    } finally {
      await client.close();
      await server.close();
    }
  });
});
