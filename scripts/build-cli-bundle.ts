/**
 * build-cli-bundle.ts —— `bun run build` 的 CLI JS bundle 构建入口（2026-12-18）
 *
 * 为什么不是 package.json 里直接 `bun build`：CLI tarball（仅 `dist/main.js`，无 `app/package.json`）
 * 需要把产品版本在**构建期**烘入 bundle（`--define __LIRI_APP_VERSION__`），否则运行时
 * `APP_VERSION` 回落 `0.0.0`（v0.3.3 发布核验发现）。
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { readAppVersion } from './build-cli-binary';

const REPO_ROOT = join(import.meta.dir, '..');

function main(): number {
  const version = readAppVersion();
  if (!version) {
    console.error(
      '❌ 无法读取 app/package.json 的版本号（拒绝产出无版本身份的 bundle）'
    );
    return 1;
  }
  // 用 `process.execPath`（bun 可执行文件本体）而非 `bun`：Windows 下 `bun` 解析到 `.cmd`，
  // 含引号的 `--define` 值会被 Node 的 cmd.exe 参数校验拒绝
  const result = spawnSync(
    process.execPath,
    [
      'build',
      'src/main.ts',
      '--outdir=dist',
      '--target=bun',
      '--external',
      'imapflow',
      '--external',
      'yoga-layout',
      '--define',
      `__LIRI_APP_VERSION__=${JSON.stringify(version)}`,
    ],
    { cwd: join(REPO_ROOT, 'app'), stdio: 'inherit' }
  );
  if (result.status !== 0) {
    console.error(
      `❌ CLI bundle 构建失败（退出码 ${result.status ?? 'null'}）${result.error ? `：${String(result.error)}` : ''}`
    );
    return 1;
  }
  console.log(`✅ CLI bundle 已生成（version=${version}）`);
  return 0;
}

process.exit(main());
