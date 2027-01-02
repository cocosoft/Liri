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
 * `code_run` 的 Windows 执行器（Low IL + Job Object，2026-10-26）。
 *
 * 与 `LinuxSandboxRunner` / `MacOSSandboxRunner` **同形**：
 * - `sandbox.landlock.enabled=false` ⇒ 不探测、直接交回跨平台执行器（`null`）；
 * - helper 缺失 / 打标失败 ⇒ `failClosed=true` 拒绝（`security-rejected`）、`false` 降级（`null` + warn）；
 * - 可用 ⇒ 对**自有 runDir** 打 Low 强制标签（`icacls /setintegritylevel`），在 helper 下跑
 *   `bun run wrapper user.ts`，RPC 交互复用 `CrossPlatformRunner`。
 *
 * 为什么只给 runDir 打标：Low IL 进程默认写不了 Medium 目录；给用户仓库打标会污染其 ACL
 * （见 spec §3.3），故 v1 只覆盖"我们自己的临时目录"。
 *
 * 子进程的 TEMP/TMP 指向 runDir 内的子目录（同样是 Low）—— 否则 bun 写 `%TEMP%`（Medium）
 * 会被 MIC 拒绝，表现为"沙箱一开就跑不起来"。
 */
import { execFile, spawn, type ChildProcess } from 'child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  PROCESS_STATUS,
  WIN_SANDBOX_EXIT,
  classifyWinSandboxExit,
  detectWindowsSandboxCapability,
  buildWinSandboxArgv,
  processRegistry,
  readLandlockConfig,
  resolveWinSandboxHelperPath,
  // G4 围栏 M0-①（2026-11-12）：沙箱拒绝写入/初始化拒绝时记账
  recordSandboxViolation,
} from '@modules/sandbox';
import type { WindowsSandboxCapability } from '@modules/sandbox';
import type { LandlockConfig } from '@modules/sandbox';
import { getLogger } from '@openliri/infra/monitoring';

import {
  buildRuntimeSpawnArgs,
  prepareRunDir,
  runRpcChildProcess,
  type CodeRunnerExecOptions,
} from './CrossPlatformRunner';
import { resolveBunRuntime, bunRuntimeUnavailableResult } from './bunRuntime';
import { resolvePythonRuntime } from './pythonRuntime';
import type { CodeRunResult } from './types';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

const logger = getLogger('tools:CodeRunner:windows');
const execFileAsync = promisify(execFile);

export interface CodeRunWinSandboxArgvInput {
  runtimePath: string;
  wrapperPath: string;
  language?: 'ts' | 'python';
  timeoutMs?: number;
  maxRssMb?: number | null;
}

/**
 * code_run 在 Windows helper 下的 argv：
 * `maxRssMb`（>0）下发 Job Object `--mem-mb`（原生硬内存上限；与 RPC 层 RSS 轮询双保险）。
 */
export function buildCodeRunWinSandboxArgv(
  input: CodeRunWinSandboxArgvInput
): string[] {
  const memMb =
    typeof input.maxRssMb === 'number' && input.maxRssMb > 0
      ? input.maxRssMb
      : undefined;
  return buildWinSandboxArgv({
    program: input.runtimePath,
    args: buildRuntimeSpawnArgs(input.wrapperPath, input.language ?? 'ts'),
    // 缺省超时 ⇒ 0（helper 视为不限；由 RPC 层按 opts.timeoutMs 兜底，与其它 runner 同口径）
    timeoutMs: input.timeoutMs ?? 0,
    ...(memMb !== undefined ? { memMb } : {}),
    maxProcs: 32,
  });
}

/** 打标签结果（失败原因回给日志，不吞） */
export interface LowLabelResult {
  ok: boolean;
  error?: string;
}

export interface WindowsSandboxRunnerDeps {
  /** 配置（默认 `readLandlockConfig()`；测试注入） */
  config?: LandlockConfig;
  /** 能力探测（默认 `detectWindowsSandboxCapability`；测试注入） */
  detect?: () => WindowsSandboxCapability;
  /** 给目录打 Low 强制标签（默认 `icacls`；测试注入） */
  applyLowLabel?: (dir: string) => Promise<LowLabelResult>;
}

/**
 * 给**自有目录**打 Low 完整性标签（递归）。
 *
 * `icacls "<dir>" /setintegritylevel (OI)(CI)Low`：只影响该目录树的强制标签，
 * 不改 DACL；目录是一次性 runDir，无需恢复（失败仅记日志）。
 */
async function applyLowLabelWithIcacls(dir: string): Promise<LowLabelResult> {
  try {
    await execFileAsync('icacls.exe', [
      dir,
      '/setintegritylevel',
      '(OI)(CI)Low',
    ]);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * P2（2026-11-07）：沙箱拒绝的**可归因**分类。
 *
 * 目标（方案 §2.4 P2-b）：拒绝要能说清是"起不来"还是"写不出去"，而不是一律
 * `security-rejected` 让用户猜。编码进错误文案（`sandbox_denied: <kind>`）并同时返回给调用方。
 *
 * @returns `'init'` 初始化/授权失败；`'write'` 目标程序被 MIC 拒绝写；`null` 与沙箱无关
 */
export function classifyWinSandboxDenial(
  text: string | undefined,
  kind: 'init' | 'runtime'
): 'init' | 'write' | null {
  if (kind === 'init') return 'init';
  if (!text) return null;
  return /access is denied|permission denied|拒绝访问|eperm|eacces|unauthorizedaccess/i.test(
    text
  )
    ? 'write'
    : null;
}

/** 构造"拒绝执行"的结果（与 landlock 的 `security-rejected` 同语义） */
function refusalResult(message: string): CodeRunResult {
  return {
    status: 'security-rejected',
    // P2：拒绝必须可归因（init = helper/打标失败；write = 运行期被 MIC 拒绝写）
    error: `${message}［sandbox_denied: init］`,
    logs: [],
    toolCalls: [],
    durationMs: 0,
  };
}

/**
 * 在 Windows Low IL 沙箱中执行编排代码。
 *
 * @returns 执行结果；应改走跨平台执行器时返回 `null`（调用方降级）
 */
export async function runCodeRunnerWithWindowsSandbox(
  opts: CodeRunnerExecOptions,
  deps: WindowsSandboxRunnerDeps = {}
): Promise<CodeRunResult | null> {
  const config = deps.config ?? readLandlockConfig();
  if (!config.enabled) {
    logger.debug(
      'sandbox disabled by config, cross-platform runner takes over'
    );
    return null;
  }

  const cap = (deps.detect ?? detectWindowsSandboxCapability)();
  // `runnable === false` = `--probe` 实测失败（例如 helper 被应用控制策略拦下）⇒
  // 与"找不到 helper"同等对待：探测器的契约是「不得用 available 代替 runnable」。
  if (!cap.available || cap.runnable === false) {
    if (config.failClosed) {
      logger.warn(
        'Windows 沙箱被强制要求但不可用 ⇒ 拒绝 code_run（failClosed=true）',
        {
          reason: cap.reason,
          reasonCode: cap.reasonCode,
        }
      );
      return refusalResult(
        `Windows 沙箱不可用（${cap.reason ?? '未知'}；sandbox.landlock.failClosed=true）⇒ 拒绝执行 code_run，` +
          `不降级到无约束执行。请运行 bun run build:win-sandbox，或关闭该开关。`
      );
    }
    logger.warn('Windows 沙箱不可用 ⇒ 按 failClosed=false 降级跨平台执行器', {
      reason: cap.reason,
      reasonCode: cap.reasonCode,
    });
    return null;
  }

  const language = opts.language === 'python' ? 'python' : 'ts';
  let runtimePath = opts.runtimePath;
  if (!runtimePath) {
    if (language === 'python') {
      const py = await resolvePythonRuntime();
      if (!py.available || !py.path) {
        return bunRuntimeUnavailableResult(
          py.reason ?? 'Python runtime unavailable'
        );
      }
      runtimePath = py.path;
    } else {
      const runtime = resolveBunRuntime();
      if (!runtime.available || !runtime.path) {
        return bunRuntimeUnavailableResult(
          runtime.reason ?? 'Bun runtime unavailable'
        );
      }
      runtimePath = runtime.path;
    }
  }

  const { runDir, wrapperPath } = await prepareRunDir(opts);

  // 打 Low 标签：**证明不了写隔离成立时，不得声称受限**（fail-closed）
  const label = await (deps.applyLowLabel ?? applyLowLabelWithIcacls)(runDir);
  if (!label.ok) {
    if (config.failClosed) {
      return refusalResult(
        `无法为运行目录打 Low 完整性标签（${label.error ?? '未知'}；failClosed=true）⇒ 拒绝执行 code_run。`
      );
    }
    logger.warn('打 Low 标签失败 ⇒ 按 failClosed=false 降级跨平台执行器', {
      error: label.error,
    });
    return null;
  }

  // 子进程临时目录也放到 runDir 内（Low 标签覆盖），否则 bun 写 %TEMP% 会被拒
  const lowTemp = join(runDir, 'tmp');
  mkdirSync(lowTemp, { recursive: true });

  const argv = buildCodeRunWinSandboxArgv({
    runtimePath,
    wrapperPath,
    language,
    timeoutMs: opts.timeoutMs,
    maxRssMb: opts.maxRssMb,
  });
  const helperPath = resolveWinSandboxHelperPath({ platform: 'win32' });
  let child: ChildProcess;
  try {
    child = spawn(helperPath, argv, {
      cwd: runDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...readUtilEnvSnapshot(), TEMP: lowTemp, TMP: lowTemp, TMPDIR: lowTemp },
    });
  } catch (err) {
    // 2026-11-21 真机发现：Bun 在 CreateProcess 被系统策略拒绝时会**同步抛出**
    // （`EUNKNOWN: uv_spawn`），不异步发 `error` 事件。这里与 `runWithWinSandbox`
    // 同口径归一为 helper 失败，按 `failClosed` 决策，绝不把异常栈抛给调用方。
    const error = err instanceof Error ? err : new Error(String(err));
    if (config.failClosed) {
      recordSandboxViolation(
        'init-failed',
        'Windows 沙箱 helper 无法启动且 failClosed=true ⇒ 拒绝执行 code_run',
        { source: 'code_run' }
      );
      return refusalResult(
        `Windows 沙箱 helper 无法启动（${String(error)}；failClosed=true）⇒ 拒绝执行 code_run。`
      );
    }
    logger.warn(
      'Windows 沙箱 helper 无法启动 ⇒ 按 failClosed=false 降级跨平台执行器',
      { error: String(error) }
    );
    return null;
  }

  // S7：登记进 ProcessRegistry（异步 RPC ⇒ 先 running，close 收敛终态）
  const processEntryId =
    child.pid === undefined
      ? undefined
      : processRegistry.register({
          pid: child.pid,
          command: 'code_run',
          status: PROCESS_STATUS.running,
          metadata: { source: 'code_run', sandbox: 'windows-low-il' },
        });
  child.on('close', (code) => {
    if (processEntryId === undefined) return;
    processRegistry.complete(
      processEntryId,
      (child as { killed?: boolean }).killed
        ? PROCESS_STATUS.timedOut
        : PROCESS_STATUS.completed,
      code ?? undefined
    );
  });

  const result = await runRpcChildProcess(child, {
    bridge: opts.bridge,
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    maxRssMb: opts.maxRssMb,
  });

  const semantics = classifyWinSandboxExit(result.exitCode ?? null);
  if (semantics.helperFailed) {
    if (config.failClosed) {
      // G4 围栏 M0-①：failClosed 下"无法施加隔离 ⇒ 拒绝执行"属沙箱拦截（不改返回值）
      recordSandboxViolation(
        'init-failed',
        'Windows 沙箱 helper 失败且 failClosed=true ⇒ 拒绝执行 code_run',
        { source: 'code_run', exitCode: result.exitCode ?? null }
      );
      return {
        ...result,
        status: 'security-rejected',
        error:
          `Windows 沙箱 helper 自身失败（exit ${WIN_SANDBOX_EXIT.helperFailed}；failClosed=true）⇒ 拒绝执行 code_run。` +
          `原始信息：${result.error ?? '（无）'}`,
      };
    }
    logger.warn(
      'Windows 沙箱 helper 自身失败（exit 126）⇒ 按 failClosed=false 降级跨平台执行器',
      { detail: result.error }
    );
    return null;
  }

  // P2（2026-11-07）：目标程序被 MIC 拒绝写 ⇒ 可归因（写入越界，而不是脚本逻辑错）
  const denial = classifyWinSandboxDenial(
    [result.error, ...result.logs].filter(Boolean).join('\n'),
    'runtime'
  );
  if (denial === 'write') {
    // G4 围栏 M0-①：写入越界（MIC / Access Denied）记一条违规；不落脚本内容（只留平台与来源）
    recordSandboxViolation('write-denied', 'code_run 写入被 Windows 沙箱拒绝', {
      source: 'code_run',
      mode: 'windows-low-il',
    });
    logger.warn('Windows 沙箱拒绝写入（MIC / Access Denied）', {
      sandboxDenied: 'write',
    });
    // 错误面优先用 `error`；只有日志时取最后几行，避免归因字段丢失
    const detail = result.error ?? result.logs.slice(-3).join('\n');
    return {
      ...result,
      error: `${detail}［sandbox_denied: write］`,
    };
  }

  return result;
}
