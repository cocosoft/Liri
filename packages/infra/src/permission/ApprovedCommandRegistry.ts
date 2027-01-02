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
 * ApprovedCommandRegistry — 已批准命令放行缓存（工具执行审批链路 P0-3/P0-6）
 *
 * 职责：用户在审批卡片批准危险命令后，把该命令（按 sessionId + 规范化 hash）
 * 记录到短 TTL 缓存；BashTool 执行前查询命中则跳过安全拦截层。
 *
 * 安全约束（评审缺口 B/D / S1-1）：
 * - session 隔离：Map<sessionId, Map<hash, entry>>，跨会话不共享
 * - TTL 5min：批准仅作用于短窗口，防"批准一次永久放行"
 * - hash 精确匹配：规范化命令（引号感知压缩空白、**保留大小写**）→ **SHA-256**（前 128 bit），
 *   防 LLM 重发时改文本导致匹配失败（防张冠李戴/防篡改）
 * - 作用域绑定（S1-1）：批准记录绑定执行作用域摘要（cwd / 调用方 env / 平台），
 *   执行端传入 scope 时必须一致，否则视为未批准（fail-closed）
 */
import { createHash } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { feature } from '@openliri/kernel';
// 多租户 P3：放行记录带归属键，判定时 fail-closed（远端身份不得复用本机/他人记录）
import {
  canAccessOwnerKey,
  currentOwnerKey,
} from '@openliri/kernel/identity/requestScope';
// 2026-11-24（P4）：会话级工具放行的「只读」判据复用安全层唯一实现（单条 + 纯只读串联）
import { checkCompoundReadOnly } from '../security/compoundReadOnly';
// 2026-11-25：壳内建（cd/set/call…）与危险命令**不得**按前缀做会话级放行
import {
  SHELL_BUILTIN_COMMAND_HEADS,
  isDangerousApprovalCommand,
} from './commandPatterns';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';
const logger = getLogger('permission:approvedCommands');

/**
 * 会话级工具放行的**授权范围**（2026-11-24，P4 收紧）。
 *
 * 此前 `allowlist_tool_session` 按工具名无条件放行：批一条 `bun run …` 后，
 * `rmdir /s /q`、`cmd /c exit 3` 等同类工具命令也全部免审批（真机
 * `session_mwurduuh1b0b38db30` 实证）。现收窄为：
 *   - **只读命令**（含"纯只读串联"，判据 = `checkCompoundReadOnly`）⇒ 放行；
 *   - 其余命令必须与批准时那条命令的**前缀**一致（见 `commandApprovalPrefix`）。
 */
interface SessionToolAllow {
  /** 批准时的命令前缀（首 token；解释器/运行器取前两 token）；缺省 ⇒ 只按只读放行 */
  prefix?: string;
  /**
   * 2026-11-26（用户裁定）：**显式高风险档**（`allowlist_tool_session_all`）——
   * 本会话内该工具的**全部**命令都放行，含危险命令 / 内联代码。
   *
   * 与 `prefix` 档的区别：`prefix` 是"同类命令"的温和档（危险命令永不豁免）；
   * 本档是用户在卡片上**明确点选**的高风险档，等价于 `allowlist_tool`（整工具永久）
   * 但**只在本次会话内有效**、不落持久化规则，会话结束 / `clearSession` 即失效。
   * 执行层的硬拦截（路径越界 / 沙箱 / 命令级硬拒绝）不受影响，仍逐条生效。
   */
  allCommands?: boolean;
}

/** 需要"子命令/开关"共同构成前缀的启动器（`bun run` 与 `bun -e` 不得互相放行） */
const PREFIX_RUNNERS: ReadonlySet<string> = new Set([
  'bun',
  'bunx',
  'npx',
  'npm',
  'pnpm',
  'yarn',
  'deno',
  'node',
  'python',
  'python3',
  'pip',
  'uv',
  'powershell',
  'pwsh',
  'cmd',
  // POSIX shell 解释器：`sh script.sh` 取两 token；`sh -c "…"` 命中内联开关 ⇒ 不给前缀
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
]);

/** 内联代码开关：这些形态等价于"任意代码执行" ⇒ **不给前缀放行**（只认精确命令 hash） */
const INLINE_CODE_FLAGS: ReadonlySet<string> = new Set([
  '-e',
  '-c',
  '--eval',
  '-command',
  '/c',
  '/k',
  '-file',
  '-encodedcommand',
  '-enc',
]);

/**
 * 取命令的**审批前缀**（P4）。
 *
 * - 常规命令 ⇒ 首个 token（如 `rmdir`）；
 * - 启动器/解释器 ⇒ 首两个 token（`bun run` / `npx tsc`），避免"批了 `bun run` 就等于批了 `bun -e`"；
 * - **危险基命令 / 转执行包装器**（见 `NO_PREFIX_BASES`）⇒ `undefined`：与
 *   `isCommandNameApproved` 同口径，只认**精确 hash**，不得因"批准过一次同类命令"而放大；
 * - **内联代码形态**（`node -e` / `python -c` / `powershell -Command` / `cmd /c` …）⇒
 *   `undefined` —— 前缀等价于"任意代码执行"，同样只认精确 hash；
 * - 首 token 含路径/通配（`./x`、`C:\x`、`*.sh`）⇒ `undefined`（fail-closed）。
 *
 * 大小写**保留**（与 `getBaseCommand` / hash 口径一致）：批准 `bun` 后 `BUN` 不命中 ⇒ 多弹一次审批。
 */
/** git 全局选项（带值）：取子命令时需跳过其参数 */
const GIT_GLOBAL_OPTS_WITH_VALUE = new Set([
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  // #2511：`--attr-source <rev>` / `--super-prefix <p>` / `--shallow-file <f>` 同样带值
  '--attr-source',
  '--super-prefix',
  '--shallow-file',
]);

/** 开关形态判定（与 `commandApprovalSignature` 同口径） */
const isSwitchToken = (t: string): boolean =>
  t.startsWith('-') || /^\/[A-Za-z]{1,3}(:|$)/.test(t);

/** 去引号 */
const stripQuotes = (t: string): string => t.replace(/^["']|["']$/g, '');

/**
 * git 的**真实子命令**与其后的位置参数（#2511 / #2558）。
 *
 * 跳过全局选项（含带值选项的值），避免 `git -C repo push …` 把 `repo` 当子命令；
 * 位置参数参与审批签名，使 `git push origin main` 与 `git push origin feature` 不再同签名。
 */
function gitSubcommandAndArgs(tokens: string[]): {
  sub: string;
  args: string[];
} {
  for (let i = 1; i < tokens.length; i++) {
    const bare = stripQuotes(tokens[i] ?? '');
    if (!bare) continue;
    if (
      GIT_UNSAFE_GLOBAL_FLAGS.has(bare) ||
      bare.startsWith('--config-env=') ||
      bare.startsWith('--exec-path=')
    ) {
      continue;
    }
    if (GIT_GLOBAL_OPTS_WITH_VALUE.has(bare)) {
      i += 1; // 跳过后面的路径/值
      continue;
    }
    if (bare.startsWith('-')) continue; // --no-pager / --version 等开关
    const args = tokens
      .slice(i + 1)
      .map(stripQuotes)
      .filter((t) => t && !isSwitchToken(t));
    return { sub: bare, args };
  }
  return { sub: '', args: [] };
}

/** git 危险全局选项：可注入 pager / 别名 / 外部程序 ⇒ 不给前缀 */
const GIT_UNSAFE_GLOBAL_FLAGS = new Set(['-c', '--config-env', '--exec-path']);

/**
 * git 的会话级前缀 = `git <子命令>`（2026-12-08）。
 *
 * 修复前：`commandApprovalPrefix('git commit …')` 只返回 `git` ⇒ 批准一条非危险
 * git 命令后，前缀 `git` 会覆盖**其他非硬拦子命令**（`git config alias.x !sh` /
 * `git bisect run …` / `git tag -f` …）。危险子命令虽由硬拦表兜住，但「配置别名」
 * 这类可执行任意程序的子命令不在表内 ⇒ 属前缀放大缺口。
 *
 * 同时跳过 `-C <dir>` / `--git-dir <dir>` 等带值全局选项；出现 `-c` / `--exec-path`
 * 等危险全局选项 ⇒ 返回 `undefined`（只认精确 hash）。
 */
function gitSubcommandPrefix(tokens: string[]): string | undefined {
  for (let i = 1; i < tokens.length; i++) {
    const token = (tokens[i] ?? '').replace(/^["']|["']$/g, '');
    if (!token) continue;
    if (
      GIT_UNSAFE_GLOBAL_FLAGS.has(token) ||
      token.startsWith('--config-env=') ||
      token.startsWith('--exec-path=')
    ) {
      return undefined;
    }
    if (GIT_GLOBAL_OPTS_WITH_VALUE.has(token)) {
      i++; // 跳过后面的路径/值
      continue;
    }
    if (token.startsWith('-')) continue; // --no-pager / --version 等开关
    return `git ${token}`;
  }
  return undefined;
}

function commandApprovalPrefix(command: string): string | undefined {
  const tokens = command.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const base = (tokens[0] ?? '').replace(/^["']|["']$/g, '');
  if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(base)) return undefined;
  const baseLower = base.toLowerCase();
  if (NO_PREFIX_BASES.has(baseLower)) return undefined;
  if (baseLower === 'git') return gitSubcommandPrefix(tokens);
  const second = (tokens[1] ?? '').replace(/^["']|["']$/g, '');
  const secondLower = second.toLowerCase();
  if (PREFIX_RUNNERS.has(baseLower) && INLINE_CODE_FLAGS.has(secondLower)) {
    return undefined;
  }
  if (PREFIX_RUNNERS.has(baseLower) && second && !second.startsWith('/')) {
    return `${base} ${second}`;
  }
  // 其余多子命令 CLI（cargo/go/docker/kubectl/gh…）同样按子命令收窄
  if (SUBCOMMAND_BASES.has(baseLower) && second && !second.startsWith('-')) {
    return `${base} ${second}`;
  }
  return base;
}

/**
 * 2026-11-26（真机 `session_mwx27kqg5c7fbe54f4`）：「本会话内，此工具都允许」
 * 这一档能否**兑现**这条命令 —— 审批卡只应在能兑现时下发该选项。
 *
 * 该档位只放行「只读命令」与「与批准时同前缀的命令」（见 SessionToolAllow），
 * 且 `isCommandAllowedForSession` 对危险命令一律不豁免。而 `python -c …` /
 * `node -e …` 这类**内联代码解释器**：`commandApprovalPrefix` 返回 `undefined`
 * （不给前缀）且 `isDangerousApprovalCommand` 为 `true` ⇒ 选了也**不会**放行下一条。
 *
 * 真机后果（修复前）：卡片仍提供该选项，用户连点 4 次「本会话内允许此工具」，
 * 仍然每条 `python …` 命令各弹一张卡（该会话共 9 张卡）—— 选项形同虚设。
 */
export function isSessionToolAllowApplicable(command: string): boolean {
  const trimmed = (command ?? '').trim();
  if (!trimmed) return false;
  if (isDangerousApprovalCommand(trimmed)) return false;
  return commandApprovalPrefix(trimmed) !== undefined;
}

/** 批准记录默认 TTL（毫秒）— P0-1: 60s → 5min，匹配"批准→LLM 续跑"真实耗时（实测 75–131s） */
const APPROVED_COMMAND_TTL_MS = 300_000;

/**
 * P2-4（2026-11-07 真机台账）：`scopeKind` 的「命令指纹档」字面量。
 *
 * **真语义 = 同一命令指纹在 TTL 窗口（默认 5 分钟）内可复用**，不是"批准一次即失效"
 * （见下方 `expiresAt` 计算与 `APPROVED_COMMAND_TTL_MS`）。
 *
 * 字面量沿用 `'once'`：审批裁决事件（`approval/decided`）与审计记录已按该值落盘，属既成契约
 * ⇒ 以**常量名**表达真语义，调用方按 `APPROVAL_SCOPE_COMMAND_TTL` 理解而非"仅本次"。
 */
export const APPROVAL_SCOPE_COMMAND_TTL = 'once' as const;

/** 环境变量：批准放行缓存 TTL（毫秒） */
const APPROVAL_TTL_ENV = 'PERMISSION_APPROVAL_TTL_MS';

/** 定时清理间隔（毫秒） */
const APPROVED_COMMAND_CLEANUP_INTERVAL_MS = 30_000;

/**
 * 命令规范化：**引号感知**压缩空白 + 运算符贴边；**保留大小写**。
 *
 * 与 BashTool 拦截前的原始命令在同一规范化函数下计算 hash，保证两端一致。
 *
 * ⚠️ 第九轮审查 §十-3（2026-10-09，缺陷 #3）：原实现 `.replace(/['"]/g,'"')` + `.replace(/\s+/g,' ')`
 * + `.toLowerCase()` 会把**语义不同**的命令映射到**同一授权标识**：
 * - `.toLowerCase()`：POSIX 下 `RM -rf A` 与 `rm -rf A` 语义不同（前者多不可执行）；
 * - 全局压缩空白：**引号内空白是语义**（`echo "a  b"` ≠ `echo "a b"`）⇒ 批准其一即放行另一。
 * ⇒ 现仅压缩**引号外**空白，并**不再转小写**（宁可多弹一次审批，不放行语义漂移）。
 */
export function normalizeCommand(command: string): string {
  let out = '';
  let quote: string | null = null;
  let pendingSpace = false;
  const NORMALIZE_OPERATORS = '|&;<>()';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (pendingSpace && out) out += ' ';
      pendingSpace = false;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      pendingSpace = true;
      continue;
    }
    if (NORMALIZE_OPERATORS.includes(ch)) {
      // 运算符贴边：去前导空白，且不追加后置空白
      pendingSpace = false;
      out += ch;
      continue;
    }
    if (pendingSpace && out) out += ' ';
    pendingSpace = false;
    out += ch;
  }
  return out.trim();
}

/** S1-1（2026-10-11）：审批绑定作用域 —— 同一命令在不同执行上下文中**不得**复用同一次批准。 */
export interface ApprovalScope {
  /** 平台（`process.platform`），进程内恒定 */
  platform?: string;
  /** 执行目录（工具参数 cwd，或上下文 options.cwd） */
  cwd?: string;
  /** 调用方 env 摘要（见 `hashEnvForApproval`；**只存摘要，不存明文**） */
  envDigest?: string;
  /** 沙箱级别（预留给沙箱策略；未接入时省略） */
  sandboxLevel?: string;
}

/** S1-1：审批快照 —— 记录"批准时用户看到的命令"与"实际将执行的命令"及其改写原因。 */
export interface ApprovalSnapshot {
  /** 模型/用户原始命令（预处理之前） */
  originalCommand: string;
  /** 规范化（`normalizeCommand`）后的命令 */
  normalizedCommand: string;
  /** 预处理改写项（如 `/tmp → %TEMP%`），空数组表示无改写 */
  rewrites: string[];
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * 命令 hash（S1-1，2026-10-11：改为 **SHA-256**）。
 *
 * 原实现为 djb2（`h<<5 + h + c`，32 位非密码学哈希）：既易构造碰撞，又不满足
 * "安全授权身份绑定"的最低强度要求（与第九轮审查 §3.3 的短 ID 问题同源）。
 * 现取 SHA-256 前 32 位十六进制（128 bit）。
 */
export function hashCommand(command: string): string {
  return sha256Hex(normalizeCommand(command)).slice(0, 32);
}

/**
 * S1-1：调用方 env 摘要 —— 对**已清洗**的调用方 env 取 SHA-256（前 32 位 hex）。
 *
 * 只记录摘要、不记录明文（避免 env 中的凭据进入缓存/日志）；键排序后 `k=v` 拼接
 * ⇒ 同内容不同插入顺序得到同一摘要。空对象/undefined ⇒ `undefined`（无 env 约束）。
 */
export function hashEnvForApproval(
  env: Record<string, string | undefined> | undefined
): string | undefined {
  if (!env) return undefined;
  const keys = Object.keys(env).sort();
  if (keys.length === 0) return undefined;
  return sha256Hex(
    keys.map((k) => `${k}=${env[k] ?? ''}`).join('\u0000')
  ).slice(0, 32);
}

/** S1-1：作用域摘要（字段序固定 ⇒ 可稳定比较）；无任何字段时返回 `undefined`。 */
export function computeScopeDigest(
  scope: ApprovalScope | undefined
): string | undefined {
  if (!scope) return undefined;
  const parts: string[] = [];
  if (scope.platform !== undefined) parts.push(`platform=${scope.platform}`);
  if (scope.cwd !== undefined) parts.push(`cwd=${scope.cwd}`);
  if (scope.envDigest !== undefined) parts.push(`env=${scope.envDigest}`);
  if (scope.sandboxLevel !== undefined)
    parts.push(`sandbox=${scope.sandboxLevel}`);
  if (parts.length === 0) return undefined;
  return sha256Hex(parts.join('\u0000')).slice(0, 32);
}

/**
 * 命令执行 hash — 提交审批与执行查询的统一入口（P0-2）。
 *
 * 与 BashTool.preprocessWindowsCommand 的命令文本转换保持一致：
 * Windows 下 `/tmp` → `%TEMP%`、`/dev/null` → `NUL`，再规范化 + hash。
 * 幂等：对已预处理的命令再次调用结果不变（`%TEMP%`/`NUL` 不再含 `/tmp`/`/dev/null`）。
 *
 * 目的：消除双端 hash 不一致——
 * - 提交端（PermissionChecker/ChatManager）：对 LLM 原始命令调用本函数
 * - 执行端（BashTool）：对 Windows 预处理后的命令调用本函数
 * 两端结果一致，批准后重发同一命令可稳定命中放行缓存。
 *
 * S1-1：作用域（cwd/env/平台）**不并入本 hash**，而是作为独立条件由
 * `ApprovedCommandRegistry.isApproved(sessionId, hash, scope)` 校验 —— 这样
 * "提交审批/跳过 ask 卡"等仅知命令的调用点零改动，而执行端可要求作用域一致。
 */
export function hashCommandForExecution(command: string): string {
  let c = command;
  if (process.platform === 'win32') {
    c = c.replace(/\/tmp\b/g, '%TEMP%').replace(/\/dev\/null\b/g, 'NUL');
  }
  return hashCommand(c);
}

/** S1-1：审批记录（导出以便审计/测试读取） */
export interface ApprovalEntry {
  hash: string;
  expiresAt: number;
  /**
   * 归属键（多租户 P3：`<tenantId>:<userId>`）。
   *
   * 缺省 ⇒ 本地 / 后台（桌面、CLI、通道）—— 与改造前一致。
   * 判定时按它做 fail-closed 校验：远端身份不得复用本机/他人的放行记录。
   */
  ownerKey?: string;
  /** P0-3: 批准命令的命令名（首个 token），供命令名级放行 */
  baseCommand?: string;
  /**
   * B3（2026-10-30，issue #37）：命令**审批签名**（基命令|子命令|高危选项|目标路径）。
   *
   * 缺省（老记录 / 无命令文本）⇒ 命令名级放行**不命中**（fail-closed，只保留精确 hash 命中）。
   */
  commandSignature?: string;
  /** S1-1: 绑定的执行作用域摘要（批准时记录；执行时若给 scope 必须与之一致） */
  scopeDigest?: string;
  /**
   * S1-1: 能力摘要（**预留**，供 S2-5 能力级授权；当前仅记录、不参与判定）。
   *
   * ⚠️ **边界（TG-1 / 2026-10-12 裁断）**：本字段属**权限域**（「特定会话 + 精确命令语义」的
   * **执行授权指纹**），**严禁**并入工具契约 `utils/toolContract/Tool.ts` 的
   * `ToolCapabilityDescriptor`（**能力域**：工具的静态固有属性）—— 二者语义正交（CS01 / R02-002）。
   */
  capabilityDigest?: string;
  /** S1-1: 审批快照（原始命令 / 规范化命令 / 改写项） */
  snapshot?: ApprovalSnapshot;
  /**
   * PR-2（2026-10-23）：审批**作用域档位**。
   * - `APPROVAL_SCOPE_COMMAND_TTL`（缺省，字面量 `'once'`）：**同一命令指纹在短 TTL 内可复用**
   *   （现状 5 分钟；执行后不消费）—— 不是"批准一次即失效"，见该常量注释；
   * - `session`：**本会话都允许** —— 有效期到会话结束（`clearSession()` 或进程退出）。
   * - `task`（P2，2026-11-04，方案 §3.3）：**本长程任务都允许** —— 条目绑定 `taskId`，
   *   只在该任务仍是会话的活跃任务时命中；任务结束（`clearTask()`）即失效。
   *   比 `session` 更窄（不跨任务复用），用于"长程步骤同类调用只批一次"。
   */
  scopeKind?: typeof APPROVAL_SCOPE_COMMAND_TTL | 'session' | 'task';
  /** `scopeKind==='task'` 时绑定的任务 id（其余档位缺省） */
  taskId?: string;
}

/**
 * P0-3: 命令名级放行禁用的危险命令名。
 * 危险命令的参数漂移不得放行（如批准 `rm -rf A` 后 `rm -rf B` 必须精确 hash 命中）。
 * 来源：BashTool.DANGEROUS_COMMANDS 的命令名维度 + Windows 破坏性命令补充。
 */
const DANGEROUS_BASE_NAMES = new Set([
  'rm',
  'del',
  'erase',
  'rd',
  'rmdir',
  'format',
  'shutdown',
  'reboot',
  'poweroff',
  'sudo',
  'su',
  'chmod',
  'chown',
  'mkfs',
  'fdisk',
  'dd',
  'kill',
  'killall',
  'pkill',
  'taskkill',
  'reg',
  'diskpart',
  'mount',
  'umount',
  'useradd',
  'userdel',
  'passwd',
  'chroot',
  'init',
]);

/**
 * **不给前缀放行**的基命令：危险命令 + 能"转执行其他命令"的包装器。
 *
 * 为什么包装器也要禁：`env rm x` / `xargs rm` / `bash script.sh` 的前缀匹配会把
 * "批准过一次"放大成"可执行任意同类命令"（审计：2026-11-25）。
 */
const NO_PREFIX_BASES: ReadonlySet<string> = new Set([
  ...DANGEROUS_BASE_NAMES,
  // 2026-11-25（真机 `session_mww2f7qtf0e2b83018`）：壳内建同样禁止前缀放行 ——
  // `cd "E:\\a" & python -c step1` 批一次后，`cd "C:\\Temp" & python -c step2` 曾零审批执行。
  ...SHELL_BUILTIN_COMMAND_HEADS,
  'env',
  'xargs',
  'eval',
  'exec',
  'source',
]);

/** 提取命令名（首个 token，已规范化），空命令返回空串 */
export function getBaseCommand(command: string): string {
  return normalizeCommand(command).split(/\s+/)[0] || '';
}

/**
 * B3（2026-10-30，issue #37）：**审批签名**（命令名级放行的结构化维度）。
 *
 * 背景：命令名级放行只看首个 token ⇒ 批准 `git status` 会连带放行 `git push --force`
 * （两者 baseCommand 都是 `git`）。本函数把放行维度收紧为：
 * `基命令 | 子命令 | 高危选项集合（排序） | 目标路径（排序） | git 位置参数（排序）`。
 *
 * 取向：**只收紧不放宽** —— 多一个维度只会多弹一次审批，不会多放行；
 * 且 `DANGEROUS_BASE_NAMES` 的命令本就不走本通道（见 `isCommandNameApproved`）。
 */
export function commandApprovalSignature(command: string): string {
  const normalized = normalizeCommand(command).trim();
  if (!normalized) return '';
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const base = tokens[0] ?? '';
  // 子命令：**仅**对"基命令 + 子命令"型 CLI 取值（`git status` ⇒ status）。
  // 其余命令（`dir`、`cat`…）的第二个 token 多是目标路径/参数，不当作子命令
  // ⇒ 保持既有"同名放行"语义（零行为变更），避免把只读命令的重复调用全部打断。
  // #2511：git 先跳过全局选项，`git -C repo push …` 的子命令是 `push` 而不是 `repo`。
  const gitParts = base === 'git' ? gitSubcommandAndArgs(tokens) : null;
  const sub = gitParts
    ? gitParts.sub
    : SUBCOMMAND_BASES.has(base)
      ? (tokens.slice(1).find((t) => !isSwitchToken(t)) ?? '')
      : '';
  // 高危选项：顺序无关 ⇒ 排序后拼接
  const risky = tokens
    .filter((t) => isSwitchToken(t))
    .map((t) => t.replace(/^--?/, '').toLowerCase().split('=')[0])
    .filter((t) => HIGH_RISK_FLAGS.has(t))
    .sort();
  // 目标路径：盘符 / 绝对 / 相对（开关与裸词不计）
  const paths = tokens
    .filter(
      (t) =>
        !isSwitchToken(t) &&
        (/^[A-Za-z]:[\\/]/.test(t) ||
          /^\.{0,2}\//.test(t) ||
          /^\\/.test(t) ||
          (!t.startsWith('"') && t.includes('/')))
    )
    .sort();
  // 位置参数（仅 git，#2558）：`git push origin main` 与 `git push origin feature`
  // 此前同签名 ⇒ 批准过一条即可放行另一条；纳入后只收紧不放宽。
  const positionals = gitParts ? [...new Set(gitParts.args)].sort() : [];
  return [
    base,
    sub,
    risky.join(','),
    paths.join(','),
    positionals.join(','),
  ].join('|');
}

/**
 * 高危选项词表（仅用于**收紧**命令名级放行维度）：出现即要求重新审批。
 * 与 `DANGEROUS_BASE_NAMES` 互补 —— 后者拦命令，本表拦"同一命令的危险参数"。
 */
const HIGH_RISK_FLAGS = new Set([
  'rf',
  'f',
  'r',
  'recursive',
  'recurse',
  'force',
  // #2558：强推变体同样改变远端历史，且此前与普通 push 同签名
  'force-with-lease',
  'force-if-includes',
  // #2558：`-D`（branch/tag 删除）标准化为 `d`；`--delete` 单独在列
  'd',
  'hard',
  'delete',
  'purge',
  'mirror',
  'no-verify',
  'amend',
  'exec',
  'command',
  'encodedcommand',
  'eval',
  // #2511：`--attr-source` 可改变属性来源 ⇒ 视为高危开关
  'attr-source',
]);

/** "基命令 + 子命令"型 CLI（第二个非开关 token 视为子命令，参与审批签名） */
const SUBCOMMAND_BASES = new Set([
  'git',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'cargo',
  'go',
  'dotnet',
  'pip',
  'pip3',
  'uv',
  'docker',
  'kubectl',
  'gh',
]);

export class ApprovedCommandRegistry {
  private store = new Map<string, Map<string, ApprovalEntry>>();
  /**
   * 2026-11-24：本会话内「整个工具」放行（`allowlist_tool_session`）。
   *
   * 与 `store` 的区别：`store` 以**命令哈希**为键（换个写法就不命中），这里以**工具名**为键
   * —— 模型连续用不同的 `bun -e "…"` 探测时，一次授权即可覆盖本会话内该工具的后续调用。
   * 仅内存、随 `clearSession`（会话结束）或进程退出失效；不落持久化规则。
   * 只豁免"重复弹审批卡"，硬拦截（危险命令/路径/沙箱）仍照常执行（由调用方保证）。
   */
  /**
   * 会话级工具放行（`allowlist_tool_session`）：`sessionId → toolName → 授权范围`。
   *
   * 2026-11-24（P4）：范围**收紧**（见 {@link SessionToolAllow}）——只覆盖
   * 「只读命令」与「批准时那条命令的前缀」，不再对整个工具无条件放行。
   */
  private sessionToolAllows = new Map<string, Map<string, SessionToolAllow>>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private ttlMs: number;

  constructor(ttlMs: number = APPROVED_COMMAND_TTL_MS, autoCleanup = true) {
    this.ttlMs = ttlMs;
    if (autoCleanup) {
      this.cleanupTimer = setInterval(
        () => this.cleanup(),
        APPROVED_COMMAND_CLEANUP_INTERVAL_MS
      );
      // 避免定时器阻止进程退出（测试环境）
      this.cleanupTimer.unref?.();
    }
  }

  /**
   * 记录一条已批准命令（幂等）；传入 command 时记录命令名供命令名级放行（P0-3）。
   *
   * S1-1：`extras` 可携带执行作用域（`scope`，落为 `scopeDigest`）、审批快照
   * （`snapshot`）与能力摘要（`capabilityDigest`，预留）。不传即为既有语义。
   */
  approve(
    sessionId: string,
    hash: string,
    command?: string,
    extras?: {
      scope?: ApprovalScope;
      snapshot?: ApprovalSnapshot;
      capabilityDigest?: string;
      /**
       * PR-2：`session` ⇒ 本会话都允许（不过期，直到 `clearSession`）；P2：`task` ⇒ 本任务都允许；
       * 缺省/其余 ⇒ `APPROVAL_SCOPE_COMMAND_TTL`（同一命令指纹 TTL 窗口内可复用，**非"仅一次"**）
       */
      scopeKind?: typeof APPROVAL_SCOPE_COMMAND_TTL | 'session' | 'task';
      /** P2（方案 §3.3）：`scopeKind==='task'` 必填；缺失 ⇒ 降级为命令指纹 TTL 档（fail-closed） */
      taskId?: string;
    }
  ): void {
    if (!sessionId || !hash) return;
    let sessionMap = this.store.get(sessionId);
    if (!sessionMap) {
      sessionMap = new Map();
      this.store.set(sessionId, sessionMap);
    }
    const scopeDigest = computeScopeDigest(extras?.scope);
    const ownerKey = currentOwnerKey();
    // P2：任务档必须有 taskId —— 缺失时降级为命令指纹档（宁可多问一次，不做"账号级永久放行"）
    const requestedKind = extras?.scopeKind;
    const scopeKind: typeof APPROVAL_SCOPE_COMMAND_TTL | 'session' | 'task' =
      requestedKind === 'task' && !extras?.taskId
        ? APPROVAL_SCOPE_COMMAND_TTL
        : requestedKind === 'task'
          ? 'task'
          : requestedKind === 'session'
            ? 'session'
            : APPROVAL_SCOPE_COMMAND_TTL;
    const taskId = scopeKind === 'task' ? extras?.taskId : undefined;
    if (requestedKind === 'task' && !taskId) {
      logger.warn('任务审批作用域缺少 taskId，已降级为命令指纹 TTL 档', {
        sessionId,
        hash,
      });
    }
    sessionMap.set(hash, {
      hash,
      // PR-2/P2：会话档与任务档不设过期（分别由 clearSession / clearTask 失效）
      expiresAt:
        scopeKind === APPROVAL_SCOPE_COMMAND_TTL
          ? Date.now() + this.ttlMs
          : Number.POSITIVE_INFINITY,
      scopeKind,
      ...(taskId ? { taskId } : {}),
      // 多租户 P3：记录批准时的身份（本地身份 ⇒ 不写字段，零变更）
      ...(ownerKey ? { ownerKey } : {}),
      baseCommand: command ? getBaseCommand(command) : undefined,
      // B3：命令名级放行的结构化维度（无命令文本 ⇒ 不写 ⇒ 该通道不命中，fail-closed）
      ...(command
        ? { commandSignature: commandApprovalSignature(command) }
        : {}),
      scopeDigest,
      capabilityDigest: extras?.capabilityDigest,
      snapshot: extras?.snapshot,
    });
    logger.info('危险命令已批准（放行缓存写入）', {
      sessionId,
      hash,
      scopeKind,
      scopeBound: scopeDigest !== undefined,
      hasSnapshot: !!extras?.snapshot,
    });
  }

  /**
   * 命令是否已批准（session 隔离 + 未过期 + 精确 hash 匹配）。
   *
   * S1-1：传入 `scope` 时**还要求**记录中的 `scopeDigest` 与之一致
   * （同一命令在不同 cwd/env/平台下不得复用同一次批准；记录缺失作用域即视为不匹配
   * —— fail-closed）。不传 `scope` 时保持既有语义（供"是否已批准"的快速判定，
   * 如 ChatManager 跳过 ask 卡片）。
   */
  isApproved(
    sessionId: string,
    hash: string,
    scope?: ApprovalScope,
    /**
     * P2（方案 §3.3）：当前会话的**活跃长程任务 id**。
     * 任务档（`scopeKind==='task'`）条目只有在该值与条目 `taskId` 一致时才算命中
     * （不传 ⇒ 任务档一律不命中，fail-closed）。
     */
    taskId?: string
  ): boolean {
    if (!sessionId || !hash) return false;
    const sessionMap = this.store.get(sessionId);
    if (!sessionMap) return false;
    const entry = sessionMap.get(hash);
    if (!entry) return false;
    // 多租户 P3：他人 / 本机（无归属）的放行记录对远端身份一律不可复用（fail-closed）
    if (!canAccessOwnerKey(entry.ownerKey)) return false;
    // P2：任务档只在本任务内有效
    if (entry.scopeKind === 'task' && (!taskId || entry.taskId !== taskId)) {
      return false;
    }
    if (Date.now() > entry.expiresAt) {
      sessionMap.delete(hash);
      return false;
    }
    const requested = computeScopeDigest(scope);
    if (requested !== undefined && entry.scopeDigest !== requested) {
      return false;
    }
    return true;
  }

  /** S1-1：读取审批记录（供审计/测试；返回浅拷贝，避免外部改动内部状态） */
  getApprovalEntry(
    sessionId: string,
    hash: string
  ): Readonly<ApprovalEntry> | undefined {
    const entry = this.store.get(sessionId)?.get(hash);
    if (!entry) return undefined;
    // 多租户 P3：越权读与"不存在"同一结果
    if (!canAccessOwnerKey(entry.ownerKey)) return undefined;
    return {
      ...entry,
      snapshot: entry.snapshot
        ? { ...entry.snapshot, rewrites: [...entry.snapshot.rewrites] }
        : undefined,
    };
  }

  /**
   * P0-3: 命令名级放行 — 同 session 内批准过该命令名且该命令名非危险命令。
   *
   * 用途：仅用于 ChatManager 跳过 ask 弹卡（避免 LLM 重发文本漂移导致重复弹卡）；
   * BashTool 安全拦截层仍作为兜底执行（危险命令参数漂移会被安全层拦截）。
   * 危险命令必须精确 hash 命中（isApproved），防止 `rm -rf A` 放行 `rm -rf B`。
   */
  isCommandNameApproved(
    sessionId: string,
    command: string,
    /** P2：活跃长程任务 id（任务档条目必须匹配；缺省 ⇒ 任务档不命中） */
    taskId?: string
  ): boolean {
    // A5（2026-10-09）：严格模式（灰度开关 BASH_APPROVAL_STRICT，默认关）下禁用
    // 命令名级放行 —— 仅保留精确 hash 命中（isApproved），消除"同名不同参"漂移放行。
    if (feature('BASH_APPROVAL_STRICT')) return false;
    if (!sessionId || !command) return false;
    const base = getBaseCommand(command);
    if (!base || DANGEROUS_BASE_NAMES.has(base)) return false;
    // #2558：危险命令（`git push …` / `git reset --hard` …）不得走命令名级放行 ——
    // `DANGEROUS_BASE_NAMES` 不含 `git`，其危险性由 `isDangerousApprovalCommand` 判定，
    // 漏判会让"批准过 `git branch --list`"放大成"放行 `git push --force`"。
    // 危险命令只认精确 hash（`isApproved`）。
    if (isDangerousApprovalCommand(command)) return false;
    // B3（2026-10-30，issue #37）：除命令名外还要求**审批签名**一致 ——
    // 批准 `git status` 不得连带放行 `git push --force`（子命令 / 高危选项 / 目标路径任一不同即不命中）。
    const signature = commandApprovalSignature(command);
    const sessionMap = this.store.get(sessionId);
    if (!sessionMap) return false;
    const now = Date.now();
    for (const entry of sessionMap.values()) {
      // 多租户 P3：命令名级放行同样按归属过滤
      if (!canAccessOwnerKey(entry.ownerKey)) continue;
      // P2：任务档条目只在该任务内参与命令名级放行
      if (entry.scopeKind === 'task' && (!taskId || entry.taskId !== taskId)) {
        continue;
      }
      if (
        entry.baseCommand === base &&
        entry.commandSignature === signature &&
        now <= entry.expiresAt
      ) {
        // O1-B3（2026-10-09，触发条件补全方案 §三-O1）：**命令名级放行命中**观测（仅日志，
        // 零行为变更）。用途：使 `BASH_APPROVAL_STRICT` 的触发条件「同名不同参被命令名级
        // 放行」可读（见 `.trae/specs/default-off-switches-review-gates.md`）。
        logger.debug('命令名级放行命中', { sessionId, baseCommand: base });
        return true;
      }
    }
    return false;
  }

  /**
   * 2026-11-24：记录「本会话内该工具都允许」（`allowlist_tool_session`）。
   *
   * P4 收紧：记录**批准命令的前缀**；后续只放行「同前缀命令」与「只读命令」（含纯只读串联）。
   * 只影响"是否再弹审批卡"，硬拦截层（危险命令 / 路径越界 / 沙箱）仍逐条执行。
   *
   * @param command 批准时的命令文本（缺省 ⇒ 仅按只读放行，fail-closed）
   */
  allowToolForSession(
    sessionId: string,
    toolName: string,
    command?: string,
    opts?: { allCommands?: boolean }
  ): void {
    if (!sessionId || !toolName) return;
    let map = this.sessionToolAllows.get(sessionId);
    if (!map) {
      map = new Map();
      this.sessionToolAllows.set(sessionId, map);
    }
    // 2026-11-26：显式高风险档 —— 整个工具在本会话内全部放行（不写前缀）
    if (opts?.allCommands) {
      map.set(toolName, { allCommands: true });
      logger.warn('本会话工具级放行已写入（高风险：整个工具全部命令）', {
        sessionId,
        toolName,
      });
      return;
    }
    // 2026-11-25：危险命令（`git push` 等）不写前缀 —— 否则一次「本会话工具级允许」
    // 会把 `git push origin main` 放大成 `git push --force / --mirror`（同命令头放大）。
    const dangerous = command ? isDangerousApprovalCommand(command) : false;
    const prefix =
      command && !dangerous ? commandApprovalPrefix(command) : undefined;
    map.set(toolName, { ...(prefix ? { prefix } : {}) });
    logger.info('本会话工具级放行已写入（仅前缀 + 只读）', {
      sessionId,
      toolName,
      prefix,
      dangerous,
    });
  }

  /**
   * 该工具在本会话内是否放行**这条命令**（会话结束 / `clearSession` 即失效）。
   *
   * 判据（P4，fail-closed）：
   *   ① 显式高风险档（`allCommands`）⇒ 放行（用户明确点选；执行层硬拦截仍生效）；
   *   ② 只读命令（单条或纯只读串联，复用 `checkCompoundReadOnly`）⇒ 放行；
   *   ③ 否则命令前缀（`commandApprovalPrefix`）必须与批准时一致；
   *   ④ 其余 ⇒ 不放行（继续走审批）。
   */
  isCommandAllowedForSession(
    sessionId: string | undefined,
    toolName: string,
    command: string
  ): boolean {
    if (!sessionId || !toolName) return false;
    const allow = this.sessionToolAllows.get(sessionId)?.get(toolName);
    if (!allow) return false;
    const trimmed = (command ?? '').trim();
    if (!trimmed) return false;
    if (allow.allCommands) return true;
    // 2026-11-25：危险命令一律不因会话级放行而豁免（只读判据也不适用于它）
    if (isDangerousApprovalCommand(trimmed)) return false;
    if (checkCompoundReadOnly(trimmed).allowed) return true;
    const prefix = commandApprovalPrefix(trimmed);
    return !!allow.prefix && !!prefix && prefix === allow.prefix;
  }

  /** 清除某会话的批准记录（只清**当前身份可见**的条目；本地身份 ⇒ 与改造前一致全清） */
  clearSession(sessionId: string): void {
    // 2026-11-24：会话级工具放行同属会话生命周期 —— 一并回收
    this.sessionToolAllows.delete(sessionId);
    const sessionMap = this.store.get(sessionId);
    if (!sessionMap) return;
    for (const [hash, entry] of sessionMap) {
      if (canAccessOwnerKey(entry.ownerKey)) sessionMap.delete(hash);
    }
    if (sessionMap.size === 0) this.store.delete(sessionId);
  }

  /**
   * P2（2026-11-04，方案 §3.3）：清除某长程任务的全部放行记录（任务终态/中止时调用）。
   *
   * 任务档条目**不按 TTL 过期**（长任务可能跑几小时），因此必须由任务生命周期显式回收；
   * 漏调只是多留几条内存记录（任务 id 不再活跃 ⇒ 也命中不到），不会造成越权放行。
   *
   * @returns 清除的记录数
   */
  clearTask(taskId: string): number {
    if (!taskId) return 0;
    let removed = 0;
    for (const [sessionId, sessionMap] of this.store) {
      for (const [hash, entry] of sessionMap) {
        if (entry.scopeKind === 'task' && entry.taskId === taskId) {
          sessionMap.delete(hash);
          removed++;
        }
      }
      if (sessionMap.size === 0) this.store.delete(sessionId);
    }
    if (removed > 0) {
      logger.info('长程任务审批作用域已回收', { taskId, removed });
    }
    return removed;
  }

  /**
   * R3（2026-11-17）：撤销某条审批生成的规则时，按**命令摘要**清除对应的放行缓存。
   *
   * 为什么需要：规则（持久化 allow）与会话放行缓存是**两层**授权 —— 只删规则时，
   * 若当前会话仍持有同命令的 `approve_session` 缓存，用户会看到"撤销了却还在放行"。
   * 摘要来自审批卡写入规则时记录的 `approvalCommandHash`（与指纹不同源）。
   * 只清**当前身份可见**的条目（多租户 P3 口径，与 `clearSession` 一致）。
   *
   * @returns 清除的记录数
   */
  revokeByCommandHash(commandHash: string): number {
    if (!commandHash) return 0;
    let removed = 0;
    for (const [sessionId, sessionMap] of this.store) {
      const entry = sessionMap.get(commandHash);
      if (entry && canAccessOwnerKey(entry.ownerKey)) {
        sessionMap.delete(commandHash);
        removed++;
      }
      if (sessionMap.size === 0) this.store.delete(sessionId);
    }
    if (removed > 0) {
      logger.info('审批放行缓存已按规则撤销', { commandHash, removed });
    }
    return removed;
  }

  /**
   * 多租户 P5：按**归属键前缀**清除放行记录（删除租户 / 移除成员时调用）
   * 只删 `ownerKey` 匹配前缀的条目，其他身份与本机记录不受影响。
   *
   * @returns 清除的记录数
   */
  forgetOwnerPrefix(prefix: string): number {
    if (!prefix) return 0;
    let removed = 0;
    for (const [sessionId, sessionMap] of this.store) {
      for (const [hash, entry] of sessionMap) {
        if (entry.ownerKey?.startsWith(prefix)) {
          sessionMap.delete(hash);
          removed++;
        }
      }
      if (sessionMap.size === 0) this.store.delete(sessionId);
    }
    return removed;
  }

  /** 清理过期条目 */
  cleanup(): void {
    const now = Date.now();
    for (const [sessionId, sessionMap] of this.store) {
      for (const [hash, entry] of sessionMap) {
        if (now > entry.expiresAt) sessionMap.delete(hash);
      }
      if (sessionMap.size === 0) this.store.delete(sessionId);
    }
  }

  dispose(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.store.clear();
  }
}

let _instance: ApprovedCommandRegistry | null = null;

/** 解析放行缓存 TTL：优先环境变量 PERMISSION_APPROVAL_TTL_MS，否则默认 5 分钟（P0-1） */
function resolveApprovalTtl(): number {
  const raw = readUtilEnv(APPROVAL_TTL_ENV);
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return APPROVED_COMMAND_TTL_MS;
}

/** 全局单例 */
export function getApprovedCommandRegistry(): ApprovedCommandRegistry {
  if (!_instance) {
    _instance = new ApprovedCommandRegistry(resolveApprovalTtl());
  }
  return _instance;
}

/**
 * 工具调用级审批键（N1，两阶段执行）
 *
 * 用于非 bash 类工具（如 media:delete）的审批放行：
 * - bash/shell/command：沿用 input.command 作为键（与既有命令级审批一致，零行为变化）
 * - 其他工具：`toolName:稳定JSON`（键排序，防 LLM 重发时参数顺序漂移导致哈希不匹配）
 */
export function toolCallApprovalKey(
  toolName: string,
  input: Record<string, unknown>
): string {
  if (typeof input.command === 'string' && input.command) {
    return input.command;
  }
  const stable: Record<string, unknown> = {};
  for (const key of Object.keys(input).sort()) {
    stable[key] = input[key];
  }
  return `${toolName}:${JSON.stringify(stable)}`;
}

/**
 * 工具调用是否已批准（session 隔离 + TTL）
 *
 * 与审批提交端 `_submitToolApproval` 使用同一键（toolCallApprovalKey），
 * 用户批准后 LLM 重发同一调用即可命中放行。
 */
export function isToolCallApproved(
  sessionId: string,
  toolName: string,
  input: Record<string, unknown>,
  /** PR-2：工具声明的参数指纹（缺省 = `toolCallApprovalKey`，零行为变更） */
  fingerprint?: string,
  /** P2：活跃长程任务 id（任务档条目必须匹配；缺省 ⇒ 任务档不命中） */
  taskId?: string
): boolean {
  const key = fingerprint ?? toolCallApprovalKey(toolName, input);
  return getApprovedCommandRegistry().isApproved(
    sessionId,
    hashCommandForExecution(key),
    undefined,
    taskId
  );
}

/**
 * PR-2（2026-10-23）：参数指纹 → 授权标识（SHA-256 前 32 hex）。
 *
 * 「始终允许」规则只持久化本摘要（`PermissionRule.inputFingerprint`），**不落明文参数**
 * （`file_write` 的 `content` 等不进规则文件），撤销列表展示改用截断预览。
 */
export function hashApprovalFingerprint(fingerprint: string): string {
  return sha256Hex(fingerprint).slice(0, 32);
}
