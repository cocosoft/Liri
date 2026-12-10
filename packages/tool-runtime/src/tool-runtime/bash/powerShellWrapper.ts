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
 * G-07（2026-10-19）：BashTool 的 **PowerShell 包裹**检查。
 *
 * 背景：`BashTool` 的提示词鼓励复杂脚本写成 `powershell -Command "…"`（`BashTool.ts`），
 * 但既有硬拦截层只分析**外层字符串** —— 内层脚本（递归删除 / iex / 白名单外动词）
 * 完全不经过 `PowerShellTool` 的安全链，属真实的正则绕过面。
 *
 * 口径（CS01：不新增第二套危险词表）：
 * - 只做**识别与解包**（`inspectPowerShellWrapper`）；
 * - 判定**复用** `PowerShellTool` 的同一入口 `evaluatePowerShellSecurity()`
 *   （分析器 + 白名单 + 沙箱二次校验），保证「包裹执行」与「直接执行」判定一致；
 * - `-EncodedCommand` / 空脚本等**无法静态检查**的形态 ⇒ **fail-closed**（不静默放行）。
 *
 * 边界（如实）：仅覆盖**语句位置**的 `powershell` / `pwsh` 调用（`^`、`;`、`&&`、`||`、`|`、`(`）。
 * P1（2026-11-22）：`cmd /c powershell …`、`bash -c "powershell …"` 这类**壳包裹**形态
 * 不交给 PowerShell 安全链（`-EncodedCommand` 之外的脚本无法保证被识别），而是在本层
 * **一律硬拒** —— 否则实测落 `ask`，点一下就能执行未经判定的 PS 脚本。
 */

import { resolve } from 'node:path';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { createToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import {
  evaluatePowerShellSecurity,
  PowerShellSecurityAnalyzer,
} from '../PowerShellTool/PowerShellTool';
// P1（2026-11-22）：壳包裹识别与基命令白名单同源（剥壳唯一实现）
import { unwrapShellChain } from '@openliri/infra/security/shellUnwrap';
// 2026-12-03：`%VAR%` 与 cmd 路径同口径在 Node 侧展开（执行委托时不再经过 cmd）
import { expandWindowsEnvVars } from './bashWindowsSandbox';

/** 解包结果 */
export interface PowerShellWrapperInspection {
  /** 是否命中语句位置的 powershell/pwsh 调用 */
  matched: boolean;
  /** 可静态检查的内层脚本（`-Command` / `-c`） */
  scripts: string[];
  /** 存在无法静态检查的形态（`-EncodedCommand` / 空脚本）⇒ 调用方 fail-closed */
  opaque: boolean;
}

/** 语句位置调用：行首，或 shell 分隔符之后（普通空白前导不算语句位置，避免 `echo powershell` 误判）。 */
const PS_WRAPPER_INVOKE_RE =
  /(?:^|[;&|()\n\r])\s*(powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/gi;

/** PowerShell 内联脚本开关（`-Command` / `-EncodedCommand` 及其官方短别名）。 */
const PS_WRAPPER_FLAG_RE = /^-{1,2}(encodedcommand|enc|e|command|comm|c)\b/i;

/**
 * 读取从 `start` 开始的一条 shell 语句（在**引号外**遇 `;` / 换行 / `|` / `&&` 截止）。
 * 内层脚本里的分隔符因处于引号内而不会被误切。
 */
function readStatement(text: string, start: number): string {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    // 2026-12-03：cmd 用 `\"` 传递字面双引号 ⇒ 不得当作脚本结束（否则解包在转义引号处
    // 被截断，`\"` 之后的内容脱离安全链——真机 `session_mx750bpp9ba2bf2918` 实证）。
    if (ch === '\\' && text[i + 1] === '"') {
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|') {
      return text.slice(start, i);
    }
    if (ch === '&') return text.slice(start, i);
  }
  return text.slice(start);
}

/** 在语句中**引号外**找首个脚本开关；找不到（如 `-File`）⇒ `null`。 */
function findScriptFlag(
  statement: string
): { name: string; end: number } | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < statement.length; i++) {
    const ch = statement[i];
    // 转义双引号不参与定界（同 `readStatement`）
    if (ch === '\\' && statement[i + 1] === '"') {
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch !== '-' || (i > 0 && !/\s/.test(statement[i - 1]))) continue;
    const m = PS_WRAPPER_FLAG_RE.exec(statement.slice(i));
    if (m) return { name: m[1].toLowerCase(), end: i + m[0].length };
  }
  return null;
}

/** 去掉脚本最外层的一对引号（PowerShell 用 `""` 转义内层双引号）。 */
function stripOuterQuotes(raw: string): string {
  const s = raw.trim();
  const q = s[0];
  if (q !== '"' && q !== "'") return s;
  let out = '';
  for (let i = 1; i < s.length; i++) {
    // cmd 的 `\"` 是字面双引号：只对双引号外层解转义（单引号保持 PowerShell 语义）
    if (q === '"' && s[i] === '\\' && s[i + 1] === '"') {
      out += '"';
      i++;
      continue;
    }
    if (s[i] === q) {
      if (s[i + 1] === q) {
        out += q;
        i++;
        continue;
      }
      return out;
    }
    out += s[i];
  }
  return out;
}

/** 识别并解包所有语句位置的 `powershell/pwsh -Command "…"` 调用（纯函数）。 */
export function inspectPowerShellWrapper(
  command: string
): PowerShellWrapperInspection {
  const scripts: string[] = [];
  let matched = false;
  let opaque = false;

  PS_WRAPPER_INVOKE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PS_WRAPPER_INVOKE_RE.exec(command)) !== null) {
    matched = true;
    const statement = readStatement(command, m.index + m[0].length);
    const flag = findScriptFlag(statement);
    // 无 -Command/-c（如 `-File`）⇒ 内联脚本不存在，本项不声称覆盖
    if (!flag) continue;
    if (
      flag.name === 'encodedcommand' ||
      flag.name === 'enc' ||
      flag.name === 'e'
    ) {
      opaque = true;
      continue;
    }
    const script = stripOuterQuotes(statement.slice(flag.end));
    if (!script) {
      opaque = true;
      continue;
    }
    scripts.push(script);
  }

  return { matched, scripts, opaque };
}

/** 安全分析器**惰性**单例（构造期读配置；避免模块加载时与 config 初始化耦合） */
let sharedAnalyzer: PowerShellSecurityAnalyzer | undefined;
function getAnalyzer(): PowerShellSecurityAnalyzer {
  return (sharedAnalyzer ??= new PowerShellSecurityAnalyzer());
}

/**
 * FIX-15（2026-10-27）：整条命令是否**仅**由一条语句位置的 `powershell|pwsh -Command "…"`
 * 构成（语句外无 `&&` / `;` / `|` / 换行 等串联段）。
 *
 * 用途：bash 侧的复合只读判定把 `powershell` 当"非只读命令"⇒ 恒 `deny`，而内层脚本
 * **已**由 PowerShell 安全链判定通过（`checkPowerShellWrapper` 在此之前已放行）⇒
 * 两道闸结论互斥（真机 10:13:59Z / 10:14:03Z 的只读 `Get-ChildItem … | Select-Object …`
 * 被 `security_analyzer_deny` 拦下）。
 *
 * ⚠️ 多段形态（如 `powershell -Command "x" && del /f y`）**不算**单条：兄弟段未经验证，
 * 必须继续走原 deny，不得被顺带放行。
 */
export function isSinglePowerShellWrapperCommand(command: string): boolean {
  const trimmed = command.trim();
  const head = /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/i.exec(trimmed);
  if (!head) return false;
  // readStatement 在**引号外**遇分隔符截止 ⇒ 单条语句时 rest 为空
  const statement = readStatement(trimmed, head[0].length);
  return trimmed.slice(head[0].length + statement.length).trim() === '';
}

/**
 * 引号外按 `&&` / 单 `&` / `;` / 换行切分；遇 `|`（管道会改变语义）⇒ 空数组（不可委托，fail-closed）。
 *
 * 单 `&` 在 cmd 中与 `&&` 同为语句分隔；是否可委托仍由调用方的"只读 cd 前缀 + 单条包裹"判据决定。
 */
function splitTopLevelStatements(text: string): string[] {
  const parts: string[] = [];
  let buf = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    // 转义双引号不参与定界（同 `readStatement`）
    if (ch === '\\' && text[i + 1] === '"') {
      buf += ch + text[i + 1];
      i++;
      continue;
    }
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      parts.push(buf);
      buf = '';
      continue;
    }
    if (ch === '&') {
      if (text[i + 1] === '&') {
        parts.push(buf);
        buf = '';
        i++;
        continue;
      }
      // 2026-12-07（真机 `session_mxcs0lx8583bdea594`）：cmd 的单 `&` 与 `&&` 同为
      // 语句分隔符。此前一律判"不可委托" ⇒ `cd X & powershell -Command "…"` 被拒，
      // 而等价的 `cd X && powershell -Command "…"` 放行（同一意图两种结论）。
      // 委托边界仍由 `isDelegatedPowerShellCommand` 收紧：前缀只能是只读 `cd`，
      // 末段只能是单条 PowerShell 包裹；其它形态照旧 fail-closed。
      parts.push(buf);
      buf = '';
      continue;
    }
    if (ch === '|') return [];
    buf += ch;
  }
  if (quote) return [];
  parts.push(buf);
  // 空段（`cd x && && powershell …`）⇒ 视为不可委托
  return parts.some((p) => !p.trim()) ? [] : parts.map((p) => p.trim());
}

/** 前置段是否仅为无副作用的 `cd <路径>`（不含管道/重定向/变量展开/其它命令） */
function isReadOnlyCdStatement(statement: string): boolean {
  const s = statement.trim();
  if (!/^cd(?:\s|$)/i.test(s)) return false;
  // `%VAR%`（cmd）/ `$VAR` / 反引号 / 重定向 / 串联一律不放行（fail-closed）
  return !/[%|&<>`$]/.test(s);
}

/**
 * 2026-11-09（会话 `session_mw8fwx3a48ba9e07f9` 复盘）：允许「只读 `cd` 前缀 + 单条 PS 包裹」委托。
 *
 * 真机被拒形态：`cd /d "E:\…" && powershell -Command "Get-ChildItem -Recurse -File | Select-Object …"`
 * —— 前缀 `cd` 无副作用，内层脚本仍由 PowerShell 安全链（`checkPowerShellWrapper`）判定；
 * 旧实现只认「整条命令仅一条语句」⇒ 该形态被判「非只读命令（powershell）」硬拒，
 * 同一轮内第二次环境阻塞即触发 `environment_blocked` 中断。
 *
 * 边界（fail-closed）：前缀**只允许** `cd <路径>`；出现管道 / 重定向 / 变量展开 / 其它命令、
 * 或包裹后面还有兄弟段 ⇒ 不委托，维持原 deny。`&&` 与 cmd 的单 `&` 均视为语句分隔
 * （2026-12-07：两者语义等价，不能再出现"`&&` 放行、`&` 拒绝"的同一意图两种结论）。
 */
export function isDelegatedPowerShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (isSinglePowerShellWrapperCommand(trimmed)) return true;
  const parts = splitTopLevelStatements(trimmed);
  if (parts.length < 2) return false;
  const last = parts[parts.length - 1] ?? '';
  if (!parts.slice(0, -1).every(isReadOnlyCdStatement)) return false;
  return isSinglePowerShellWrapperCommand(last);
}

/**
 * Windows 上「纯 PowerShell 包裹」的**直接执行形态**（不经 `cmd.exe`）。
 */
export interface WindowsPowerShellInvocation {
  program: string;
  args: string[];
  /** 需要并入子进程的环境变量（命令文本已编码进参数，当前恒为空对象） */
  env: Record<string, string>;
  /** 由 `cd` 前缀解析出的工作目录（无前缀时缺省） */
  cwd?: string;
}

/** 从 `cd` 语句取目标路径（去引号 / 展开 `%VAR%`）；无法解析 ⇒ undefined */
function readCdTarget(statement: string): string | undefined {
  const m = /^cd(?:\s+\/d)?\s+(.+)$/i.exec(statement.trim());
  if (!m) return undefined;
  const raw = (m[1] ?? '').trim();
  if (!raw) return undefined;
  const quote = raw[0];
  const unquoted =
    (quote === '"' || quote === "'") && raw.endsWith(quote)
      ? raw.slice(1, -1)
      : raw;
  return unquoted.trim() || undefined;
}

/**
 * UTF-8 编码前置（2026-12-10，真机 `session_mxhlesj1a944eadb81`）：
 * PowerShell 5.1 的 `Get-Content` 默认按系统 ANSI 代码页解码文件，读 UTF-8 中文
 * 会得到 `鏋舵瀯…` 这类乱码；输出编码同理。两项都设为 UTF-8 后，只读查询
 * （`Get-Content` / `ConvertFrom-Json` / `Select-String`）不再破坏中文内容。
 *
 * 显式传 `-Encoding` 的命令不受影响（显式参数优先于默认值）。
 */
const PS_UTF8_ENCODING_PRELUDE =
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' +
  "$PSDefaultParameterValues['Get-Content:Encoding']='utf8';";

/**
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：Windows 上把「纯 PowerShell 包裹」直接
 * 交给 PowerShell 执行，绕开 `cmd.exe` 的引号规则。
 *
 * 背景：bash 工具在 Windows 经 `cmd /d /s /c` 执行，cmd 不认 `\"` 为转义 ⇒ 内层脚本在
 * 转义引号处被重新定界、`|` 被当成 cmd 管道（实测 `'Group-Object' 不是内部或外部命令`）。
 *
 * 仅对**可证明的单条包裹**（可选若干只读 `cd` 前缀）委托；其余形态返回 `null`，保持原路径。
 * 脚本用 `-EncodedCommand`（UTF-16LE Base64）传递：参数里不再有引号/管道，从根上消除二次
 * 解析。`%VAR%` 与 cmd 路径同口径先在 Node 侧展开。
 */
export function buildWindowsPowerShellInvocation(input: {
  command: string;
  env: Record<string, string | undefined>;
  baseCwd?: string;
}): WindowsPowerShellInvocation | null {
  const command = input.command.trim();
  if (!command || !isDelegatedPowerShellCommand(command)) return null;

  const inspection = inspectPowerShellWrapper(command);
  if (
    !inspection.matched ||
    inspection.opaque ||
    inspection.scripts.length !== 1
  ) {
    return null;
  }
  const script = expandWindowsEnvVars(inspection.scripts[0] ?? '', input.env);
  if (!script.trim()) return null;

  // stderr 被重定向时，PowerShell 会把**进度流**序列化成 CLIXML 写进 stderr（真机实测会
  // 污染工具结果）；静默进度不改变业务语义。`param(...)` / `#requires` 必须位于脚本首部
  // ⇒ 这两类保持原样，不前置开关。
  //
  // 2026-12-10（真机 `session_mxhlesj1a944eadb81`，6 次）：PowerShell 5.1 的 `Get-Content`
  // 默认按系统 ANSI 代码页解码 ⇒ 读 UTF-8 中文文件得到乱码（`鏋舵瀯…`），模型据此分析
  // 架构时读到的全是损坏内容。这里把 `Get-Content` 的默认编码与输出编码都设为 UTF-8：
  // 只读场景不改命令语义，且 stdin/文件编码在仓库内统一为 UTF-8。
  const guardedScript = /^\s*(?:param\s*\(|#requires\b)/i.test(script)
    ? script
    : `${PS_UTF8_ENCODING_PRELUDE}$ProgressPreference='SilentlyContinue'; ${script}`;

  PS_WRAPPER_INVOKE_RE.lastIndex = 0;
  const head = PS_WRAPPER_INVOKE_RE.exec(command);
  const exe = (head?.[1] ?? 'powershell').toLowerCase();
  const program = exe.startsWith('pwsh') ? 'pwsh.exe' : 'powershell.exe';

  let cwd = input.baseCwd;
  for (const prefix of splitTopLevelStatements(command).slice(0, -1)) {
    const target = readCdTarget(prefix);
    // `isDelegatedPowerShellCommand` 已保证前缀全是只读 `cd`；解析不出即放弃委托
    if (!target) return null;
    cwd = resolve(
      cwd ?? process.cwd(),
      expandWindowsEnvVars(target, input.env)
    );
  }

  return {
    program,
    args: [
      '-NoProfile',
      '-EncodedCommand',
      Buffer.from(guardedScript, 'utf16le').toString('base64'),
    ],
    env: {},
    ...(cwd ? { cwd } : {}),
  };
}

function deny(message: string, reason: string): ToolResult<unknown> {
  // BUG-8（2026-10-19）：硬拦截必须带 `error`/`success:false`，
  // 否则消费方按 `toolResult.error` 判定时会把拦截误记为成功。
  // P1-2（2026-11-06）：补 `failureKind` —— 安全拦截属**环境阻塞**，缺分类会被
  // `classifyTurn()` 计入 `consecutiveInvalidTurns`（真机 `powershell_wrapper_deny`
  // 成为熔断的第 2 次计数），与 `bashSecurityGate` 的同类分支口径不一致。
  return createToolResult(message, {
    success: false,
    error: message,
    failureKind: 'safety_blocked',
    newMessages: [{ role: 'system', content: `Error: ${message}` }],
    metadata: { securityIntercepted: true, reason },
  });
}

/**
 * BashTool 硬拦截：若命令包含 `powershell/pwsh -Command` 包裹，则对**内层脚本**执行
 * `PowerShellTool` 的同一安全链（分析器 → 白名单 → 沙箱）。
 *
 * @param trustLevel 工作区信任级别（2026-10-31）：与 `BashTool` 同源传入，使
 *   `powershell -Command "…"` 与直接调用 PowerShellTool 的判定口径一致；未传 ⇒ 既有 fail-closed。
 * @returns 命中拦截 / 需人工确认 ⇒ 结果；通过或未包裹 ⇒ `null`
 */
export function checkPowerShellWrapper(
  command: string,
  workingDirectory?: string,
  trustLevel?: string
): ToolResult<unknown> | null {
  // P1（2026-11-22）：壳包裹 PowerShell ⇒ 硬拒（内层脚本未经 PowerShell 安全链，
  // 旧行为是 analyzer `ask` ⇒ 一次点击即可执行）。剥壳判据与基命令白名单同源。
  const chain = unwrapShellChain(command);
  if (
    chain.wrappers.length > 0 &&
    /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b/i.test(chain.command.trim())
  ) {
    return deny(
      `安全检查失败: 禁止用壳包裹 PowerShell（经 ${chain.wrappers.join(' → ')} 包裹）。` +
        '内层脚本无法经过 PowerShell 安全链判定 —— 请直接执行 powershell -Command "…"（或改用 powershell 工具）。',
      'shell_wrapped_powershell'
    );
  }

  const inspection = inspectPowerShellWrapper(command);
  if (!inspection.matched) return null;

  if (inspection.opaque) {
    return deny(
      '安全检查失败: PowerShell 内层脚本无法静态检查（-EncodedCommand / 空脚本），已拒绝执行',
      'powershell_wrapper_opaque'
    );
  }

  for (const script of inspection.scripts) {
    const decision = evaluatePowerShellSecurity(script, {
      workingDirectory,
      analyzer: getAnalyzer(),
      // 2026-10-31：与 BashTool 同一信任级别（未传 ⇒ undefined ⇒ 既有 fail-closed）
      trustLevel,
    });
    if (decision.allowed) continue;

    if (decision.behavior === 'ask') {
      const message = `需要用户确认: ${
        decision.message ?? 'PowerShell 内层命令需要确认'
      }`;
      return createToolResult(message, {
        requireApproval: true,
        approvalReason: 'PowerShell 包裹的内层命令需人工确认（G-07）',
        newMessages: [{ role: 'system', content: message }],
        metadata: {
          securityIntercepted: true,
          reason: 'powershell_wrapper_ask',
        },
      });
    }

    return deny(
      `安全检查失败: ${decision.message ?? 'PowerShell 内层命令被阻止执行'}`,
      'powershell_wrapper_deny'
    );
  }

  return null;
}
