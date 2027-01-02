/**
 * B1：Liri browser 能力包的 MCP 优先桥接（browser-mcp）。
 *
 * 未配置/连接失败/超时返回 null，由宿主继续使用内置 `@openliri/tool-browser` fallback。
 * 权限、审批、profile、凭据与沙箱仍由宿主 ToolRegistry / 权限链决定。
 */

import { readFileSync, unlinkSync } from 'node:fs';

import { analyzeImageBuffer } from '@openliri/tool-runtime';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import type { SerializedTool } from '@openliri/mcp/types';
import type { Tool } from '@openliri/infra/utils/toolContract';
import {
  buildStdioMcpConfig,
  connectConfiguredMcpServer,
  createMcpToolAdapter,
  resolveConfiguredMcpConfig,
  type McpBridgeResult,
} from './mcpBridgeCommon';

export const BROWSER_MCP_SERVER_NAME = 'browser-mcp';

const BROWSER_MCP_READ_ONLY_TOOLS = new Set(['browser_vision']);

export type BrowserMcpBridgeResult = McpBridgeResult;

function defaultBrowserMcpConfig() {
  return buildStdioMcpConfig({
    bridge: 'browser',
    packageSpecifier: '@openliri/browser-mcp/server',
    devRepo: {
      repo: 'liri-browser-mcp',
      entry: 'packages/browser-mcp/src/server.ts',
    },
    commandEnvNames: ['LIRI_BROWSER_MCP_COMMAND'],
    argsEnvNames: ['LIRI_BROWSER_MCP_ARGS'],
    autoStartEnvNames: ['LIRI_BROWSER_MCP_AUTOSTART'],
    forwardEnvNames: [
      'BROWSER_MCP_WORKSPACE_ROOT',
      'BROWSER_MCP_ARTIFACTS_DIR',
      'BROWSER_ALLOWED_DOMAINS',
      'BROWSER_ALLOW_PRIVATE',
      'BROWSER_ALLOW_LOCAL_FILES',
      'BROWSER_LOCAL_FILE_ROOTS',
      'BROWSER_HEADLESS',
      'BROWSER_TIMEOUT_MS',
    ],
  });
}

function createAdapter(
  toolData: SerializedTool,
  getClient: () => unknown
): Tool {
  return createMcpToolAdapter(toolData, getClient, {
    serverName: BROWSER_MCP_SERVER_NAME,
    readOnlyTools: BROWSER_MCP_READ_ONLY_TOOLS,
  });
}

/**
 * 给内置 browser 工具套一层懒加载 MCP 代理：配置了 browser-mcp 时优先走 MCP，
 * 未配置/连接失败/无工具时回退内置 BrowserTool；Tool 元数据与名称保持不变。
 */
export function wrapBrowserToolWithMcpFallback(builtinTool: Tool): Tool {
  let mcpPromise: Promise<BrowserMcpBridgeResult | null> | null = null;
  const resolveMcpTool = async (): Promise<Tool | null> => {
    if (!mcpPromise) mcpPromise = tryLoadBrowserMcpTools();
    const result = await mcpPromise;
    return (
      result?.tools.find((tool) => tool.name === TOOL_NAME_CONSTANTS.browser) ??
      null
    );
  };
  return new Proxy(builtinTool, {
    get(target, prop, receiver) {
      if (prop === 'execute') {
        return async (...args: unknown[]) => {
          const mcpTool = await resolveMcpTool();
          if (mcpTool) {
            return mcpTool.execute(...(args as [never, never, never]));
          }
          return target.execute(...(args as [never, never, never]));
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * browser_vision 的 MCP 优先代理：MCP Server 只负责截图 artifact，宿主用既有
 * analyzeImageBuffer 完成视觉模型分析（模型/凭据仍由宿主持有）。
 */
export function wrapBrowserVisionToolWithMcpFallback(builtinTool: Tool): Tool {
  let mcpPromise: Promise<BrowserMcpBridgeResult | null> | null = null;
  const resolveMcpTool = async (): Promise<Tool | null> => {
    if (!mcpPromise) mcpPromise = tryLoadBrowserMcpTools();
    const result = await mcpPromise;
    return (
      result?.tools.find(
        (tool) => tool.name === TOOL_NAME_CONSTANTS.browser_vision
      ) ?? null
    );
  };
  return new Proxy(builtinTool, {
    get(target, prop, receiver) {
      if (prop === 'execute') {
        return async (
          input: Record<string, unknown>,
          context: unknown,
          ...rest: unknown[]
        ) => {
          const mcpTool = await resolveMcpTool();
          if (!mcpTool) {
            return target.execute(
              input as never,
              context as never,
              ...(rest as [never])
            );
          }
          const start = Date.now();
          const prompt =
            typeof input['prompt'] === 'string' && input['prompt'].trim()
              ? input['prompt']
              : 'Describe this webpage in detail';
          const mcpResult = (await mcpTool.execute(
            input as never,
            context as never
          )) as {
            success?: boolean;
            error?: string;
            output?: string;
            metadata?: { failureKind?: string };
          };
          if (mcpResult.success === false) {
            return {
              success: false,
              data: null,
              error: mcpResult.error ?? 'browser_vision MCP 调用失败',
              failureKind: mcpResult.metadata?.failureKind ?? 'tool_error',
            };
          }
          let screenshotPath: string | undefined;
          try {
            const text = mcpResult.output ?? '';
            const payload = JSON.parse(text) as {
              data?: { screenshotPath?: string };
            };
            screenshotPath = payload.data?.screenshotPath;
          } catch {
            // @ignore-catch — 响应非 JSON 时按缺失截图处理
          }
          if (!screenshotPath) {
            return {
              success: false,
              data: null,
              error: 'browser_vision MCP 未返回 screenshotPath',
              failureKind: 'env_unavailable',
            };
          }
          try {
            const buffer = readFileSync(screenshotPath);
            const analysisResult = await analyzeImageBuffer({
              imageBuffer: buffer,
              mimeType: 'image/jpeg',
              prompt,
              maxTokens: 1024,
            });
            if (input['returnScreenshot'] === false) {
              try {
                unlinkSync(screenshotPath);
              } catch {
                // @ignore-catch — 清理失败不影响分析结果
              }
            }
            return {
              success: true,
              data: {
                analysis: analysisResult.text,
                ...(input['returnScreenshot'] !== false
                  ? { screenshotPath }
                  : {}),
                durationMs: Date.now() - start,
                prompt,
              },
            };
          } catch (error) {
            return {
              success: false,
              data: null,
              error: `browser_vision 宿主分析失败: ${
                error instanceof Error ? error.message : String(error)
              }`,
              failureKind: 'tool_error',
            };
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export async function tryLoadBrowserMcpTools(): Promise<BrowserMcpBridgeResult | null> {
  try {
    const config = await resolveConfiguredMcpConfig(
      BROWSER_MCP_SERVER_NAME,
      defaultBrowserMcpConfig
    );
    const connection = await connectConfiguredMcpServer(
      BROWSER_MCP_SERVER_NAME,
      config
    );
    if (!connection) return null;
    return {
      tools: connection.tools.map((toolData) =>
        createAdapter(toolData, () => connection.client)
      ),
      cleanup: connection.cleanup,
    };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时由调用方降级到内置 tool-browser
    return null;
  }
}
