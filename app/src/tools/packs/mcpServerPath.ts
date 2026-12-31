/**
 * 解析 MCP Server 入口（已安装 @openliri/*-mcp 包优先，其次本地路径回退）。
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function resolveMcpServerEntry(
  packageSpecifier: string,
  localFallbackPath: string
): string | null {
  try {
    const resolved = require.resolve(packageSpecifier);
    if (resolved && existsSync(resolved)) return resolved;
  } catch {
    // @ignore-catch — 包未安装时回退本地路径（若存在）
  }
  return existsSync(localFallbackPath) ? localFallbackPath : null;
}
