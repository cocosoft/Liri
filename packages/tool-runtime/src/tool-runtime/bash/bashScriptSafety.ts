// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R-06（2026-12-05，事故 `session_mxa7h10r0a91d1ba17`）：**执行脚本前的破坏性模式门**。
 *
 * 事故链条：
 * 1. `file_write` 生成 `output/il-probe40.ts`，内容对 `~/.pyapp` 顶层每个文件执行
 *    `writeFileSync(p, 'x')`；
 * 2. `bash` 执行 `bun run output/il-probe40.ts`；
 * 3. 命令层危险词/白名单看不到脚本**内容** ⇒ 8 个控制面文件被覆盖为 1 字节。
 *
 * 本模块只处理「解释器 + 脚本文件」形态：读取脚本内容，做**高置信组合判定**，命中则升级为
 * 人工确认（`requireApproval`），不直接硬拒（保留可用性；批准后可执行）。
 *
 * 组合判据（宁少勿滥，避免误伤正常构建脚本）：
 * - ① ACL / 权限操作字符串（`icacls` / `setintegritylevel` / `takeown` / `Remove-Item -Recurse`）
 *      在应用脚本里几乎不存在 ⇒ 一律要求确认；
 * - ② 破坏性写/删 API + 控制面敏感路径标记（`.pyapp` / `.env` / `credentials` / `config.json`
 *      / 会话与权限目录等）⇒ 要求确认；
 * - ③ 破坏性写/删 API + 目录枚举（`readdirSync` / `Get-ChildItem` …）⇒ 要求确认
 *      （“遍历后逐个写”正是本次事故形态）。
 *
 * ⚠️ 这是**纵深防御**的一层，不是沙箱替代：真正的写隔离仍由 Low IL + 控制面授权门禁负责。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute, resolve } from 'node:path';
import type {
  ApprovalScope,
  ApprovalSnapshot,
} from '@openliri/infra/permission';
import { createToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';

/** 可能执行脚本文件的解释器（值 = 是否需要跳过 `run` 子命令） */
const SCRIPT_INTERPRETERS = new Set([
  'node',
  'bun',
  'npx',
  'tsx',
  'ts-node',
  'deno',
  'python',
  'python3',
  'py',
  'powershell',
  'pwsh',
  'cmd',
  'bash',
  'sh',
]);

const SCRIPT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.py',
  '.ps1',
  '.bat',
  '.cmd',
  '.sh',
]);

/** 单文件读取上限：超过则跳过内容扫描（避免把工具主循环拖慢） */
const MAX_SCRIPT_BYTES = 256 * 1024;

/**
 * R-07（2026-12-05）：**会话级探针脚本执行上限**。
 *
 * 事故会话生成了 46 个 `output/il-probe*.ts` 并逐个执行，单次调查消耗约 1,163 万 token。
 * 探针本身可以合法（只读探测），但数量失控就是无进展循环的信号 ⇒ 超过上限后硬拦截，
 * 要求模型汇总现有证据，而不是继续新建探针。
 */
export const MAX_PROBE_SCRIPTS_PER_SESSION = 10;

/** 探针命名（`il-probe40.ts` / `probe.ts` / `debug_probe.js` 等） */
const PROBE_SCRIPT_PATTERN = /(^|[\\/._-])probe/i;

/** sessionId ⇒ 本会话已执行过的探针脚本路径 */
const probeScriptsBySession = new Map<string, Set<string>>();

/** 测试用：清空探针预算（不影响其他模块） */
export function resetProbeScriptBudgetForTest(): void {
  probeScriptsBySession.clear();
}

/** 是否属于探针脚本（只看文件名/路径片段，不看内容） */
export function isProbeScript(file: string): boolean {
  return PROBE_SCRIPT_PATTERN.test(file);
}

/** 控制面敏感路径标记（小写匹配） */
const CONTROL_PLANE_MARKERS = [
  '.pyapp',
  '.env',
  'credentials',
  'config.json',
  'bash-win-integrity-grants',
  'tool_rules',
  'workspaces.json',
  'history.json',
  'soul.md',
  'user.md',
  'permissions',
];

/** 破坏性写/删 API（JS/TS/Python/PowerShell 常见形态） */
const DESTRUCTIVE_WRITE_PATTERN =
  /\b(writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|rmSync|unlinkSync|unlink|truncateSync|renameSync|rename|copyFileSync|copyFile|Remove-Item|Set-Content|Out-File|shutil\.rmtree|os\.remove|os\.unlink)\b/i;

/** 目录枚举（“遍历后逐个写”的事故形态） */
const DIRECTORY_ENUMERATION_PATTERN =
  /\b(readdirSync|readdir|opendirSync|opendir|Get-ChildItem|scandir|listdir)\b/i;

/** ACL / 权限操作（应用脚本里极少合法出现） */
const ACL_OPERATION_PATTERNS: RegExp[] = [
  /\bicacls\b/i,
  /\bsetintegritylevel\b/i,
  /\btakeown\b/i,
  /Remove-Item\b[^\n]*-Recurse/i,
];

/** 按空白切分并去掉成对引号（保留路径中的空格：`"...\a b\c.ts"` 视为一个 token） */
function tokenize(command: string): string[] {
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [];
  return tokens
    .map((token) => token.replace(/^["']|["']$/g, ''))
    .filter((token) => token.length > 0);
}

/**
 * 从命令里提取**可能被执行的脚本文件**（绝对路径）。
 *
 * 只看解释器命令：`bun [run] x.ts` / `node x.js` / `python x.py` / `pwsh -File x.ps1` /
 * `cmd /c x.bat`。取解释器之后**第一个带脚本扩展名**的 token（跳过 `-`/`/` 开关及其值）。
 */
export function extractScriptTargets(
  command: string,
  cwd: string | undefined
): string[] {
  const tokens = tokenize(command);
  if (tokens.length < 2) return [];
  const baseIndex = tokens.findIndex((token) => {
    const base = token.toLowerCase().replace(/\.exe$/, '');
    return SCRIPT_INTERPRETERS.has(base);
  });
  if (baseIndex < 0 || baseIndex >= tokens.length - 1) return [];

  const baseCwd = cwd && cwd.trim() ? cwd : process.cwd();
  const targets: string[] = [];
  for (const token of tokens.slice(baseIndex + 1)) {
    // 只跳过 `-` 开关；`/` 开头既可能是 Windows 开关（`cmd /c`），也可能是 POSIX
    // 绝对路径（`/tmp/probe.ts`）⇒ 交给下一行的扩展名判定区分（`/c` 无扩展名被跳过）。
    if (token.startsWith('-')) continue;
    if (!SCRIPT_EXTENSIONS.has(extname(token).toLowerCase())) continue;
    const absolute = isAbsolute(token) ? token : resolve(baseCwd, token);
    if (!targets.includes(absolute)) targets.push(absolute);
  }
  return targets;
}

/**
 * 扫描脚本内容中的高置信破坏性组合（纯函数）。
 *
 * @returns 命中原因列表（空数组 = 未命中）
 */
export function scanScriptContent(content: string): string[] {
  const lower = content.toLowerCase();
  const reasons: string[] = [];

  for (const pattern of ACL_OPERATION_PATTERNS) {
    if (pattern.test(content)) {
      reasons.push(`包含 ACL / 权限操作（${pattern.source}）`);
      break;
    }
  }

  const hasDestructiveWrite = DESTRUCTIVE_WRITE_PATTERN.test(content);
  if (hasDestructiveWrite) {
    const marker = CONTROL_PLANE_MARKERS.find((item) => lower.includes(item));
    if (marker) {
      reasons.push(`破坏性写/删 + 控制面路径标记「${marker}」`);
    }
    if (DIRECTORY_ENUMERATION_PATTERN.test(content)) {
      reasons.push('破坏性写/删 + 目录枚举（可能遍历后逐个覆盖）');
    }
  }

  return reasons;
}

/** 命中的脚本文件与原因 */
export interface ScriptSafetyFinding {
  file: string;
  reasons: string[];
}

/** 解析命令引用的脚本并扫描（文件不存在 / 过大 / 无脚本扩展名 ⇒ 跳过） */
export function scanScriptExecution(
  command: string,
  cwd: string | undefined
): ScriptSafetyFinding[] {
  return scanScriptFiles(extractScriptTargets(command, cwd));
}

/** 扫描已解析出的脚本文件（文件不存在 / 过大 / 无脚本扩展名 ⇒ 跳过） */
function scanScriptFiles(files: string[]): ScriptSafetyFinding[] {
  const findings: ScriptSafetyFinding[] = [];
  for (const file of files) {
    try {
      if (!existsSync(file)) continue;
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) continue;
      const reasons = scanScriptContent(readFileSync(file, 'utf8'));
      if (reasons.length > 0) findings.push({ file, reasons });
    } catch {
      // @ignore-catch 读取失败不阻断执行（由沙箱与后续门禁负责）；这里只做内容提示
    }
  }
  return findings;
}

/**
 * 探针脚本预算：同一会话累计执行超过 `MAX_PROBE_SCRIPTS_PER_SESSION` 个 ⇒ 硬拦截。
 *
 * 只统计**命名命中**的脚本（`probe`），不误伤普通脚本；同一路径重复执行只计一次。
 */
function checkProbeScriptBudget(
  sessionId: string,
  targets: string[]
): ToolResult<unknown> | null {
  const probeTargets = targets.filter(isProbeScript);
  if (probeTargets.length === 0) return null;

  const seen = probeScriptsBySession.get(sessionId) ?? new Set<string>();
  for (const file of probeTargets) seen.add(file.toLowerCase());
  probeScriptsBySession.set(sessionId, seen);
  if (seen.size <= MAX_PROBE_SCRIPTS_PER_SESSION) return null;

  const message =
    `本次会话已执行 ${seen.size} 个探针脚本（上限 ${MAX_PROBE_SCRIPTS_PER_SESSION}），已阻止继续执行。` +
    '请立即停止新建探针，基于已有结果汇总证据与结论；' +
    '若确有未决问题，请说明具体缺口后再由用户决定是否继续。';
  return createToolResult(`已阻止: ${message}`, {
    success: false,
    error: message,
    // 与安全门同档：计入 environment_blocked（连续两次即按既有预算收尾）
    failureKind: 'safety_blocked',
    newMessages: [{ role: 'system', content: `Error: ${message}` }],
    metadata: {
      securityIntercepted: true,
      reason: 'probe_script_budget',
      sessionId,
      count: seen.size,
      limit: MAX_PROBE_SCRIPTS_PER_SESSION,
    },
  });
}

/**
 * 安全门：执行脚本前检查破坏性内容。
 *
 * @returns 命中 ⇒ `requireApproval` 结果；未命中 ⇒ `null`
 */
export function checkScriptExecutionSafety(params: {
  command: string;
  cwd?: string;
  /** 会话标识（用于探针脚本预算；缺省 ⇒ 不计数） */
  sessionId?: string;
  /** 该命令已获用户批准（`bypassAsk`）⇒ 不再重复弹卡（与解释器守卫同口径） */
  isApproved?: boolean;
  approvalScope: ApprovalScope;
  approvalSnapshot: ApprovalSnapshot;
}): ToolResult<unknown> | null {
  const targets = extractScriptTargets(params.command, params.cwd);

  // R-07：会话级探针脚本预算（即使已批准也生效——这是循环止损，不是审批替代）。
  if (params.sessionId) {
    const budgetBlock = checkProbeScriptBudget(params.sessionId, targets);
    if (budgetBlock) return budgetBlock;
  }

  if (params.isApproved) return null;
  const findings = scanScriptFiles(targets);
  if (findings.length === 0) return null;

  const detail = findings
    .map((finding) => `${finding.file}：${finding.reasons.join('；')}`)
    .join('\n');
  const message =
    `脚本包含高风险破坏性操作，需人工确认：\n${detail}\n` +
    '可照抄的替代写法：探测只能**新建临时文件并自行删除**，禁止对既有文件/控制面目录执行写、覆盖或删除。';

  return createToolResult(`需要用户确认: ${message}`, {
    requireApproval: true,
    approvalReason: message,
    failureKind: 'permission_denied',
    newMessages: [
      { role: 'system', content: `Error: 需要用户确认: ${message}` },
    ],
    metadata: {
      securityIntercepted: true,
      reason: 'script_destructive',
      approvalScope: params.approvalScope,
      approvalSnapshot: params.approvalSnapshot,
      files: findings.map((finding) => finding.file).slice(0, 5),
      reasons: findings.flatMap((finding) => finding.reasons).slice(0, 10),
    },
  });
}
