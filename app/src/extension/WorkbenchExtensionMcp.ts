/**
 * T9：扩展 manifest.mcp.servers → MCPServerManager 生命周期协调。
 *
 * - 启动前过 serverLaunchGate 指纹批准（fail-closed）；
 * - 服务器名冲突（已有用户/内置/其他扩展占用）⇒ 拒绝，不覆盖宿主配置；
 * - 扩展卸载/更新时移除其拥有的 MCP server 并断连，避免子进程泄漏。
 */

import { getMCPServerManager } from '@openliri/mcp/MCPServerManager';
import type { MCPServerConfig } from '@openliri/mcp/types';
import { approveMcpServerLaunch } from '@openliri/mcp/serverLaunchGate';

export interface ExtensionMcpRegistrationResult {
  ok: boolean;
  registered: string[];
  errors?: string[];
}

export interface ExtensionMcpManagerPort {
  listServers(): string[];
  addServer(name: string, config: MCPServerConfig): void;
  removeServer(name: string): void;
}

export class WorkbenchExtensionMcpCoordinator {
  private readonly serverOwners = new Map<string, string>();
  private readonly byExtension = new Map<string, string[]>();

  constructor(
    private readonly manager: ExtensionMcpManagerPort = getMCPServerManager(),
    private readonly approve: (
      name: string,
      config: MCPServerConfig,
      source: string
    ) => boolean = (name, config, source) =>
      approveMcpServerLaunch(name, config, source)
  ) {}

  register(
    extensionId: string,
    serverNames: readonly string[],
    configs: Readonly<Record<string, MCPServerConfig>>
  ): ExtensionMcpRegistrationResult {
    const errors: string[] = [];
    const planned: string[] = [];
    const existing = new Set(this.manager.listServers());
    for (const serverName of serverNames) {
      const owner = this.serverOwners.get(serverName);
      if (owner && owner !== extensionId) {
        errors.push(`server ${serverName} already owned by ${owner}`);
        continue;
      }
      if (owner === extensionId) {
        planned.push(serverName);
        continue;
      }
      if (existing.has(serverName)) {
        errors.push(`server ${serverName} already exists (host/user config)`);
        continue;
      }
      const config = configs[serverName];
      if (!config) {
        errors.push(`server ${serverName} missing config`);
        continue;
      }
      if (!this.approve(serverName, config, `extension:${extensionId}`)) {
        errors.push(`server ${serverName} launch approval denied`);
        continue;
      }
      planned.push(serverName);
    }
    if (errors.length > 0) {
      return { ok: false, registered: [], errors };
    }

    const registered: string[] = [];
    try {
      for (const serverName of planned) {
        if (this.serverOwners.get(serverName) === extensionId) {
          registered.push(serverName);
          continue;
        }
        this.manager.addServer(serverName, configs[serverName]!);
        this.serverOwners.set(serverName, extensionId);
        registered.push(serverName);
      }
      const previous = this.byExtension.get(extensionId) ?? [];
      this.byExtension.set(extensionId, [
        ...new Set([...previous, ...registered]),
      ]);
      return { ok: true, registered };
    } catch (error) {
      // 回滚本次部分成功注册
      for (const serverName of registered) {
        this.manager.removeServer(serverName);
        this.serverOwners.delete(serverName);
      }
      return {
        ok: false,
        registered: [],
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  unregister(extensionId: string): number {
    const servers = this.byExtension.get(extensionId) ?? [];
    let removed = 0;
    for (const serverName of servers) {
      if (this.serverOwners.get(serverName) !== extensionId) continue;
      this.manager.removeServer(serverName);
      this.serverOwners.delete(serverName);
      removed += 1;
    }
    this.byExtension.delete(extensionId);
    return removed;
  }

  getOwnedServers(extensionId: string): string[] {
    return [...(this.byExtension.get(extensionId) ?? [])];
  }
}

export const workbenchExtensionMcpCoordinator =
  new WorkbenchExtensionMcpCoordinator();
