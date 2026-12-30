// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 命令模式生成的**共享判定**（2026-11-21）。
 *
 * 背景：审批卡「以后这个命令免审批」落盘的是 `contentPattern`。旧实现固定取命令前
 * 2 个 token + `.*` ⇒ 对解释器命令（`powershell -NoProfile -Command "..."`）等价于
 * 「放行整个解释器」（真机 `session_mwpit6sk32d12fe50b`：`^powershell -NoProfile.*`）。
 *
 * 本模块把「哪些命令属于解释器/壳」「如何取稳定的命令头」收敛为**唯一事实源**：
 * - `packages/service` 的 `inboxApproval.buildCommandContentPattern` 消费它生成规则；
 * - `app` 的 bash 安全链复用同一份高能力解释器清单（避免第二套词表）。
 *
 * 依赖方向：infra 不依赖 app / service（R00-001）。
 */

import {
  AUTO_MODE_HARD_DENY_TOKENS,
  DANGEROUS_BASE_COMMANDS,
  isDangerousGitConfigSurface,
} from '../security/patterns/index.js';
// S8-c-2（2026-11-28，§7.4）：基命令登记面（未登记 ⇒ 不得因"写隔离"免审批）
// 走 bash 子模块的规范出口（R03-002：禁止子目录直连）
import { classifyCommand } from '../security/bash/index.js';
// #2576（2026-12-30）：危险判定前先剥壳 / 去转执行内建 / 归一可执行名，
// 复用 `security/shellUnwrap`（剥壳单一事实源）
import { canonicalizeCommandForDanger } from '../security/shellUnwrap.js';

/** 高能力解释器（可执行任意代码；A4 解释器守卫同源） */
export const HIGH_CAPABILITY_INTERPRETERS: ReadonlySet<string> = new Set([
  'node',
  'bun',
  'npm',
  'npx',
  'yarn',
  'pnpm',
  'deno',
  'pwsh',
  'powershell',
  'python',
  'python3',
  'pip',
  'pip3',
]);

/**
 * 生成「命令级免审批」规则时需要**精确匹配**的命令头。
 *
 * 除高能力解释器外，补入**壳与包装器**（`cmd` / POSIX shell 全族 / `env` / `busybox`）：
 * 它们的共性是「第一个 token 只说明用什么执行器，不说明执行什么」⇒ 前缀规则没有意义
 * （`^dash -c.*` 等于放行任意 `dash -c`）。
 *
 * P1（2026-11-22）：补齐 `dash` / `ksh` / `mksh` / `ash` / `csh` / `tcsh` / `busybox` / `env`
 * —— 此前只有 bash/sh/zsh/fish，`dash`、`ksh` 等批准后会退化成通配前缀。
 */
export const INTERPRETER_COMMAND_HEADS: ReadonlySet<string> = new Set([
  ...HIGH_CAPABILITY_INTERPRETERS,
  'cmd',
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'mksh',
  'ash',
  'csh',
  'tcsh',
  'fish',
  'busybox',
  'env',
]);

/** 命令头是否为高能力解释器（入参需已归一化：小写、去扩展名、去目录） */
export function isHighCapabilityInterpreter(baseCommand: string): boolean {
  if (!baseCommand) return false;
  return HIGH_CAPABILITY_INTERPRETERS.has(baseCommand);
}

/** 命令头是否应按「解释器」处理（生成精确匹配规则） */
export function isInterpreterCommandHead(baseCommand: string): boolean {
  if (!baseCommand) return false;
  return INTERPRETER_COMMAND_HEADS.has(baseCommand);
}

/**
 * **壳内建命令**（2026-11-25）：不能按"首 token 前缀"授权。
 *
 * 为什么单独一张表：`cd "E:\\a" & python -c "…"` 这类复合命令的首 token 是 `cd`，
 * 若按前缀授权（`allowlist_tool_session` / `contentPattern=^cd.*`）则等价于
 * 「本会话放行所有以 cd 开头的命令」——真机 `session_mww2f7qtf0e2b83018` 已验证：
 * 批一条 `cd "E:\\..." & python -c step1` 后，`cd "C:\\Temp" & python -c step2` 零审批执行。
 *
 * 这些命令的共同点：本身不说明执行什么（改 cwd / 改环境 / 间接执行），必须**精确匹配**。
 */
export const SHELL_BUILTIN_COMMAND_HEADS: ReadonlySet<string> = new Set([
  'cd',
  'chdir',
  'pushd',
  'popd',
  'set',
  'export',
  'alias',
  'unalias',
  'unset',
  'call',
  'start',
]);

/** 命令头是否属于"不能按前缀授权"的壳内建（入参需已归一化） */
export function isShellBuiltinCommandHead(baseCommand: string): boolean {
  if (!baseCommand) return false;
  return SHELL_BUILTIN_COMMAND_HEADS.has(baseCommand);
}

/**
 * 命令是否带**内联代码**开关（`-c` / `-e` / `--eval` / `-Command` / `-EncodedCommand`）。
 *
 * 只用于"高能力解释器确认"的灰度判定：`node script.js` / `python -m pytest` 这类
 * 文件/模块调用不应被一律升级人工确认。
 */
export function hasInlineCodeFlag(command: string): boolean {
  if (!command) return false;
  const flags = new Set([
    '-c',
    '-e',
    '--eval',
    '-command',
    '-encodedcommand',
    '-ec',
  ]);
  // #2511：git 的 `-C <dir>` / `-c key=value` 不是"内联代码"，而是切换目录 / 注入配置。
  // 按内联代码处理会让 `requiresApprovalDespiteSandbox('git -C repo push …')` 返回 false
  // ⇒ 危险命令在沙箱下免审批。这里按基命令排除，代价只会是多弹一次审批（只收紧）。
  const isGit =
    normalizeCommandHead(extractCommandHeadToken(command)) === 'git';
  return command.split(/\s+/).some((token) => {
    const flag = token.toLowerCase().replace(/^["']/, '');
    if (isGit && flag === '-c') return false;
    return flags.has(flag);
  });
}

/**
 * 取命令首 token（支持带引号的完整路径：`"C:\Program Files\PowerShell\7\pwsh.exe"`）。
 * 返回**原文**（未归一化）；无法解析时返回空串。
 */
export function extractCommandHeadToken(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  const quoted = /^"([^"]+)"/.exec(trimmed) ?? /^'([^']+)'/.exec(trimmed);
  if (quoted?.[1]) return quoted[1];
  return trimmed.split(/\s+/)[0] ?? '';
}

/**
 * 归一化命令头：去目录、去 `.exe`、小写。
 *
 * 例：`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` → `powershell`
 */
export function normalizeCommandHead(head: string): string {
  const raw = head.trim().replace(/^["']|["']$/g, '');
  if (!raw) return '';
  const base = raw.split(/[\\/]/).pop() ?? raw;
  return base.replace(/\.exe$/i, '').toLowerCase();
}

/** 转义正则特殊字符，保证命令文本按字面匹配 */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 生成命令级免审批规则的 `contentPattern`（**唯一实现**）。
 *
 * - 解释器/壳（`powershell` / `cmd` / `bash` / `python` / `node` …）⇒ **精确匹配**
 *   `^<整条命令>$`：换参数必须重新审批；
 * - 壳内建（`cd` / `set` / `call` …，见 `SHELL_BUILTIN_COMMAND_HEADS`）⇒ 同样精确匹配
 *   （2026-11-25：`^cd /d.*` / `^cd.*` 等于放行任意 cd 前缀复合命令）；
 * - 其余命令 ⇒ 保留既有「前 2 token 前缀 + `.*`」口径（与历史行为逐字一致）。
 */
export function buildCommandContentPattern(command: string): string {
  const trimmed = command.trim();
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return '';

  const head = normalizeCommandHead(extractCommandHeadToken(trimmed));
  if (isInterpreterCommandHead(head) || isShellBuiltinCommandHead(head)) {
    return `^${escapeRegExp(trimmed)}$`;
  }

  const prefix = tokens.slice(0, 2).join(' ');
  return `^${escapeRegExp(prefix)}.*`;
}

/** 正则元字符：命令头只取「字面前缀」，遇到元字符即停止（不猜正则语义） */
const REGEX_META = /[\\^$.*+?()[\]{}|]/;

/**
 * 从 `contentPattern` 提取**字面命令头**（`^git push .*` ⇒ `git push`）。
 *
 * 局限（如实标注）：正则化写法（`^git\s+push`）或通配开头（`^.*`）无法静态判定命令头
 * ⇒ 返回 `null`，本层不做结论（不假装能判断）。
 */
export function extractCommandHead(contentPattern: string): string | null {
  const literal = contentPattern.replace(/^\^/, '').trimStart();
  if (!literal) return null;
  const cut = literal.search(REGEX_META);
  const head = (cut === -1 ? literal : literal.slice(0, cut)).trimEnd();
  return head || null;
}

/**
 * 判定 allow 规则的命令头是否命中危险词表（R2b；纯函数）。
 *
 * 复用 `security/patterns` 的**同一份**词表（不复制）：`DANGEROUS_BASE_COMMANDS`
 * 按基础命令名（`mkfs.ext4` ⇒ `mkfs`）与首词比对；`AUTO_MODE_HARD_DENY_TOKENS`
 * 只取命令位令牌（首字符为字母），按「命令头 == 令牌」或「命令头以令牌 + 空格开头」判定。
 *
 * 2026-11-25：从 `manager/ruleCrud.ts` 迁入本模块 —— 审批生成规则的写入路径
 * （`inboxApproval.persistAllowlistRule`）与 `ApprovedCommandRegistry` 的会话级放行
 * 都需要同一判据，而 ruleCrud 反向 import 了 registry（成环），故下沉到无依赖的
 * `commandPatterns`，由 ruleCrud 转出保持既有导出面。
 */
export function findDangerousCommandHead(
  contentPattern: string
): string | null {
  const head = extractCommandHead(contentPattern);
  if (!head) return null;
  const lowered = head.toLowerCase();
  const firstWord = lowered.split(/\s+/)[0]!;
  const baseName = firstWord.split(/[./\\]/)[0]!;
  if (
    DANGEROUS_BASE_COMMANDS.has(firstWord) ||
    DANGEROUS_BASE_COMMANDS.has(baseName)
  ) {
    return baseName;
  }
  for (const token of AUTO_MODE_HARD_DENY_TOKENS) {
    const normalized = token.trim().toLowerCase().replace(/\s+/g, ' ');
    // 只判命令位令牌：`' | '` / `'$('` / `'=rm'` 这类结构令牌不构成命令头
    if (!/^[a-z][a-z0-9]/.test(normalized)) continue;
    if (lowered === normalized || lowered.startsWith(`${normalized} `)) {
      return normalized;
    }
  }
  return null;
}

/**
 * 该命令是否属于"不得以前缀/会话级方式放行"的危险命令（2026-11-25）。
 *
 * 用途：审批卡不再为危险命令提供 `allowlist_command` / `allowlist_workspace_command` /
 * `allowlist_tool_session`；`ApprovedCommandRegistry.allowToolForSession` 也不记录前缀。
 * 只保留「仅这次 / 拒绝」——单次执行仍由批准缓存放行。
 */
export function isDangerousApprovalCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  // #2576：先归一化到"实际要执行的命令"（壳包裹 / command / sudo / powershell 脚本 / .exe）
  const canonical = canonicalizeCommandForDanger(trimmed);
  // #2511：再跳过 git 全局选项（`-C <repo>` / `--attr-source <rev>` / `--git-dir=…`），
  // 否则命令位前缀不再是 `git push …` ⇒ 危险命令被漏判为"非危险"并可进入会话级前缀放行。
  const normalizedGit = normalizeGitCommand(canonical);
  if (normalizedGit === null) return true; // git 形态解析失败（缺值等）⇒ fail-closed
  // 2026-12-08：git 危险配置面（含点号，无法用前缀 token 表达）单独判定
  if (isDangerousGitConfigSurface(normalizedGit)) return true;
  // 2026-12-08：`extractCommandHead` 在正则元字符（`.` / `+` …）处截断
  // ⇒ `git checkout .` 会被截成 `git checkout`，漏判硬拦令牌。这里按**字面命令**
  // 再判一次（只认命令位前缀，不扫参数位）。
  if (startsWithHardDenyToken(normalizedGit)) return true;
  return findDangerousCommandHead(`^${escapeRegExp(normalizedGit)}$`) !== null;
}

/** git 全局选项（带值）：其后的值是参数（目录 / 修订 / 键值），不是子命令 */
const GIT_GLOBAL_VALUE_OPTS: ReadonlySet<string> = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--attr-source',
  '-c',
  '--config-env',
  '--exec-path',
  '--super-prefix',
  '--shallow-file',
]);

/**
 * git 命令归一化：跳过全局选项，返回 `git <真实子命令> …`（#2511）。
 *
 * - 非 git 命令（含 `git.exe` 以外的任何基命令）⇒ 原样返回；
 * - git 但解析不出子命令（如 `git -C` 缺值）⇒ `null`（调用方按危险处理，fail-closed）。
 */
export function normalizeGitCommand(command: string): string | null {
  const tokens = command.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const base = (tokens[0] ?? '').replace(/^["']|["']$/g, '').toLowerCase();
  if (base !== 'git' && base !== 'git.exe') return command;
  const out: string[] = ['git'];
  for (let i = 1; i < tokens.length; i++) {
    const bare = (tokens[i] ?? '').replace(/^["']|["']$/g, '');
    if (!bare) continue;
    if (bare.startsWith('--') && bare.includes('=')) {
      // `--git-dir=repo` / `--config-env=…`：值内联，直接跳过该全局选项
      if (GIT_GLOBAL_VALUE_OPTS.has(bare.split('=')[0] ?? '')) continue;
      out.push(bare);
      continue;
    }
    if (GIT_GLOBAL_VALUE_OPTS.has(bare)) {
      i += 1; // 跳过紧随其后的值
      continue;
    }
    if (bare.startsWith('-')) {
      out.push(bare);
      continue;
    }
    out.push(...tokens.slice(i));
    break;
  }
  return out.length > 1 ? out.join(' ') : null;
}

/** 字面命令是否以某个硬拦令牌开头（命令位判定；纯函数） */
function startsWithHardDenyToken(command: string): string | null {
  const lowered = command.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!lowered) return null;
  for (const token of AUTO_MODE_HARD_DENY_TOKENS) {
    const normalized = token.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!/^[a-z][a-z0-9]/.test(normalized)) continue;
    if (lowered === normalized || lowered.startsWith(`${normalized} `)) {
      return normalized;
    }
  }
  return null;
}

/**
 * 该命令是否**即使写隔离已生效也仍需人工确认**（2026-11-26，用户裁定「沙箱内执行 ⇒ 免审批」）。
 *
 * 判据 = 危险命令 **减去**「内联代码」形态（`python -c` / `node -e` / `bash -c` …）：
 * - 内联代码的副作用就是"任意代码"，而写隔离正是约束它的手段（越界写被内核/低完整性拒绝）
 *   ⇒ 属「沙箱已覆盖」，不再弹卡；
 * - 其余危险命令（删除 / 提权 / 系统配置 / 包安装 …）的后果包含"删掉白名单内目录"这类
 *   **写隔离明确允许**的操作 ⇒ 保持人工确认。
 *
 * ⚠️ 如实边界：写隔离只约束"写"，**读与网络不受限**；本判据不声称这两项已被隔离。
 */
export function requiresApprovalDespiteSandbox(command: string): boolean {
  if (!isDangerousApprovalCommand(command)) return false;
  // #2576：内联代码判定同样看**归一化后的命令** —— `powershell -Command "git push …"`
  // 的内联标志属于外层解释器，剥壳后应让"危险命令"本身要求审批。
  return !hasInlineCodeFlag(canonicalizeCommandForDanger(command));
}

/**
 * 基命令是否**已登记**（S8-c-2，2026-11-28；11-26 盘点 §7.4）。
 *
 * `requiresApprovalDespiteSandbox` 的判据来自**静态危险词表** ⇒ 词表外的破坏性命令
 * （新工具链 / 新包管理器）会被判「写隔离可覆盖」而**免审批**。写隔离只约束写（读与网络不限），
 * 故"未知命令 ⇒ 免审批"不可接受。
 *
 * 判据：
 * - `classifyCommand` 落 `unknown`（含 `./x` 这类未登记脚本）⇒ **不视为可覆盖** ⇒ 调用方弹卡；
 * - `needs-confirmation`（解释器 / 删除 / 权限类）**保持既有口径**（内联代码由写隔离兜住、
 *   删除/提权类另由危险命令表要求审批）⇒ 不因本判据额外弹卡；
 * - `safe` / `dangerous` ⇒ 已登记（`dangerous` 仍由 `requiresApprovalDespiteSandbox` 兜住）。
 */
export function isBaseCommandRegistered(command: string): boolean {
  const base =
    command
      .trim()
      .split(/\s+/)[0]
      ?.split(/[/\\]/)
      .pop()
      ?.toLowerCase()
      // Windows 可执行扩展名不影响命令身份（`cmd.exe` ⇔ `cmd`）
      .replace(/\.(exe|cmd|bat)$/, '') ?? '';
  if (!base) return false;
  // 正向列举"已登记"档（不写 `!== 'unknown'`：避免新增状态字面量，且分类新增档位时必须显式表态）
  const kind = classifyCommand(base);
  return (
    kind === 'safe' || kind === 'dangerous' || kind === 'needs-confirmation'
  );
}

/**
 * 该命令是否属于「危险 **且** 会按前缀放大」的命令（2026-11-25）。
 *
 * 解释器/壳内建即使命中危险词表（如 `node -e`），生成的规则是**精确匹配**、不会放大
 * ⇒ 仍可提供「以后这个命令免审批」；只有会生成 `^head.*` 前缀规则的命令
 * （`git push` / `gh pr merge` 等）才收回永久/会话/前缀档位。
 */
export function isDangerousPrefixAmplifyingCommand(command: string): boolean {
  // #2576：按**归一化后**的命令取命令头 —— `env git push …` / `command git push …`
  // 此前看到的是 `env` / `command`（壳内建）⇒ 误判为"精确匹配、不放大"。
  const trimmed = canonicalizeCommandForDanger(command).trim();
  if (!trimmed) return false;
  const head = normalizeCommandHead(extractCommandHeadToken(trimmed));
  if (isInterpreterCommandHead(head) || isShellBuiltinCommandHead(head)) {
    return false;
  }
  return isDangerousApprovalCommand(trimmed);
}
