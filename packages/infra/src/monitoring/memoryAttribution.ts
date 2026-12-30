/**
 * 轻量内存归因（#2642）。
 *
 * 背景：长会话 RSS 超过启动基线时，原有告警只有总量/基线/倍率，无法判断内存涨在
 * 哪个进程分区/堆空间/受管临时目录或具体缓存组件，排查只能靠猜。
 *
 * 设计：
 * - 只在 RSS 基线告警（带 10 分钟冷却）时调用，不进热点采样路径；
 * - 内置分项：`process`（rss/heapUsed/heapTotal/external/arrayBuffers）、
 *   `heapSpaces`（V8 堆空间 Top 5）、`components.tempDir`（受管临时目录占用，有界扫描）；
 * - 组件缓存/索引可在各自模块加载时调用 `registerMemoryAttributionProvider`
 *   注册轻量 `{ entries/bytes/note }` 采样器（provider 抛错不影响告警）。
 */

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import v8 from 'node:v8';
import { resolveTempDir } from '@openliri/infra/environment';

export interface MemoryAttributionContribution {
  entries?: number;
  bytes?: number;
  note?: string;
  details?: Record<string, unknown>;
}

export interface MemoryAttributionProvider {
  name: string;
  collect: () =>
    | MemoryAttributionContribution
    | null
    | undefined
    | Promise<MemoryAttributionContribution | null | undefined>;
}

export interface MemoryAttributionSample {
  at: string;
  process: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
    arrayBuffersMb: number;
  };
  heapSpaces: Array<{ space: string; sizeMb: number }>;
  components: Record<string, unknown>;
}

const providers = new Map<string, MemoryAttributionProvider>();

/**
 * 注册组件级内存归因 provider（返回取消注册函数）。
 *
 * 同名重复注册以最后一次为准；provider 的采样必须轻量（只读已有计数/大小），
 * 不得触发全量序列化/GC。
 */
export function registerMemoryAttributionProvider(
  provider: MemoryAttributionProvider
): () => void {
  providers.set(provider.name, provider);
  return () => {
    if (providers.get(provider.name) === provider) {
      providers.delete(provider.name);
    }
  };
}

/** 仅测试用：清空 provider 注册表 */
export function clearMemoryAttributionProvidersForTest(): void {
  providers.clear();
}

function roundMb(bytes: number): number {
  return Math.round((bytes / 1048576) * 10) / 10;
}

interface DirUsage {
  files: number;
  bytes: number;
  truncated: boolean;
}

/**
 * 有界扫描目录占用（最多 maxFiles 个条目，避免告警路径被大目录拖慢）。
 * 跳过符号链接（不跟随，防止环/越界）。
 */
function measureDirBounded(
  root: string,
  limits: { maxFiles?: number } = {}
): DirUsage | null {
  const maxFiles = limits.maxFiles ?? 2000;
  let files = 0;
  let bytes = 0;
  let truncated = false;
  const stack: string[] = [root];
  try {
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (files >= maxFiles) {
          truncated = true;
          break;
        }
        try {
          const st = statSync(full);
          files += 1;
          bytes += st.size;
        } catch {
          // 单个文件不可读/已删除：跳过
        }
      }
      if (truncated) break;
    }
    return { files, bytes, truncated };
  } catch {
    return null;
  }
}

/**
 * 收集一次轻量内存归因（同步、有界；仅在告警时调用）。
 */
export async function collectMemoryAttribution(
  options: { includeTemp?: boolean; tempDir?: string } = {}
): Promise<MemoryAttributionSample> {
  const m = process.memoryUsage();
  let heapSpaces: Array<{ space: string; sizeMb: number }> = [];
  try {
    heapSpaces = v8
      .getHeapSpaceStatistics()
      .map((item) => ({
        space: item.space_name,
        sizeMb: roundMb(item.space_size),
      }))
      .sort((a, b) => b.sizeMb - a.sizeMb)
      .slice(0, 5);
  } catch {
    // @ignore-catch —— heap space 统计不可用时只缺该分项
    heapSpaces = [];
  }

  const components: Record<string, unknown> = {};
  if (options.includeTemp !== false) {
    try {
      const tempDir = options.tempDir ?? resolveTempDir();
      const usage = measureDirBounded(tempDir);
      if (usage) components.tempDir = usage;
    } catch {
      // @ignore-catch —— 临时目录不可读不影响其它分项
    }
  }

  for (const provider of providers.values()) {
    try {
      const contribution = await provider.collect();
      if (contribution !== null && contribution !== undefined) {
        components[provider.name] = contribution;
      }
    } catch (err) {
      components[provider.name] = {
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    at: new Date().toISOString(),
    process: {
      rssMb: roundMb(m.rss),
      heapUsedMb: roundMb(m.heapUsed),
      heapTotalMb: roundMb(m.heapTotal),
      externalMb: roundMb(m.external),
      arrayBuffersMb: roundMb(m.arrayBuffers ?? 0),
    },
    heapSpaces,
    components,
  };
}
