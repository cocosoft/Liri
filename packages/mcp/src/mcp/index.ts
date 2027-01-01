// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
/**
 * MCP系统主入口
 * 整合所有MCP系统模块
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  profilePhaseStart,
  profilePhaseEnd,
} from '@openliri/infra/performance';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePyappHome } from '@openliri/infra/environment';

const logger = getLogger('services:mcp:index');
import { enhancedMcpConfigManager } from './EnhancedMCPConfigManager';
import { mcpConnectionManager } from './MCPConnectionManager';
import { mcpToolBridge, type McpToolRegistrationPort } from './MCPToolBridge';
import { initMCPConfigReload } from './mcpConfigReload';
import { getCommandManager } from './commandManager';
import { resourceManager } from './resourceManager';
import { mcpCacheManager } from './MCPCacheManager';
import {
  prefetchOfficialMcpUrls,
  getOfficialServers,
  getOfficialServersByCategory,
  getOfficialServer,
  getCategories,
} from './MCPOfficialRegistry';
import {
  normalizeNameForMCP,
  normalizeToolName,
  normalizeSimpleToolName,
  normalizeSimpleResourceUri,
  needsNormalization,
  isValidMcpName,
} from './normalization';
import {
  needsElicitation,
  getElicitationPrompts,
  validateElicitationAnswers,
  applyElicitationAnswers,
  registerElicitationPrompts,
} from './elicitationHandler';
import {
  setChannelPermissionConfig,
  getChannelPermissionConfig,
  checkChannelResourcePermission,
  checkChannelToolPermission,
  isResourceAccessAllowed,
  isToolAccessAllowed,
} from '@openliri/infra/security';
import { mcpMarketplace } from './marketplace/MCPMarketplace';
import type { ScopedMcpServerConfig } from './types';

/**
 * MCP系统
 */
export class MCPSystem {
  private initialized = false;

  /**
   * 初始化MCP系统
   *
   * @param toolPort 工具注册端口 —— 2026-10-01 B18-a：由**组合根**注入并**透传**给 `mcpToolBridge`，
   *   使 `MCPToolBridge`(service) 不再静态依赖 `@modules/tools`(app)。
   */
  async initialize(toolPort: McpToolRegistrationPort): Promise<void> {
    if (this.initialized) {
      logger.warn('MCP system already initialized');
      return;
    }

    try {
      logger.info('Initializing MCP system');
      profilePhaseStart('mcp_init');

      // P0-4：确保落盘前提目录存在（servers.json / cache / 配置均位于 ~/.pyapp/mcp/）
      mkdirSync(join(resolvePyappHome(), 'mcp'), { recursive: true });

      // 加载配置
      profilePhaseStart('mcp_config_load');
      const configs = await enhancedMcpConfigManager.loadConfigs();
      profilePhaseEnd('mcp_config_load');
      logger.info(`Loaded ${Object.keys(configs).length} MCP server configs`);

      // 初始化连接管理器
      profilePhaseStart('mcp_connection_init');
      await mcpConnectionManager.initialize(configs);
      profilePhaseEnd('mcp_connection_init');

      // 初始化MCP工具桥接器（将MCP工具注册到ToolManager）
      profilePhaseStart('mcp_tool_bridge');
      await mcpToolBridge.initialize(toolPort);
      profilePhaseEnd('mcp_tool_bridge');

      // 启动 MCP 配置热重载（§3.1 关联点3 接线）：监听三层 mcp.json/.mcp.json，
      // 变更经 ConfigReloader diff 对账后重载配置内存
      initMCPConfigReload();

      // 预取官方MCP注册表（后台非阻塞）
      prefetchOfficialMcpUrls().catch((err) =>
        logger.warn(
          `Failed to prefetch MCP registry: ${err instanceof Error ? err.message : String(err)}`
        )
      );

      profilePhaseEnd('mcp_init');
      this.initialized = true;
      logger.info('MCP system initialized successfully');
    } catch (error) {
      await handleError(error, {
        module: 'services:mcp',
        action: 'initialize',
      });
      throw error;
    }
  }

  /**
   * 获取所有服务器
   */
  getServers() {
    return mcpConnectionManager.getServers();
  }

  /**
   * 获取单个服务器
   */
  getServer(name: string) {
    return mcpConnectionManager.getServer(name);
  }

  /**
   * 重连服务器
   */
  async reconnectServer(name: string) {
    return await mcpConnectionManager.reconnectServer(name);
  }

  /**
   * 切换服务器启用状态
   */
  async toggleServer(name: string) {
    return await mcpConnectionManager.toggleServer(name);
  }

  /**
   * 执行命令
   */
  async executeCommand(name: string, args: any) {
    return await getCommandManager().executeCommand(name, args);
  }

  /**
   * 获取所有命令
   */
  getCommands() {
    return getCommandManager().getCommands();
  }

  /**
   * 获取所有资源
   */
  getResources() {
    return resourceManager.getResources();
  }

  /**
   * 获取缓存统计信息
   */
  getCacheStats() {
    return mcpCacheManager.getCacheStatsInfo();
  }

  /**
   * 刷新所有MCP工具到ToolManager
   */
  async refreshAllTools(): Promise<number> {
    return await mcpToolBridge.refreshAllTools();
  }

  /**
   * 获取已注册的MCP工具数量
   */
  getRegisteredMcpToolCount(): number {
    return mcpToolBridge.getRegisteredCount();
  }

  /**
   * 重新加载配置
   */
  async reloadConfigs() {
    return await enhancedMcpConfigManager.reloadConfigs();
  }

  /**
   * 添加服务器配置
   */
  addServerConfig(name: string, config: ScopedMcpServerConfig) {
    enhancedMcpConfigManager.addConfig(name, config);
  }

  /**
   * 删除服务器配置
   */
  removeServerConfig(name: string) {
    enhancedMcpConfigManager.removeConfig(name);
  }

  /**
   * 获取官方MCP服务器列表
   */
  getOfficialServers() {
    return getOfficialServers();
  }

  /**
   * 按分类获取官方MCP服务器
   */
  getOfficialServersByCategory(category: string) {
    return getOfficialServersByCategory(category);
  }

  /**
   * 获取单个官方MCP服务器
   */
  getOfficialServer(name: string) {
    return getOfficialServer(name);
  }

  /**
   * 获取官方MCP服务器分类列表
   */
  getCategories() {
    return getCategories();
  }

  /**
   * 规范化MCP名称
   */
  normalizeName(name: string): string {
    return normalizeNameForMCP(name);
  }

  /**
   * 规范化工具名称
   */
  normalizeTool(serverName: string, toolName: string): string {
    return normalizeToolName(serverName, toolName);
  }

  /**
   * 验证MCP名称是否有效
   */
  isValidName(name: string): boolean {
    return isValidMcpName(name);
  }

  /**
   * 检查服务器是否需要引导配置
   */
  needsElicitation(serverName: string, config: ScopedMcpServerConfig): boolean {
    return needsElicitation(serverName, config);
  }

  /**
   * 获取引导提示
   */
  getElicitationPrompts(serverName: string) {
    return getElicitationPrompts(serverName);
  }

  /**
   * 验证引导答案
   */
  validateElicitation(serverName: string, answers: Record<string, string>) {
    return validateElicitationAnswers(serverName, answers);
  }

  /**
   * 应用引导答案到配置
   */
  applyElicitation(
    config: ScopedMcpServerConfig,
    answers: Record<string, string>
  ) {
    return applyElicitationAnswers(config, answers);
  }

  /**
   * 注册引导提示
   */
  registerElicitationPrompts(serverName: string, prompts: any[]) {
    registerElicitationPrompts(serverName, prompts);
  }

  /**
   * 设置通道权限配置
   */
  setChannelPermission(config: {
    serverName: string;
    defaultBehavior: 'always_allow' | 'always_deny' | 'ask_each_time';
    resourcePermissions?: Array<{
      resourceUri: string;
      behavior: 'always_allow' | 'always_deny' | 'ask_each_time';
    }>;
    toolPermissions?: Array<{
      toolName: string;
      behavior: 'always_allow' | 'always_deny' | 'ask_each_time';
    }>;
  }) {
    setChannelPermissionConfig({
      serverName: config.serverName,
      defaultBehavior: config.defaultBehavior,
      resourcePermissions: config.resourcePermissions || [],
      toolPermissions: config.toolPermissions || [],
    });
  }

  /**
   * 检查资源访问权限
   */
  checkResourceAccess(serverName: string, resourceUri: string): boolean {
    return isResourceAccessAllowed(serverName, resourceUri);
  }

  /**
   * 检查工具访问权限
   */
  checkToolAccess(serverName: string, toolName: string): boolean {
    return isToolAccessAllowed(serverName, toolName);
  }

  /**
   * 获取 MCP 市场模块
   */
  get marketplace() {
    return mcpMarketplace;
  }

  /**
   * 清理资源
   */
  async cleanup(): Promise<void> {
    try {
      logger.info('Cleaning up MCP system');

      // 清理MCP工具桥接器
      await mcpToolBridge.cleanup();

      // 清理连接管理器（MCPServerManager + MCPConnectionManager）
      const { getMCPServerManager } = await import('./MCPServerManager');
      await getMCPServerManager().closeAll();
      await mcpConnectionManager.closeAll();

      // ① P0（2026-10-10）：**孤儿兜底接线** —— 全局两阶段回收（SIGTERM → 2s → SIGKILL）
      // 追踪到、但未被逐条 close 的 stdio 子进程。此前 `killOrphanedProcesses` 全仓**零调用点**
      // ⇒ 名义存在但**从未启用**（异常路径下 stdio 子进程可残留）。见
      // `dev_docs/20261010/A2A-MCP网关进程级侧车隔离-设计方案-20261010.md` §8.1（P0）。
      // 双轨边界（如实 · P2-8 复核 2026-10-10）：本兜底覆盖**自研轨**（`StdioTransport`
      // → `trackProcess`）；**SDK 轨**（`client.ts` 的 `StdioClientTransport`）**有意不并入**
      // —— SDK 只公开 `pid`（不公开子进程句柄）⇒ 要并入只能走私有 `_process` 或 PID 快照，
      // 后者有 pid 复用误杀风险（见 spec §11.2）。其子进程由上方
      // `mcpConnectionManager.closeAll()` 逐条 `client.close()`（= `transport.close()`）承接，
      // 且 `Client.connect()` 在 initialize 失败时自带 `close()`。边界由
      // `tests/mcp/sdkStdioTrackBoundary.test.ts` 机器守卫；依据见
      // `.trae/specs/mcp-client-dual-track-convergence-assessment.md` §11。
      const { killOrphanedProcesses } =
        await import('./transports/ChildProcessTracker');
      const reaped = await killOrphanedProcesses(true);
      if (reaped.killed > 0 || reaped.failed > 0) {
        logger.warn(
          `MCP cleanup 兜底回收子进程: killed=${reaped.killed} failed=${reaped.failed}`
        );
      }

      // 清理命令和资源
      getCommandManager().clear();
      resourceManager.clear();

      // 清理缓存
      mcpCacheManager.clearAllCache();

      // 清理配置管理器
      enhancedMcpConfigManager.cleanup();

      this.initialized = false;
      logger.info('MCP system cleaned up successfully');
    } catch (error) {
      await handleError(error, { module: 'services:mcp', action: 'cleanup' });
    }
  }
}

// 导出单例
export const mcpSystem = new MCPSystem();

// 导出新模块
export { MCPOfficialRegistry } from './MCPOfficialRegistry';
export {
  normalizeNameForMCP,
  normalizeToolName,
  normalizeSimpleToolName,
  normalizeCommandName,
  normalizeResourceUri,
  normalizeSimpleResourceUri,
  denormalizeMcpName,
  needsNormalization,
  isValidMcpName,
} from './normalization';
export {
  elicitationHandler,
  getElicitationPrompts,
  needsElicitation,
  validateElicitationAnswers,
  applyElicitationAnswers,
  registerElicitationPrompts,
} from './elicitationHandler';
export {
  channelPermissions,
  setChannelPermissionConfig,
  getChannelPermissionConfig,
  checkChannelResourcePermission,
  checkChannelToolPermission,
  isResourceAccessAllowed,
  isToolAccessAllowed,
} from '@openliri/infra/security';
export { mcpToolBridge, MCPToolBridge } from './MCPToolBridge';
export { McpToolWrapper } from './McpToolWrapper';
export { mcpMarketplace, MCPMarketplace } from './marketplace/MCPMarketplace';

// P2-4: MCP 凭据剥离 — 工具结果中的 API keys/tokens 脱敏
export { filterMCPToolResult, stripCredentials } from './MCPSecurityFilter';

export type {
  RegistryType,
  ThirdPartyRegistry,
  MCPSource,
  MCPServerSummary,
  ServerDetail,
  SearchParams,
  SearchResult,
  ServerInstallConfig,
  InstalledMCPServer,
  RegistryAdapter,
} from './marketplace/types';
