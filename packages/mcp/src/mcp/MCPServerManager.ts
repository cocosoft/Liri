/**
 * MCP服务器管理器
 * 标准层实现，负责管理多个MCP服务器连接
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';

const logger = getLogger('services:mcp:serverManager');
import {
  type MCPServerConfig,
  type MCPServerConnectionInfo,
  MCPServerStatus,
  type MCPToolDefinition,
  type ScopedMcpServerConfig,
} from './types';
import { MCPConnection } from './MCPConnection';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

/** 配置等价比较（键序无关；用于 addServer 幂等与变更判定） */
function sameServerConfig(a: MCPServerConfig, b: MCPServerConfig): boolean {
  return canonicalConfig(a) === canonicalConfig(b);
}

function canonicalConfig(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalConfig).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalConfig(obj[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/**
 * 服务器统计信息
 */
interface ServerStats {
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  lastRequestTime: number;
  responseTime: number;
}

/**
 * MCP服务器管理器
 */
export class MCPServerManager {
  private servers: Map<string, MCPConnection> = new Map();
  private healthCheckInterval: NodeJS.Timeout | null = null;
  private autoReconnectInterval: NodeJS.Timeout | null = null;
  /** 2026-12-25：closeAll/shutdown 幂等标记（mcpSystem.cleanup 会经两条路径重复关闭） */
  private closed = false;
  private toolCache: Map<string, Map<string, MCPToolDefinition>> = new Map();
  private serverStats: Map<string, ServerStats> = new Map();
  private connectionPool: Map<string, MCPConnection> = new Map();
  private maxConnections: number = 10;
  private connectionTimeout: number = 30000;
  private lastLoadBalancerIndex: number = 0;

  /**
   * C1 连接投影（2026-10-08，MCP 双轨收敛 C-3）
   *
   * 消除「同服务器双连接」后，本管理器的自研连接**不再急切建立**
   * （`MCPConnectionManager.initialize` 已去掉 `connectAll()`）；对外的状态/工具
   * 一律以**投影**为准 —— 数据源 = C1（SDK）连接与工具缓存，由
   * `MCPConnectionManager` 推送。未投影的服务器回退到自研连接（如
   * `MCPTool.connect` / CLI `mcp call` 的**按需**连接）。
   */
  private projections = new Map<
    string,
    { status: MCPServerStatus; tools: MCPToolDefinition[]; error?: string }
  >();

  /**
   * 初始化服务器管理器
   */
  constructor() {}

  /**
   * 初始化服务器管理器
   */
  async initialize(): Promise<void> {
    this.closed = false;
    this.startHealthChecks();
    this.startAutoReconnect();
  }

  /**
   * 添加服务器
   *
   * 2026-12-25（真机 session 启动取证）：DocModule 会对同一 officecli 多次调用
   * addServer；原实现每次新建 MCPConnection 覆盖 map（旧实例未断开）。同名同配置
   * 必须幂等；配置变更时先断开旧连接再替换，避免旧连接/子进程泄漏。
   */
  addServer(name: string, config: MCPServerConfig): void {
    this.closed = false;
    const existing = this.servers.get(name);
    if (existing) {
      if (sameServerConfig(existing.getConfig(), config)) return;
      existing.disconnect();
    }
    const connection = new MCPConnection(name, config);
    this.servers.set(name, connection);
    this.toolCache.set(name, new Map());
    this.serverStats.set(name, {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      lastRequestTime: 0,
      responseTime: 0,
    });
    logger.info(`Added MCP server: ${name}`);
  }

  /**
   * 获取服务器
   */
  getServer(name: string): MCPConnection | undefined {
    return this.servers.get(name);
  }

  /**
   * 移除服务器
   */
  removeServer(name: string): void {
    const server = this.servers.get(name);
    if (server) {
      server.disconnect();
      this.servers.delete(name);
      this.toolCache.delete(name);
      this.serverStats.delete(name);
      this.connectionPool.delete(name);
      this.projections.delete(name);
      logger.info(`Removed MCP server: ${name}`);
    }
  }

  /**
   * 列出所有服务器
   */
  listServers(): string[] {
    return Array.from(this.servers.keys());
  }

  /**
   * 写入/更新连接投影（由 C1 适配层 `MCPConnectionManager` 推送）
   */
  setProjection(
    name: string,
    projection: {
      status: MCPServerStatus;
      tools: MCPToolDefinition[];
      error?: string;
    }
  ): void {
    this.projections.set(name, projection);
  }

  /**
   * 移除单个连接投影（服务器注销时）
   */
  clearProjection(name: string): void {
    this.projections.delete(name);
  }

  /**
   * 清空全部连接投影（关闭时）
   */
  clearProjections(): void {
    this.projections.clear();
  }

  /**
   * 获取所有服务器信息
   *
   * 状态/工具**投影优先**（数据源 = C1）：消除双连接后自研连接不再急切建立，
   * 若仍读自研连接会让 marketplace / CLI 的状态与工具列表回归（恒空 / 恒未连接）。
   */
  getServerInfos(): MCPServerConnectionInfo[] {
    return Array.from(this.servers.values()).map((connection) => {
      const name = connection.getName();
      const stats = this.serverStats.get(name);
      const projection = this.projections.get(name);
      return {
        name,
        config: connection.getConfig(),
        status: projection ? projection.status : connection.getStatus(),
        tools: projection ? projection.tools : connection.getTools(),
        error: projection?.error ?? connection.getError(),
        stats: stats,
      };
    });
  }

  /**
   * 连接到所有服务器
   */
  async connectAll(): Promise<void> {
    const connectPromises = Array.from(this.servers.entries()).map(
      async ([name, connection]) => {
        try {
          const success = await connection.connect();
          if (success) {
            logger.info(`Connected to MCP server: ${name}`);
            await this.refreshServerTools(name);
          }
        } catch (error) {
          // P2-4: 连接错误消息脱敏后记录，防止凭据泄露到日志
          const rawMsg = error instanceof Error ? error.message : String(error);
          const { stripCredentials } = await import('./MCPSecurityFilter');
          const { cleaned } = stripCredentials(rawMsg);
          const wrappedError =
            error instanceof Error
              ? Object.assign(new Error(cleaned), { stack: error.stack })
              : new Error(cleaned);
          await handleError(wrappedError, {
            module: 'services:mcp:server',
            action: 'connect_server',
            context: { serverName: name },
          });
        }
      }
    );

    await Promise.all(connectPromises);
  }

  /**
   * 断开所有服务器连接
   */
  disconnectAll(): void {
    for (const connection of this.servers.values()) {
      connection.disconnect();
    }
    this.connectionPool.clear();
    logger.info('Disconnected from all MCP servers');
  }

  /**
   * 调用工具
   */
  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const server = this.servers.get(serverName);
    if (!server) {
      throw new AppError(
        `MCP server not found: ${serverName}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const startTime = Date.now();
    const stats = this.serverStats.get(serverName)!;
    stats.totalRequests++;

    try {
      if (server.getStatus() !== MCPServerStatus.CONNECTED) {
        await server.connect();
      }

      const result = await server.callTool(toolName, args);

      // P2-4: MCP 凭据剥离 — 工具结果中的 API keys/tokens 脱敏
      let safeResult = result;
      if (typeof result === 'string' && result.length > 0) {
        const { filterMCPToolResult } = await import('./MCPSecurityFilter');
        safeResult = filterMCPToolResult(result);
      } else if (typeof result === 'object' && result !== null) {
        // CS01：JSON 往返脱敏收敛到 `redactMcpPayload`（与 `McpToolWrapper` 单一实现，勿再各写一份）
        const { redactMcpPayload } = await import('./MCPSecurityFilter');
        safeResult = redactMcpPayload(result);
      }

      stats.successfulRequests++;
      stats.responseTime = Date.now() - startTime;
      stats.lastRequestTime = Date.now();

      return safeResult;
    } catch (error) {
      stats.failedRequests++;
      stats.responseTime = Date.now() - startTime;
      stats.lastRequestTime = Date.now();
      // P2-4: 错误消息脱敏后抛出，防止凭据泄露到 LLM 上下文
      const rawError = error instanceof Error ? error.message : String(error);
      const { stripCredentials } = await import('./MCPSecurityFilter');
      const { cleaned } = stripCredentials(rawError);
      throw new Error(cleaned);
    }
  }

  /**
   * 批量调用工具
   */
  async batchCallTools(
    calls: Array<{
      serverName: string;
      toolName: string;
      args: Record<string, unknown>;
    }>
  ): Promise<Array<{ success: boolean; result?: any; error?: string }>> {
    const callPromises = calls.map(async (call) => {
      try {
        const result = await this.callTool(
          call.serverName,
          call.toolName,
          call.args
        );
        return { success: true, result };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });

    return Promise.all(callPromises);
  }

  /**
   * 获取服务器工具列表
   */
  async getServerTools(serverName: string): Promise<MCPServerConnectionInfo> {
    const server = this.servers.get(serverName);
    if (!server) {
      throw new AppError(
        `MCP server not found: ${serverName}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    // 投影优先（数据源 = C1）：避免经自研连接 refreshTools（双连接已消除）
    const projection = this.projections.get(serverName);
    if (projection) {
      return {
        name: server.getName(),
        config: server.getConfig(),
        status: projection.status,
        tools: projection.tools,
        error: projection.error,
      };
    }

    await this.refreshServerTools(serverName);

    return {
      name: server.getName(),
      config: server.getConfig(),
      status: server.getStatus(),
      tools: server.getTools(),
      error: server.getError(),
    };
  }

  /**
   * 刷新服务器工具列表
   */
  private async refreshServerTools(serverName: string): Promise<void> {
    const server = this.servers.get(serverName);
    if (!server) {
      return;
    }

    try {
      await server.refreshTools();
      const tools = server.getTools();
      const toolMap = this.toolCache.get(serverName);
      if (toolMap) {
        toolMap.clear();
        tools.forEach((tool) => {
          toolMap.set(tool.name, tool);
        });
      }
      logger.debug(
        `Refreshed tools for server ${serverName}: ${tools.length} tools`
      );
    } catch (error) {
      await handleError(error, {
        module: 'services:mcp:server',
        action: 'refresh_server_tools',
        context: { serverName },
      });
    }
  }

  /**
   * 批量刷新工具列表
   */
  async batchRefreshTools(): Promise<void> {
    const refreshPromises = Array.from(this.servers.keys()).map(
      async (serverName) => {
        await this.refreshServerTools(serverName);
      }
    );

    await Promise.all(refreshPromises);
  }

  /**
   * 获取所有服务器的工具列表
   */
  getAllTools(): Map<string, MCPToolDefinition[]> {
    const allTools = new Map<string, MCPToolDefinition[]>();
    this.servers.forEach((server, name) => {
      allTools.set(name, server.getTools());
    });
    return allTools;
  }

  /**
   * 按工具名称搜索工具
   */
  searchTools(
    toolName: string
  ): Array<{ server: string; tool: MCPToolDefinition }> {
    const results: Array<{ server: string; tool: MCPToolDefinition }> = [];
    this.servers.forEach((server, serverName) => {
      const tools = server.getTools();
      const matchingTools = tools.filter((tool) =>
        tool.name.includes(toolName)
      );
      matchingTools.forEach((tool) => {
        results.push({ server: serverName, tool });
      });
    });
    return results;
  }

  /**
   * 启动健康检查
   */
  private startHealthChecks(): void {
    this.healthCheckInterval = setInterval(async () => {
      const healthyServers = this.getHealthyServers();
      if (healthyServers.length === 0) {
        return;
      }

      const healthCheckPromises = healthyServers.map(async (serverName) => {
        const server = this.servers.get(serverName);
        if (server && server.getStatus() === MCPServerStatus.CONNECTED) {
          try {
            await server.ping();
          } catch (error) {
            logger.warn(`MCP server ${serverName} health check failed`, {
              error,
            });
            server.setStatus(MCPServerStatus.ERROR);
          }
        }
      });

      await Promise.all(healthCheckPromises);
    }, 30000);
    // 不阻塞进程退出（MCP 子进程/连接自身负责保活）
    this.healthCheckInterval.unref?.();
  }

  /**
   * 启动自动重连
   */
  private startAutoReconnect(): void {
    this.autoReconnectInterval = setInterval(async () => {
      const serversToReconnect = Array.from(this.servers.entries()).filter(
        ([name, connection]) => {
          // 2026-12-25（真机取证）：存在 C1 投影的服务器（如 DocModule 直连的 officecli）
          // 生命周期由 MCPConnectionManager 负责；自研 connection 恒为 DISCONNECTED，
          // 若参与自动重连会再 spawn 一个 MCP 子进程并泄漏。投影存在 ⇒ 跳过。
          if (this.projections.has(name)) return false;
          const status = connection.getStatus();
          return (
            status === MCPServerStatus.DISCONNECTED ||
            status === MCPServerStatus.ERROR
          );
        }
      );

      if (serversToReconnect.length === 0) {
        return;
      }

      const reconnectPromises = serversToReconnect.map(
        async ([name, connection]) => {
          try {
            logger.info(`Attempting to reconnect to MCP server: ${name}`);
            const success = await connection.connect();
            if (success) {
              logger.info(`Successfully reconnected to MCP server: ${name}`);
              await this.refreshServerTools(name);
            }
          } catch (error) {
            await handleError(error, {
              module: 'services:mcp:server',
              action: 'reconnect_server',
              context: { serverName: name },
            });
          }
        }
      );

      await Promise.all(reconnectPromises);
    }, 60000);
    // 不阻塞进程退出（MCP 子进程/连接自身负责保活）
    this.autoReconnectInterval.unref?.();
  }

  /**
   * 从配置初始化（替代 MCPConnectionManager.initialize）
   */
  async initializeFromConfigs(
    configs: Record<string, ScopedMcpServerConfig>
  ): Promise<void> {
    for (const [name, config] of Object.entries(configs)) {
      this.addServer(name, config);
    }
    await this.connectAll();
    logger.info(
      `Initialized ${Object.keys(configs).length} MCP servers from configs`
    );
  }

  /**
   * 重连指定服务器
   */
  async reconnectServer(serverName: string): Promise<void> {
    const server = this.servers.get(serverName);
    if (!server) {
      throw new AppError(
        `MCP server not found: ${serverName}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    server.disconnect();
    const success = await server.connect();
    if (success) {
      logger.info(`Reconnected to MCP server: ${serverName}`);
      await this.refreshServerTools(serverName);
    } else {
      logger.warn(`Failed to reconnect to MCP server: ${serverName}`);
    }
  }

  /**
   * 切换服务器启用状态
   */
  async toggleServer(serverName: string): Promise<void> {
    const server = this.servers.get(serverName);
    if (!server) {
      throw new AppError(
        `MCP server not found: ${serverName}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }
    if (server.getStatus() === MCPServerStatus.CONNECTED) {
      server.disconnect();
      logger.info(`Disconnected MCP server: ${serverName}`);
    } else {
      const success = await server.connect();
      if (success) {
        logger.info(`Connected MCP server: ${serverName}`);
        await this.refreshServerTools(serverName);
      }
    }
  }

  /**
   * 关闭所有连接（异步清理）
   */
  async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.disconnectAll();
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
    if (this.autoReconnectInterval) {
      clearInterval(this.autoReconnectInterval);
      this.autoReconnectInterval = null;
    }
    this.projections.clear();
    logger.info('Closed all MCP server connections');
  }

  /**
   * 关闭服务器管理器
   */
  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    this.disconnectAll();
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
    if (this.autoReconnectInterval) {
      clearInterval(this.autoReconnectInterval);
      this.autoReconnectInterval = null;
    }
    logger.info('MCP server manager shutdown');
  }

  /**
   * 获取健康的服务器列表
   */
  getHealthyServers(): string[] {
    const healthyServers: string[] = [];
    this.servers.forEach((server, name) => {
      if (server.getStatus() === MCPServerStatus.CONNECTED) {
        healthyServers.push(name);
      }
    });
    return healthyServers;
  }

  /**
   * 选择最佳服务器（负载均衡）
   */
  selectBestServer(): string | undefined {
    const healthyServers = this.getHealthyServers();
    if (healthyServers.length === 0) {
      return undefined;
    }

    if (healthyServers.length === 1) {
      return healthyServers[0];
    }

    this.lastLoadBalancerIndex =
      (this.lastLoadBalancerIndex + 1) % healthyServers.length;
    return healthyServers[this.lastLoadBalancerIndex];
  }

  /**
   * 基于性能选择服务器
   */
  selectServerByPerformance(): string | undefined {
    const healthyServers = this.getHealthyServers();
    if (healthyServers.length === 0) {
      return undefined;
    }

    if (healthyServers.length === 1) {
      return healthyServers[0];
    }

    let bestServer: string | undefined;
    let bestResponseTime = Infinity;

    healthyServers.forEach((serverName) => {
      const stats = this.serverStats.get(serverName);
      if (stats && stats.responseTime < bestResponseTime) {
        bestResponseTime = stats.responseTime;
        bestServer = serverName;
      }
    });

    return bestServer || healthyServers[0];
  }

  /**
   * 获取服务器统计信息
   */
  getServerStats(serverName: string): ServerStats | undefined {
    return this.serverStats.get(serverName);
  }

  /**
   * 清理超时连接
   */
  cleanupConnections(): void {
    const now = Date.now();
    const serversToCleanup: string[] = [];

    this.servers.forEach((server, name) => {
      const stats = this.serverStats.get(name);
      if (stats && now - stats.lastRequestTime > this.connectionTimeout) {
        serversToCleanup.push(name);
      }
    });

    serversToCleanup.forEach((serverName) => {
      const server = this.servers.get(serverName);
      if (server && server.getStatus() === MCPServerStatus.CONNECTED) {
        server.disconnect();
        logger.info(`Cleaned up idle connection: ${serverName}`);
      }
    });
  }

  /**
   * 获取连接池状态
   */
  getConnectionPoolStatus(): {
    totalServers: number;
    healthyServers: number;
    totalConnections: number;
  } {
    return {
      totalServers: this.servers.size,
      healthyServers: this.getHealthyServers().length,
      totalConnections: this.connectionPool.size,
    };
  }
}

let mcpServerManagerInstance: MCPServerManager | null = null;

/**
 * 获取MCP服务器管理器实例
 */
export function getMCPServerManager(): MCPServerManager {
  if (!mcpServerManagerInstance) {
    mcpServerManagerInstance = new MCPServerManager();
  }
  return mcpServerManagerInstance;
}
