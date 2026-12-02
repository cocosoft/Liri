/**
 * 解析本仓「app 布局」下的 TypeScript SDK 位置（2026-12-02，B1）。
 *
 * 背景：`typescript-language-server` 启动时从**工作区**解析 `typescript`；本仓依赖装在
 * `app/node_modules`（根目录没有 `node_modules`），而进程启动后 cwd 为仓库根
 * ⇒ 恒报 `Could not find a valid TypeScript installation`。
 *
 * 该 server **不认** VS Code 的 `typescript.tsdk`，只认 `initializationOptions.tsserver.path`
 * （tsserver.js 绝对路径，见其 `findTypescriptVersion` 实现）。
 *
 * 仅在检测到 app 布局时返回；普通用户项目（根目录已有 `node_modules/typescript`）返回
 * `undefined`，保持默认 cwd / 工作区解析，行为不变。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function resolveAppTypescriptSdk(
  baseDir: string = process.cwd()
): { cwd: string; tsdk: string } | undefined {
  const appDir = join(baseDir, 'app');
  const tsdk = join(appDir, 'node_modules', 'typescript', 'lib');
  return existsSync(join(tsdk, 'tsserver.js'))
    ? { cwd: appDir, tsdk }
    : undefined;
}
