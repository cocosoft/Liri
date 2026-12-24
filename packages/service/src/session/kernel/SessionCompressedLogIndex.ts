/**
 * Task 20：压缩日志旁路索引（派生缓存）。
 *
 * 仅加速 list/stat 获取 lastSeq；压缩文件身份（大小）不一致、缺失或损坏时
 * 自动回退流式解压尾扫，不把缓存当事实源。
 */
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";
import { getLogger } from "@openliri/infra/monitoring";
import { syncDirectoryBestEffort } from "./DurableDirectory";

const logger = getLogger("session:kernel:compressed-index");

export interface CompressedLogIndex {
  version: 1;
  generation: number;
  lastSeq: number;
  eventCount: number;
  originalBytes: number;
  compressedBytes: number;
  originalHash: string;
}

export function compressedLogIndexPath(gzPath: string): string {
  return `${gzPath}.index.json`;
}

export async function writeCompressedLogIndex(
  gzPath: string,
  index: CompressedLogIndex,
  fsImpl: typeof fs = fs,
): Promise<void> {
  const finalPath = compressedLogIndexPath(gzPath);
  const tmpPath = `${finalPath}.tmp.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof fsImpl.open>> | null = null;
  try {
    handle = await fsImpl.open(tmpPath, "w");
    await handle.writeFile(JSON.stringify(index), "utf-8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fsImpl.rename(tmpPath, finalPath);
    await syncDirectoryBestEffort(path.dirname(finalPath), {
      label: "compressedLogIndex",
      logDebug: (message, meta) => logger.debug(message, meta),
    });
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖原始写入错误
        logger.debug("compressedIndex: 关闭临时句柄失败", {
          tmpPath,
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
    try {
      await fsImpl.rm(tmpPath, { force: true });
    } catch (rmErr) {
      // @ignore-catch — 清理失败不掩盖原始写入错误
      logger.debug("compressedIndex: 清理临时文件失败", {
        tmpPath,
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
}

export async function readCompressedLogIndex(
  gzPath: string,
  fsImpl: typeof fs = fs,
): Promise<CompressedLogIndex | null> {
  try {
    const gzStat = await fsImpl.stat(gzPath);
    const raw = await fsImpl.readFile(compressedLogIndexPath(gzPath), "utf-8");
    const parsed = JSON.parse(raw) as Partial<CompressedLogIndex>;
    if (
      parsed.version !== 1 ||
      parsed.compressedBytes !== gzStat.size ||
      typeof parsed.lastSeq !== "number" ||
      !Number.isInteger(parsed.lastSeq) ||
      parsed.lastSeq < 0 ||
      typeof parsed.eventCount !== "number" ||
      !Number.isInteger(parsed.eventCount) ||
      parsed.eventCount < 0 ||
      typeof parsed.generation !== "number" ||
      typeof parsed.originalBytes !== "number" ||
      typeof parsed.originalHash !== "string"
    ) {
      return null;
    }
    return parsed as CompressedLogIndex;
  } catch (err) {
    if (
      (err as NodeJS.ErrnoException).code !== "ENOENT" &&
      !(err instanceof SyntaxError)
    ) {
      logger.debug("compressedIndex: 读取旁路索引失败，回退流式尾扫", {
        gzPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // @ignore-catch — 索引缺失/损坏均视为缓存不可用，回退流式解压
    return null;
  }
}
