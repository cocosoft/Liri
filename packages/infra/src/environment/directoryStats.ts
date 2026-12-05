/**
 * 目录体积统计（P3，2026-12-05）。
 *
 * 用途：数据目录迁移前给用户**预估体积/文件数**（`~/.pyapp` 可能含 models 等大文件，
 * 迁移会复制整棵树并占用双倍磁盘）。只读、无副作用；符号链接不跟随（防循环）。
 */

import { promises as fs } from 'fs';
import { join } from 'path';

/** 默认最多遍历 20 万条目（超大目录时及时返回并标记 `truncated`） */
const DEFAULT_MAX_ENTRIES = 200_000;
/** 最多保留 5 条错误（避免响应体膨胀） */
const MAX_ERRORS = 5;

export interface DirectoryStats {
  /** 文件总字节数 */
  bytes: number;
  /** 文件数 */
  files: number;
  /** 遍历到的条目数（文件 + 目录） */
  entries: number;
  /** 是否因条目上限提前结束 */
  truncated: boolean;
  /** 读取失败的非致命错误（最多 5 条） */
  errors: string[];
}

/**
 * 统计目录体积与文件数。
 *
 * @param root 起始目录（不存在 / 不可读 ⇒ 空统计 + errors）
 * @param options.maxEntries 条目上限（缺省 20 万）
 */
export async function summarizeDirectory(
  root: string,
  options: { maxEntries?: number } = {}
): Promise<DirectoryStats> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const stats: DirectoryStats = {
    bytes: 0,
    files: 0,
    entries: 0,
    truncated: false,
    errors: [],
  };

  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (stats.errors.length < MAX_ERRORS) {
        stats.errors.push(`${dir}: ${(err as Error).message}`);
      }
      continue;
    }

    for (const entry of entries) {
      if (stats.entries >= maxEntries) {
        stats.truncated = true;
        return stats;
      }
      stats.entries += 1;

      // 不跟随符号链接（防循环 / 越界）
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      try {
        const st = await fs.stat(fullPath);
        stats.bytes += st.size;
        stats.files += 1;
      } catch (err) {
        if (stats.errors.length < MAX_ERRORS) {
          stats.errors.push(`${fullPath}: ${(err as Error).message}`);
        }
      }
    }
  }

  return stats;
}
