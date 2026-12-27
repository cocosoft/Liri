/**
 * mcp-marketplace-handlers.ts — MCP Marketplace HTTP 处理器（从 LocalHTTPService 提取）
 */

import type http from 'http';
import { sendApiError, sendError, readRequestBody } from './handler-utils';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import type {
  RegistryType,
  ServerInstallConfig,
  ThirdPartyRegistry,
} from '@openliri/mcp';
import { LOCAL_SERVICE_HOST } from '@openliri/kernel';

const logger = getLogger('infra:http:mcp-marketplace');

function decodePathParam(raw: string, res: http.ServerResponse): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    sendApiError(res, {
      status: 400,
      code: 'invalid_mcp_id',
      message: 'MCP 标识编码非法',
    });
    return null;
  }
}

type ParsedServerConfigResult =
  | {
      ok: true;
      name: string;
      config: ServerInstallConfig;
      meta: { title: string; description?: string };
    }
  | { ok: false; message: string };

function parseStringRecord(
  value: unknown,
  field: string
):
  | { ok: true; value: Record<string, string> }
  | { ok: false; message: string } {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: `${field} 必须是字符串键值对象` };
  }
  const record: Record<string, string> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item !== 'string') {
      return { ok: false, message: `${field} 必须是字符串键值对象` };
    }
    record[key] = item;
  }
  return { ok: true, value: record };
}

function parseMcpServerBody(
  body: unknown,
  fixedName?: string
): ParsedServerConfigResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, message: '请求体必须是 JSON 对象' };
  }
  const record = body as Record<string, unknown>;
  const name =
    fixedName ?? (typeof record.name === 'string' ? record.name.trim() : '');
  if (!name) return { ok: false, message: 'name 不能为空' };

  const transportRaw = record.transport ?? record.type;
  if (transportRaw !== 'stdio' && transportRaw !== 'http') {
    return { ok: false, message: 'transport 必须是 stdio 或 http' };
  }
  const title =
    typeof record.title === 'string' && record.title.trim()
      ? record.title.trim()
      : name;
  const description =
    typeof record.description === 'string' ? record.description : undefined;
  const meta = {
    title,
    ...(description !== undefined ? { description } : {}),
  };

  if (transportRaw === 'http') {
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!url) return { ok: false, message: 'http 传输必须提供 url' };
    try {
      const parsedUrl = new URL(url);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return { ok: false, message: 'url 仅支持 http/https' };
      }
    } catch {
      return { ok: false, message: 'url 格式无效' };
    }
    const headers = parseStringRecord(record.headers, 'headers');
    if (!headers.ok) return headers;
    return {
      ok: true,
      name,
      config: {
        name,
        type: 'http',
        url,
        headers: headers.value,
        command: '',
        args: [],
        env: {},
      },
      meta,
    };
  }

  const command =
    typeof record.command === 'string' ? record.command.trim() : '';
  if (!command) return { ok: false, message: 'stdio 传输必须提供 command' };
  if (
    record.args !== undefined &&
    (!Array.isArray(record.args) ||
      record.args.some((arg) => typeof arg !== 'string'))
  ) {
    return { ok: false, message: 'args 必须是字符串数组' };
  }
  const env = parseStringRecord(record.env, 'env');
  if (!env.ok) return env;
  return {
    ok: true,
    name,
    config: {
      name,
      type: 'stdio',
      command,
      args: Array.isArray(record.args) ? ([...record.args] as string[]) : [],
      env: env.value,
    },
    meta,
  };
}

/**
 * 处理 MCP 市场搜索请求 GET /v1/mcp/marketplace/search?query=xx&category=xx
 */
export async function handleMCPMarketplaceSearch(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const parsedUrl = new URL(
      req.url!,
      `http://${req.headers.host || LOCAL_SERVICE_HOST}`
    );
    const query = parsedUrl.searchParams.get('query') || '';
    const category = parsedUrl.searchParams.get('category') || undefined;
    const registry =
      (parsedUrl.searchParams.get('registry') as RegistryType) || undefined;
    const sourceRegistry =
      (parsedUrl.searchParams.get('sourceRegistry') as ThirdPartyRegistry) ||
      undefined;

    const { mcpSystem } = await import('@openliri/mcp');

    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    const results = await mcpSystem.marketplace.search({
      query,
      category,
      registry,
      sourceRegistry,
    });

    if (!results || !Array.isArray(results)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify([]));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(results));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'mcp_marketplace_search',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '搜索失败',
      details: { detail: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * 处理获取 MCP 市场注册表列表 GET /v1/mcp/marketplace/registries
 * 返回可用第三方注册表源（GitHub/NPM/Smithery 等）
 */
export async function handleMCPMarketplaceRegistries(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { mcpSystem } = await import('@openliri/mcp');

    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    const marketplace = mcpSystem.marketplace;
    if (!marketplace.registryHub) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: '注册表中心未初始化',
      });
      return;
    }

    const adapters = marketplace.registryHub.getAdapters();
    if (!adapters || !Array.isArray(adapters)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ registries: [] }));
      return;
    }

    const registries = adapters
      .filter((a) => a && a.registryType === 'third_party')
      .map((a) => ({
        id: (a.sourceRegistry as string) || a.id,
        name: a.displayName || 'Unknown',
        sourceRegistry: a.sourceRegistry,
      }));

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ registries }));
  } catch (err) {
    await handleError(err, { module: 'infra:http', action: 'mcp_registries' });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取注册表列表失败',
      details: { detail: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * 处理获取 MCP 市场分类请求 GET /v1/mcp/marketplace/categories
 */
export async function handleMCPMarketplaceCategories(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { mcpSystem } = await import('@openliri/mcp');

    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    const categories = await mcpSystem.marketplace.getCategories();

    if (!categories || !Array.isArray(categories)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify([]));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(categories));
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:mcp',
      action: 'categories',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取分类列表失败',
      details: { detail: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * 处理获取 MCP 服务器详情请求 GET /v1/mcp/marketplace/servers/:serverId
 */
export async function handleMCPMarketplaceServerDetail(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  serverId: string
): Promise<void> {
  try {
    const decodedId = decodePathParam(serverId, res);
    if (decodedId === null) return;
    const { mcpSystem } = await import('@openliri/mcp');

    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    const detail = await mcpSystem.marketplace.getServerDetail(decodedId);

    if (!detail) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Server not found' } }));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(detail));
  } catch (err) {
    await handleError(err, {
      module: 'infra:handler:mcp',
      action: 'server_detail',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取服务器详情失败',
      details: { detail: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * 处理获取已安装 MCP 服务器列表 GET /v1/mcp/marketplace/installed
 */
export async function handleMCPInstalledServers(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { mcpSystem } = await import('@openliri/mcp');

    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    const servers = mcpSystem.marketplace.getInstalledServers();
    if (!servers || !Array.isArray(servers)) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify([]));
      return;
    }

    const detailed = servers.map((s) => {
      const detail = mcpSystem.marketplace.getInstalledServerDetail(s.name);
      const transport =
        s.config?.type === 'http' ||
        (Boolean(s.config?.url) && !s.config?.command)
          ? 'http'
          : 'stdio';
      return {
        ...s,
        connected: detail.connected,
        configInFile: detail.config ? true : false,
        transport,
      };
    });

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(detailed));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'mcp_installed_list',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '获取已安装服务器列表失败',
      details: { detail: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * 处理安装 MCP 服务器请求 POST /v1/mcp/marketplace/servers/:serverId/install
 */
export async function handleMCPInstallServer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  serverId: string
): Promise<void> {
  try {
    const decodedId = decodePathParam(serverId, res);
    if (decodedId === null) return;
    const { mcpSystem } = await import('@openliri/mcp');

    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    await mcpSystem.marketplace.install(decodedId);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, serverId: decodedId }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('已安装')) {
      sendApiError(res, {
        status: 409,
        code: 'mcp_server_exists',
        message,
      });
      return;
    }
    await handleError(err, {
      module: 'infra:http',
      action: 'mcp_install_server',
      context: { serverId },
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `安装服务器失败: ${serverId}`,
      details: { detail: message },
    });
  }
}

/**
 * 处理卸载 MCP 服务器请求 POST /v1/mcp/marketplace/servers/:serverId/uninstall
 */
export async function handleMCPUninstallServer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  serverId: string
): Promise<void> {
  try {
    const decodedId = decodePathParam(serverId, res);
    if (decodedId === null) return;
    const { mcpSystem } = await import('@openliri/mcp');

    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    await mcpSystem.marketplace.uninstall(decodedId);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, serverId: decodedId }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('未安装')) {
      sendApiError(res, {
        status: 404,
        code: 'mcp_server_not_found',
        message,
      });
      return;
    }
    await handleError(err, {
      module: 'infra:handler:mcp',
      action: 'uninstall_server',
      context: { serverId },
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `卸载服务器失败: ${serverId}`,
      details: { detail: message },
    });
  }
}

/**
 * 处理切换 MCP 服务器启用状态 POST /v1/mcp/marketplace/servers/:serverId/toggle
 */
export async function handleMCPToggleServer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  serverId: string
): Promise<void> {
  try {
    const decodedId = decodePathParam(serverId, res);
    if (decodedId === null) return;
    const body = await readRequestBody(req);
    let parsedBody: { enabled?: unknown };
    try {
      parsedBody = body ? (JSON.parse(body) as { enabled?: unknown }) : {};
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'invalid_body',
        message: '请求体必须是 JSON',
      });
      return;
    }
    const enabled = parsedBody.enabled;

    if (typeof enabled !== 'boolean') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'enabled field is required (true/false)' },
        })
      );
      return;
    }

    const { mcpSystem } = await import('@openliri/mcp');

    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    try {
      await mcpSystem.marketplace.toggleServer(decodedId, enabled);
    } catch (toggleErr) {
      const message =
        toggleErr instanceof Error ? toggleErr.message : String(toggleErr);
      if (message.includes('未安装')) {
        sendApiError(res, {
          status: 404,
          code: 'mcp_server_not_found',
          message,
        });
        return;
      }
      throw toggleErr;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, serverId: decodedId, enabled }));
  } catch (err) {
    await handleError(err, {
      module: 'infra:http',
      action: 'mcp_toggle_server',
      context: { serverId },
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: `切换服务器状态失败: ${serverId}`,
      details: { detail: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * 处理验证 MCP 服务器连接 POST /v1/mcp/servers/:serverId/verify
 */
export async function handleMCPVerifyServer(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  serverId: string
): Promise<void> {
  try {
    const decodedId = decodePathParam(serverId, res);
    if (decodedId === null) return;
    const { getMCPServerManager } =
      await import('@openliri/mcp/MCPServerManager');
    const { mcpSystem } = await import('@openliri/mcp');
    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }

    const manager = getMCPServerManager();
    const detail = mcpSystem.marketplace.getInstalledServerDetail(decodedId);

    if (!detail.metadata) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: false,
          error: `服务器 "${decodedId}" 未安装`,
        })
      );
      return;
    }

    const server = manager.getServer(decodedId);
    if (!server) {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          success: false,
          connected: false,
          status: 'not_found',
        })
      );
      return;
    }

    // 尝试连接
    const wasConnected = detail.connected;
    const success = await server.connect();

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        success,
        connected: success,
        status: success ? 'connected' : 'failed',
        wasConnected,
      })
    );
  } catch (err) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        success: false,
        connected: false,
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      })
    );
  }
}

/**
 * 读取 MCP server 投影的**护栏**（2026-11-29 复核）
 *
 * 背景：`getServerInfos` 是 `MCPServerManager` 的原型方法，正常路径必然存在；历史上在
 * **bun 并发测试**里观测到"模块实例不完整"（第五十八次登记），此处保留护栏避免 500。
 *
 * 与旧实现的差别：**不再静默降级** —— 缺失时返回 `degraded=true`，由调用方 `warn` 留痕
 * （CS03-002：回退不得吞掉错误；AR-3：不得把"没跑成"伪装成"没有数据"）。
 */
export function readMcpServerInfos<T>(manager: {
  getServerInfos?: () => T[];
}): { infos: T[]; degraded: boolean } {
  if (typeof manager.getServerInfos !== 'function') {
    return { infos: [], degraded: true };
  }
  return { infos: manager.getServerInfos(), degraded: false };
}

/**
 * 处理列出所有 MCP 工具 GET /v1/mcp/tools
 */
export async function handleMCPListTools(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const { getMCPServerManager } =
      await import('@openliri/mcp/MCPServerManager');
    const { mcpSystem } = await import('@openliri/mcp');
    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }
    const manager = getMCPServerManager();
    const { infos: serverInfos, degraded } = readMcpServerInfos(manager);
    if (degraded) {
      logger.warn(
        'MCP 管理器缺少 getServerInfos（模块未完整加载？）⇒ 本次按空列表返回',
        {
          endpoint: 'GET /v1/mcp/tools',
        }
      );
    }

    const tools: Array<{
      name: string;
      description: string;
      server: string;
      inputSchema: Record<string, unknown>;
      enabled: boolean;
      serverEnabled: boolean;
    }> = [];

    for (const info of serverInfos) {
      const serverEnabled = mcpSystem.marketplace.isServerEnabled(info.name);
      for (const tool of info.tools || []) {
        const enabled =
          serverEnabled &&
          !mcpSystem.marketplace.isToolDisabled(info.name, tool.name);
        tools.push({
          name: tool.name,
          description: tool.description || '',
          server: info.name,
          inputSchema: (tool.inputSchema as Record<string, unknown>) || {},
          enabled,
          serverEnabled,
        });
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ tools, total: tools.length }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 处理切换 MCP 工具启用状态 PATCH /v1/mcp/tools/:toolName/toggle
 * body: { enabled: boolean, server?: string }
 */
export async function handleMCPToggleTool(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  toolName: string
): Promise<void> {
  try {
    const decodedTool = decodePathParam(toolName, res);
    if (decodedTool === null) return;
    const body = await readRequestBody(req);
    let parsedBody: { enabled?: unknown; server?: unknown };
    try {
      parsedBody = body
        ? (JSON.parse(body) as { enabled?: unknown; server?: unknown })
        : {};
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'invalid_body',
        message: '请求体必须是 JSON',
      });
      return;
    }
    const enabled = parsedBody.enabled;
    if (typeof enabled !== 'boolean') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'enabled field is required (true/false)' },
        })
      );
      return;
    }

    let serverName =
      typeof parsedBody.server === 'string' && parsedBody.server.trim()
        ? parsedBody.server.trim()
        : undefined;
    const { getMCPServerManager } =
      await import('@openliri/mcp/MCPServerManager');
    const { infos } = readMcpServerInfos(getMCPServerManager());
    if (!serverName) {
      const owners = infos
        .filter((info) =>
          (info.tools || []).some((tool) => tool.name === decodedTool)
        )
        .map((info) => info.name);
      if (owners.length !== 1) {
        sendApiError(res, {
          status: 400,
          code: 'server_required',
          message:
            owners.length === 0
              ? `无法确定工具 "${decodedTool}" 所属服务器（未找到）`
              : `工具 "${decodedTool}" 属于多个服务器，请指定 server`,
        });
        return;
      }
      serverName = owners[0];
    } else {
      const info = infos.find((item) => item.name === serverName);
      if (!info) {
        sendApiError(res, {
          status: 404,
          code: 'mcp_server_not_found',
          message: `MCP 服务器未找到: ${serverName}`,
        });
        return;
      }
      if (!(info.tools || []).some((tool) => tool.name === decodedTool)) {
        sendApiError(res, {
          status: 404,
          code: 'mcp_tool_not_found',
          message: `MCP 工具未找到: ${serverName}/${decodedTool}`,
        });
        return;
      }
    }

    // 工具级启用/禁用通过 marketplace 的 tool toggle 实现
    const { mcpSystem } = await import('@openliri/mcp');
    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }
    await mcpSystem.marketplace.toggleTool(serverName, decodedTool, enabled);

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, tool: decodedTool, enabled }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 手动添加 MCP 服务器 POST /v1/mcp/servers（#130）
 * body: { name, title?, description?, transport: 'stdio'|'http', url?, command?, args?, env?, headers? }
 */
export async function handleMCPAddServer(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const raw = await readRequestBody(req);
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'invalid_body',
        message: '请求体必须是 JSON',
      });
      return;
    }
    const parsed = parseMcpServerBody(body);
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_mcp_config',
        message: parsed.message,
      });
      return;
    }
    const { mcpSystem } = await import('@openliri/mcp');
    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }
    try {
      await mcpSystem.marketplace.addManualServer(
        parsed.name,
        parsed.config,
        parsed.meta
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('已安装')) {
        sendApiError(res, {
          status: 409,
          code: 'mcp_server_exists',
          message,
        });
        return;
      }
      throw err;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, serverId: parsed.name }));
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 更新 MCP 服务器配置 PUT /v1/mcp/servers/:serverId/config（#130）
 * body 同 POST /v1/mcp/servers（name 取路径参数）
 */
export async function handleMCPUpdateServerConfig(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  serverId: string
): Promise<void> {
  try {
    const decoded = decodePathParam(serverId, res);
    if (decoded === null) return;
    const raw = await readRequestBody(req);
    let body: unknown;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      sendApiError(res, {
        status: 400,
        code: 'invalid_body',
        message: '请求体必须是 JSON',
      });
      return;
    }
    const parsed = parseMcpServerBody(body, decoded);
    if (!parsed.ok) {
      sendApiError(res, {
        status: 400,
        code: 'invalid_mcp_config',
        message: parsed.message,
      });
      return;
    }
    const { mcpSystem } = await import('@openliri/mcp');
    if (!mcpSystem || !mcpSystem.marketplace) {
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: 'MCP 市场服务未初始化',
      });
      return;
    }
    try {
      await mcpSystem.marketplace.updateConfig(
        decoded,
        parsed.config,
        parsed.meta
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('未安装')) {
        sendApiError(res, {
          status: 404,
          code: 'mcp_server_not_found',
          message,
        });
        return;
      }
      throw err;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ success: true, serverId: decoded }));
  } catch (err) {
    sendError(res, err);
  }
}
