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
 * SG-1（2026-11-27）：**REPL / notebook 执行面的平台写隔离**。
 *
 * 背景（`.trae/specs/tool-security-governance-plan.md` §13.2 SG-1）：`notebook.executeCell` /
 * `executeAllCells` 与 `repl.execute` 经 `REPLToolImpl.spawnREPL` 直接
 * `spawn(command, args, { cwd, env, stdio: 'pipe' })` —— 审批面没问题（风险已按 `shell` 档），
 * 但**批准之后仍不受写隔离**，而两款工具都声明 `sandboxLevel = 'execution'`（与 bash / code_run 同档）。
 *
 * 本模块把 REPL 的 spawn 接到**同一套**平台沙箱上（三平台分别验证）：
 *  - Linux：`landlock-run <规则> -- <解释器> <参数…>`（内核 Landlock 域）；
 *  - macOS：`/usr/bin/sandbox-exec -p <SBPL> -- <解释器> <参数…>`（Seatbelt）；
 *  - Windows：`win-sandbox-run.exe -- <解释器> <参数…>`（Low IL + Job Object），
 *    并在会话生命周期内把可写目录**临时**降为 Low 完整性标签，`stopREPL` / 进程退出时恢复；
 *    `.cmd/.bat`（如 `npx`）经 `cmd.exe /d /s /c` + **环境变量转交**命令文本
 *    （helper 的 argv 引号规则与 cmd 不兼容，见 `buildCmdTransferInvocation`）；
 *    参数含 `%` 时再套一层**临时批处理包装**（只有批处理文件里的 `%%` 才是字面 `%`），
 *    包装文件随会话 `release` 删除（C-1，见 `writeCmdWrapper`）。
 *
 * **为什么能在包裹后保持"交互式 REPL"**：
 *  - `landlock-run`（`native/main.c`）在 `restrict_self` 成功后直接 `execvp(command)`；
 *  - `sandbox-exec` 也是"设好 profile 再 exec 目标程序"；
 *  - `win-sandbox-run.exe` 以 `bInheritHandles=TRUE` 建进程，子进程**继承** Node 侧的三条 pipe
 *    句柄（`--timeout-ms 0` = 不限时，由 REPL 自己的 `executeCode` 超时兜底）；`code_run` 的
 *    Windows 执行器已用同一条路径做常驻 RPC，故"长驻 + 管道"是既有能力。
 *  ⇒ 三者的 stdio 都是**透传**，REPL 的 marker 协议与跨执行状态（同一进程）都不受影响。
 *
 * **写白名单与 bash 同源（CS01）**：目录清单取 `buildShellManagedWritableDirs`，Linux 策略取
 * `buildBashLandlockPolicy` —— 不复制第二份清单。
 *
 * **不可用时的语义（与 `code_run` 同口径，如实）**：
 *  - `sandbox.landlock.enabled=false` ⇒ 不隔离（用户关掉了沙箱子系统），日志说明；
 *  - 能力不可用 / helper 缺失 / Windows 授权失败 ⇒ `failClosed=false`（默认）**降级普通 spawn**
 *    并 WARN 说明原因；`failClosed=true` ⇒ **拒绝启动**（`refuse`），不静默降级。
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildLandlockArgv,
  buildMacOSSandboxProfile,
  buildWinSandboxArgv,
  detectMacOSSandboxCapability,
  detectWindowsSandboxCapability,
  LandlockDetector,
  MACOS_SANDBOX_EXEC_PATH,
  readLandlockConfig,
  resolveLandlockHelperPath,
  resolveWinSandboxHelperPath,
} from '@modules/sandbox';
import type {
  LandlockCapability,
  LandlockConfig,
  MacOSSandboxCapability,
  WindowsSandboxCapability,
} from '@modules/sandbox';
import { resolveTempDir } from '@openliri/infra/environment';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import {
  buildBashLandlockPolicy,
  buildShellManagedWritableDirs,
} from '@openliri/tool-runtime/bash/bashLandlockExec';
import {
  beginWindowsBashGrants,
  buildWindowsBashInvocation,
} from '@openliri/tool-runtime/bash/bashWindowsSandbox';

const logger = getLogger('tools:repl:sandbox');

/** 实际生效的写隔离后端（`none` = 未隔离；`refuse` = 按 fail-closed 拒绝启动） */
export type ReplSandboxPlanMode =
  | 'landlock'
  | 'sandbox-exec'
  | 'windows-low-il'
  | 'none'
  | 'refuse';

/** spawn 计划：`command`/`args`/`env` 已按沙箱形态改写，调用方直接交给 `spawn` */
export interface ReplSandboxPlan {
  /** 实际 spawn 的程序（沙箱模式 ⇒ helper / `sandbox-exec`） */
  command: string;
  args: string[];
  /** 实际使用的环境（Windows 会把 TEMP/TMP 指到受管临时目录） */
  env: NodeJS.ProcessEnv;
  mode: ReplSandboxPlanMode;
  /** 机读原因（日志/测试断言用） */
  reason: string;
  /** `mode='none'` 时的人类可读告警（说明"这次为什么没隔离"） */
  warning?: string;
  /** `mode='refuse'` 时的可操作错误文案 */
  message?: string;
  /**
   * C-3（2026-11-27）：**每次执行前**取用写隔离授权（Windows Low IL；幂等，带引用计数）。
   * 失败 ⇒ 抛可操作错误（调用方必须让本次执行失败，不得无授权运行）。其余平台为 `undefined`。
   */
  acquire?: () => Promise<void>;
  /**
   * 归还写隔离授权（`executeCode` 每次执行结束 / `stopREPL` / 子进程退出时调用，必须幂等）。
   *
   * C-3 前它是"会话级一次性释放"；现在按执行归还（引用计数归零才真正恢复标签）。
   * 其余平台为 `undefined`。
   */
  release?: () => Promise<void>;
}

/** Windows 授权会话的最小形状（`beginWindowsBashGrants` 的返回子集；测试可注入） */
export interface WindowsGrantSessionLike {
  ok: boolean;
  failures: { dir: string; error: string }[];
  release: () => Promise<void>;
}

export interface ReplSandboxPlannerDeps {
  /** 配置覆盖（默认 `readLandlockConfig()`） */
  config?: LandlockConfig;
  /** 平台覆盖（默认 `process.platform`） */
  platform?: NodeJS.Platform;
  /** Landlock 能力探测（默认 `LandlockDetector.detect`） */
  detectLandlock?: () => Promise<LandlockCapability>;
  /** macOS Seatbelt 能力探测（默认 `detectMacOSSandboxCapability`） */
  detectMac?: () => MacOSSandboxCapability;
  /** Windows Low IL 能力探测（默认 `detectWindowsSandboxCapability`） */
  detectWin?: () => WindowsSandboxCapability;
  /** landlock helper 路径（默认 `resolveLandlockHelperPath()`） */
  landlockHelperPath?: string;
  /** Windows helper 路径（默认 `resolveWinSandboxHelperPath()`） */
  winHelperPath?: string;
  /** 规则路径存在性（默认 `fs.existsSync`，见 `buildLandlockArgv`） */
  pathExists?: (path: string) => boolean;
  /** Windows 程序解析（默认 `where.exe`；`null` = 既非 `.exe` 也非 `.cmd/.bat`） */
  resolveWinProgram?: (command: string) => WinResolvedProgram | null;
  /** Windows 授权（默认 `beginWindowsBashGrants`；测试注入以免改真实 ACL） */
  beginWinGrants?: (dirs: string[]) => Promise<WindowsGrantSessionLike>;
}

/**
 * Windows 上解析到的目标程序。
 *
 * - `viaCmd: false` ⇒ helper 直接 `CreateProcess` 该 `.exe`；
 * - `viaCmd: true` ⇒ `.cmd/.bat`（如 `npx.cmd`）：helper 不能直接启动它，需经
 *   `cmd.exe /d /s /c`，且命令文本走**环境变量**转交（见 `buildCmdTransferInvocation`）。
 */
export interface WinResolvedProgram {
  program: string;
  viaCmd: boolean;
}

export interface ReplSandboxSpawnInput {
  /** 解释器命令（`python` / `node` / `npx` …） */
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  deps?: ReplSandboxPlannerDeps;
}

/** 「不可用」结果（含 fail-closed 拒绝） */
function unavailable(
  input: ReplSandboxSpawnInput,
  reason: string,
  detail: string,
  failClosed: boolean
): ReplSandboxPlan {
  if (failClosed) {
    return {
      command: input.command,
      args: input.args,
      env: input.env,
      mode: 'refuse',
      reason,
      message:
        `REPL / notebook 的执行面需要写隔离，但本机无法施加（原因：${detail}）。` +
        `按 sandbox.landlock.failClosed=true 拒绝启动，而不是静默降级为无约束执行。` +
        `请修好该平台的沙箱能力（见原因），或把 sandbox.landlock.failClosed 置为 false。`,
    };
  }
  return {
    command: input.command,
    args: input.args,
    env: input.env,
    mode: 'none',
    reason,
    warning:
      `REPL / notebook 执行面未进写隔离（原因：${detail}）⇒ 降级为普通 spawn；` +
      `本次执行的写入不受沙箱约束。`,
  };
}

/**
 * 从 `where.exe` 的输出里挑一个 helper 能启动的程序（纯函数，便于单测）。
 *
 * ⚠️ 2026-11-27 真机：`where npx` 会先列出**无扩展名的 POSIX 脚本**（`C:\Program Files\nodejs\npx`），
 * 再列 `npx.cmd`。旧实现只看第一行 ⇒ 分类失败 ⇒ **生产环境 `typescript` REPL 恒降级**
 * （`windows-unresolvable-command`；离线 fixture 只有一个 `.cmd` 才没暴露）。
 * 现按行扫描，返回**第一个可分类**的路径（`.exe` / `.cmd` / `.bat`）。
 */
export function pickWinProgramFromWhereOutput(
  stdout: string
): WinResolvedProgram | null {
  for (const line of stdout.split(/\r?\n/)) {
    const path = line.trim();
    if (!path) continue;
    if (/\.exe$/i.test(path)) return { program: path, viaCmd: false };
    if (/\.(cmd|bat)$/i.test(path)) return { program: path, viaCmd: true };
  }
  return null;
}

/**
 * 解析 Windows 上可被 helper 启动的目标（`where.exe` 兜底）。
 *
 * `.exe` ⇒ 直接 CreateProcess；`.cmd` / `.bat` ⇒ 返回 `viaCmd: true`（上层经 `cmd.exe` 转交）。
 * 其余（含带路径的非可执行文件、解析失败）⇒ `null`。
 */
function defaultResolveWinProgram(command: string): WinResolvedProgram | null {
  const classify = (path: string): WinResolvedProgram | null => {
    if (/\.exe$/i.test(path)) return { program: path, viaCmd: false };
    if (/\.(cmd|bat)$/i.test(path)) return { program: path, viaCmd: true };
    return null;
  };
  if (/\.(exe|cmd|bat)$/i.test(command)) {
    return classify(command);
  }
  // 带路径但没有可识别扩展名 ⇒ 无法判断能否直接启动（不猜）
  if (command.includes('\\') || command.includes('/')) return null;
  try {
    const out = spawnSync('where.exe', [command], {
      encoding: 'utf8',
      // 2026-12-18：Windows CI 全量并行时 where.exe 曾超过 5s ⇒ 解析 null ⇒ REPL 沙箱 fail-closed 拒绝启动
      timeout: 15_000,
      windowsHide: true,
    });
    if (out.status !== 0 || !out.stdout) return null;
    return pickWinProgramFromWhereOutput(out.stdout);
  } catch {
    // @ignore-catch 解析失败 ⇒ 视为不可沙箱化（走降级/拒绝分支，不臆造路径）
    return null;
  }
}

/** REPL 的 `.cmd/.bat` 命令文本转交变量（与 bash 的 `LIRI_BASH_CMD` 区分） */
export const REPL_WINDOWS_CMD_ENV = 'LIRI_REPL_CMD';

/**
 * 按 **MSVCRT（`CommandLineToArgvW`）规则**引用一个参数（纯函数）。
 *
 * 典型：`x"y` ⇒ `"x\"y"`；`C:\dir\` ⇒ `"C:\dir\\"`（结尾反斜杠要双写，否则会"吃掉"闭合引号）。
 *
 * ⚠️ 为什么用 CRT 规则而不是批处理的 `""` 双写：两者的**最终消费者**是目标程序（如
 * `npx.cmd` 会把 `%*` 原样转交给 `node`），CRT 规则在整条链上都成立。真机实测（本机 cmd →
 * 批处理 `%*` → node）：`"x\"y"` **与** `"x""y"` 都能让 node 拿到 `x"y`，而 `^"` 会丢引号；
 * 这里取 CRT 规则（与 `spawn(..., windowsVerbatimArguments:false)` 的语义一致）。
 */
export function quoteWindowsCommandLineArg(arg: string): string {
  if (arg === '') return '""';
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch === '"') {
      // 字面引号：前面的反斜杠要翻倍，再补一个转义反斜杠
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    out += '\\'.repeat(backslashes) + ch;
    backslashes = 0;
  }
  return `${out}${'\\'.repeat(backslashes * 2)}"`;
}

/** `.cmd/.bat` 转交结果（`cleanup` 只在套了批处理包装时才存在） */
interface CmdTransferInvocation {
  program: string;
  args: string[];
  env: Record<string, string>;
  cleanup?: () => void;
}

/** 批处理里把一个 `%` 写成 `%%`（cmd 对**引号内**的 `%VAR%` 同样展开，引号保护不了） */
function escapeBatchPercent(text: string): string {
  return text.replace(/%/g, '%%');
}

/**
 * 生成包装批处理的内容（纯函数，供测试断言）。
 *
 * ⚠️ 末尾**不加 `call`** 启动目标：`call` 会对参数做第二遍 `%` 展开，把 `%%VAR%%`
 * 解析出的字面 `%VAR%` 再展开一次 ⇒ 参数被改写。直接写（带引号的）路径属于控制转移，
 * 目标 REPL 退出后本批处理随之结束，语义一致。
 */
export function buildCmdWrapperContent(
  resolved: WinResolvedProgram,
  args: string[]
): string {
  const line = [resolved.program, ...args]
    .map((arg) => escapeBatchPercent(quoteWindowsCommandLineArg(arg)))
    .join(' ');
  return `@echo off\r\n${line}\r\n`;
}

/**
 * 把命令文本写成受管临时目录下的 `.bat`，返回路径与删除动作。
 *
 * 为什么必须落到文件：`%` 在 cmd 命令行（**含引号内**）一定会被展开，而只有**批处理文件内**
 * 的 `%%` 才是字面 `%`。包装文件路径由本函数生成（不含 `%`），命令行只放 `call "<wrapper>"`
 * ⇒ 参数值原样交给目标程序。
 */
function writeCmdWrapper(content: string): {
  path: string;
  cleanup: () => void;
} {
  const wrapperPath = join(resolveTempDir(), `repl-cmd-${randomUUID()}.bat`);
  writeFileSync(wrapperPath, content, 'utf8');
  return {
    path: wrapperPath,
    cleanup: () => {
      try {
        rmSync(wrapperPath, { force: true });
      } catch (error) {
        // @ignore-catch 包装文件删不掉不影响已完成的执行（下次启动可再生成），不阻断 release
        logger.warn('tools:repl:cmd-wrapper-remove-failed', {
          path: wrapperPath,
          error: String(error),
        });
      }
    },
  };
}

/**
 * `.cmd/.bat` 的 `cmd.exe` 转交形态（复用 bash 已证实的"环境变量转交"实现）。
 *
 * 为什么不能直接把命令文本当 argv：helper 的 `build_command_line` 会把含空格的参数整体加引号、
 * 并把内部 `"` 转义成 `\"`，而 **cmd.exe 不认反斜杠转义**（bash 侧真机实测过）。
 *
 * @returns `null` = 程序路径/参数含换行（会截断命令文本），或含 `%` 但内容不是纯 ASCII
 *   （包装文件由 cmd 按控制台代码页解码，无法保证逐字保真）⇒ 调用方降级
 */
function buildCmdTransferInvocation(
  resolved: WinResolvedProgram,
  args: string[],
  env: NodeJS.ProcessEnv
): CmdTransferInvocation | null {
  const texts = [resolved.program, ...args];
  // CR/LF 会截断命令文本（等价于注入一条新命令）⇒ 任何形态都无法安全表达
  if (texts.some((text) => /[\r\n]/.test(text))) return null;

  if (texts.some((text) => text.includes('%'))) {
    const content = buildCmdWrapperContent(resolved, args);
    // 包装文件按控制台代码页解码 ⇒ 非 ASCII 无法保证保真（降级，不猜）
    if (/[^\x20-\x7E\r\n\t]/.test(content)) return null;
    const wrapper = writeCmdWrapper(content);
    const invocation = buildWindowsBashInvocation({
      command: `call ${quoteWindowsCommandLineArg(wrapper.path)}`,
      env,
      envVarName: REPL_WINDOWS_CMD_ENV,
    });
    return { ...invocation, cleanup: wrapper.cleanup };
  }

  return buildWindowsBashInvocation({
    // 每个参数一律按 CRT 规则加引号：既支持含空格/引号的值，也让 `& | < > ^` 落在引号内
    command: texts.map(quoteWindowsCommandLineArg).join(' '),
    env,
    envVarName: REPL_WINDOWS_CMD_ENV,
  });
}

/**
 * 计算本次 REPL spawn 的形态（**纯决策 + 必要的平台探测**）。
 *
 * 调用方（`REPLToolImpl.startREPL`）只需按返回的 `command`/`args`/`env` 去 `spawn`，
 * 并在会话结束时调用 `release`。`mode='refuse'` ⇒ 抛错，不 spawn。
 */
export async function planReplSandboxSpawn(
  input: ReplSandboxSpawnInput
): Promise<ReplSandboxPlan> {
  const deps = input.deps ?? {};
  const config = deps.config ?? readLandlockConfig();
  const platform = deps.platform ?? process.platform;
  const extraWritablePaths = config.bashExtraWritablePaths;

  if (!config.enabled) {
    return {
      command: input.command,
      args: input.args,
      env: input.env,
      mode: 'none',
      reason: 'master-off',
      warning:
        '沙箱子系统已关闭（sandbox.landlock.enabled=false）⇒ REPL / notebook 执行面不隔离。',
    };
  }

  if (platform === 'linux') {
    const capability = await (
      deps.detectLandlock ??
      (() =>
        LandlockDetector.detect({
          helperPath: deps.landlockHelperPath ?? resolveLandlockHelperPath(),
        }))
    )();
    if (!capability.available) {
      return unavailable(
        input,
        'landlock-unavailable',
        `本机 Landlock 不可用（${capability.reason ?? '未知'}）`,
        config.failClosed
      );
    }
    const helperPath = deps.landlockHelperPath ?? resolveLandlockHelperPath();
    const policy = buildBashLandlockPolicy({
      cwd: input.cwd,
      abi: capability.abi,
      extraWritablePaths,
    });
    return {
      command: helperPath,
      args: [
        ...buildLandlockArgv(policy, deps.pathExists),
        '--',
        input.command,
        ...input.args,
      ],
      env: input.env,
      mode: 'landlock',
      reason: 'landlock-available',
    };
  }

  if (platform === 'darwin') {
    const macCapability = (deps.detectMac ?? detectMacOSSandboxCapability)();
    if (!macCapability.available) {
      return unavailable(
        input,
        'sandbox-exec-unavailable',
        `macOS Seatbelt 不可用（${macCapability.reason ?? '未知'}）`,
        config.failClosed
      );
    }
    return {
      command: macCapability.path ?? MACOS_SANDBOX_EXEC_PATH,
      args: [
        '-p',
        buildMacOSSandboxProfile({
          writablePaths: buildShellManagedWritableDirs({
            cwd: input.cwd,
            extraWritablePaths,
            includeDev: true,
          }),
        }),
        '--',
        input.command,
        ...input.args,
      ],
      env: input.env,
      mode: 'sandbox-exec',
      reason: 'seatbelt-available',
    };
  }

  if (platform === 'win32') {
    const winCapability = (deps.detectWin ?? detectWindowsSandboxCapability)();
    // `runnable === false` = `--probe` 实测失败 ⇒ 与"找不到 helper"同等对待
    if (!winCapability.available || winCapability.runnable === false) {
      return unavailable(
        input,
        'windows-helper-unavailable',
        `Windows 沙箱 helper 不可用（${winCapability.reason ?? '未知'}）`,
        config.failClosed
      );
    }
    const resolved = (deps.resolveWinProgram ?? defaultResolveWinProgram)(
      input.command
    );
    if (!resolved) {
      // 既非 `.exe` 也非 `.cmd/.bat`（或解析失败）⇒ 如实降级
      return unavailable(
        input,
        'windows-unresolvable-command',
        `命令 ${input.command} 既不是可直接启动的 .exe，也不是可经 cmd.exe 转交的 .cmd/.bat`,
        config.failClosed
      );
    }

    // 子进程的 TEMP/TMP 指到受管临时目录（否则 Low IL 写 %TEMP% 会被 MIC 拒绝）
    const windowsTemp = resolveTempDir();
    try {
      mkdirSync(windowsTemp, { recursive: true });
    } catch {
      // @ignore-catch 建不出临时目录不致命：命令仍可执行，只是写 TEMP 时会被拒
    }
    const childEnv: NodeJS.ProcessEnv = {
      ...input.env,
      TEMP: windowsTemp,
      TMP: windowsTemp,
      TMPDIR: windowsTemp,
    };

    // `.cmd/.bat`（如 `npx.cmd`）⇒ helper 经 `cmd.exe /d /s /c` 启动，命令文本走环境变量；
    // 参数含 `%` 时再套一层临时批处理包装（见 `buildCmdTransferInvocation`）
    let target = { program: resolved.program, args: input.args };
    let cleanupWrapper: (() => void) | undefined;
    if (resolved.viaCmd) {
      const transfer = buildCmdTransferInvocation(
        resolved,
        input.args,
        childEnv
      );
      if (!transfer) {
        return unavailable(
          input,
          'windows-cmd-unsafe-args',
          `命令 ${input.command} 需经 cmd.exe 转交，但程序路径/参数含换行或非 ASCII 字符（cmd 会截断或按控制台代码页改写，无法安全表达）`,
          config.failClosed
        );
      }
      target = { program: transfer.program, args: transfer.args };
      Object.assign(childEnv, transfer.env);
      cleanupWrapper = transfer.cleanup;
    }

    const writableDirs = buildShellManagedWritableDirs({
      cwd: input.cwd,
      extraWritablePaths,
    });
    const beginGrants = deps.beginWinGrants ?? beginWindowsBashGrants;
    const initial = await beginGrants(writableDirs);
    if (!initial.ok) {
      await initial.release();
      cleanupWrapper?.();
      return unavailable(
        input,
        'windows-grant-failed',
        `无法为可写目录临时降级完整性标签（${initial.failures
          .map((failure) => `${failure.dir}: ${failure.error}`)
          .join('; ')}）`,
        config.failClosed
      );
    }

    /**
     * C-3（2026-11-27）：**授权窗口从"会话全程"收紧到"每次执行"**。
     *
     * 真机实证（`bin/win-sandbox-run.exe` 起 Low IL 进程直接写受管目录）：
     * 会话持权期间**任意 Low IL 进程**都能成功写入 `~/.pyapp/output`，`stopREPL` 释放后再写被拒
     * ⇒ 空闲时段的 Low 窗口是可观测的暴露面。现在：`executeCode` 执行前 `acquire`、
     * 结束后 `release`；启动时那一次授权作为"预热窗口"，首次执行结束即归还。
     *
     * - `depth`：并发执行的引用计数（同一会话可能被并发调用）⇒ 只在归零时真正恢复标签；
     * - 失败语义：取用失败 ⇒ 抛可操作错误（**不**在无授权下跑代码 —— 子进程已是 Low IL，
     *   无授权时写入必被拒，静默跑只会得到一堆 EACCES）；
     * - `cleanupWrapper`：包装 `.bat` 只在 spawn 时被读取 ⇒ 首次归还窗口时即可删除。
     */
    let active: WindowsGrantSessionLike | null = initial;
    let depth = 0;
    const acquire = async (): Promise<void> => {
      depth += 1;
      if (depth > 1 || active) return;
      const session = await beginGrants(writableDirs);
      if (!session.ok) {
        depth = 0;
        await session.release();
        const detail = session.failures
          .map((failure) => `${failure.dir}: ${failure.error}`)
          .join('; ');
        throw new AppError(
          `REPL 执行面无法为本次执行施加写隔离（可写目录降级失败：${detail}）。子进程以 Low IL 运行，无授权时会话写入必被拒，故本次执行已拒绝。`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH
        );
      }
      active = session;
    };
    const release = async (): Promise<void> => {
      if (depth > 0) depth -= 1;
      if (depth > 0) return;
      const current = active;
      active = null;
      if (current) await current.release();
      cleanupWrapper?.();
    };

    const helperPath =
      deps.winHelperPath ?? resolveWinSandboxHelperPath({ platform: 'win32' });
    return {
      command: helperPath,
      env: childEnv,
      args: buildWinSandboxArgv({
        program: target.program,
        args: target.args,
        // 0 = 不限时（helper 的 INFINITE 分支）；单次执行超时由 `executeCode` 兜底
        timeoutMs: 0,
      }),
      mode: 'windows-low-il',
      reason: 'windows-low-il',
      acquire,
      release,
    };
  }

  return unavailable(
    input,
    'platform-unsupported',
    `当前平台（${platform}）没有可用的写隔离后端`,
    config.failClosed
  );
}

/** `mode='refuse'` ⇒ 抛出可操作的 fail-closed 错误（与 bash 的拒绝同形） */
export function assertReplSandboxPlanUsable(plan: ReplSandboxPlan): void {
  if (plan.mode !== 'refuse') return;
  throw new AppError(
    plan.message ?? 'REPL 沙箱无法生效，已按 fail-closed 拒绝启动',
    ErrorCategory.EXECUTION,
    ErrorSeverity.HIGH,
    'SG1_REPL_SANDBOX_UNENFORCEABLE'
  );
}

/** 会话启动时的归一化日志（成功/降级都留痕，避免"以为隔离了"） */
export function logReplSandboxPlan(plan: ReplSandboxPlan): void {
  if (plan.mode === 'none') {
    logger.warn('repl: sandbox_not_enforced', {
      reason: plan.reason,
      warning: plan.warning,
    });
    return;
  }
  logger.info('repl: sandbox_enforced', {
    mode: plan.mode,
    reason: plan.reason,
  });
}
