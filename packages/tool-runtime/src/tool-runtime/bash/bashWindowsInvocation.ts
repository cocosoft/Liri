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
 * Windows bash 命令转交纯函数（#2771：从 `bashWindowsSandbox.ts` 拆出以满足 R04-001）。
 *
 * 行为与导出逐字不变；`bashWindowsSandbox.ts` 保留同名 re-export 兼容既有调用方。
 */

import { readUtilEnv } from '@openliri/infra/utils/envAccess';

/** 命令转交用的环境变量名（见 `buildWindowsBashInvocation` 的引号说明） */
export const WINDOWS_BASH_CMD_ENV = 'LIRI_BASH_CMD';

export interface WindowsBashInvocation {
  program: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * 按 `cmd` 的 `%NAME%` 语法展开环境变量（大小写不敏感；未定义的**原样保留**）。
 *
 * 为什么要自己做：命令文本经**环境变量**转交（见 `buildWindowsBashInvocation`），
 * cmd 对 `%LIRI_BASH_CMD%` 的展开是**单遍**的 ⇒ 值里的 `%TEMP%` 不会再展开。
 * 交给 `call` 做第二遍又会把重定向目标弄坏（真机实测 `call echo hi > %TEMP%\x` 报
 * "The system cannot find the path specified"）⇒ 先在 Node 侧展开能解析的，
 * 只把**动态变量**（`%CD%` / `%ERRORLEVEL%` 等不在 env 里的）留给 `call`。
 */
export function expandWindowsEnvVars(
  command: string,
  env: Record<string, string | undefined>
): string {
  const lowered = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    lowered.set(key.toLowerCase(), value);
  }
  return command.replace(/%([^%\s]+)%/g, (match, name: string) => {
    const value = lowered.get(name.toLowerCase());
    return value === undefined ? match : value;
  });
}

/**
 * 构造 `win-sandbox-run.exe -- cmd.exe …` 的**内层**程序/参数（纯函数）。
 *
 * ⚠️ **不能**把命令直接作为 argv 交给 helper：helper 的 `build_command_line` 会把含空格的参数
 * 整体加引号、并把内部的 `"` 转义成 `\"`，而 `cmd.exe` 不认反斜杠转义
 * ⇒ 真机实测 `echo "a b"` 输出 `\"a b\"`、`node -e "…"` 静默失败。
 * 因此改由**环境变量**转交命令文本（环境块是 UTF-16，且不经 argv 引号规则）：
 * - 先在 Node 侧展开 `%VAR%`（`expandWindowsEnvVars`，避免 `call` 弄坏重定向）；
 * - 仍有残留 `%`（动态变量如 `%ERRORLEVEL%`）⇒ `cmd /d /s /c call %LIRI_BASH_CMD%`（第二遍展开）；
 * - 无残留 ⇒ `cmd /d /s /c %LIRI_BASH_CMD%`（一遍展开，保真度最高）。
 */
export function buildWindowsBashInvocation(input: {
  command: string;
  env?: Record<string, string | undefined>;
  comspec?: string;
  /**
   * 转交命令文本用的环境变量名（缺省 `LIRI_BASH_CMD`）。
   *
   * 2026-11-27（SG-1）：REPL 的 `.cmd/.bat` 包裹（`repl/replSandboxSpawn.ts`）复用本函数，
   * 传入自己的变量名，避免两类工具的会话日志/环境里出现同名不同义的键。
   */
  envVarName?: string;
}): WindowsBashInvocation {
  const env = input.env ?? {};
  // `ComSpec` 走**传入的 child env**（不直接读 process.env，R05-012）
  const program = input.comspec?.trim() || env.ComSpec?.trim() || 'cmd.exe';
  const command = expandWindowsEnvVars(input.command, env);
  const envVarName = input.envVarName ?? WINDOWS_BASH_CMD_ENV;
  const placeholder = `%${envVarName}%`;
  const script = command.includes('%') ? `call ${placeholder}` : placeholder;
  return {
    program,
    args: ['/d', '/s', '/c', script],
    env: { [envVarName]: command },
  };
}

/**
 * 翻译 Unix 绝对路径为 Windows 路径（`/tmp` / `/home/<user>` / `/Users/<user>`）。
 * 从 `BashTool` 私有方法外移，保持 R04-001 行数上限；行为不变。
 */
export function translateWindowsPath(unixPath: string): string {
  let result = unixPath;
  if (result.startsWith('/tmp')) {
    result = result.replace(
      /^\/tmp/,
      readUtilEnv('TEMP') || 'C:\\Windows\\Temp'
    );
  } else if (result.startsWith('/home/') || result.startsWith('/Users/')) {
    result = result.replace(
      /^\/(home|Users)\/[^/]+/,
      readUtilEnv('USERPROFILE') || 'C:\\Users\\Default'
    );
  }
  return result;
}
