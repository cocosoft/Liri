import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import type {
  ServerDetail,
  SearchResult,
  InstalledMCPServer as InstalledMCPServerBase,
  ThirdPartyRegistry,
  RegistryType,
} from "@mcp-types";

export type { ThirdPartyRegistry, RegistryType, MCPSource } from "@mcp-types";
export type { MCPServerSummary, ServerDetail, SearchResult } from "@mcp-types";

export type MCPTransport = "http" | "stdio" | "unknown";

/**
 * 前端扩展已安装服务器类型（后端为唯一事实源，此处仅补充运行时字段）
 */
export interface InstalledMCPServer extends InstalledMCPServerBase {
  connected?: boolean;
  configInFile?: boolean;
  transport?: MCPTransport;
  toolCount?: number;
}

export interface MCPCategory {
  id: string;
  name: string;
  count: number;
}

/** 手动添加 / 编辑 MCP 服务器配置的请求体（POST /v1/mcp/servers、PUT .../config） */
export interface MCPServerConfigPayload {
  name: string;
  title: string;
  description: string;
  transport: "stdio" | "http";
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

class MCPMarketplaceService {
  async search(params: {
    query?: string;
    category?: string;
    registry?: RegistryType;
    sourceRegistry?: ThirdPartyRegistry;
  }): Promise<SearchResult[]> {
    const queryParams: Record<string, unknown> = {};
    if (params.query) queryParams.query = params.query;
    if (params.category) queryParams.category = params.category;
    if (params.registry) queryParams.registry = params.registry;
    if (params.sourceRegistry)
      queryParams.sourceRegistry = params.sourceRegistry;

    return http.get<SearchResult[]>(ENDPOINTS.mcp.marketplaceSearch, {
      params: queryParams,
    });
  }

  async getCategories(): Promise<MCPCategory[]> {
    return http.get<MCPCategory[]>(ENDPOINTS.mcp.marketplaceCategories);
  }

  async getServerDetail(serverId: string): Promise<ServerDetail | null> {
    return http.get<ServerDetail | null>(
      ENDPOINTS.mcp.marketplaceServer(serverId),
    );
  }

  async getInstalledServers(): Promise<InstalledMCPServer[]> {
    return http.get<InstalledMCPServer[]>(ENDPOINTS.mcp.marketplaceInstalled);
  }

  /** 手动添加 MCP 服务器（#130） */
  async addServer(
    payload: MCPServerConfigPayload,
  ): Promise<{ success: boolean; serverId: string }> {
    return http.post<{ success: boolean; serverId: string }>(
      ENDPOINTS.mcp.servers,
      payload,
    );
  }

  /** 更新已安装 MCP 服务器配置（#130） */
  async updateServerConfig(
    serverId: string,
    payload: MCPServerConfigPayload,
  ): Promise<{ success: boolean; serverId: string }> {
    return http.put<{ success: boolean; serverId: string }>(
      ENDPOINTS.mcp.serverConfigUpdate(serverId),
      payload,
    );
  }

  async install(
    serverId: string,
  ): Promise<{ success: boolean; serverId: string }> {
    return http.post<{ success: boolean; serverId: string }>(
      ENDPOINTS.mcp.marketplaceServerInstall(serverId),
    );
  }

  async uninstall(
    serverId: string,
  ): Promise<{ success: boolean; serverId: string }> {
    return http.post<{ success: boolean; serverId: string }>(
      ENDPOINTS.mcp.marketplaceServerUninstall(serverId),
    );
  }

  async toggleServer(
    serverId: string,
    enabled: boolean,
  ): Promise<{ success: boolean; serverId: string }> {
    return http.post<{ success: boolean; serverId: string }>(
      ENDPOINTS.mcp.marketplaceServerToggle(serverId),
      { enabled },
    );
  }

  /**
   * 验证服务器连接
   */
  async verifyServer(serverId: string): Promise<{
    success: boolean;
    connected: boolean;
    status: string;
    error?: string;
  }> {
    return http.post<{
      success: boolean;
      connected: boolean;
      status: string;
      error?: string;
    }>(ENDPOINTS.mcp.serverVerify(serverId));
  }

  /**
   * 获取所有服务器工具列表
   */
  async listTools(): Promise<{
    tools: Array<{
      name: string;
      description: string;
      server: string;
      inputSchema: Record<string, unknown>;
      enabled: boolean;
      serverEnabled: boolean;
    }>;
    total: number;
  }> {
    return http.get<{
      tools: Array<{
        name: string;
        description: string;
        server: string;
        inputSchema: Record<string, unknown>;
        enabled: boolean;
        serverEnabled: boolean;
      }>;
      total: number;
    }>(ENDPOINTS.mcp.tools);
  }

  /**
   * 切换工具启用/禁用
   */
  async toggleTool(
    toolName: string,
    enabled: boolean,
    server?: string,
  ): Promise<{ success: boolean; tool: string; enabled: boolean }> {
    return http.patch<{ success: boolean; tool: string; enabled: boolean }>(
      ENDPOINTS.mcp.toolToggle(toolName),
      { enabled, server },
    );
  }

  /** 获取可用第三方注册表源列表 */
  async getRegistries(): Promise<
    Array<{ id: string; name: string; sourceRegistry: string }>
  > {
    const res = await http.get<{
      registries: Array<{ id: string; name: string; sourceRegistry: string }>;
    }>(ENDPOINTS.mcp.marketplaceRegistries);
    return res.registries || [];
  }
}

export const mcpMarketplaceService = new MCPMarketplaceService();
