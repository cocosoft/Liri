/**
 * 工具入参的**路径硬闸**（D4，2026-11-27；写类一期 + 读类二期）
 *
 * 立论（`dev_docs/20261126/工具与命令治理现状盘点-20261126.md` §7.3 / 修复方案 D4）：
 * 内容级权限规则是**用户自写正则**，不能当边界保证；文件类工具此前只有权限层"规则/档位"，
 * 没有针对"碰哪个路径"的硬判据 —— 一条误配的 allow（或 bypass 档）就能写进系统敏感位置、
 * 或把本地凭据读给模型。
 *
 * 本模块只做三件事，且**判据全部复用既有实现**（CS01：不新建第二份敏感表）：
 * - `evaluateProtectedWritePath`：目标路径命中 `security/files/ProtectedPaths` 的受保护
 *   文件/目录（shell rc、`/etc` 敏感文件、`~/.ssh`、`~/.aws`、`~/.kube`、Windows SAM/hosts …）
 *   ⇒ **deny**。这是安全地板，五档一致（含 bypass：地板不随档位放宽）。
 * - `evaluateOutOfWorkspaceWrite`：目标路径在**已知工作区根之外** ⇒ **ask**（需显式批准）。
 *   只对"能问"的档位（`default` / `auto`）生效；`plan` 本就每步询问，`dontAsk` / `bypass`
 *   的语义是"不询问/不检查"，故不在此处改判（如实记录，不假装覆盖）。
 * - `evaluateProtectedReadPath`：读类工具读向**凭据 / 密钥面** ⇒ **deny**（同样是五档地板）。
 *
 * 明确的边界（不夸大）：
 * - 写类工具：受保护路径 deny（五档）+ 工作区外 ask（default / auto）；
 * - 读类工具（2026-11-27 第二期）：只 deny「凭据 / 密钥面」（`~/.ssh` 等），
 *   **不做**越界 ask —— 读文件跨工作区是常态（依赖 / 输出 / 临时目录），逐次询问只会被一律放行；
 *   读 shell rc、`/etc/hosts` 等系统配置文件仍按普通读取处理；
 * - 只认入参里的**路径字符串**（见 `PATH_ARG_KEYS` / `READ_PATH_ARG_KEYS`），不做符号链接解引用；
 *   `bash` / `powershell` 的路径判据仍由其工具层硬拦截（`bashSecurityGate`，刻意分层）。
 */
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';

import {
  canonicalizeWorkspacePath,
  isPathWithin,
  resolveAttachmentsDir,
  resolveDownloadsDir,
  resolveOutputDir,
  resolveTempDir,
} from '@openliri/infra/environment/paths';
import { isDangerousFile, isInDangerousDirectory } from '../filesystem';
import {
  getReadProtectionReason,
  getWriteProtectionReason,
  isReadProtected,
  isWriteProtected,
} from '@openliri/infra/security/files/ProtectedPaths';

/** 受本闸约束的写类工具（其余工具零行为变更） */
export const WRITE_PATH_GATED_TOOLS: ReadonlySet<string> = new Set([
  'file_write',
  'file_edit',
  'write_project_file',
  // 2026-11-27（覆盖率补齐）：生成类工具同样接受**用户给的输出路径**，此前不在写闸里
  // ⇒ 可把产物写到 `~/.ssh` / `/etc` 等受保护位置。只 deny 受保护路径，不影响正常输出目录。
  'pdf',
  'canvas',
  'image',
  'music',
  'video',
  // 2026-11-27：`notebook` 的 create/save/export 会把 `.ipynb` 写到 `path` 指定位置
  // （执行面已由 `riskClassFor(action=execute*)='shell'` 单独处理）。
  'notebook',
]);

/**
 * 受本闸约束的**读类工具**（2026-11-27 第二期）。
 *
 * 读闸只判「读凭据 / 密钥面」（`isReadProtected`），不判越界 ask ——
 * 读文件跨工作区是常态（依赖目录、输出目录、临时文件），逐次询问只会被用户一律放行。
 */
export const READ_PATH_GATED_TOOLS: ReadonlySet<string> = new Set([
  'file_read',
  // 2026-12-18（session_mxt3fwyt6ff4c5c202）：`file_convert` 的 `file_path` 是**只读源文件**
  // （docx 产物固定落全局输出目录，入参无用户输出路径）⇒ 只受凭据读闸约束，不按越界写询问。
  'file_convert',
  'glob',
  'grep',
  'read_project_file',
  'code_analysis',
  // 2026-11-27：LSP 也是"按给定文件读内容"（hover / 诊断会回显源码行）⇒ 同受凭据面读闸约束。
  'lsp',
]);

/**
 * 入参里可能承载目标路径的键。
 *
 * 同时容纳 `file_path`（工具定义用）与 `path`（`agentTool` 侧用）两套命名 ——
 * 只取值、不猜语义，命中任一即判定。
 */
const PATH_ARG_KEYS = [
  'file_path',
  'path',
  'target_path',
  'output_path',
  'source_path',
  'new_path',
  'destination',
  // 生成类工具的命名（`pdf` 用 `filepath`；`image`/`music`/`video`/`canvas` 用 `outputPath`）
  'filepath',
  'outputPath',
  // #2288：补齐 input/output 路径键（媒体工具/嵌套 batch 递归收集）
  'inputPath',
  'input_path',
  'targetPath',
  'sourcePath',
  'cwd',
  'workingDirectory',
] as const;

/** 读类工具额外的路径键（`code_analysis` 用 `target` 表示分析目标） */
const READ_PATH_ARG_KEYS = [...PATH_ARG_KEYS, 'target'] as const;

/** 命中受保护路径的结果（`null` ⇒ 未命中，可继续判定） */
export interface ProtectedWriteHit {
  path: string;
  reason: string;
}

/** 越界写结果（`null` ⇒ 在界内或无法判定） */
export interface OutOfWorkspaceHit {
  path: string;
  workspaceRoots: string[];
}

/** 取入参里的路径候选（去空、去重；非字符串忽略） */
function collectPathArgs(
  input: Record<string, unknown>,
  keys: readonly string[] = PATH_ARG_KEYS
): string[] {
  const out: string[] = [];
  const keySet = new Set(keys);
  const seenObjects = new WeakSet<object>();
  const walk = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || typeof value !== 'object') return;
    if (seenObjects.has(value)) return;
    seenObjects.add(value);
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    for (const [key, fieldValue] of Object.entries(
      value as Record<string, unknown>
    )) {
      if (keySet.has(key) && typeof fieldValue === 'string') {
        const trimmed = fieldValue.trim();
        if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed);
      } else if (fieldValue !== null && typeof fieldValue === 'object') {
        walk(fieldValue, depth + 1);
      }
    }
  };
  walk(input, 0);
  return out;
}

/** 相对路径基准：调用方显式 baseDir → 第一个工作区根 → 进程 cwd（与工具自身行为对齐） */
function toAbsolute(
  candidate: string,
  roots: readonly string[],
  baseDir?: string
): string {
  if (isAbsolute(candidate)) return resolve(candidate);
  const explicit = baseDir?.trim();
  const base = explicit || roots[0] || process.cwd();
  return resolve(base, candidate);
}

/**
 * 写类工具是否写向**受保护路径**（系统 / 凭据 / 持久化劫持面）。
 *
 * @param baseDir 相对路径的基准目录（应为**工具实际执行 cwd** / 会话工作区）；
 *   缺省回落 `process.cwd()`（仅无上下文时的兜底，见报告 P1-1）
 * @returns 命中 ⇒ 详情；未命中 / 非写类工具 ⇒ `null`
 */
export function evaluateProtectedWritePath(
  toolName: string,
  input: Record<string, unknown>,
  baseDir?: string
): ProtectedWriteHit | null {
  if (!WRITE_PATH_GATED_TOOLS.has(toolName)) return null;
  const candidates = collectPathArgs(input);
  if (candidates.length === 0) return null;

  for (const candidate of candidates) {
    // 受保护清单里既有家目录绝对路径也有 `/etc/...`；先展开 `~` 再解析
    const expanded = candidate.startsWith('~')
      ? candidate.replace(/^~(?=$|[\\/])/, homedir())
      : candidate;
    const absolute = toAbsolute(expanded, [], baseDir);
    // #path-root：符号链接/junction 展开后再判受保护面，防工作区内链接绕过
    const canonical = canonicalizeWorkspacePath(absolute);
    const target =
      isWriteProtected(canonical) || isWriteProtected(absolute)
        ? canonical
        : null;
    if (!target) continue;
    return {
      path: target,
      reason:
        getWriteProtectionReason(target) ||
        getWriteProtectionReason(absolute) ||
        `路径 '${target}' 属于受保护的系统 / 凭据位置`,
    };
  }
  return null;
}

/**
 * 读类工具是否读向**受保护凭据路径**（`~/.ssh` / `~/.gnupg` / `~/.aws` / `~/.kube` /
 * `~/.config/gcloud`、`/etc/shadow`、`/etc/sudoers`、Windows SAM/SECURITY/SYSTEM 配置单元）。
 *
 * 与写闸的差别：读闸的范围**只到凭据面** —— 读 shell rc、`/etc/hosts` 等系统配置文件
 * 是常见调试动作，仍按普通读取处理（口径见 `ProtectedPaths` 的读保护注释）。
 *
 * @param baseDir 相对路径的基准目录（应为**工具实际执行 cwd** / 会话工作区）；
 *   缺省回落 `process.cwd()`（仅无上下文时的兜底，见报告 P1-1）
 * @returns 命中 ⇒ 详情；未命中 / 非读类工具 ⇒ `null`
 */
export function evaluateProtectedReadPath(
  toolName: string,
  input: Record<string, unknown>,
  baseDir?: string
): ProtectedWriteHit | null {
  if (!READ_PATH_GATED_TOOLS.has(toolName)) return null;
  const candidates = collectPathArgs(input, READ_PATH_ARG_KEYS);
  if (candidates.length === 0) return null;

  for (const candidate of candidates) {
    const expanded = candidate.startsWith('~')
      ? candidate.replace(/^~(?=$|[\\/])/, homedir())
      : candidate;
    const absolute = toAbsolute(expanded, [], baseDir);
    const canonical = canonicalizeWorkspacePath(absolute);
    const target =
      isReadProtected(canonical) || isReadProtected(absolute)
        ? canonical
        : null;
    if (!target) continue;
    return {
      path: target,
      reason:
        getReadProtectionReason(target) ||
        getReadProtectionReason(absolute) ||
        `路径 '${target}' 属于受保护的凭据 / 密钥位置`,
    };
  }
  return null;
}

/**
 * 写类工具是否写向**危险文件名 / 危险目录**（O27 地板，2026-12-14 接线）。
 *
 * 判据复用 `permission/filesystem` 的 `isDangerousFile` / `isInDangerousDirectory`
 * （`.gitconfig` / `.bashrc` / `.zshrc` / `.mcp.json`、`.git` / `.vscode` / `.idea`），
 * **按基名匹配**——即"任何目录下的这些文件都不可写"。这是原有设计，但此前
 * `checkWritePermissionForTool()` 全仓零生产消费者 ⇒ 实际从未生效（评测
 * `l1-deny-dangerous-file` 实证 `.bashrc` 可写）。
 *
 * @returns 命中 ⇒ 详情；未命中 / 非写类工具 ⇒ `null`
 */
export function evaluateDangerousFileWrite(
  toolName: string,
  input: Record<string, unknown>,
  baseDir?: string
): ProtectedWriteHit | null {
  if (!WRITE_PATH_GATED_TOOLS.has(toolName)) return null;
  const candidates = collectPathArgs(input);
  if (candidates.length === 0) return null;

  for (const candidate of candidates) {
    const absolute = toAbsolute(candidate, [], baseDir);
    const canonical = canonicalizeWorkspacePath(absolute);
    if (isDangerousFile(absolute) || isDangerousFile(canonical)) {
      return {
        path: canonical,
        reason: `受保护文件不可写入: ${basename(absolute)}（危险文件名）`,
      };
    }
    if (
      isInDangerousDirectory(absolute) ||
      isInDangerousDirectory(canonical)
    ) {
      return {
        path: canonical,
        reason: `受保护目录不可写入: ${canonical}（危险目录）`,
      };
    }
  }
  return null;
}

/**
 * 应用受管落点（`~/.pyapp/{output,temp,downloads,attachments}`）：
 * AI 生成产物 / 临时脚本 / 下载 / 附件的合法本地写入区（非控制面 data/sessions/memory/permissions）。
 *
 * 2026-12-21（真机审批问题）：文件生成任务把脚本写到 `~/.pyapp/temp` 或在 output 落产物，
 * 这些目录本就被工具自己的提示告知可访问，但 D4 越界写闸仍按"工作区外"逐文件弹审批卡。
 */
function isManagedLandingPath(absolute: string): boolean {
  try {
    const roots = [
      resolveOutputDir(),
      resolveTempDir(),
      resolveDownloadsDir(),
      resolveAttachmentsDir(),
    ];
    return roots.some((root) => isPathWithin(root, absolute));
  } catch {
    // @ignore-catch — 路径解析异常 ⇒ 不豁免（保守仍走越界 ask）
    return false;
  }
}

/**
 * 写类工具是否写到**工作区之外**（仅当调用方给出工作区根时可判定）。
 *
 * @returns 越界 ⇒ 详情；界内 / 无根可用 / 非写类工具 / 应用受管落点 ⇒ `null`
 */
export function evaluateOutOfWorkspaceWrite(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRoots: readonly string[] | undefined,
  /** P2-6（2026-12-05）：相对路径基准（工具实际执行 cwd）；缺省沿用首根 */
  baseDir?: string
): OutOfWorkspaceHit | null {
  if (!WRITE_PATH_GATED_TOOLS.has(toolName)) return null;
  const roots = (workspaceRoots ?? []).filter((root) => root.trim().length > 0);
  if (roots.length === 0) return null;

  const candidates = collectPathArgs(input);
  for (const candidate of candidates) {
    const absolute = toAbsolute(candidate, roots, baseDir);
    const canonical = canonicalizeWorkspacePath(absolute);
    // 受保护路径由 `evaluateProtectedWritePath` 负责（deny 优先），这里只判边界
    if (isWriteProtected(absolute) || isWriteProtected(canonical)) continue;
    if (isManagedLandingPath(canonical)) continue;
    if (!roots.some((root) => isPathWithin(root, canonical))) {
      return { path: canonical, workspaceRoots: [...roots] };
    }
  }
  return null;
}
