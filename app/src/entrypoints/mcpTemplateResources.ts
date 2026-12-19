/**
 * Liri MCP Server 的文档模板资源注册（OFF-20）
 *
 * 把内置文档模板以 MCP Resource 暴露给 MCP 客户端：
 * - `resources/list` 返回 `office:template:<name>` 条目（来自 TemplateMarketplace）；
 * - `resources/read` 返回模板源文件（Handlebars 文本），未知 URI 由 marketplace 抛结构化错误。
 */
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListResourcesRequestSchema,
  type ListResourcesResult,
  ReadResourceRequestSchema,
  type ReadResourceResult,
} from '@modelcontextprotocol/sdk/types.js';
import { TemplateEngine } from '@openliri/office/doc/template/TemplateEngine';
import { TemplateMarketplace } from '@openliri/office/doc/template/TemplateMarketplace';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('entrypoints:mcp');

/** 在 Liri MCP Server 上注册模板资源处理器（默认装配一份内置模板引擎/市场） */
export function registerTemplateResourceHandlers(
  server: McpServer,
  marketplace: TemplateMarketplace = new TemplateMarketplace(
    new TemplateEngine()
  )
): void {
  server.setRequestHandler(
    ListResourcesRequestSchema,
    async (): Promise<ListResourcesResult> => {
      try {
        return { resources: marketplace.listResources() };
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
      const resource = marketplace.readResource(uri);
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
