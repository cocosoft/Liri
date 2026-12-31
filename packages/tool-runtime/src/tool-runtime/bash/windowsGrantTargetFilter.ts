/**
 * Windows 写隔离授权目标过滤（Issue #2791）。
 *
 * 大仓库（数十万文件）对工作区根执行 `icacls /setintegritylevel (OI)(CI)Low`
 * 会触发整树继承传播，单次超过 120s 超时 ⇒ 工具全部 fail-closed 不可用。
 * 这里用有界 BFS 快速判断目录规模：超大目录不进入递归授权（仍可读取），
 * 依赖命令推导出的具体写目标/受管落点完成本次授权；未覆盖的写由 MIC 拒绝（fail-closed）。
 */
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** 触发超大目录保护的条目阈值（文件+目录，跳过 symlink/reparse） */
export const DEFAULT_WINDOWS_GRANT_MAX_ENTRIES = 10_000;

const oversizedCache = new Map<string, boolean>();

export interface OversizedGrantDirOptions {
  maxEntries?: number;
  /** 测试注入：直接判定（不执行真实扫描） */
  isOversized?: (dir: string) => Promise<boolean>;
}

/** 测试用：清空进程级扫描缓存 */
export function resetWindowsGrantTargetFilterCacheForTest(): void {
  oversizedCache.clear();
}

/**
 * 目录是否超过授权条目阈值（默认 10,000；结果按目录+阈值进程级缓存）。
 * 有界 BFS：命中阈值立即返回，不等待遍历完整棵树。
 */
export async function isOversizedWindowsGrantTree(
  dir: string,
  options: { maxEntries?: number } = {}
): Promise<boolean> {
  const abs = resolve(dir);
  const maxEntries =
    options.maxEntries ?? DEFAULT_WINDOWS_GRANT_MAX_ENTRIES;
  const key = `${abs.toLowerCase()}|${maxEntries}`;
  if (oversizedCache.get(key) === true) return true;
  let count = 0;
  const queue: string[] = [abs];
  while (queue.length > 0) {
    const current = queue.pop()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      count += 1;
      if (count > maxEntries) {
        oversizedCache.set(key, true);
        return true;
      }
      if (entry.isDirectory()) {
        queue.push(join(current, entry.name));
      }
    }
  }
  return false;
}

export interface FilteredGrantTargets {
  kept: string[];
  skipped: string[];
}

/**
 * 过滤超大授权目标（保序去重由后续 `normalizeDirs` 负责）。
 * `isOversized` 未注入时用默认有界扫描。
 */
export async function filterOversizedWindowsGrantTargets(
  dirs: readonly string[],
  options: OversizedGrantDirOptions = {}
): Promise<FilteredGrantTargets> {
  const check =
    options.isOversized ??
    ((dir: string) =>
      isOversizedWindowsGrantTree(dir, {
        maxEntries: options.maxEntries,
      }));
  const kept: string[] = [];
  const skipped: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    const oversized = await check(dir);
    if (oversized) skipped.push(dir);
    else kept.push(dir);
  }
  return { kept, skipped };
}
