/**
 * 解析 MCP Server 入口：宿主配置（已安装 @openliri/*-mcp 包）优先，
 * 其次显式开发根（LIRI_MCP_DEV_ROOT + 独立仓库布局）。不再隐式回退到
 * 已删除的 packages/* 路径。
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);

export interface McpDevRepo {
  repo: string;
  entry: string;
}

export function resolveMcpServerEntry(
  packageSpecifier: string,
  devRepo?: McpDevRepo
): string | null {
  try {
    const resolved = require.resolve(packageSpecifier);
    if (resolved && existsSync(resolved)) return resolved;
  } catch {
    // @ignore-catch — 包未安装时继续尝试显式开发根
  }
  const devRoot = process.env['LIRI_MCP_DEV_ROOT']?.trim();
  if (devRoot && devRepo) {
    const candidate = resolve(devRoot, devRepo.repo, devRepo.entry);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
