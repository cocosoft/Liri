#!/usr/bin/env bun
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

// P3（core 独立包）：**必须是第一条 import** —— 靠模块求值的副作用把变体层注入内核，
// 否则后续模块在顶层调用 `feature()` 会触发 CORE_VARIANT_FLAGS_NOT_INITIALIZED 时序守卫。
import './bootstrap/initVariantFlags';

import {
  profileCheckpoint,
  profileReport,
  profilePhaseStart,
  profilePhaseEnd,
  getPhaseSummary,
} from '@openliri/infra/performance/StartupProfiler';
import {
  isVersionRequest,
  parseMaintenanceCommand,
  runMaintenanceCommand,
} from './cli/maintenanceCommand';
import {
  resolveProjectRoot,
  resolveDataDir,
  resolveOutputDir,
  resolveDownloadsDir,
  resolvePyappHome,
  ensureDataDirectories,
  validatePathConsistency,
} from '@openliri/infra/environment';
import { syncSeedData } from '@openliri/infra/runtimeHost';
import {
  APP_VERSION,
  SHUTDOWN_DRAIN_TIMEOUT_MS,
} from '@openliri/infra/constants';
import './bootstrap/initVariantFlags';
import { launch } from './mainLaunchFlow';
import { LaunchMode } from './mainRuntimeGuard';
export { launch } from './mainLaunchFlow';
export { LaunchMode } from './mainRuntimeGuard';
export type { LaunchOptions } from './mainRuntimeGuard';

export async function main(): Promise<void> {
  // 先解析 --project-dir 参数，确保路径解析在所有模块加载前生效
  const argv = [...process.argv];
  let projectDir: string | undefined;
  const filteredArgv: string[] = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--project-dir' && i + 1 < argv.length) {
      projectDir = argv[i + 1];
      i++; // 跳过值
    } else if (argv[i].startsWith('--project-dir=')) {
      projectDir = argv[i].split('=')[1];
    } else {
      filteredArgv.push(argv[i]);
    }
  }
  // 版本查询快速路径（`liri --version` / `-v` / `version`）：不启动 HTTP / REPL / 通道
  if (isVersionRequest(filteredArgv)) {
    console.log(`Liri v${APP_VERSION}`);
    // 编译产物 / 静态导入链可能留有句柄 ⇒ 显式退出，避免 `--version` 挂起
    process.exit(0);
  }

  if (projectDir) {
    process.env.LIRI_PROJECT_DIR = projectDir;
  }

  // 统一工作目录到项目根路径
  // 避免 tools（Bash/Glob/Grep 等）使用 process.cwd() 时指向 app/ 子目录
  process.chdir(resolveProjectRoot());

  // 设置 AI 生成文件的专用输出目录
  // AI 通过 Bash/write_to_file 等工具生成的文件应写到此目录
  process.env.OUTPUT_DIR = resolveOutputDir();

  // 设置 AI 下载材料的存放目录
  // AI 的 WebFetch/WebSearch 等工具下载的文件应存到此目录
  process.env.DOWNLOADS_DIR = resolveDownloadsDir();

  // 确保所有依赖路径的目录结构存在
  ensureDataDirectories();

  // 首启种子数据同步（幂等）：把打包内种子模板落到用户数据目录
  syncSeedData();

  // 维护类子命令（`liri prompt …`）：轻量分发，不进入 REPL / 不启动 HTTP 与通道
  const maintenance = parseMaintenanceCommand(filteredArgv);
  if (maintenance) {
    process.exit(await runMaintenanceCommand(maintenance));
  }

  let mode: LaunchMode;
  let args: string[];

  if (filteredArgv.length > 0 && !filteredArgv[0].startsWith('--')) {
    mode = (filteredArgv[0] as LaunchMode) || LaunchMode.REPL;
    args = filteredArgv.slice(1);
  } else if (filteredArgv.includes('--healthcheck')) {
    // 旗标形式等价于 `healthcheck` 子命令（发布流水线干净环境冒烟用，L-12.1）
    mode = LaunchMode.HEALTHCHECK;
    args = [...filteredArgv];
  } else {
    mode = LaunchMode.REPL;
    args = [...filteredArgv];
  }

  // 默认使用legacy REPL，避免ink TUI的问题
  if (!args.includes('--legacy-repl') && !args.includes('--no-legacy-repl')) {
    args.push('--legacy-repl');
  }

  // 灰度回退已移除：--use-legacy-module-system 标志不再支持
  if (args.includes('--use-legacy-module-system')) {
    console.error('[ERROR] V1 旧版模块系统已移除，请使用默认 V2 路径启动。');
    process.exit(1);
  }

  await launch({ mode, args });
}

if (import.meta.main) {
  main();
}
