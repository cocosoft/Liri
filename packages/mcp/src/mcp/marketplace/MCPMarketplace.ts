import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolvePyappHome } from '@openliri/infra/environment';
import { enhancedMcpConfigManager } from '../EnhancedMCPConfigManager';
import { getMCPServerManager } from '../MCPServerManager';
import { mcpConnectionManager } from '../MCPConnectionManager';
import { LocalServerStore } from './LocalServerStore';
import { ConfigWriter } from './ConfigWriter';
import { RegistryHub } from './RegistryHub';
import type {
  SearchParams,
  SearchResult,
  ServerDetail,
  ServerInstallConfig,
  InstalledMCPServer,
  ThirdPartyRegistry,
} from './types';
import type { MCPServerConfig, ScopedMcpServerConfig } from '../types';
import { MCPServerStatus } from '../types';

const logger = getLogger('services:mcp:marketplace');

function toServerConfig(config: ServerInstallConfig): MCPServerConfig {
  if (config.type === 'http' || (!config.command && config.url)) {
    return {
      type: 'http',
      url: config.url ?? '',
      ...(config.headers && Object.keys(config.headers).length > 0
        ? { headers: config.headers }
        : {}),
    } as MCPServerConfig;
  }
  return {
    type: 'stdio',
    command: config.command,
    args: config.args,
    env: config.env,
  } as MCPServerConfig;
}

export interface MCPServerMeta {
  title?: string;
  description?: string;
}

export class MCPMarketplace {
  readonly store: LocalServerStore;
  readonly configWriter: ConfigWriter;
  readonly registryHub: RegistryHub;
  private initialized: boolean = false;

  constructor() {
    try {
      const mcpHome = this.getMCPHome();
      this.store = new LocalServerStore(mcpHome);
      this.configWriter = new ConfigWriter();
      this.registryHub = new RegistryHub();
      this.initialized = true;
      logger.info('MCPMarketplace 初始化成功');
    } catch (error) {
      void handleError(error, {
        module: 'services:mcp:marketplace',
        action: 'constructor',
      });
      // 使用空存储和注册表作为降级方案
      const tempDir = fs.mkdtempSync(`${os.tmpdir()}${path.sep}mcp_`);
      this.store = new LocalServerStore(tempDir);
      this.configWriter = new ConfigWriter();
      this.registryHub = new RegistryHub(true); // 安全模式
      this.initialized = false;
    }
  }

  private getMCPHome(): string {
    const pyappHome = resolvePyappHome();
    if (!pyappHome) {
      throw new Error('无法解析 pyapp 主目录');
    }
    const mcpDir = path.join(pyappHome, 'mcp');

    return mcpDir;
  }

  /**
   * 市场搜索（P4-2：成功落盘缓存；网络失败离线回退缓存，TTL 10 分钟）
   */
  async search(params: SearchParams): Promise<SearchResult[]> {
    try {
      const results = await this.registryHub.search(params);
      try {
        this.persistSearchCache(params, results);
      } catch {
        // @ignore-catch 缓存写盘失败不影响主流程
      }
      return results;
    } catch (error) {
      const cached = this.readSearchCache(params);
      if (cached) {
        logger.warn('市场搜索失败，回退本地缓存', { error: String(error) });
        return cached;
      }
      throw error;
    }
  }

  /** 市场搜索缓存文件路径（~/.pyapp/mcp/cache/marketplace-search.json） */
  private get searchCachePath(): string {
    return path.join(this.getMCPHome(), 'cache', 'marketplace-search.json');
  }

  private persistSearchCache(
    params: SearchParams,
    results: SearchResult[]
  ): void {
    const cacheFile = this.searchCachePath;
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        key: this.searchCacheKey(params),
        timestamp: Date.now(),
        results,
      }),
      'utf8'
    );
  }

  private readSearchCache(params: SearchParams): SearchResult[] | null {
    try {
      const cacheFile = this.searchCachePath;
      if (!fs.existsSync(cacheFile)) return null;
      const entry = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as {
        key: string;
        timestamp: number;
        results: SearchResult[];
      };
      if (entry.key !== this.searchCacheKey(params)) return null;
      if (Date.now() - entry.timestamp > 10 * 60 * 1000) return null;
      return entry.results;
    } catch {
      // @ignore-catch — 缓存读取失败返回 null（非关键路径，失败走在线查询）
      return null;
    }
  }

  private searchCacheKey(params: SearchParams): string {
    return JSON.stringify({
      q: params.query || '',
      c: params.category || '',
      r: params.registry || '',
      s: params.sourceRegistry || '',
    });
  }

  /**
   * 获取服务器详情
   */
  async getServerDetail(serverId: string): Promise<ServerDetail | null> {
    return await this.registryHub.getServerDetail(serverId);
  }

  /**
   * 安装 MCP 服务器（写入配置 + 注册连接 + 启动连接）
   */
  async install(serverId: string): Promise<void> {
    if (this.store.isInstalled(serverId)) {
      throw new Error(`MCP 服务器 "${serverId}" 已安装`);
    }

    const { config, installedFrom, sourceRegistry } =
      await this.registryHub.resolveInstallSource(serverId);

    if (!config) {
      throw new Error(`无法为 "${serverId}" 生成安装配置`);
    }

    await this.configWriter.install(serverId, config);

    this.store.addServer({
      name: serverId,
      title: serverId,
      installedFrom,
      sourceRegistry,
      installedAt: Date.now(),
      updatedAt: Date.now(),
      version: 'latest',
      enabled: true,
      autoUpdate: false,
      config,
    });

    const manager = getMCPServerManager();
    manager.addServer(serverId, toServerConfig(config));

    logger.info(
      `MCP 服务器已安装: ${serverId}，来源: ${installedFrom}${sourceRegistry ? `(${sourceRegistry})` : ''}`
    );
  }

  /**
   * 手动添加 MCP 服务器（用户显式配置，写 mcp.json + 本地清单 + manager）
   */
  async addManualServer(
    name: string,
    config: ServerInstallConfig,
    meta: MCPServerMeta = {}
  ): Promise<void> {
    if (this.store.isInstalled(name)) {
      throw new Error(`MCP 服务器 "${name}" 已安装`);
    }
    const normalized: ServerInstallConfig = { ...config, name };
    await this.configWriter.install(name, normalized);
    this.store.addServer({
      name,
      title: meta.title?.trim() || name,
      ...(meta.description !== undefined
        ? { description: meta.description }
        : {}),
      installedFrom: 'third_party',
      sourceRegistry: 'manual',
      installedAt: Date.now(),
      updatedAt: Date.now(),
      version: 'manual',
      enabled: true,
      autoUpdate: false,
      config: normalized,
    });
    getMCPServerManager().addServer(name, toServerConfig(normalized));
    logger.info(`MCP 服务器已手动添加: ${name}`);
  }

  /**
   * 卸载 MCP 服务器（删除配置 + 移除连接）
   */
  async uninstall(serverId: string): Promise<void> {
    if (!this.store.isInstalled(serverId)) {
      throw new Error(`服务器 "${serverId}" 未安装`);
    }
    // #2697：先清理 C1 SDK clientCache/toolsCache 并关闭 SDK 子进程，再移除配置
    await mcpConnectionManager.removeServer(serverId);
    const manager = getMCPServerManager();
    manager.removeServer(serverId);

    await this.configWriter.uninstall(serverId);
    this.store.removeServer(serverId);

    logger.info(`MCP 服务器已卸载: ${serverId}`);
  }

  /**
   * 获取已安装的服务器列表
   */
  getInstalledServers(): InstalledMCPServer[] {
    return this.store.getAllServers();
  }

  /**
   * 获取已安装服务器详情（含配置状态）
   */
  getInstalledServerDetail(name: string): {
    metadata: InstalledMCPServer | undefined;
    config: ScopedMcpServerConfig | undefined;
    connected: boolean;
  } {
    const metadata = this.store.getServer(name);
    const config = enhancedMcpConfigManager.getConfig(name);
    const serverInfos = getMCPServerManager().getServerInfos();
    const serverInfo = serverInfos.find((s) => s.name === name);

    return {
      metadata,
      config,
      connected:
        serverInfo?.status === MCPServerStatus.CONNECTED ||
        serverInfo?.status?.toString() === 'connected',
    };
  }

  /**
   * 判断服务器是否已安装
   */
  isInstalled(name: string): boolean {
    return this.store.isInstalled(name);
  }

  /**
   * 服务器是否启用（未安装返回 false）
   */
  isServerEnabled(name: string): boolean {
    const server = this.store.getServer(name);
    return server ? server.enabled : false;
  }

  /**
   * 切换服务器启用/禁用
   */
  async toggleServer(name: string, enabled: boolean): Promise<void> {
    if (!this.store.getServer(name)) {
      throw new Error(`服务器 "${name}" 未安装`);
    }
    this.store.toggleServer(name, enabled);
    await this.configWriter.toggle(name, enabled);
  }

  /**
   * 切换工具启用/禁用
   */
  toggleTool(serverName: string, toolName: string, enabled: boolean): void {
    this.store.toggleTool(serverName, toolName, enabled);
    logger.info(
      `MCP 工具 ${enabled ? '启用' : '禁用'}: ${serverName}/${toolName}`
    );
  }

  /**
   * 判断工具是否禁用
   */
  isToolDisabled(serverName: string, toolName: string): boolean {
    return this.store.isToolDisabled(serverName, toolName);
  }

  /**
   * 更新服务器配置信息（写 mcp.json + 本地清单 + 刷新 manager 连接实例）
   */
  async updateConfig(
    name: string,
    updates: Partial<ServerInstallConfig>,
    meta: MCPServerMeta = {}
  ): Promise<void> {
    const existing = this.store.getServer(name);

    if (!existing) {
      throw new Error(`服务器 "${name}" 未安装`);
    }

    const newConfig = { ...existing.config, ...updates, name };

    await this.configWriter.install(name, newConfig);

    this.store.updateServer(name, {
      config: newConfig,
      ...(meta.title !== undefined
        ? { title: meta.title.trim() || existing.title }
        : {}),
      ...(meta.description !== undefined
        ? { description: meta.description }
        : {}),
      updatedAt: Date.now(),
    });

    getMCPServerManager().addServer(name, toServerConfig(newConfig));

    logger.info(`MCP 服务器配置已更新: ${name}`);
  }

  /**
   * 获取分类列表
   */
  async getCategories(): Promise<
    Array<{ id: string; name: string; count: number }>
  > {
    return await this.registryHub.getCategories();
  }
}

export const mcpMarketplace = new MCPMarketplace();
