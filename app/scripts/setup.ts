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

/**
 * 一键准备脚本（2026-12-19，P0 安装体验）
 *
 * 用法（在 `app/` 下）：`bun run setup`
 * 行为：检查 Bun 版本（>= 1.0）→ 缺失依赖时执行 `bun install` → `.env` 缺失时从
 * `.env.example` 创建模板 → 打印下一步（填 Key 并 `bun run dev`）。
 *
 * 边界：脚本自身需由 Bun 运行（无 Bun 时无法执行），不负责自动安装 Bun；不覆盖已存在的 `.env`。
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** 当前 Bun 版本是否满足要求（>= 1.0.0） */
export function isSupportedBunVersion(version: string | undefined): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 1 || (major === 1 && minor >= 0);
}

/** `.env` 缺失时从 `.env.example` 创建模板；已存在不覆盖 */
export function ensureEnvFile(appDir: string): 'created' | 'exists' {
  const envPath = join(appDir, '.env');
  if (existsSync(envPath)) return 'exists';
  const examplePath = join(appDir, '.env.example');
  if (!existsSync(examplePath)) {
    throw new Error(`缺少 .env.example：${examplePath}`);
  }
  copyFileSync(examplePath, envPath);
  return 'created';
}

/** 依赖目录缺失时执行 `bun install` */
export function ensureDependencies(appDir: string): 'present' | 'installed' {
  if (existsSync(join(appDir, 'node_modules'))) return 'present';
  const result = spawnSync(process.execPath, ['install'], {
    cwd: appDir,
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error(`bun install 失败（退出码 ${result.status ?? 'unknown'}）`);
  }
  return 'installed';
}

export async function runSetup(
  options: {
    appDir?: string;
    log?: (message: string) => void;
  } = {}
): Promise<number> {
  const appDir = options.appDir ?? resolve(import.meta.dir, '..');
  const log = options.log ?? console.log;
  const bunVersion = (process.versions as Record<string, string | undefined>)
    .bun;

  if (!isSupportedBunVersion(bunVersion)) {
    log(
      `❌ 需要 Bun >= 1.0（当前：${bunVersion ?? '未检测到'}）。安装：https://bun.sh`
    );
    return 1;
  }
  log(`✅ Bun ${bunVersion}`);

  try {
    const deps = ensureDependencies(appDir);
    log(
      deps === 'present'
        ? '✅ 依赖已安装（node_modules 存在）'
        : '✅ 依赖安装完成（bun install）'
    );
    const env = ensureEnvFile(appDir);
    log(
      env === 'exists'
        ? '✅ 已存在 app/.env（保留不改）'
        : '✅ 已从 .env.example 创建 app/.env'
    );
  } catch (error) {
    log(
      `❌ 准备失败：${error instanceof Error ? error.message : String(error)}`
    );
    return 1;
  }

  log('');
  log('下一步：');
  log(
    '  1. 编辑 app/.env，填入 DEEPSEEK_API_KEY（或在首次启动时按 /onboard 配置）'
  );
  log('  2. cd app && bun run dev');
  return 0;
}

if (import.meta.main) {
  void runSetup().then((code) => process.exit(code));
}
