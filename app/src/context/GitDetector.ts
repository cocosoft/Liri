//
/**
 * Git状态检测器（参考CC源码 context.ts getGitStatus）
 * 提供memoize缓存的Git状态查询，MAX_STATUS_CHARS=2000限制
 */
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import * as path from 'path';
import * as fs from 'fs';
import { handleError } from '@openliri/infra/error';

import { getLogger } from '@openliri/infra/monitoring';
// 2026-12-05：缓存 TTL 收敛到 infra 常量（禁止在 app 层新增裸超时/上限字面量）
import { GIT_CONTEXT_CACHE_TTL_MS } from '@openliri/infra/constants';
const logger = getLogger('context:gitDetector');

/**
 * Git status 输出截断上限（字符）。
 *
 * **唯一真源**（硬编码治理「同名常量」B3-2）：原于本文件、`GitContextService.ts`、
 * `services/SystemContextService.ts` **各写一份**同值常量 ⇒ 统一由此导出（本文件为三者
 * 公共底座，其余两处 import；两处**都不反向被本文件引用** ⇒ 无成环）。
 */
export const MAX_STATUS_CHARS = 2000;

let gitAvailable: boolean | null = null;

async function checkGitAvailable(): Promise<boolean> {
  if (gitAvailable !== null) return gitAvailable;
  try {
    await execFileNoThrow('git', ['--version']);
    gitAvailable = true;
  } catch {
    // @ignore-catch: git detection failure；不缓存失败，允许后续恢复
    return false;
  }
  return gitAvailable;
}

async function findGitRoot(dir: string): Promise<string | null> {
  let current = path.resolve(dir);
  for (let i = 0; i < 32; i++) {
    const gitDir = path.join(current, '.git');
    if (fs.existsSync(gitDir)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export interface GitInfo {
  branch: string | null;
  status: string | null;
  isGit: boolean;
  root: string | null;
}

/**
 * 2026-12-05（P1-5）：按 **cwd 缓存 + 短 TTL**（原为全局单值永久缓存）。
 *
 * 背景：会话工作目录可不同（多会话 / 会话切换目录），全局单值会把 A 会话的 git 状态
 * 注入给 B 会话；永久缓存又让同一目录的 git 状态整场会话不再刷新。
 * TTL 与 `gitContext` 段"每轮重算"的成本折中：同一轮多次组装不重复起 3 个 git 进程
 * （取值见 infra `GIT_CONTEXT_CACHE_TTL_MS`）。
 */
/** 缓存条目上限（会话数 × 目录数有限，防无界增长） */
const GIT_INFO_CACHE_MAX = 64;
const gitInfoCache = new Map<string, { info: GitInfo; at: number }>();

export async function getGitInfo(
  cwd: string = process.cwd()
): Promise<GitInfo> {
  const key = path.resolve(cwd);
  const hit = gitInfoCache.get(key);
  if (hit && Date.now() - hit.at < GIT_CONTEXT_CACHE_TTL_MS) {
    return hit.info;
  }

  const info = await detectGitInfo(cwd);
  if (gitInfoCache.size >= GIT_INFO_CACHE_MAX) {
    // 简单淘汰：删最早插入的一条（Map 保持插入顺序；缓存条目很少，无需 LRU）
    const oldest = gitInfoCache.keys().next().value;
    if (oldest !== undefined) gitInfoCache.delete(oldest);
  }
  gitInfoCache.set(key, { info, at: Date.now() });
  return info;
}

async function detectGitInfo(cwd: string): Promise<GitInfo> {
  const available = await checkGitAvailable();
  if (!available) {
    return { branch: null, status: null, isGit: false, root: null };
  }

  const root = await findGitRoot(cwd);
  if (!root) {
    return { branch: null, status: null, isGit: false, root: null };
  }

  // 2026-12-30（issue #1883）：`.git` 存在不等于 git 认它是工作树
  // （伪造文件 / 损坏仓库 / safe.directory 阻断）；先让 git 自证再继续。
  const verify = await execFileNoThrow(
    'git',
    ['rev-parse', '--is-inside-work-tree'],
    { cwd: root }
  );
  if (verify?.stdout.trim() !== 'true') {
    return { branch: null, status: null, isGit: false, root: null };
  }

  let branch: string | null = null;
  try {
    const result = await execFileNoThrow(
      'git',
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      { cwd: root }
    );
    branch = result?.stdout?.trim() || null;
  } catch (err) {
    void handleError(err, {
      module: 'context:GitDetector.ts',
      action: 'catch_error',
    });
  }

  let status: string | null = null;
  try {
    const result = await execFileNoThrow('git', ['status', '--short'], {
      cwd: root,
    });
    // 命令失败（result=null）⇒ status 保持 null（未知），不得回落为 clean（CS06）
    if (result) {
      const raw = result.stdout || '';
      status =
        raw.length > MAX_STATUS_CHARS
          ? raw.substring(0, MAX_STATUS_CHARS) + '\n...(truncated)'
          : raw || '(clean)';
    }
  } catch (err) {
    void handleError(err, {
      module: 'context:GitDetector.ts',
      action: 'catch_error',
    });
  }

  return { branch, status, isGit: true, root };
}

export function getDefaultBranch(gitRoot: string): string {
  // issue #1999：读取 origin/HEAD 符号引用，失败时回退 main
  try {
    const result = execFileSync(
      'git',
      ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      { cwd: gitRoot, timeout: 3000, windowsHide: true, encoding: 'utf-8' }
    );
    const branch = String(result)
      .trim()
      .replace(/^origin\//, '');
    if (branch) return branch;
  } catch {
    // @ignore-catch — 无 origin/HEAD 或非 git 目录时回退 main
  }
  return 'main';
}

export function clearGitCache(): void {
  gitInfoCache.clear();
  gitAvailable = null;
}

/**
 * 轻量级外部命令执行工具
 */

const execFileAsync = promisify(execFile);

export async function execFileNoThrow(
  command: string,
  args: string[],
  options?: { cwd?: string }
): Promise<{ stdout: string; stderr: string } | null> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      ...options,
    });
    return { stdout, stderr };
  } catch {
    // @ignore-catch: exec failure returns null
    return null;
  }
}
