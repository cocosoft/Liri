import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePluginsInstalledDir } from '@openliri/infra/environment';

/**
 * 解析插件清单 plugin.json 路径：
 * 1. 已知插件加载目录（loaded.path）优先；
 * 2. `<installed>/<pluginId>/plugin.json`（传统顶层安装）；
 * 3. `<installed>/node_modules/<pluginId 各段>/plugin.json`（npm 安装布局，支持 @scope/pkg）。
 */
export function resolveInstalledPluginManifestPath(
  pluginId: string,
  knownPluginPath?: string
): string | null {
  const candidates: string[] = [];
  if (knownPluginPath) {
    candidates.push(join(knownPluginPath, 'plugin.json'));
  }
  const segments = pluginId
    .split(/[\\/]+/)
    .filter((segment) => segment && segment !== '.' && segment !== '..');
  const installedDir = resolvePluginsInstalledDir();
  if (segments.length > 0) {
    candidates.push(join(installedDir, ...segments, 'plugin.json'));
    candidates.push(
      join(installedDir, 'node_modules', ...segments, 'plugin.json')
    );
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
