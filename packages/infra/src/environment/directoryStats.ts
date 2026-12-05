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
/** 顶层目录明细最多返回 5 项，其余聚合为 `other` */
const MAX_TOP_LEVEL = 5;
/**
 * 迁移耗时粗估：按"顺序复制"的保守吞吐估算（仅用于提示量级，不是承诺）。
 * - 80 MB/s：机械盘/跨盘复制的保守值；
 * - 2000 files/s：小文件开销。
 */
const ESTIMATE_BYTES_PER_SECOND = 80 * 1024 * 1024;
const ESTIMATE_FILES_PER_SECOND = 2000;

export interface DirectoryTopLevel {
  name: string;
  bytes: number;
  files: number;
}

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
  /** 顶层目录/文件占比（最多 5 项 + other） */
  topLevel: DirectoryTopLevel[];
  /** 迁移耗时粗估（秒） */
  estimatedSeconds: number;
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
    topLevel: [],
    estimatedSeconds: 1,
  };

  /** 第一层目录名 → 体积/文件数（根级文件聚合到 `(root)`） */
  const buckets = new Map<string, { bytes: number; files: number }>();
  const bump = (name: string, bytes: number): void => {
    const cur = buckets.get(name) ?? { bytes: 0, files: 0 };
    cur.bytes += bytes;
    cur.files += 1;
    buckets.set(name, cur);
  };

  const finalize = (): void => {
    const sorted = [...buckets.entries()]
      .map(([name, v]) => ({ name, ...v }))
      .sort((a, b) => b.bytes - a.bytes);
    const head = sorted.slice(0, MAX_TOP_LEVEL);
    if (sorted.length > MAX_TOP_LEVEL) {
      const rest = sorted.slice(MAX_TOP_LEVEL);
      head.push({
        name: "(other)",
        bytes: rest.reduce((n, x) => n + x.bytes, 0),
        files: rest.reduce((n, x) => n + x.files, 0),
      });
    }
    stats.topLevel = head;
    stats.estimatedSeconds = Math.max(
      1,
      Math.ceil(
        stats.bytes / ESTIMATE_BYTES_PER_SECOND +
          stats.files / ESTIMATE_FILES_PER_SECOND
      )
    );
  };

  const stack: Array<{ dir: string; top: string }> = [{ dir: root, top: "" }];
  while (stack.length > 0) {
    const { dir, top } = stack.pop() as { dir: string; top: string };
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
        finalize();
        return stats;
      }
      stats.entries += 1;

      // 不跟随符号链接（防循环 / 越界）
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push({ dir: fullPath, top: top || entry.name });
        continue;
      }
      if (!entry.isFile()) continue;

      try {
        const st = await fs.stat(fullPath);
        stats.bytes += st.size;
        stats.files += 1;
        bump(top || "(root)", st.size);
      } catch (err) {
        if (stats.errors.length < MAX_ERRORS) {
          stats.errors.push(`${fullPath}: ${(err as Error).message}`);
        }
      }
    }
  }

  finalize();
  return stats;
}
