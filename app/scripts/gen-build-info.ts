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
 * 生成**构建身份文件** `dist/build-info.json`（B2，2026-12-14）
 *
 * 为什么需要：侧车是 `bun build --compile` 产物，安装后既没有 `.git`、也拿不到
 * `LIRI_BUILD_COMMIT` 环境变量 ⇒ 诊断里的 `buildCommit` 恒为 `n/a`，内测用户报崩溃时
 * 我们无法定位到具体提交（B2 的实证）。
 *
 * 做法：构建期把 commit / version / builtAt 写成 JSON，随 `dist/` 作为 Tauri 资源分发；
 * 运行时由 `diagnostics.resolveBuildCommit()` 按项目根读取（见 tauri.conf.json 的 resources 映射）。
 *
 * ⚠️ 本文件只写 `dist/`（构建产物目录，已被 gitignore），不写源码树。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const appDir = resolve(import.meta.dir, '..');
const repoRoot = resolve(appDir, '..');
const outDir = join(repoRoot, 'dist');
const outFile = join(outDir, 'build-info.json');

/** 完整 commit：优先环境变量（CI 注入），否则读本地仓库；都没有则留空（不阻断打包） */
function resolveCommit(): string {
  const injected = process.env.LIRI_BUILD_COMMIT?.trim();
  if (injected) return injected;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf-8',
      windowsHide: true,
      timeout: 5_000,
    }).trim();
  } catch {
    // @ignore-catch —— 无 git（源码包 / tarball 构建）是合法形态；缺身份证不应阻断打包
    return '';
  }
}

const commit = resolveCommit();
const version = (
  JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf-8')) as {
    version?: string;
  }
).version ?? 'n/a';

mkdirSync(outDir, { recursive: true });
writeFileSync(
  outFile,
  `${JSON.stringify(
    {
      commit,
      commitShort: commit.slice(0, 7),
      version,
      builtAt: new Date().toISOString(),
    },
    null,
    2
  )}\n`,
  'utf-8'
);
console.log(
  `[build-info] 已写入 ${outFile}（commit=${commit.slice(0, 7) || 'n/a'} ｜ version=${version}）`
);
// 台账 N-16/N-49（lint:exit）：入口脚本跑完必须显式退出，避免残留句柄让命令"卡住不返回"
process.exit(0);
