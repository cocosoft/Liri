/**
 * 解析 MCP Server 入口：宿主配置（已安装 @openliri/*-mcp 包）优先，
 * 其次显式开发根（LIRI_MCP_DEV_ROOT + 独立仓库布局）。不再隐式回退到
 * 已删除的 packages/* 路径。
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';

const require = createRequire(import.meta.url);
const logger = getLogger('tools:mcpBridge');

export interface McpDevRepo {
  repo: string;
  entry: string;
}

export interface McpServerResolution {
  readonly source: 'installed-package' | 'dev-root' | 'unresolved';
  readonly path: string | null;
  readonly devRootConfigured: boolean;
}

/**
 * 解析并描述 MCP server 入口来源（用于配置构造 / 诊断 / 可观测性）。
 */
export function describeMcpServerResolution(
  packageSpecifier: string,
  devRepo?: McpDevRepo
): McpServerResolution {
  const devRoot = readUtilEnv('LIRI_MCP_DEV_ROOT')?.trim();
  const devRootConfigured = Boolean(devRoot);
  try {
    const resolved = require.resolve(packageSpecifier);
    if (resolved && existsSync(resolved)) {
      return { source: 'installed-package', path: resolved, devRootConfigured };
    }
  } catch {
    // @ignore-catch — 包未安装时继续尝试显式开发根
  }
  if (devRoot && devRepo) {
    const candidate = resolve(devRoot, devRepo.repo, devRepo.entry);
    if (existsSync(candidate)) {
      return { source: 'dev-root', path: candidate, devRootConfigured };
    }
  }
  return { source: 'unresolved', path: null, devRootConfigured };
}

export function resolveMcpServerEntry(
  packageSpecifier: string,
  devRepo?: McpDevRepo
): string | null {
  return describeMcpServerResolution(packageSpecifier, devRepo).path;
}

/**
 * #2775：显式 AUTOSTART=true 但 server entry 未解析时给出可操作 warn，
 * 避免桥接静默返回 null 导致整组工具消失且无法从日志区分“未启用/解析失败”。
 */
export function warnMcpAutoStartUnresolved(params: {
  bridge: string;
  packageSpecifier: string;
  envName: string;
  devRepo?: McpDevRepo;
}): void {
  const devRoot = readUtilEnv('LIRI_MCP_DEV_ROOT')?.trim();
  const resolution = describeMcpServerResolution(
    params.packageSpecifier,
    params.devRepo
  );
  logger.warn(
    `MCP ${params.bridge} 已启用 AUTOSTART，但无法解析 server 入口 ${params.packageSpecifier}，桥接保持禁用`,
    {
      bridge: params.bridge,
      packageSpecifier: params.packageSpecifier,
      autoStartEnv: params.envName,
      resolutionSource: resolution.source,
      devRepo: params.devRepo?.repo ?? null,
      devEntry: params.devRepo?.entry ?? null,
      devRootConfigured: Boolean(devRoot),
      devRoot: devRoot || null,
      hint: '请安装对应 @openliri/*-mcp 包、设置 LIRI_MCP_DEV_ROOT 指向独立仓库父目录，或显式设置对应 LIRI_*_MCP_COMMAND',
    }
  );
}
