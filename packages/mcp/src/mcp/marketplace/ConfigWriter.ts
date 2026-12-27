import * as fs from 'fs';
import * as path from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolvePyappHome } from '@openliri/infra/environment';
import { enhancedMcpConfigManager } from '../EnhancedMCPConfigManager';
import type { ScopedMcpServerConfig, MCPServerConfig } from '../types';
import type { ServerInstallConfig } from './types';

const logger = getLogger('services:mcp:configWriter');

type RawServerConfig = MCPServerConfig & { disabled?: boolean };

function buildRawConfig(config: ServerInstallConfig): RawServerConfig {
  if (config.type === 'http' || (!config.command && config.url)) {
    return {
      type: 'http',
      url: config.url ?? '',
      ...(config.headers && Object.keys(config.headers).length > 0
        ? { headers: config.headers }
        : {}),
    };
  }
  return {
    type: 'stdio',
    command: config.command,
    args: config.args,
    env: config.env,
  };
}

export class ConfigWriter {
  /**
   * 安装 MCP 服务器：写入配置 + 触发连接
   */
  async install(name: string, config: ServerInstallConfig): Promise<void> {
    try {
      this.backupConfig();

      const userConfigPath = path.join(resolvePyappHome(), 'user', 'mcp.json');
      const userDir = path.dirname(userConfigPath);
      if (!fs.existsSync(userDir)) {
        fs.mkdirSync(userDir, { recursive: true });
      }
      const rawConfig = buildRawConfig(config);
      const mcpConfig = {
        ...rawConfig,
        scope: 'user',
      } as ScopedMcpServerConfig;
      const servers = enhancedMcpConfigManager.readRawConfig(userConfigPath);

      const previous = servers[name] as RawServerConfig | undefined;
      if (previous?.disabled !== undefined) {
        rawConfig.disabled = previous.disabled;
      }
      servers[name] = rawConfig;
      enhancedMcpConfigManager.writeRawConfig(userConfigPath, servers);

      enhancedMcpConfigManager.addConfig(name, mcpConfig);

      logger.info(`MCP 服务器安装配置已写入: ${name}`);
    } catch (error) {
      void handleError(error, {
        module: 'services:mcp:marketplace',
        action: 'install_write_config',
        context: { serverName: name },
      });
      throw new Error(`安装失败: 无法写入配置 - ${(error as Error).message}`);
    }
  }

  /**
   * 卸载 MCP 服务器：删除配置
   */
  async uninstall(name: string): Promise<void> {
    try {
      this.backupConfig();

      const userConfigPath = path.join(resolvePyappHome(), 'user', 'mcp.json');
      const servers = enhancedMcpConfigManager.readRawConfig(userConfigPath);

      delete servers[name];
      enhancedMcpConfigManager.writeRawConfig(userConfigPath, servers);

      enhancedMcpConfigManager.removeConfig(name);

      logger.info(`MCP 服务器配置已删除: ${name}`);
    } catch (error) {
      void handleError(error, {
        module: 'services:mcp:marketplace',
        action: 'uninstall_config',
        context: { serverName: name },
      });
      throw new Error(`卸载失败: 无法删除配置 - ${(error as Error).message}`);
    }
  }

  /**
   * 启用/禁用 MCP 服务器
   */
  async toggle(name: string, enabled: boolean): Promise<void> {
    const userConfigPath = path.join(resolvePyappHome(), 'user', 'mcp.json');
    const servers = enhancedMcpConfigManager.readRawConfig(
      userConfigPath
    ) as Record<string, MCPServerConfig & { disabled?: boolean }>;

    if (servers[name]) {
      servers[name].disabled = !enabled;
      enhancedMcpConfigManager.writeRawConfig(userConfigPath, servers);
    }
  }

  /**
   * 备份当前配置
   */
  private backupConfig(): void {
    const configPath = path.join(resolvePyappHome(), 'user', 'mcp.json');

    if (fs.existsSync(configPath)) {
      const backupPath = configPath + '.bak';

      try {
        fs.copyFileSync(configPath, backupPath);
      } catch (error) {
        logger.warn('备份 MCP 配置文件失败', error as Error);
      }
    }
  }
}
