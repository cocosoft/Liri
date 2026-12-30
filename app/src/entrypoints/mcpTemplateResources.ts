/**
 * Liri MCP Server 的文档模板资源注册（OFF-20）
 *
 * 把内置文档模板以 MCP Resource 暴露给 MCP 客户端：
 * - `resources/list` 返回 `office:template:<name>` 条目（来自 TemplateMarketplace）；
 * - `resources/read` 返回模板源文件（Handlebars 文本），未知 URI 由 marketplace 抛结构化错误。
 *
 * T6：默认构建通过 DROP_OFFICE 裁剪模板实现；资源 handler 仍注册，但返回空列表/不可用错误。
 */
import { feature as buildFeature } from 'bun:bundle';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListResourcesRequestSchema,
  type ListResourcesResult,
  ReadResourceRequestSchema,
  type ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('entrypoints:mcp');

interface TemplateResource {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

interface TemplateMarketplaceLike {
  listResources(): TemplateResource[];
  readResource(uri: string): { uri: string; mimeType: string; text: string };
}

type McpResource = {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
};

let defaultMarketplacePromise: Promise<TemplateMarketplaceLike | null> | null =
  null;

function loadDefaultMarketplace(): Promise<TemplateMarketplaceLike | null> {
  if (!defaultMarketplacePromise) {
    defaultMarketplacePromise = (async () => {
      const engineModule = buildFeature('DROP_OFFICE')
        ? null
        : await import('@openliri/office/doc/template/TemplateEngine');
      const marketplaceModule = buildFeature('DROP_OFFICE')
        ? null
        : await import('@openliri/office/doc/template/TemplateMarketplace');
      if (!engineModule || !marketplaceModule) return null;
      return new marketplaceModule.TemplateMarketplace(
        new engineModule.TemplateEngine()
      ) as unknown as TemplateMarketplaceLike;
    })();
  }
  return defaultMarketplacePromise;
}

/** 在 Liri MCP Server 上注册模板资源处理器（默认按需装配内置模板引擎/市场） */
export function registerTemplateResourceHandlers(
  server: McpServer,
  marketplace?: TemplateMarketplaceLike
): void {
  const resolveMarketplace = (): Promise<TemplateMarketplaceLike | null> =>
    marketplace ? Promise.resolve(marketplace) : loadDefaultMarketplace();

  server.setRequestHandler(
    ListResourcesRequestSchema,
    async (): Promise<ListResourcesResult> => {
      try {
        const resolved = await resolveMarketplace();
        if (!resolved) return { resources: [] };
        return {
          resources: resolved
            .listResources()
            .map((resource) => resource as McpResource),
        };
      } catch (error) {
        const e = error instanceof Error ? error : new Error(String(error));
        logger.error('Error in ListResources handler', { error: e });
        return { resources: [] };
      }
    }
  );

  server.setRequestHandler(
    ReadResourceRequestSchema,
    async ({ params: { uri } }): Promise<ReadResourceResult> => {
      const resolved = await resolveMarketplace();
      if (!resolved) {
        throw new Error('office-doc pack is not included in this build');
      }
      const resource = resolved.readResource(uri);
      return {
        contents: [
          {
            uri: resource.uri,
            mimeType: resource.mimeType,
            text: resource.text,
          },
        ],
      };
    }
  );
}
