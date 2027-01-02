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
 * G1-A（2026-09-26，《Liri 优化方案》G 组 **选项 A**）：**bash 接入 Landlock**。
 *
 * **背景**：`code_run` 早已经 `landlock-run` 在 Landlock 域内执行（`LinuxSandboxRunner`），
 * 而 `bash` 只有**事前静态黑名单**（`SandboxSecurityChecker`）⇒ Linux 上 bash 无内核级约束。
 * 本模块把 bash 执行接到同一套 Landlock 设施上（`buildLandlockArgv` + `appendWithinLimit` +
 * `readLandlockConfig` 全部复用，**不新造**策略/截断/配置面）。
 *
 * **默认关闭**（`sandbox.landlock.bashEnabled=false`）：bash 是交互式通道，FS 白名单一旦漏声明
 * 用户需要的路径就会**拦掉正常命令**（方案 §4 G1 点名的"误伤"）⇒ 由用户显式开启。
 *
 * **开启后的语义（关键，避免"假受限"）**：
 * - 显式开启却**无法真正受限**（非 Linux/macOS/Windows / 本机 Landlock 不可用）⇒ **拒绝执行**
 *   （fail-closed，B2 同取向："不假装已受限"），错误信息给出可操作的两条出路（关开关 / 换环境）；
 * - helper 初始化失败（landlock exit 125 / Windows helper exit 126）⇒ 由既有 `failClosed` 决定：
 *   `true` 拒绝、`false` 回退普通执行并 WARN；
 * - 命令本身非 0 退出 ⇒ 与原来的 `exec` 路径**同形**（抛错、带出 `stderr`/`code`）。
 *
 * **平台覆盖**：Linux = Landlock、macOS = Seatbelt（`sandbox-exec`）、
 * Windows = Low IL（`win-sandbox-run.exe` + **执行前后临时降级/恢复目录完整性标签**，
 * 见 `bashWindowsSandbox.ts` 与方案 §10）。三者都只隔离**写**。
 *
 * **本项只补"文件系统写"的内核级约束；网络保持"不受限"**（2026-09-29 台账 D-36-①/D-38 更正）：
 * 原实现传 `net.allow = connect_tcp/udp`（意图"放行"）⇒ 经 `--net-connect` 落到内核后实际是
 * **拒绝**该协议 CONNECT（Landlock 语义：handle 即默认拒绝，且该 flag 从不加 net 授权规则）⇒
 * 反而**制造**了它想避免的误伤（`curl`/`git`/`npm` 失败）。而"按任意端口放行 CONNECT"在内核层面
 * **无法表达**（net 规则只能授**具体端口**，`port 0` 只表示 ephemeral）⇒ 正确形态是**根本不 handle
 * 网络**（不设 `net`），内核即视为不受限。另：原实现**无条件**请求 `connect_udp`，在 ABI < 10 的
 * 内核上会让 helper 直接 **exit 125**（"requested NET access beyond kernel ABI"）⇒ 该问题随
 * "不传网络参数"一并消失。
 *
 * ✅ **真机已验（2026-10-05，WSL2）**：门控路由（`eval-forced ⇒ landlock`）与敏感路径拒绝均正确、
 * 普通命令**无误拒**。**缺口②已处置**：WSL2 域内 DNS 曾因 `/etc/resolv.conf` 的符号链接目标
 * （`/mnt/wsl/resolv.conf`）不在白名单而被拒（`curl: (6) Could not resolve host`）⇒ 现**声明**只读
 * 放行 `/mnt/wsl`，并由 `buildLandlockArgv` 的**统一存在性过滤**在路径缺失时丢弃（非 WSL 环境）。
 * 离线用例覆盖门控判据、策略形状、argv 形状与成败分支。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import {
  buildLandlockArgv,
  isSandboxInitFailure,
  LandlockDetector,
  readLandlockConfig,
  isEvalBashLandlockForced,
  runWithLandlock,
  // 2026-10-26：macOS 兜底（Seatbelt = sandbox-exec），与 landlock 同口径「开启即真受限」
  buildMacOSSandboxProfile,
  detectMacOSSandboxCapability,
  runWithSandboxExec,
  processRegistry,
  resolveLandlockHelperPath,
  // G4 围栏 M0-①（2026-11-12）：沙箱拒绝写入时记账（供 sandbox-posture 快照/围栏消费）
  recordSandboxViolation,
} from '@openliri/sandbox';
import type {
  LandlockCapability,
  LandlockConfig,
  LandlockFsAccess,
  LandlockFsRule,
  LandlockPolicy,
  MacOSSandboxCapability,
  ProcessInfo,
  SandboxExecRunInput,
  SandboxExecRunResult,
  WinSandboxRunInput,
  WinSandboxRunResult,
  WindowsSandboxCapability,
} from '@openliri/sandbox';
import {
  resolveAttachmentsDir,
  resolveDownloadsDir,
  resolveOutputDir,
  resolveProjectRoot,
  resolveTempDir,
} from '@openliri/infra/environment';
import { reportBashLandlockGapOnce } from './bashLandlockGap';
// P2（2026-11-07）：bash 未隔离时的**一次性告警**（开关默认关闭 ⇒ 如实说明"现在没隔离"）
import { reportBashSandboxDegradedOnce } from './bashSandboxDegraded';
// 2026-11-07（方案 §10）：Windows 真写隔离 —— 临时降级目录完整性标签 + 执行后恢复；
// 序列（探测 → 授权 → helper 执行 → finally 恢复）收敛在 `runWithWindowsWriteIsolation`，
// 与 `powershell` 工具共用同一实现（方案 §10.5 遗留项）。
import {
  buildWindowsBashInvocation,
  runWithWindowsWriteIsolation,
  isWindowsAccessDenied,
  isWriteDeniedWithZeroExit,
  type IcaclsRunner,
  type UserSidResolver,
} from './bashWindowsSandbox';
import {
  buildWindowsShellSandboxEnv,
  resolveWindowsSandboxTempDir,
} from '../shell/windowsShellSandbox';
import { resolveLinkedWorktreeGitDir } from './windowsIntegrityScan';
import { runShellProcess } from '../shell/shellExecutor';
// 2026-12-03：纯 `powershell -Command` 包裹在 Windows 上直接执行（不经 cmd，避免 `\"` 被重新定界）
import { buildWindowsPowerShellInvocation } from './powerShellWrapper';

const logger = getLogger('tools:bash:landlock-exec');

/** landlock-run helper（与 `LinuxSandboxRunner` **同一解析器**：env → 随包 `bin/` → PATH；T25-11a） */

/**
 * S7（2026-10-09）：把一次 bash 子进程登记进 `ProcessRegistry`，点亮
 * `GET /v1/sandbox/status` 的 `processStats`（原 `register()` 全仓零调用 ⇒ 恒空）。
 *
 * 同步执行的进程在返回时即已结束 ⇒ 直接以**终态**登记（无需 updateStatus 往返）。
 * `pid` 缺失（未取到句柄）或无意义时跳过，不制造空条目。
 */
function registerBashProcess(
  pid: number | undefined,
  command: string,
  status: ProcessInfo['status'],
  exitCode?: number
): void {
  if (pid === undefined) return;
  processRegistry.register({
    pid,
    command,
    status,
    exitCode,
    metadata: { source: 'bash' },
  });
}

const FS_READ_EXECUTE: LandlockFsAccess[] = ['read', 'execute'];
const FS_READ_WRITE: LandlockFsAccess[] = [
  'read',
  'write',
  'execute',
  'make_dir',
  'make_reg',
  'remove',
  'refer',
];

/**
 * 只读系统路径。
 *
 * ⚠️ Landlock 是**白名单**：未声明的路径**连读都不行** ⇒ 漏一个就会让 shell 自身起不来
 * （`/bin/sh` 在 `/bin`、动态库在 `/lib`…）。故这一列**宁可多列**；它并不降低安全性 ——
 * Landlock 只做限制、不提权，仍受 POSIX 权限约束。
 */
const SYSTEM_READ_EXECUTE_PATHS = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/etc',
  '/opt',
  '/proc',
  '/sys',
  '/run',
  '/var',
] as const;

/**
 * 构造 bash 的 Landlock 策略（**纯函数**，便于离线断言形状）。
 *
 * 写权限只给：工作区（cwd）、受管输出/下载/临时目录、`/tmp` 与 `/var/tmp`、常见工具缓存、
 * `/dev`（允许 `2>/dev/null` 这类常规重定向）。
 *
 * 🔒 **`~/.pyapp` 整棵目录树一律不放行**（P0-3-a，2026-09-28）。此前这里是一条
 * `{ path: pyappHome, allow: FS_READ_EXECUTE }`（"只读"）—— 但该目录下**几乎全是敏感内容**：
 * `config.json` / `credentials.json`（凭据）、`data/app.db`（全部会话与台账）、`sessions/`、
 * `memory/`、`knowledge/`、`logs/`、`mcp/`（可能含服务器凭据）、`permissions/`、`settings/`、
 * `snapshots/`、`backups/` …（实测顶层 **25 个目录 + 6 个文件**）。
 * ⇒ "只读"挡得住**改**，挡不住**读**，而读走凭据与会话数据同样是泄露；且 Landlock 无法表达
 * "父目录允许、子目录排除"，逐项枚举非敏感项的净收益为负（敏感项占绝大多数）⇒ **整条移除**是唯一合理形态。
 *
 * **功能面不受影响（有取证，见 `dev_docs/20260926/liri-optimization-plan-20260926.md` 的 P0-3）**：
 * ① 受管产物目录 `output` / `downloads` / `temp` **已单独以读写列出**（它们是 `~/.pyapp` 下的
 *    **具体子路径**，不受本次移除影响）；② 项目内**无内建 bash 命令**需要读 `~/.pyapp`
 *    —— `execBashCommand` 的唯一调用点是 `BashTool.execute`，命令来自用户/模型；
 * ③ 技能按 `project_rules.md §1.15` **仅提示词注入、禁止 shell 执行** ⇒ 无"读 `skills/` 跑脚本"场景；
 * ④ 工具链缓存（`~/.bun` / `~/.npm` / `~/.cache`）与 cwd 均已单独放行。
 */
export function buildBashLandlockPolicy(input: {
  cwd: string;
  abi: number;
  homeDir?: string;
  /**
   * §3-2（2026-10-05 治理）：用户显式声明的**额外可写路径**
   * （`sandbox.landlock.bashExtraWritablePaths`）。缺省 `[]` ⇒ 与治理前策略逐条等价。
   */
  extraWritablePaths?: string[];
}): LandlockPolicy {
  const homeDir = input.homeDir ?? homedir();

  const fs: LandlockFsRule[] = [
    ...SYSTEM_READ_EXECUTE_PATHS.map((path) => ({
      path,
      allow: FS_READ_EXECUTE,
    })),
    // `/dev`：可写（`2>/dev/null`、`>&2` 等常规重定向；只限制不提权，故无额外风险）
    { path: '/dev', allow: FS_READ_WRITE },
    // 工作区
    { path: input.cwd, allow: FS_READ_WRITE },
    // 受管目录（AI 产物落点）
    { path: resolveOutputDir(), allow: FS_READ_WRITE },
    { path: resolveDownloadsDir(), allow: FS_READ_WRITE },
    { path: resolveTempDir(), allow: FS_READ_WRITE },
    // 2026-11-26（长程真机）：附件目录同样是受管落点 —— 真机会话 `session_mwvqkfeb928601d0c4`
    // 把 PDF 提取结果写到 `~/.pyapp/attachments/_agentic_full.txt`；不放进白名单会让
    // 「非只读命令强制沙箱」把这类既有工作流拦成 Access denied。
    { path: resolveAttachmentsDir(), allow: FS_READ_WRITE },
    // 临时区 + 常见工具缓存（bash 里跑 git/npm/bun 需要写缓存）
    { path: '/tmp', allow: FS_READ_WRITE },
    { path: '/var/tmp', allow: FS_READ_WRITE },
    { path: join(homeDir, '.bun'), allow: FS_READ_WRITE },
    { path: join(homeDir, '.npm'), allow: FS_READ_WRITE },
    { path: join(homeDir, '.cache'), allow: FS_READ_WRITE },
    // 缺口②（2026-10-05 WSL2 真机）：域内 DNS 依赖 `/etc/resolv.conf` → `/mnt/wsl/resolv.conf`，
    // 而该符号链接**目标**不在任何其它白名单内 ⇒ 只读放行 `/mnt/wsl`（WSL 内部挂载，通常只含
    // resolv.conf 等只读配置，扩面极小）。
    // 此处**无条件声明**：非 WSL 环境该路径不存在，由 `buildLandlockArgv` 的**存在性过滤**统一丢弃
    // （否则 helper 对缺失路径 exit 125，整只沙箱失效）。
    { path: '/mnt/wsl', allow: FS_READ_EXECUTE },
    // §3-2（2026-10-05）：用户声明的额外可写路径（默认空 ⇒ 策略与治理前逐条等价）。
    // 缺失路径由 `buildLandlockArgv` 的存在性过滤统一丢弃（与上列各条同一机制）。
    ...(input.extraWritablePaths ?? []).map((path) => ({
      path,
      allow: FS_READ_WRITE,
    })),
  ];

  return {
    cwd: input.cwd,
    fs,
    // **不设 `net`** ⇒ 不传网络参数 ⇒ 内核不 handle 网络 ⇒ **不受限**（bash 从来不是网络受限通道）。
    // ⚠️ 不可写成 `{ denyAll: true }`（那会真的禁网、误伤 curl/git/npm）。见 types.ts 的 LandlockNetRule。
    abi: input.abi,
  };
}

/**
 * 「命令执行类工具写隔离」的**受管可写目录清单**（2026-11-27 抽取，单一事实源）。
 *
 * 消费者（此处不复制第二份清单，CS01）：
 *  - bash 的 macOS Seatbelt 白名单（`includeDev: true`）；
 *  - bash 的 Windows Low IL 授权目录；
 *  - REPL / notebook 执行面的沙箱包裹（`packages/tool-code/.../replSandboxSpawn.ts`）。
 *
 * Linux 侧的同一组目录由 `buildBashLandlockPolicy` 逐条写入 landlock 规则。
 */
/** #2813：会话级受管临时目录叶子（低基数、不会被 ~/.pyapp/temp 超大目录过滤连带跳过） */
export function resolveManagedSessionTempDir(sessionId: string): string {
  return resolve(join(resolveTempDir(), 'sessions', sessionId));
}

export function buildShellManagedWritableDirs(input: {
  cwd?: string;
  extraWritablePaths?: string[];
  /** #2813：提供时追加会话级 temp 叶子目录（Windows 写隔离用；避免整棵 temp 被超大过滤跳过） */
  sessionId?: string;
  /** #2813：Windows 使用会话叶子替代整个 temp 根；默认 true 保持其他平台兼容 */
  includeTempRoot?: boolean;
  /**
   * macOS：额外放行 `/dev`（`2>/dev/null`、`>&2` 等 shell 常规重定向）——
   * 与 landlock 策略的 `/dev` 规则**同口径**；不放行会让脚本莫名 `Operation not permitted`。
   */
  includeDev?: boolean;
}): string[] {
  const dirs = [
    input.cwd ?? process.cwd(),
    resolveOutputDir(),
    resolveDownloadsDir(),
    // 2026-11-26：附件目录与 output/downloads/temp 同为受管落点（见 `buildBashLandlockPolicy` 同项注释）
    resolveAttachmentsDir(),
  ];
  if (input.includeTempRoot !== false) dirs.push(resolveTempDir());
  if (input.sessionId) {
    const leaf = resolveManagedSessionTempDir(input.sessionId);
    try {
      mkdirSync(leaf, { recursive: true });
    } catch {
      // @ignore-catch 叶子创建失败时仍交写隔离 fail-closed（不可写）
    }
    dirs.push(leaf);
  }
  if (input.includeDev) dirs.push('/dev');
  dirs.push(...(input.extraWritablePaths ?? []));
  return dirs;
}

/**
 * 从命令里出现的路径推导**工作区内需要写授权的既有目录**（2026-12-07 真机取证）。
 *
 * 背景：Windows Low IL 授权只把 `cwd` 本体的显式标签降为 Low，**已存在的子目录**
 * （如 `app/` / `output/`）的生效标签不会随父目录改变 ⇒ `mkdir output/x` 仍被 MIC
 * 拒绝。调用方 `cwd` 已经整体授予 Low，因此把这些"目标路径最近已存在的祖先目录"
 * 一并显式授权**不扩大写范围**，只是让继承失效的既有子目录可用。
 *
 * 安全边界：只接受 `cwd` 内的路径；控制面 / 工作区外一律丢弃（仍由 preflight 拒绝）。
 */
export function collectWorkspaceWriteTargetDirs(
  paths: readonly string[],
  cwd: string
): string[] {
  const root = resolve(cwd);
  const insideRoot = (target: string): boolean => {
    const rel = relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };
  const out = new Set<string>();
  for (const raw of paths) {
    if (!raw || raw.startsWith('-')) continue;
    const abs = resolve(root, raw);
    if (!insideRoot(abs)) continue;
    let probe = abs;
    for (let depth = 0; depth < 32 && !existsSync(probe); depth++) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    try {
      if (existsSync(probe) && statSync(probe).isFile()) {
        probe = dirname(probe);
      }
      if (!existsSync(probe) || !statSync(probe).isDirectory()) continue;
      if (!insideRoot(probe)) continue;
      out.add(probe);
    } catch {
      // @ignore-catch 探测失败 ⇒ 不放宽写授权（fail-closed）
    }
  }
  return [...out];
}

/** 2026-12-15：脚本文件后缀（仅用于从**脚本内字面路径**推导工作区写目标） */
const SCRIPT_LITERAL_SCAN_EXTENSIONS = new Set([
  '.py',
  '.pyw',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.ps1',
  '.bat',
  '.cmd',
  '.sh',
]);

/** 从文本（命令或脚本正文）提取**路径样**候选（引号/空白分隔；URL 与纯开关跳过） */
function extractPathLikeCandidates(text: string): string[] {
  const out = new Set<string>();
  const add = (raw: string): void => {
    let s = raw.trim().replace(/^['"`]+|['"`]+$/g, '');
    s = s.replace(/[),;]+$/g, '');
    if (!s || s.length > 400) return;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(s)) return; // http(s)/file 等 URL
    if (!/[\\/]/.test(s)) return;
    if (/^[\\/]+$/.test(s)) return;
    // 字面量里的双反斜杠（普通字符串转义）归一为单反斜杠；盘符后保持路径形态
    s = s.replace(/^([A-Za-z]):[\\/]+/, '$1:\\').replace(/\\{2,}/g, '\\');
    out.add(s);
  };

  const quoted = /['"`]([^'"`\r\n]{1,400})['"`]/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(text)) !== null) {
    const inner = match[1] ?? '';
    if (/[\\/]/.test(inner)) add(inner);
  }
  for (const token of text.split(/[\s;|&<>()=,]+/)) {
    if (/[\\/]/.test(token)) add(token);
  }
  // P1（#2795）：内联脚本（python -c / node -e）里的路径常嵌在原始字符串/成对引号内，
  // 上面的成对引号扫描只认“同种引号且无嵌套”，会漏掉 `p=r'C:\...'` 这类写法。
  // 直接按路径片段形态补充扫描（禁止从 URL 协议中间起匹配）。
  const pathFragment =
    /(?<![A-Za-z0-9+.-])(?:[A-Za-z]:[\\/]|\\\\|(?:\.{1,2}[\\/])|[A-Za-z0-9_.-]+[\\/])[^'"`\r\n\s;,|&<>()=\[\]]*/g;
  let fragment: RegExpExecArray | null;
  while ((fragment = pathFragment.exec(text)) !== null) {
    if (fragment[0].includes('/') || fragment[0].includes('\\')) {
      add(fragment[0]);
    }
  }
  return [...out];
}

/** 从脚本正文提取**文件名样**字面量（用于与同脚本出现的目录字面量拼接成目标文件） */
function extractFilenameLikeLiterals(text: string): string[] {
  const out = new Set<string>();
  const quoted = /['"`]([^'"`\r\n]{1,160})['"`]/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(text)) !== null) {
    const s = (match[1] ?? '').trim();
    if (!s || /[\\/]/.test(s) || s.includes('..')) continue;
    if (!/^[^\\/:*?"<>|\r\n]+\.[A-Za-z0-9]{1,12}$/.test(s)) continue;
    out.add(s);
  }
  return [...out];
}

/**
 * 2026-12-15（P0-5）：收集工作区内**可写对象**（既有文件 + 既有目录）。
 *
 * 为何同时包含文件：Windows 既有文件保留自身 Medium 标签，仅把父目录降为 Low
 * **不足以**让 Low 进程删除/改写既有文件（实测 `Remove-Item` 仍 Access denied）。
 * 仅接受 cwd 内路径；工作区外/控制面一律丢弃（仍由 preflight 拒绝）。
 */
export function collectWorkspaceWriteTargetPaths(
  paths: readonly string[],
  cwd: string
): string[] {
  const root = resolve(cwd);
  const insideRoot = (target: string): boolean => {
    const rel = relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };
  const addExistingAncestorDir = (target: string): void => {
    let probe = target;
    for (let depth = 0; depth < 32 && !existsSync(probe); depth++) {
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    try {
      if (existsSync(probe) && statSync(probe).isFile()) probe = dirname(probe);
      if (!existsSync(probe) || !statSync(probe).isDirectory()) return;
      if (!insideRoot(probe)) return;
      out.add(probe);
    } catch {
      // @ignore-catch 探测失败 ⇒ 不放宽写授权（fail-closed）
    }
  };

  const out = new Set<string>();
  for (const raw of paths) {
    if (!raw || raw.startsWith('-')) continue;
    const abs = resolve(root, raw);
    if (!insideRoot(abs)) continue;
    try {
      if (existsSync(abs) && statSync(abs).isFile()) {
        out.add(abs);
        const parent = dirname(abs);
        if (insideRoot(parent) && existsSync(parent)) out.add(parent);
        continue;
      }
      addExistingAncestorDir(abs);
    } catch {
      // @ignore-catch 探测失败 ⇒ 不放宽写授权（fail-closed）
    }
  }
  return [...out];
}

/**
 * 2026-12-15（会话 `session_mxof4d8dda8faa1a8f`，P0-5）：**为一次 shell 命令推导工作区写授权对象**。
 *
 * 相比只看绝对路径 `std.paths`，这里额外覆盖：
 * 1. 相对路径（如 `python output\_cleanup_drafts.py`）；
 * 2. 命令调用的脚本文件（`.py/.js/.ps1…`）内部的**字面路径**（如脚本把产物写到 `output/…`）；
 * 3. 脚本里「目录字面量 + 文件名字面量」的组合（如 `base = r"…\output"` + `targets = ["a.docx", …]`
 *    —— 清理脚本的常见形态；只取工作区内**已存在**的文件，不枚举目录）。
 *
 * 每个命中对象同时包含**既有文件本身**与其父目录（Low IL 下文件自身标签不会随父目录生效）。
 * 安全边界与 `collectWorkspaceWriteTargetPaths` 一致：只接受 `cwd` 内路径；控制面/工作区外丢弃；
 * 脚本读取失败/超限（>512KB）时静默跳过（不放宽）。
 */
const GIT_METADATA_FILES = [
  'FETCH_HEAD',
  'HEAD',
  'ORIG_HEAD',
  'index',
  'packed-refs',
  'config',
  'COMMIT_EDITMSG',
  'MERGE_HEAD',
  'MERGE_MSG',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'SQUASH_MSG',
] as const;
const GIT_METADATA_DIRS = ['refs', 'logs'] as const;
/**
 * #2614：已有仓库里这些目录常带**显式** Medium 标签（历史授权/传播遗留），
 * 显式标签不随父目录继承 ⇒ 仅把 `.git` 降 Low 仍无法在 Low IL 下写 pack/对象元数据。
 * 只授权目录本身（`objects/pack` 可能很大，不递归枚举文件，新文件按继承继承 Low 标签）。
 */
const GIT_METADATA_EXTRA_DIRS = [
  'hooks',
  'info',
  'objects/info',
  'objects/pack',
  'worktrees',
] as const;
const GIT_METADATA_MAX_FILES = 512;

/**
 * #1867 / #2614：枚举 .git 下既有元数据文件与目录（不扫 objects 分片目录，避免大仓库授权膨胀）。
 * 仅返回确实存在项；失败静默不放宽（调用方仍保留 .git 目录授权）。
 * 运行期新建的文件（`index.lock` / `HEAD.lock` / 新 `FETCH_HEAD`）由已授权的 `.git` 目录继承覆盖，
 * 因此这里只需覆盖**既有**的显式标签对象。
 */
function collectExistingGitMetadataTargets(gitDir: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (p: string): void => {
    const key = resolve(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  const addFile = (p: string): void => {
    try {
      if (existsSync(p) && statSync(p).isFile()) push(p);
    } catch {
      // @ignore-catch 探测失败 ⇒ 不追加文件授权（fail-closed）
    }
  };
  const addDir = (p: string): void => {
    try {
      if (existsSync(p) && statSync(p).isDirectory()) push(p);
    } catch {
      // @ignore-catch 探测失败 ⇒ 不追加目录授权
    }
  };
  for (const name of GIT_METADATA_FILES) {
    addFile(join(gitDir, name));
  }
  for (const name of GIT_METADATA_EXTRA_DIRS) {
    addDir(join(gitDir, name));
  }
  const walk = (dir: string, depth: number): void => {
    if (depth > 4 || out.length >= GIT_METADATA_MAX_FILES) return;
    addDir(dir);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      // @ignore-catch 目录不可读 ⇒ 跳过该目录
      return;
    }
    for (const entry of entries) {
      if (out.length >= GIT_METADATA_MAX_FILES) return;
      const p = join(dir, entry.name);
      try {
        if (entry.isDirectory()) walk(p, depth + 1);
        else if (entry.isFile()) push(p);
      } catch {
        // @ignore-catch 单条目探测失败 ⇒ 跳过
      }
    }
  };
  for (const dirName of GIT_METADATA_DIRS) {
    const dir = join(gitDir, dirName);
    try {
      if (existsSync(dir) && statSync(dir).isDirectory()) walk(dir, 0);
    } catch {
      // @ignore-catch 探测失败 ⇒ 跳过该目录
    }
  }
  return out;
}

export interface GitWriteContext {
  /** 当前 worktree 的真实 gitdir（主仓 = `<repo>/.git`；linked worktree = `<main>/.git/worktrees/<name>`） */
  gitDir: string;
  /** 共享 git 元数据目录（主仓 `.git`；linked worktree 由 `commondir` 指向） */
  commonGitDir: string;
  /** 仓库主工作树根（主仓根；`repoRoot = dirname(commonGitDir)`） */
  repoRoot: string;
}

/**
 * #2614 / #2785：定位命令所处的 git 上下文（含 linked worktree）。
 *
 * 先看 `cwd/.git`：目录 = 主仓；文件 = git worktree 指针（由 `resolveLinkedWorktreeGitDir` 解析）。
 * 若 cwd 是仓库子目录，则**向上**找最近的 `.git`（上限 = 工作区根，不越出工作区）。
 */
function realPathOrResolvedForGit(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isSameOrInsideGitPath(root: string, target: string): boolean {
  const rel = relative(root, target);
  return (
    rel === '' ||
    (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  );
}

export function resolveGitWriteContext(root: string): GitWriteContext | null {
  const start = resolve(root);
  const probe = (base: string): { gitDir: string; linked: boolean } | null => {
    const dotGit = join(base, '.git');
    try {
      if (existsSync(dotGit) && statSync(dotGit).isDirectory()) {
        return { gitDir: dotGit, linked: false };
      }
      if (existsSync(dotGit) && statSync(dotGit).isFile()) {
        const linked = resolveLinkedWorktreeGitDir(base);
        return linked ? { gitDir: linked, linked: true } : null;
      }
    } catch {
      // @ignore-catch 探测失败 ⇒ 继续尝试祖先
    }
    return null;
  };

  let hit = probe(start);
  if (!hit) {
    const workspaceRoot = resolve(resolveProjectRoot());
    const relRoot = relative(workspaceRoot, start);
    const insideWorkspace =
      relRoot === '' || (!relRoot.startsWith('..') && !isAbsolute(relRoot));
    if (insideWorkspace) {
      let dir = start;
      for (let depth = 0; depth < 32; depth++) {
        if (relative(workspaceRoot, dir) === '') break;
        const parent = dirname(dir);
        if (parent === dir) break;
        const relParent = relative(workspaceRoot, parent);
        if (relParent.startsWith('..') || isAbsolute(relParent)) break;
        dir = parent;
        hit = probe(dir);
        if (hit) break;
      }
    }
  }
  if (!hit) return null;

  const gitDir = realPathOrResolvedForGit(resolve(hit.gitDir));
  let commonGitDir = gitDir;
  if (hit.linked) {
    try {
      const raw = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
      if (!raw) return null;
      commonGitDir = realPathOrResolvedForGit(resolve(gitDir, raw));
      if (!statSync(commonGitDir).isDirectory()) return null;
      if (basename(commonGitDir) !== '.git') return null;
    } catch {
      // @ignore-catch 缺/坏 commondir ⇒ 拒绝该 worktree 授权（fail-closed）
      return null;
    }
  }
  const repoRoot = dirname(commonGitDir);
  const repoReal = realPathOrResolvedForGit(repoRoot);
  const startReal = realPathOrResolvedForGit(start);
  // 安全边界：cwd、worktree gitdir、commonGitDir 都必须落在 repoRoot 的真实路径内，
  // 拒绝 symlink/junction 或恶意 .git 指针把写授权带到仓库之外。
  if (!isSameOrInsideGitPath(repoReal, startReal)) return null;
  if (!isSameOrInsideGitPath(repoReal, gitDir)) return null;
  if (
    !isSameOrInsideGitPath(repoReal, realPathOrResolvedForGit(commonGitDir))
  ) {
    return null;
  }
  if (hit.linked && !isSameOrInsideGitPath(commonGitDir, gitDir)) return null;
  return { gitDir, commonGitDir, repoRoot };
}

/** 保留旧调用名兼容性（内部委托到 `resolveGitWriteContext` 的 gitDir） */
export function resolveGitDirForCommand(root: string): string | null {
  return resolveGitWriteContext(root)?.gitDir ?? null;
}

export function collectWorkspaceWriteTargetsForCommand(
  command: string,
  paths: readonly string[],
  cwd: string
): string[] {
  const root = resolve(cwd);
  const insideRoot = (target: string): boolean => {
    const rel = relative(root, target);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };

  const candidates = new Set<string>([
    ...paths,
    ...extractPathLikeCandidates(command),
  ]);
  // #1853 / #1867 / #2614：git 写元数据命令需要写 .git（FETCH_HEAD/index/refs/objects 等）。
  // 仅授权目录在 Windows 上不足以改写既有 Medium 标签对象（见 collectWorkspaceWriteTargetPaths 注释），
  // 因此除 .git 目录外，再把既有元数据文件/目录作为候选纳入（文件本身 + 父目录）。
  let gitTargets: string[] = [];
  if (
    /\bgit\b[\s\S]*?\b(?:fetch|pull|push|commit|merge|rebase|checkout|switch|reset|restore|add|rm|mv|clean|stash|cherry-pick|revert|tag|branch|init|clone|remote|submodule)\b/i.test(
      command
    )
  ) {
    const context = resolveGitWriteContext(root);
    if (context) {
      const gitDirs = Array.from(
        new Set([context.gitDir, context.commonGitDir].map((p) => resolve(p)))
      );
      gitTargets = gitDirs.flatMap((gitDir) =>
        collectWorkspaceWriteTargetPaths(
          [gitDir, ...collectExistingGitMetadataTargets(gitDir)],
          context.repoRoot
        )
      );
    }
  }
  const scriptCandidates = new Set<string>();
  for (const raw of [...candidates]) {
    if (!raw || raw.startsWith('-')) continue;
    const abs = resolve(root, raw);
    if (!insideRoot(abs)) continue;
    try {
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      if (!SCRIPT_LITERAL_SCAN_EXTENSIONS.has(extname(abs).toLowerCase()))
        continue;
      if (statSync(abs).size > 512 * 1024) continue;
      const source = readFileSync(abs, 'utf8');
      const dirCandidates: string[] = [];
      for (const p of extractPathLikeCandidates(source)) {
        scriptCandidates.add(p);
        const pAbs = resolve(root, p);
        if (!insideRoot(pAbs)) continue;
        try {
          if (existsSync(pAbs) && statSync(pAbs).isDirectory())
            dirCandidates.push(pAbs);
        } catch {
          // @ignore-catch 探测失败 ⇒ 不追加
        }
      }
      const filenames = extractFilenameLikeLiterals(source);
      for (const dir of dirCandidates) {
        for (const name of filenames) {
          const candidate = resolve(dir, name);
          if (!insideRoot(candidate)) continue;
          try {
            if (existsSync(candidate) && statSync(candidate).isFile()) {
              scriptCandidates.add(candidate);
            }
          } catch {
            // @ignore-catch 探测失败 ⇒ 不追加
          }
        }
      }
    } catch {
      // @ignore-catch 脚本不可读/探测失败 ⇒ 不追加写授权（fail-closed）
    }
  }
  const merged = [
    ...new Set([
      ...collectWorkspaceWriteTargetPaths(
        [...candidates, ...scriptCandidates],
        root
      ),
      ...gitTargets,
    ]),
  ];
  // 系统 Temp 根是整棵大树且不可递归授权；命令引用 %TEMP% 时只授权本次沙箱专用叶子目录。
  const systemTemp = resolve(tmpdir());
  const sandboxTemp = resolve(resolveWindowsSandboxTempDir());
  const touchesSystemTemp =
    /%TEMP%|%TMP%|\$env:TEMP|\$env:TMP|\$TEMP\b|\$TMP\b/i.test(command);
  const filtered = merged.filter(
    (target) => resolve(target).toLowerCase() !== systemTemp.toLowerCase()
  );
  if (touchesSystemTemp && !filtered.includes(sandboxTemp)) {
    filtered.push(sandboxTemp);
  }
  return filtered;
}

const ENV_WRITE_ROOT_KEYS = [
  'LIRI_HOME',
  'LIRI_DATA_DIR',
  'TEMP',
  'TMP',
  'TMPDIR',
] as const;

/**
 * #1843：从显式 env 中的已知运行时根目录推导工作区写目标。
 *
 * 只接受落在 `workspaceRoot` 内的路径（仍由控制面保护拒绝 `~/.pyapp/data` 等）；
 * 用于覆盖模型设置 `LIRI_HOME` 指向工作区兄弟目录（如 `.tmp-liri-home`）的场景。
 */
export function collectEnvWriteTargetsForCommand(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined,
  cwd: string,
  options: { workspaceRoot?: string } = {}
): string[] {
  if (!env) return [];
  const workspaceRoot = resolve(options.workspaceRoot ?? resolveProjectRoot());
  const cwdResolved = resolve(cwd);
  const insideWorkspace = (target: string): boolean => {
    const rel = relative(workspaceRoot, target);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };
  // 默认只允许 cwd 或项目根内的路径；避免把任意 env 值变成写授权
  if (!insideWorkspace(cwdResolved)) return [];
  const out = new Set<string>();
  for (const key of ENV_WRITE_ROOT_KEYS) {
    const raw = env[key];
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().replace(/^["']|["']$/g, '');
    if (!trimmed) continue;
    const abs = resolve(trimmed);
    if (!insideWorkspace(abs)) continue;
    for (const target of collectWorkspaceWriteTargetPaths(
      [abs],
      workspaceRoot
    )) {
      out.add(target);
    }
  }
  return [...out];
}

/**
 * #1843：测试/构建工具的内部缓存目录（Vitest/Vite 会写 `node_modules/.vite-temp`）。
 *
 * 仅在命令确实是 Vitest/Vite 或 test 脚本时追加，普通命令不扩大写范围。
 */
export function collectTestRunnerWriteTargetsForCommand(
  command: string | undefined,
  cwd: string
): string[] {
  const text = command ?? '';
  if (
    !/\b(?:vitest|vite)\b|\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test\b/i.test(
      text
    )
  ) {
    return [];
  }
  const root = resolve(cwd);
  return collectWorkspaceWriteTargetPaths(
    [
      resolve(root, 'node_modules', '.vite-temp'),
      resolve(root, 'node_modules', '.vite'),
    ],
    root
  );
}

/** 门控判定结果（`refuse` 时 `message` 必填，供用户可操作地排障） */
export interface BashLandlockGate {
  mode: 'plain' | 'landlock' | 'sandbox-exec' | 'windows-low-il' | 'refuse';
  reason:
    | 'master-off'
    | 'switch-off'
    | 'platform-unsupported'
    | 'capability-unavailable'
    | 'macos-enabled'
    | 'macos-capability-unavailable'
    | 'windows-enabled'
    | 'eval-forced'
    | 'eval-forced-fallback'
    | 'required-sandbox'
    | 'required-unavailable'
    | 'enabled';
  message?: string;
}

/**
 * 纯判据：开关 / 平台 / 能力 → 走哪条路径（**零 IO**）。
 *
 * 三类结果：`plain`（开关关闭，走原路径）、`landlock`（真受限）、`refuse`（**开启但无法受限** ⇒ 拒绝）。
 *
 * P0-4 ②（2026-10-04）：`evalForced=true` 时走**评测期强制**分支 —— **capability-gated**：
 *   能力可用 ⇒ `landlock`；不可用 ⇒ **`plain`（回退，绝不 `refuse`）**，避免打断非 Linux 评测。
 *   ⚠️ 需 Linux 真实评测运行验证（开启后受 FS 白名单约束，须确认不误拒）。
 */
export function decideBashLandlockGate(input: {
  config: LandlockConfig;
  platform: NodeJS.Platform;
  capability: LandlockCapability | null;
  /** 2026-10-26：macOS Seatbelt 能力（仅 `platform === 'darwin'` 时有意义；缺省按不可用处理） */
  macCapability?: MacOSSandboxCapability | null;
  /** P0-4 ②：评测期**请求**强制（见 `sandbox/landlock/config.ts` 的 `ENV_EVAL_BASH_LANDLOCK`） */
  evalForced?: boolean;
  /**
   * 2026-11-26（用户裁定）：**危险/需审批命令强制沙箱**。
   *
   * 语义：需要人工审批的命令（非只读 / 非白名单 / 非已放行）一律在平台沙箱内执行，
   * **不受 `sandbox.landlock.bashEnabled` 开关影响**（该开关从此只管辖"普通命令"）。
   * 沙箱不可用（平台不支持 / helper 缺失 / 能力探测失败）⇒ **降级 plain**（用户裁定：
   * 降级并保留审批卡，而不是拒绝执行），由调用方记录显式告警。
   */
  required?: boolean;
}): BashLandlockGate {
  const {
    config,
    platform,
    capability,
    macCapability = null,
    evalForced = false,
    required = false,
  } = input;

  if (!config.enabled) return { mode: 'plain', reason: 'master-off' };

  // P0-4 ②（2026-10-04）：评测期强制 —— capability-gated；不可用**回退 plain**（不 refuse）
  if (evalForced) {
    if (platform === 'linux' && capability?.available) {
      return { mode: 'landlock', reason: 'eval-forced' };
    }
    return { mode: 'plain', reason: 'eval-forced-fallback' };
  }

  // 2026-11-26：危险/需审批命令 —— 忽略 bashEnabled，按平台强制；不可用 ⇒ 降级 plain
  if (required) {
    if (platform === 'darwin') {
      return macCapability?.available
        ? { mode: 'sandbox-exec', reason: 'required-sandbox' }
        : { mode: 'plain', reason: 'required-unavailable' };
    }
    if (platform === 'win32') {
      // helper 缺失 / icacls 授权失败由调用方按既有路径处理（本判据只负责"走 Windows 沙箱"）
      return { mode: 'windows-low-il', reason: 'required-sandbox' };
    }
    if (platform === 'linux' && capability?.available) {
      return { mode: 'landlock', reason: 'required-sandbox' };
    }
    return { mode: 'plain', reason: 'required-unavailable' };
  }

  if (!config.bashEnabled) return { mode: 'plain', reason: 'switch-off' };

  // 2026-10-26：macOS 走 Seatbelt（`sandbox-exec`）。与 Linux 同口径 —— 开启即真受限，
  // 能力不可用则**拒绝执行**（不静默降级为 plain）。
  if (platform === 'darwin') {
    if (!macCapability?.available) {
      return {
        mode: 'refuse',
        reason: 'macos-capability-unavailable',
        message:
          `已开启 sandbox.landlock.bashEnabled，但本机 macOS 沙箱不可用（原因：${macCapability?.reason ?? '未知'}）。` +
          `为保证"开启即真受限"，本次命令被拒绝执行，而不是静默降级。` +
          `请确认系统存在 /usr/bin/sandbox-exec，或关闭该开关（config.json 的 sandbox.landlock.bashEnabled）。`,
      };
    }
    return { mode: 'sandbox-exec', reason: 'macos-enabled' };
  }

  // 2026-11-07（方案 §10）：Windows 走 Low IL helper，并由调用方在**执行前后**临时降级/恢复
  // 可写目录的完整性标签（`bashWindowsSandbox.ts`）。helper 缺失 / 授权失败时由调用方按
  // `failClosed` 决定拒绝还是降级 —— 判据在这里只负责「开关开着 ⇒ 走 Windows 沙箱路径」。
  if (platform === 'win32') {
    return { mode: 'windows-low-il', reason: 'windows-enabled' };
  }

  if (platform !== 'linux') {
    return {
      mode: 'refuse',
      reason: 'platform-unsupported',
      message:
        `已开启 sandbox.landlock.bashEnabled，但当前平台（${platform}）不支持 Landlock（仅 Linux 内核 5.13+）。` +
        `为保证"开启即真受限"，本次命令被拒绝执行，而不是静默降级。` +
        `请关闭该开关（config.json 的 sandbox.landlock.bashEnabled），或改在 Linux 上运行。`,
    };
  }

  if (!capability?.available) {
    return {
      mode: 'refuse',
      reason: 'capability-unavailable',
      message:
        `已开启 sandbox.landlock.bashEnabled，但本机 Landlock 不可用（原因：${capability?.reason ?? '未知'}）。` +
        `为保证"开启即真受限"，本次命令被拒绝执行，而不是静默降级。` +
        `请安装 landlock-run helper（或设置 LANDLOCK_RUN_HELPER）并使用支持 Landlock 的内核，或关闭该开关。`,
    };
  }

  return { mode: 'landlock', reason: 'enabled' };
}

export interface LandlockHelperRunInput {
  helperPath: string;
  /**
   * 已构建的 helper argv（`[...buildLandlockArgv(policy), '--', '/bin/sh', '-c', command]`）。
   * **保留供注入式 runner / 离线测试断言 argv 形状**；默认 runner 改为按 `policy`+`command`
   * 委托 `runWithLandlock`（S5，2026-10-09：消除与 sandbox 侧重复的 spawn/切片实现）。
   */
  argv: string[];
  /** Landlock 策略（默认 runner 据此委托 `runWithLandlock`） */
  policy: LandlockPolicy;
  /** 待执行命令（默认 runner 据此委托 `runWithLandlock`） */
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** 输出硬上限（**按字符**比较，与 B1 / PTY 同口径） */
  maxBufferChars: number;
  /** R21（2026-10-09）：取消/中止信号 ⇒ 按**进程树**强杀（防 shell 与孙进程孤儿化） */
  signal?: AbortSignal;
}

export interface LandlockHelperResult {
  stdout: string;
  stderr: string;
  /** `null` = 未取到退出码（spawn 失败 / 被杀 / 超时） */
  exitCode: number | null;
  timedOut: boolean;
  error?: Error;
  /** 子进程 PID（S7：供 `ProcessRegistry` 登记） */
  pid?: number;
}

/** helper 执行器（**可注入**：离线测试无需 Linux） */
export type LandlockHelperRunner = (
  input: LandlockHelperRunInput
) => Promise<LandlockHelperResult>;

/**
 * 默认 helper 执行器：**委托 `runWithLandlock`**（S5，2026-10-09）。
 *
 * 原实现在此处内联 `spawn` + 逐块切片 + error/close 承接，与 `sandbox/landlock/runWithLandlock.ts`
 * 的同类逻辑**重复**；现 `runWithLandlock` 已补齐 `maxBufferChars`（`appendWithinLimit` 软限）、
 * `timedOut`、`error` 三态（与 `LandlockHelperResult` 同形）⇒ 本 runner 收敛为薄适配层。
 *
 * `input.argv` 不再被默认 runner 使用（改由 `policy`+`command` 委托重建），保留仅为注入式
 * runner 与离线 argv 断言。
 */
export const defaultLandlockHelperRunner: LandlockHelperRunner = async (
  input
) => {
  const result = await runWithLandlock(input.policy, input.command, {
    helperPath: input.helperPath,
    cwd: input.cwd,
    env: input.env,
    timeoutMs: input.timeoutMs,
    maxBufferChars: input.maxBufferChars,
    // R21：把取消信号透传进沙箱执行器（abort ⇒ 强杀进程树）
    ...(input.signal ? { signal: input.signal } : {}),
  });
  // S7（2026-10-09）：以终态登记进 `ProcessRegistry`（进程已在返回前结束）
  registerBashProcess(
    result.pid,
    input.command,
    result.error ? 'error' : result.timedOut ? 'timed_out' : 'completed',
    result.exitCode ?? undefined
  );
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    error: result.error,
    pid: result.pid,
  };
};

/** 普通（非 Landlock）执行器签名；**导出**以便调用方/测试注入替身 */
export type PlainRunner = (
  command: string,
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    maxBuffer: number;
    /** R21（2026-10-09）：取消/中止信号 ⇒ 按**进程树**强杀 */
    signal?: AbortSignal;
  }
) => Promise<{ stdout: string; stderr: string; pid?: number }>;

/**
 * 原路径执行器（顶层 `exec`，行为与改造前一致；S7 起额外登记进程）。
 *
 * 2026-12-03（真机 `session_mx750bpp9ba2bf2918`）：Windows 上「纯 PowerShell 包裹」改为
 * `execFile(powershell.exe, ['-NoProfile','-EncodedCommand', base64])` —— 不经 `cmd.exe`，
 * 内层脚本里的 `\"` / 管道不会再被 cmd 重新定界。其余命令仍走原 `exec`（行为不变）。
 */
const defaultPlainRunner: PlainRunner = async (command, options) => {
  const psInvocation =
    process.platform === 'win32'
      ? buildWindowsPowerShellInvocation({
          command,
          env: options.env,
          ...(options.cwd ? { baseCwd: options.cwd } : {}),
        })
      : null;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (value !== undefined) env[key] = value;
  }
  const effectiveCwd = psInvocation?.cwd ?? options.cwd;
  // Task 5：Bash 普通执行路径接入共享 shellExecutor（统一 spawn/timeout/abort 杀进程树/解码）。
  const result = await runShellProcess(
    {
      shell: process.platform === 'win32' ? 'windows-cmd' : 'posix-bash',
      command,
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      timeoutMs: options.timeout,
      ...(options.signal ? { signal: options.signal } : {}),
      env,
    },
    {
      maxOutputChars: options.maxBuffer,
      ...(psInvocation
        ? {
            spawnSpec: {
              program: psInvocation.program,
              args: psInvocation.args,
            },
          }
        : {}),
    }
  );
  const killed =
    result.exitCode === null &&
    result.failureKind !== 'env_unavailable' &&
    result.failureKind !== 'tool_error';
  registerBashProcess(
    undefined,
    command,
    killed ? 'timed_out' : 'completed',
    result.exitCode ?? undefined
  );
  if (result.status === 'success') {
    return { stdout: result.stdout, stderr: result.stderr };
  }
  const error = new Error(
    killed
      ? `Command timed out after ${options.timeout}ms`
      : `Command failed: ${command}\n${result.stderr}`
  ) as Error & {
    killed?: boolean;
    code?: unknown;
    stdout?: string;
    stderr?: string;
  };
  error.killed = killed;
  error.stdout = result.stdout;
  error.stderr = result.stderr;
  const errorCode = (result.metadata as { errorCode?: string } | undefined)
    ?.errorCode;
  if (result.exitCode !== null) error.code = result.exitCode;
  else if (errorCode) error.code = errorCode;
  throw error;
};

export interface BashExecDeps {
  config?: LandlockConfig;
  /** P0-4 ②：评测期强制（默认读 env；测试可注入） */
  evalForced?: boolean;
  platform?: NodeJS.Platform;
  detect?: () => Promise<LandlockCapability>;
  runHelper?: LandlockHelperRunner;
  runPlain?: PlainRunner;
  helperPath?: string;
  /** 规则路径存在性判定（默认 `fs.existsSync`，见 `buildLandlockArgv`）；测试可注入 */
  pathExists?: (path: string) => boolean;
  /** 2026-10-26：macOS 能力探测（默认 `detectMacOSSandboxCapability`；测试可注入） */
  detectMac?: () => MacOSSandboxCapability;
  /** 2026-10-26：`sandbox-exec` 执行器（默认 `runWithSandboxExec`；测试可注入） */
  runSandboxExec?: (
    input: SandboxExecRunInput
  ) => Promise<SandboxExecRunResult>;
  /** 2026-11-07：Windows Low IL 能力探测（默认 `detectWindowsSandboxCapability`；测试可注入） */
  detectWin?: () => WindowsSandboxCapability;
  /** 2026-11-07：Windows Low IL 执行器（默认 `runWithWinSandbox`；测试可注入） */
  runWinSandbox?: (input: WinSandboxRunInput) => Promise<WinSandboxRunResult>;
  /** 2026-11-07：`icacls` 执行器（默认真实调用；测试注入以免改真实 ACL） */
  runIcacls?: IcaclsRunner;
  /** 2026-11-07：授权台账路径（默认 `~/.pyapp/data/…`；测试注入临时文件） */
  winGrantJournalPath?: string;
  /** 2026-11-07：目录存在性判定（默认 `fs.existsSync`；测试可注入） */
  winPathExists?: (path: string) => boolean;
  /** 2026-11-07：当前用户 SID（默认 `whoami /user`；测试注入以免真起进程） */
  winResolveUserSid?: UserSidResolver;
  /** 2027-01-02：控制面数据目录（默认 `resolveDataDir()`；测试注入） */
  winDataDir?: string;
}

export interface BashExecInput {
  command: string;
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBufferChars: number;
  /** R21（2026-10-09）：取消/中止信号（来自 `ToolUseContext.abortController`）⇒ 强杀进程树 */
  signal?: AbortSignal;
  /**
   * 2026-11-26（用户裁定）：**危险/需审批命令强制沙箱**。
   *
   * 由调用方（BashTool / PowerShellTool）在「本次命令需要人工审批」时置 `true`：
   * 该命令必须进平台沙箱，`sandbox.landlock.bashEnabled` 开关不再适用；
   * 沙箱不可用 ⇒ 降级 plain（保留审批卡）并记 `bash: sandbox_required_unavailable` 告警。
   */
  sandboxRequired?: boolean;
  /**
   * 2026-11-26（fail-closed）：本次命令的审批卡**已被"沙箱覆盖"免掉**（`BashTool.sandboxCoversAsk`）。
   *
   * 语义：免审批是拿"命令会被真隔离"换来的 ⇒ 执行期一旦无法施加隔离，必须**拒绝执行**
   *（否则就是"已免审批却裸跑"）。为 `false`（审批卡确实弹过）时维持既定降级语义：
   * 不可用 ⇒ 降级 plain 并保留审批。
   */
  approvalSkipped?: boolean;
  /**
   * 2026-12-07：命令路径推导出的、工作区内需要写授权的既有目录。
   *
   * 仅 Windows Low IL 使用（修复"父目录降 Low 后既有子目录仍不可写"）；其他平台忽略。
   */
  writeTargetDirs?: string[];
  /** #2813：会话 id，用于授权 temp/sessions/<sessionId> 叶子 */
  sessionId?: string;
  deps?: BashExecDeps;
}

/** 非 0 退出时构造与 `exec` **同形**的错误（调用方按 `stderr`/`code` 归因） */
function commandFailedError(input: {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  /** 追加在错误信息末尾的归因标记（如 `［sandbox_denied: write］`） */
  suffix?: string;
  /** 结构化归因（沙箱写拒绝）：供 `BashTool` 的 failureKind 判定，不解析文案 */
  sandboxDenied?: 'write';
}): Error {
  const error = new Error(
    `Command failed: ${input.command}${input.stderr ? `\n${input.stderr}` : ''}${input.suffix ?? ''}`
  );
  const enriched = error as Error & {
    code?: number;
    stderr?: string;
    stdout?: string;
    sandboxDenied?: 'write';
  };
  enriched.code = input.exitCode;
  enriched.stderr = input.stderr;
  enriched.stdout = input.stdout;
  if (input.sandboxDenied) enriched.sandboxDenied = input.sandboxDenied;
  return error;
}

/** 沙箱执行结果（三种模式下 runner 的返回联合；收尾阶段已排除 `null`） */
type SandboxRunOutcome =
  | LandlockHelperResult
  | SandboxExecRunResult
  | WinSandboxRunResult;

/**
 * P3-2（复杂度清理）：**回退普通执行**并留同构日志（从 `execBashCommand` 原样外移）。
 *
 * 三条回退路径（master-off / 门控判 plain / Windows 降级）口径一致：都记一条
 * `bash: exec_ok`（mode=plain）—— 否则回退静默，排查时看不出实际走了 plain。
 */
async function runPlainFallback(params: {
  runPlain: PlainRunner;
  command: string;
  options: Parameters<PlainRunner>[1];
  commandPreview: string;
  startedAt: number;
}): Promise<{ stdout: string; stderr: string }> {
  const out = await params.runPlain(params.command, params.options);
  logger.info('bash: exec_ok', {
    commandPreview: params.commandPreview,
    mode: 'plain',
    exitCode: 0,
    durationMs: Date.now() - params.startedAt,
  });
  return out;
}

/**
 * P3-2（复杂度清理）：**沙箱执行结果收尾**（从 `execBashCommand` 逐字外移）。
 *
 * 顺序与语义未变：进程登记（S7）→ Windows helper 失败（126）→ Landlock 初始化失败（125，
 * 仅 landlock 模式）→ 执行异常（spawn 失败/被杀/超时）→ 非 0 退出（含 Windows 写越界归因 +
 * 违规记账）→ 成功日志；`failClosed` 下不可施加隔离一律拒绝执行，否则按契约回退 plain。
 */
async function finalizeBashSandboxResult(params: {
  result: SandboxRunOutcome | null;
  gate: BashLandlockGate;
  config: LandlockConfig;
  input: BashExecInput;
  plainOptions: Parameters<PlainRunner>[1];
  commandPreview: string;
  startedAt: number;
  runPlain: PlainRunner;
}): Promise<{ stdout: string; stderr: string }> {
  const {
    result,
    gate,
    config,
    input,
    plainOptions,
    commandPreview,
    startedAt,
    runPlain,
  } = params;

  // 2026-11-26（用户裁定「沙箱内执行 ⇒ 免审批」的配套 **fail-closed**）：
  // 免审批是拿"命令会被真隔离"换来的 ⇒ 执行期一旦无法施加隔离就**拒绝**，
  // 不再"降级 plain 无卡裸跑"（这曾是可被观测到的空窗）。
  const failClosed = config.failClosed || input.approvalSkipped === true;

  if (result === null) {
    // 仅 Windows 分支会返回 null（helper/授权不可用且 failClosed=false）
    if (input.approvalSkipped) {
      // 防御：required 分支已在各失败点直接抛错，走到这里说明有新增的 null 出口 ⇒ 宁可拒绝
      throw new AppError(
        '该命令已因"写隔离可证"免审批，但沙箱返回"不可用"（fail-closed）⇒ 拒绝执行。［sandbox_denied: init］',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'G1A_SANDBOX_REQUIRED_UNENFORCEABLE'
      );
    }
    return runPlainFallback({
      runPlain,
      command: input.command,
      options: plainOptions,
      commandPreview,
      startedAt,
    });
  }

  // S7（2026-10-09）：沙箱路径都以终态登记进 `ProcessRegistry`
  // （landlock helper 内部已登记 ⇒ 仅 macOS / Windows 这里补一次，避免重复条目）
  if (gate.mode === 'sandbox-exec' || gate.mode === 'windows-low-il') {
    registerBashProcess(
      result.pid,
      input.command,
      result.error ? 'error' : result.timedOut ? 'timed_out' : 'completed',
      result.exitCode ?? undefined
    );
  }

  // 2026-11-07：Windows helper 的 exit 126 = helper 自身失败（与目标程序退出码区分开）
  if (
    gate.mode === 'windows-low-il' &&
    'helperFailed' in result &&
    result.helperFailed
  ) {
    if (failClosed) {
      // G4 围栏 M0-①：无法施加隔离 ⇒ 拒绝执行，记一条沙箱拦截
      recordSandboxViolation(
        'init-failed',
        'Windows 沙箱 helper 自身失败且需隔离（fail-closed）⇒ 拒绝执行 bash',
        { tool: 'bash', mode: gate.mode }
      );
      throw new AppError(
        `Windows 沙箱 helper 自身失败（exit 126；fail-closed：failClosed=true 或该命令需隔离）⇒ 拒绝执行：${result.stderr.slice(0, 500)}［sandbox_denied: init］`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'G1A_WIN_SANDBOX_INIT_FAILED'
      );
    }
    logger.warn(
      'Windows 沙箱 helper 自身失败（exit 126）⇒ 按 failClosed=false 降级普通执行',
      { detail: result.stderr.slice(0, 300) }
    );
    return runPlain(input.command, plainOptions);
  }

  // ⚠️ exit-125 协议**只属 landlock**：`sandbox-exec` 没有该语义，若把用户命令的 125 当"初始化失败"，
  // 会触发 failClosed=false 的 plain 回退 ⇒ **逃出沙箱**。故此处显式按门控模式收窄。
  if (gate.mode === 'landlock' && isSandboxInitFailure(result.exitCode ?? -1)) {
    if (failClosed) {
      // G4 围栏 M0-①：同上的"无法施加隔离 ⇒ 拒绝执行"
      recordSandboxViolation(
        'init-failed',
        'Landlock 初始化失败且需隔离（fail-closed）⇒ 拒绝执行 bash',
        { tool: 'bash', mode: gate.mode }
      );
      throw new AppError(
        `Landlock 沙箱初始化失败（exit 125；fail-closed：failClosed=true 或该命令需隔离）⇒ 拒绝执行：${result.stderr.slice(0, 500)}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'G1A_LANDLOCK_INIT_FAILED'
      );
    }
    logger.warn(
      'Landlock 沙箱初始化失败（exit 125）⇒ 按 failClosed=false 回退普通执行',
      { detail: result.stderr.slice(0, 300) }
    );
    return runPlain(input.command, plainOptions);
  }

  if (result.error || result.exitCode === null) {
    // B 类可观测性缺口 ③：执行异常（spawn 失败 / 被杀 / 超时）补 error 日志
    logger.error('bash: exec_error', {
      commandPreview,
      error: String(result.error ?? '未取到退出码').slice(0, 500),
      durationMs: Date.now() - startedAt,
    });
    throw (
      result.error ??
      new Error(`Command failed: ${input.command}（未取到退出码）`)
    );
  }
  if (result.exitCode !== 0) {
    // 2026-11-07（方案 §10）：Windows 写隔离生效时，越界写会以「拒绝访问」失败 ⇒ 可归因
    const sandboxDenied =
      gate.mode === 'windows-low-il' &&
      isWindowsAccessDenied(result.stderr, input.command)
        ? 'write'
        : undefined;
    if (sandboxDenied) {
      // G4 围栏 M0-①：记一条违规（只进观测面，不改本函数的抛错/退出码语义）
      recordSandboxViolation(
        'write-denied',
        'bash 写入被 Windows Low IL 沙箱拒绝',
        { commandPreview, mode: gate.mode }
      );
    }
    // B 类可观测性缺口 ③：命令非 0 退出补 warn（exitCode + stderr 截断）
    logger.warn('bash: exec_failed', {
      commandPreview,
      exitCode: result.exitCode,
      stderr: result.stderr.slice(0, 300),
      ...(sandboxDenied ? { sandboxDenied } : {}),
      durationMs: Date.now() - startedAt,
    });
    throw commandFailedError({
      command: input.command,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      ...(sandboxDenied ? { suffix: '［sandbox_denied: write］' } : {}),
      ...(sandboxDenied ? { sandboxDenied: 'write' as const } : {}),
    });
  }
  // 2026-11-28（11-26 盘点 §7.10 的 bash 同形态）：写隔离的拒绝**只体现在 stderr**，
  // 而退出码由 shell 的**最后一条语句**决定 —— `mkdir <越界> 2>/dev/null; echo ok`
  // 会把失败洗成 `exitCode=0`。因此成功路径必须再判一次，否则"越界写被拒"会被报成成功
  //（模型/用户基于假事实继续）。只读命令不据此改判，避免 Windows 普通权限报错被误伤。
  const successPathDenied = isWriteDeniedWithZeroExit({
    sandboxRequired: input.sandboxRequired === true,
    exitCode: result.exitCode,
    stderr: result.stderr,
    windowsLowIl: gate.mode === 'windows-low-il',
    // 只有命令自身含写意图时，裸「拒绝访问」才归因到沙箱写拒绝；
    // 测试/脚本日志里恰好出现该措辞不得把成功改判为失败。
    command: input.command,
  });
  if (successPathDenied) {
    // 与上面非 0 退出分支同一记账入口（不新增第二套）
    recordSandboxViolation(
      'write-denied',
      'bash 写入被 Windows Low IL 沙箱拒绝（退出码为 0，拒绝只体现在 stderr）',
      { commandPreview, mode: gate.mode }
    );
    logger.warn('bash: exec_failed', {
      commandPreview,
      exitCode: 0,
      stderr: result.stderr.slice(0, 300),
      sandboxDenied: 'write',
      durationMs: Date.now() - startedAt,
    });
    throw commandFailedError({
      command: input.command,
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: 0,
      suffix:
        '［sandbox_denied: write］（退出码为 0，但 stderr 出现拒绝访问 ⇒ 写操作被沙箱拒绝）',
      sandboxDenied: 'write',
    });
  }
  logger.info('bash: exec_ok', {
    commandPreview,
    mode: gate.mode,
    exitCode: 0,
    durationMs: Date.now() - startedAt,
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

/**
 * **bash 执行的唯一收敛入口**（G1-A）。
 *
 * 开关关闭 ⇒ 与改造前的 `exec` 路径等价（并保留 G1-C 的顾问性提示）；
 * 开关开启 ⇒ Landlock 域内执行，且"无法受限就拒绝"（见模块头注释）。
 */
export async function execBashCommand(
  input: BashExecInput
): Promise<{ stdout: string; stderr: string }> {
  const deps = input.deps ?? {};
  const config = deps.config ?? readLandlockConfig();
  const runPlain = deps.runPlain ?? defaultPlainRunner;
  // B 类可观测性缺口 ③（2026-10-25）：各分支统一记录耗时（成功/失败同构字段）
  const startedAt = Date.now();
  const commandPreview = input.command.slice(0, 200);
  const plainOptions = {
    cwd: input.cwd,
    env: input.env,
    timeout: input.timeoutMs,
    maxBuffer: input.maxBufferChars,
    // R21：取消信号同样透传给"普通执行"路径
    ...(input.signal ? { signal: input.signal } : {}),
  };

  // P0-4 ②：评测期强制请求（env 置位；capability 门控在下面的 gate）
  const evalForced = deps.evalForced ?? isEvalBashLandlockForced();
  // 2026-11-26（用户裁定）：**危险/需审批命令**（`sandboxRequired`）不受 `bashEnabled` 开关限制
  // —— 否则开关一关，危险命令批准后就裸跑（真机 `session_mwxejcri608102864c` 实证：
  // 工作区外写入未被拦）。总开关 `enabled=false` 仍尊重（用户可整体关掉沙箱子系统）。
  const required = input.sandboxRequired === true;
  if (!config.enabled || (!config.bashEnabled && !evalForced && !required)) {
    // G1-C（选项 C）的顾问性提示：能力可用却未接入时 WARN 一次
    await reportBashLandlockGapOnce();
    // P2（2026-11-07）：Windows 上"不开沙箱"是平台约束而非开关问题 —— 一次性说清
    reportBashSandboxDegradedOnce({
      platform: deps.platform ?? process.platform,
    });
    return runPlainFallback({
      runPlain,
      command: input.command,
      options: plainOptions,
      commandPreview,
      startedAt,
    });
  }

  // 2026-12-07（N1）：**只读命令不需要写隔离** —— 即使全局开关开着也直接 plain。
  // 真机背景（session_mxcv9h0hbc7e5835f5）：控制面目录被标 Low 后沙箱初始化拒绝，
  // 连 `git log` / `bun --version` 这类零写入命令也一起被拒，agent 失去只读能力。
  // 判据只认显式 `false`（BashTool 传 `!isReadOnlyBashCommand`）；缺省 `undefined`
  // 不推断为只读（其他调用方未声明时保持原有沙箱姿态）。
  if (input.sandboxRequired === false) {
    return runPlainFallback({
      runPlain,
      command: input.command,
      options: plainOptions,
      commandPreview,
      startedAt,
    });
  }

  const platform = deps.platform ?? process.platform;
  // 非 Linux 不探测（避免无谓 IO）；capability 留 null ⇒ 判据给出 refuse
  const capability =
    platform === 'linux'
      ? await (
          deps.detect ??
          (() =>
            LandlockDetector.detect({
              helperPath: deps.helperPath ?? resolveLandlockHelperPath(),
            }))
        )()
      : null;
  // 2026-10-26：macOS 能力探测（同步 + 缓存；非 darwin 恒 null）
  const macCapability =
    platform === 'darwin'
      ? (deps.detectMac ?? detectMacOSSandboxCapability)()
      : null;
  const gate = decideBashLandlockGate({
    config,
    platform,
    capability,
    macCapability,
    evalForced,
    required: input.sandboxRequired === true,
  });

  // P0-4 ②：评测期强制但能力不可用 ⇒ **回退 plain**（非 refuse）
  if (gate.mode === 'plain') {
    await reportBashLandlockGapOnce();
    reportBashSandboxDegradedOnce({ platform });
    // 2026-11-26（用户裁定「沙箱内执行 ⇒ 免审批」的配套 **fail-closed**）：
    // 该命令的审批卡已被"沙箱覆盖"免掉（`approvalSkipped`）⇒ 执行期却拿不到沙箱，
    // 属"声称隔离却没隔离" ⇒ **拒绝执行**，不能降级 plain 无卡裸跑。
    if (input.approvalSkipped === true) {
      logger.warn('bash: sandbox_required_fail_closed', {
        platform,
        reason: gate.reason,
        commandPreview,
      });
      recordSandboxViolation(
        'init-failed',
        '命令已因写隔离可证而免审批，但执行期未能施加隔离（fail-closed）⇒ 拒绝执行 bash',
        { tool: 'bash', reason: gate.reason }
      );
      throw new AppError(
        `该命令已因"写隔离可证"免审批，但执行期未能施加隔离（${gate.reason}）` +
          `⇒ 按 fail-closed 拒绝执行（避免"已免审批却裸跑"）。［sandbox_denied: init］`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'G1A_SANDBOX_REQUIRED_UNENFORCEABLE'
      );
    }
    // 2026-11-26：能力确实不可用（探测未通过，审批卡已弹过）⇒ 用户裁定「降级 + 保留审批卡」
    if (input.sandboxRequired) {
      logger.warn('bash: sandbox_required_unavailable', {
        platform,
        reason: gate.reason,
        commandPreview,
      });
    }
    return runPlainFallback({
      runPlain,
      command: input.command,
      options: plainOptions,
      commandPreview,
      startedAt,
    });
  }

  if (gate.mode === 'refuse') {
    // B 类可观测性缺口 ③：fail-closed 拒绝事件此前零日志（AppError 只经调用方 catch 消化）。
    // 补 warn 使"开启 Landlock 却拒绝执行"的原因（平台不支持 / 能力不可用）在 app.log 可查。
    logger.warn('bash: exec_refused', {
      commandPreview,
      reason: gate.reason,
      message: gate.message?.slice(0, 200),
    });
    // fail-closed：显式开启却无法受限 ⇒ 拒绝执行（**不**静默降级）
    throw new AppError(
      gate.message ?? 'Landlock 无法生效，已按 fail-closed 拒绝执行',
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      'G1A_LANDLOCK_UNENFORCEABLE'
    );
  }

  /**
   * 2026-10-26：macOS 写入白名单（工作区 + 受管产物 + 临时目录 + 用户显式追加）。
   * 2026-11-27：清单收敛到 `buildShellManagedWritableDirs`（REPL 执行面共用同一份）。
   */
  const macWritablePaths = (): string[] =>
    buildShellManagedWritableDirs({
      ...(input.cwd ? { cwd: input.cwd } : {}),
      extraWritablePaths: config.bashExtraWritablePaths,
      includeDev: true,
    });

  const runLandlockBash = async () => {
    const helperPath = deps.helperPath ?? resolveLandlockHelperPath();
    const policy = buildBashLandlockPolicy({
      cwd: input.cwd ?? process.cwd(),
      abi: capability?.abi ?? 0,
      extraWritablePaths: config.bashExtraWritablePaths,
    });
    return (deps.runHelper ?? defaultLandlockHelperRunner)({
      helperPath,
      argv: [
        ...buildLandlockArgv(policy, deps.pathExists),
        '--',
        '/bin/sh',
        '-c',
        input.command,
      ],
      policy,
      command: input.command,
      cwd: input.cwd,
      env: input.env,
      timeoutMs: input.timeoutMs,
      maxBufferChars: input.maxBufferChars,
      // R21：取消信号透传进沙箱 runner（abort ⇒ 强杀进程树）
      ...(input.signal ? { signal: input.signal } : {}),
    });
  };

  const runMacOSBash = async () =>
    (deps.runSandboxExec ?? runWithSandboxExec)({
      profile: buildMacOSSandboxProfile({ writablePaths: macWritablePaths() }),
      command: input.command,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      env: input.env,
      timeoutMs: input.timeoutMs,
      maxBufferChars: input.maxBufferChars,
      ...(input.signal ? { signal: input.signal } : {}),
    });

  /**
   * 2026-11-07：Windows Low IL 下**允许写**的目录（其余写操作由 MIC 拒绝）。
   * 2026-11-27：清单与 macOS 共用 `buildShellManagedWritableDirs`（REPL 执行面同源）。
   */
  const windowsWritableDirs = (): string[] =>
    buildShellManagedWritableDirs({
      ...(input.cwd ? { cwd: input.cwd } : {}),
      includeTempRoot: false,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      // ⚠️ 2026-11-26（真机实测）：**刻意不**默认加入工具链缓存（`~/.bun` / `~/.npm` / `~/.cache`）。
      // Low IL 要求"执行前打标签、执行后恢复"，而这两个动作在大目录上都按整棵树走 ACL
      // （实测 `~/.bun` 单次 ≈ 9s ⇒ 每条非只读命令多付 ≈ 18s，`bun test` 的 5s 超时直接爆）。
      // 需要让 `bun install` / `npm install` 这类命令写缓存的用户，把这些目录加到
      // `sandbox.landlock.bashExtraWritablePaths`（与 Linux 策略同名的既有配置项）。
      // 2026-12-07：叠加命令路径推导出的工作区既有目录（修复子目录继承失效）。
      extraWritablePaths: [
        ...config.bashExtraWritablePaths,
        ...(input.writeTargetDirs ?? []),
        resolveWindowsSandboxTempDir(),
      ],
    });

  /**
   * 2026-11-07（方案 §10）：Windows 写隔离执行。
   *
   * @returns 执行结果；`null` = 按 `failClosed=false` 降级到普通执行（调用方跑 plain）
   */
  const runWindowsBash = async (): Promise<WinSandboxRunResult | null> => {
    // 系统 %TEMP% 是整棵大树（真机实测给它打标签要 60s+）⇒ 绝不改它；
    // 把子进程的 TEMP/TMP 指到**本次运行专用叶子目录**，只授权该叶子，避免共享 Temp 根递归传播。
    const childEnv = buildWindowsShellSandboxEnv(input.env);
    // 命令文本经环境变量转交；`%VAR%` 先用**同一个** childEnv 在 Node 侧展开。
    // 2026-12-03：纯 `powershell -Command` 包裹改为直接交给 PowerShell（不经 cmd）。
    const psInvocation = buildWindowsPowerShellInvocation({
      command: input.command,
      env: childEnv,
      ...(input.cwd ? { baseCwd: input.cwd } : {}),
    });
    const invocation =
      psInvocation ??
      buildWindowsBashInvocation({ command: input.command, env: childEnv });
    const sandboxCwd = psInvocation?.cwd ?? input.cwd;

    const outcome = await runWithWindowsWriteIsolation(
      {
        program: invocation.program,
        args: invocation.args,
        writableDirs: windowsWritableDirs(),
        ...(sandboxCwd ? { cwd: sandboxCwd } : {}),
        env: { ...childEnv, ...invocation.env },
        timeoutMs: input.timeoutMs,
        maxBufferChars: input.maxBufferChars,
        ...(input.signal ? { signal: input.signal } : {}),
      },
      {
        ...(deps.detectWin ? { detect: deps.detectWin } : {}),
        ...(deps.runWinSandbox ? { run: deps.runWinSandbox } : {}),
        ...(deps.runIcacls ? { runIcacls: deps.runIcacls } : {}),
        ...(deps.winGrantJournalPath
          ? { journalPath: deps.winGrantJournalPath }
          : {}),
        ...(deps.winPathExists ? { pathExists: deps.winPathExists } : {}),
        ...(deps.winResolveUserSid
          ? { resolveUserSid: deps.winResolveUserSid }
          : {}),
        ...(deps.winDataDir ? { dataDir: deps.winDataDir } : {}),
        // #2975：data 等控制面目录不授予 Low 写权限（剔除），命令仍在 Low IL 下执行；
        // 既避免只读扫描被 grant 阶段整条拒绝，也确保对这些目录的写入仍由 MIC 拒绝。
        controlPlaneGrantPolicy: 'skip',
      }
    );

    if (outcome.kind === 'helper-unavailable') {
      // 2026-11-26（fail-closed）：命令已因"能隔离"而免审批 ⇒ 执行期 helper 不可用必须拒绝
      if (config.failClosed || input.approvalSkipped === true) {
        recordSandboxViolation(
          'init-failed',
          'Windows 沙箱 helper 不可用且命令需隔离（fail-closed）⇒ 拒绝执行 bash',
          { tool: 'bash' }
        );
        throw new AppError(
          `Windows 沙箱 helper 不可用（${outcome.detail}；fail-closed：failClosed=true 或该命令需隔离）⇒ 拒绝执行 bash。` +
            `请运行 bun run build:win-sandbox 构建 helper，或关闭该开关。［sandbox_denied: init］`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          'G1A_WIN_SANDBOX_UNAVAILABLE'
        );
      }
      logger.warn(
        'Windows 沙箱 helper 不可用 ⇒ 按 failClosed=false 降级普通执行',
        { reason: outcome.detail }
      );
      return null;
    }

    if (outcome.kind === 'integrity-blocked') {
      // R-04（2026-12-05）：控制面/目标已处于 Low ⇒ **无条件拒绝**，不受 failClosed=false 影响。
      recordSandboxViolation(
        'init-failed',
        '控制面或目标目录完整性为 Low ⇒ 拒绝执行 bash（fail-closed，安全姿态拦截）',
        { tool: 'bash' }
      );
      throw new AppError(
        `完整性标签自检未通过（${outcome.detail}）⇒ 拒绝执行 bash。` +
          '该标签通常由 Liri 早前执行写隔离时临时降级、恢复失败/台账被剪除，或从祖先目录继承而来。' +
          '请先在 Medium/High 终端修复标签（icacls "<path>" /setintegritylevel (OI)(CI)Medium）后重试。' +
          '（该 icacls 修复只能由用户在其终端执行；助手侧调用会被安全层拒绝，不要重试）［sandbox_denied: init］',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'G1A_WIN_INTEGRITY_BLOCKED'
      );
    }

    if (outcome.kind === 'grant-failed') {
      // 2026-11-26（fail-closed）：同上 —— 已免审批的命令不能因授权失败而裸跑
      if (config.failClosed || input.approvalSkipped === true) {
        recordSandboxViolation(
          'init-failed',
          'Windows 写授权失败且命令需隔离（fail-closed）⇒ 拒绝执行 bash',
          { tool: 'bash' }
        );
        throw new AppError(
          `无法为 bash 工作区临时降级完整性标签（${outcome.detail}；fail-closed：failClosed=true 或该命令需隔离）⇒ 拒绝执行。［sandbox_denied: init］`,
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          'G1A_WIN_SANDBOX_GRANT_FAILED'
        );
      }
      logger.warn(
        'Windows bash 写授权失败 ⇒ 按 failClosed=false 降级普通执行',
        { detail: outcome.detail }
      );
      return null;
    }

    return outcome.result;
  };

  const result =
    gate.mode === 'windows-low-il'
      ? await runWindowsBash()
      : gate.mode === 'sandbox-exec'
        ? await runMacOSBash()
        : await runLandlockBash();

  // P3-2（复杂度清理）：沙箱结果收尾（进程登记 / 失败归因 / 回退 / 抛错 / 成功日志）
  // 整体外移为 `finalizeBashSandboxResult`（**逐字搬迁**，判定顺序与文案不变）。
  return finalizeBashSandboxResult({
    result,
    gate,
    config,
    input,
    plainOptions,
    commandPreview,
    startedAt,
    runPlain,
  });
}
