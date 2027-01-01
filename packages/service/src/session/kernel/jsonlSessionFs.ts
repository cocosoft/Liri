/**
 * 新内核 JSONL 会话持久化的耐久文件工具（P2 切片 2 / issue #1338）
 *
 * 自 `JsonlSessionPersistence.ts` 抽出，使其低于 R04-001 2000 行上限，移除到期例外 FSZ-006。
 * 行为与迁移前逐字一致；`eventsFileNameForGeneration` 由原文件再导出保持调用方 import 路径不变。
 */

import fs from 'fs/promises';
import { createReadStream } from 'fs';
import { Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { createGunzip } from 'zlib';
import path from 'path';
import { randomUUID } from 'node:crypto';
import { getLogger } from '@openliri/infra/monitoring';
import { syncDirectoryBestEffort } from './DurableDirectory';

const logger = getLogger('session:kernel:jsonl');
export async function syncDirectory(
  dir: string,
  fsImpl: typeof fs
): Promise<void> {
  await syncDirectoryBestEffort(dir, {
    fsImpl,
    label: 'kernel',
    logDebug: (message, meta) => logger.debug(message, meta),
  });
}

export async function writeFileDurable(
  fsImpl: typeof fs,
  finalPath: string,
  data: string,
  dir: string
): Promise<void> {
  const tmpPath = `${finalPath}.tmp.${randomUUID()}`;
  let handle: Awaited<ReturnType<typeof fsImpl.open>> | null = null;
  try {
    handle = await fsImpl.open(tmpPath, 'w');
    await handle.writeFile(data, 'utf-8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fsImpl.rename(tmpPath, finalPath);
    await syncDirectory(dir, fsImpl);
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 清理失败不掩盖原始写入错误，已记录 debug
        logger.debug('kernel: 关闭耐久写入临时句柄失败', {
          tmpPath,
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
    try {
      await fsImpl.rm(tmpPath, { force: true });
    } catch (rmErr) {
      // @ignore-catch — 清理失败不掩盖原始写入错误，已记录 debug
      logger.debug('kernel: 清理耐久写入临时文件失败', {
        tmpPath,
        error: rmErr instanceof Error ? rmErr.message : String(rmErr),
      });
    }
    throw err;
  }
}

/** 代际文件名：v1 保持历史 `events.jsonl`，v2+ 使用 `events.vN.jsonl`（旧代文件不可变） */
export function eventsFileNameForGeneration(generation: number): string {
  return generation === 1 ? 'events.jsonl' : `events.v${generation}.jsonl`;
}

export async function resolveEventsReadPath(
  fsImpl: typeof fs,
  dir: string,
  generation: number
): Promise<{ path: string; compressed: boolean }> {
  const plain = path.join(dir, eventsFileNameForGeneration(generation));
  try {
    await fsImpl.access(plain);
    return { path: plain, compressed: false };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const gz = `${plain}.gz`;
  try {
    await fsImpl.access(gz);
    return { path: gz, compressed: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return { path: plain, compressed: false };
}

export async function readMaybeCompressedBuffer(
  fsImpl: typeof fs,
  filePath: string
): Promise<Buffer> {
  const plain = await fsImpl.readFile(filePath).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  });
  if (plain !== null) return plain;
  const chunks: Buffer[] = [];
  // #2867：用 pipeline 贯通源流/解压流/收集流，源 .gz 的 ENOENT 等 error 会 reject 到上层
  await pipeline(
    createReadStream(`${filePath}.gz`),
    createGunzip(),
    new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        callback();
      },
    })
  );
  return Buffer.concat(chunks);
}
