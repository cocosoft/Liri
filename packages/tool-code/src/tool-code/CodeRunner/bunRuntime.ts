/**
 * code_run 执行器使用的**真实 Bun 运行时**解析（Phase 0 / PTC 前置）。
 *
 * 为什么不能直接用 `process.execPath`：
 * - 开发态 / `bun run`：`process.execPath` 是 bun 本体，可直接 `bun run script.ts`；
 * - `bun build --compile` 产物：`process.execPath` 是**宿主应用 exe**（如 `liri_terminal.exe`），
 *   `spawn(process.execPath, ['run', ...])` 等于把宿主应用再拉一份（`ToolSidecarSupervisor.ts`
 *   已记录同源问题）；
 * - 便携包/发布包把真实运行时放在 `<exeDir>/runtime/bun[.exe]`（详见 `officeKitAdapter.ts`）。
 *
 * 解析顺序（显式覆盖 > 便携运行时 > 当前运行时），解析失败 **fail-closed**（不回落宿主 exe）。
 */

import { existsSync, statSync } from 'node:fs';
import * as path from 'node:path';
import type { CodeRunResult } from './types';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

export type BunRuntimeSource = 'override' | 'bundled' | 'current';

export interface BunRuntimeResolution {
  available: boolean;
  path?: string;
  source?: BunRuntimeSource;
  /** `available=false` 时的可操作原因 */
  reason?: string;
}

export interface ResolveBunRuntimeOptions {
  /** 默认 `process.execPath` */
  execPath?: string;
  /** 默认 `process.platform` */
  platform?: NodeJS.Platform;
  /** 默认 `process.env` */
  env?: NodeJS.ProcessEnv;
  /** 文件存在判定（测试注入；默认 `statSync(p).isFile()`） */
  isFile?: (p: string) => boolean;
}

function defaultIsFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    // @ignore-catch — 路径探测失败按"不存在"处理（由调用方 fail-closed）
    return false;
  }
}

/**
 * 解析可执行的 Bun 运行时。
 *
 * - `LIRI_BUN_RUNTIME` 显式指定且是文件 ⇒ 使用；
 * - 否则当前进程本身是 `bun*`（开发态）且是文件 ⇒ 使用 `execPath`；
 * - 否则 `<exeDir>/runtime/bun[.exe]`（便携包/编译产物同目录）存在 ⇒ 使用；
 * - 否则 `available=false`（fail-closed，**绝不**返回宿主应用 exe）。
 */
export function resolveBunRuntime(
  options: ResolveBunRuntimeOptions = {}
): BunRuntimeResolution {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? readUtilEnvSnapshot();
  const execPath = options.execPath ?? process.execPath;
  const isFile = options.isFile ?? defaultIsFile;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const runtimeName = platform === 'win32' ? 'bun.exe' : 'bun';

  const override = env.LIRI_BUN_RUNTIME?.trim();
  if (override) {
    if (isFile(override)) {
      return { available: true, path: override, source: 'override' };
    }
    return {
      available: false,
      reason: `LIRI_BUN_RUNTIME 指向的文件不存在或不可执行：${override}`,
    };
  }

  const base = pathImpl.basename(execPath).toLowerCase();
  if (base.startsWith('bun')) {
    if (isFile(execPath)) {
      return { available: true, path: execPath, source: 'current' };
    }
    return {
      available: false,
      reason: `当前 Bun 运行时路径不可用：${execPath}`,
    };
  }

  const bundled = pathImpl.join(
    pathImpl.dirname(execPath),
    'runtime',
    runtimeName
  );
  if (isFile(bundled)) {
    return { available: true, path: bundled, source: 'bundled' };
  }

  return {
    available: false,
    reason:
      `未找到可用的 Bun 运行时（已检查便携运行时 ${bundled}；` +
      `当前 exe=${execPath} 不是 bun，不能当作运行时使用）。` +
      '请随包分发 runtime/bun[.exe] 或设置 LIRI_BUN_RUNTIME。',
  };
}

/** 运行时不可用时的 fail-closed 结果（错误码 CODE_RUN_UNAVAILABLE） */
export function bunRuntimeUnavailableResult(reason: string): CodeRunResult {
  return {
    status: 'failed',
    errorCode: 'CODE_RUN_UNAVAILABLE',
    error: `[CODE_RUN_UNAVAILABLE] ${reason}`,
    structuredError: { type: 'CodeRunUnavailable', message: reason },
    logs: [],
    toolCalls: [],
    durationMs: 0,
  };
}
