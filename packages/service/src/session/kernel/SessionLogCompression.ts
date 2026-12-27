/**
 * 冷日志压缩（T9，默认显式调用；无自动默认开启）。
 *
 * - 仅压缩超过冷阈值且没有活跃写者的内核会话事件文件；
 * - 唯一临时文件 + gzip + fsync + 解压回读校验 + 原子发布 + 删除原文件；
 * - 压缩后读取路径透明解压；写打开时按需解压回正式文件再追加；
 * - 失败保留原文件并清理临时文件。
 */
import fs from 'fs/promises';
import { createReadStream, createWriteStream } from 'fs';
import { createGunzip, createGzip } from 'zlib';
import { pipeline } from 'stream/promises';
import path from 'path';
import { randomUUID, createHash } from 'crypto';
import { getLogger } from '@openliri/infra/monitoring';
import {
  JsonlSessionPersistence,
  eventsFileNameForGeneration,
} from './JsonlSessionPersistence';
import { KERNEL_METRIC, kernelMetrics } from './SessionKernelMetrics';
import { writeCompressedLogIndex } from './SessionCompressedLogIndex';

const logger = getLogger('session:kernel:compression');

export interface CompressKernelSessionLogOptions {
  kernelRoot: string;
  sessionId: string;
  minAgeMs?: number;
  now?: number;
  dryRun?: boolean;
}

export interface CompressKernelSessionLogResult {
  sessionId: string;
  compressed: boolean;
  dryRun: boolean;
  reason?: string;
  error?: string;
  originalBytes?: number;
  compressedBytes?: number;
}

async function hashStream(stream: NodeJS.ReadableStream): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

async function syncFile(filePath: string): Promise<void> {
  const h = await fs.open(filePath, 'r+');
  try {
    await h.sync();
  } finally {
    await h.close();
  }
}

export async function compressKernelSessionLog(
  options: CompressKernelSessionLogOptions
): Promise<CompressKernelSessionLogResult> {
  const minAgeMs = options.minAgeMs ?? 7 * 24 * 60 * 60 * 1000;
  const now = options.now ?? Date.now();
  const port = new JsonlSessionPersistence(options.kernelRoot);
  // dry-run 预检不取得独占写租约，活跃写者存在时也可只读评估
  const preflight = await port.verifyFormat(options.sessionId);
  const preflightDir = path.join(
    options.kernelRoot,
    `s_${encodeURIComponent(options.sessionId)}`
  );
  const preflightPlain = path.join(
    preflightDir,
    eventsFileNameForGeneration(preflight.storedGeneration)
  );
  try {
    const preflightStat = await fs.stat(preflightPlain);
    if (now - preflightStat.mtimeMs < minAgeMs) {
      return {
        sessionId: options.sessionId,
        compressed: false,
        dryRun: options.dryRun === true,
        reason: 'not-cold',
      };
    }
    if (options.dryRun === true) {
      return {
        sessionId: options.sessionId,
        compressed: false,
        dryRun: true,
        reason: 'dry-run',
        originalBytes: preflightStat.size,
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        sessionId: options.sessionId,
        compressed: false,
        dryRun: options.dryRun === true,
        reason: 'already-compressed-or-missing',
      };
    }
    throw err;
  }
  return port.withSessionWriteLease(options.sessionId, async () => {
    const verified = await port.verifyFormat(options.sessionId);
    const sessionDir = path.join(
      options.kernelRoot,
      `s_${encodeURIComponent(options.sessionId)}`
    );
    const plainPath = path.join(
      sessionDir,
      eventsFileNameForGeneration(verified.storedGeneration)
    );
    let stat;
    try {
      stat = await fs.stat(plainPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          sessionId: options.sessionId,
          compressed: false,
          dryRun: options.dryRun === true,
          reason: 'already-compressed-or-missing',
        };
      }
      throw err;
    }
    if (now - stat.mtimeMs < minAgeMs) {
      return {
        sessionId: options.sessionId,
        compressed: false,
        dryRun: options.dryRun === true,
        reason: 'not-cold',
      };
    }
    if (options.dryRun === true) {
      return {
        sessionId: options.sessionId,
        compressed: false,
        dryRun: true,
        reason: 'dry-run',
        originalBytes: stat.size,
      };
    }
    const gzPath = `${plainPath}.gz`;
    const tmpPath = `${gzPath}.tmp.${randomUUID()}`;
    // 已持有会话独占写租约：清理上次崩溃遗留的临时压缩/解压文件
    try {
      const entries = await fs.readdir(sessionDir);
      for (const name of entries) {
        if (
          !name.startsWith(`${path.basename(plainPath)}.`) ||
          (!name.includes('.tmp.') && !name.endsWith('.tmp'))
        ) {
          continue;
        }
        try {
          await fs.rm(path.join(sessionDir, name), { force: true });
          kernelMetrics.inc(KERNEL_METRIC.staleTempCleaned);
        } catch (rmErr) {
          // @ignore-catch — 单个陈旧临时文件清理失败不阻断压缩主流程
          logger.debug('kernel 清理陈旧临时文件失败', {
            name,
            error: rmErr instanceof Error ? rmErr.message : String(rmErr),
          });
        }
      }
    } catch (err) {
      // @ignore-catch — 目录枚举失败不阻断压缩主流程，保留原有失败语义
      logger.debug('kernel 枚举临时文件失败', {
        sessionId: options.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      await pipeline(
        createReadStream(plainPath),
        createGzip({ level: 6 }),
        createWriteStream(tmpPath)
      );
      await syncFile(tmpPath);
      const originalHash = await hashStream(createReadStream(plainPath));
      const restoredHash = await hashStream(
        createReadStream(tmpPath).pipe(createGunzip())
      );
      if (originalHash !== restoredHash) {
        throw new Error('compressed log verification hash mismatch');
      }
      await fs.rename(tmpPath, gzPath);
      try {
        const dirHandle = await fs.open(sessionDir, 'r');
        try {
          await dirHandle.sync();
        } finally {
          await dirHandle.close();
        }
      } catch (dirErr) {
        const code = (dirErr as NodeJS.ErrnoException).code;
        if (
          code === 'EISDIR' ||
          code === 'EPERM' ||
          code === 'EACCES' ||
          code === 'ENOTSUP' ||
          code === 'EINVAL'
        ) {
          // @ignore-catch — 平台不支持目录 fsync 的显式降级，已记录 debug
          logger.debug('kernel 压缩: 当前平台不支持目录 fsync', { code });
        } else {
          throw dirErr;
        }
      }
      const gzStat = await fs.stat(gzPath);
      try {
        await writeCompressedLogIndex(gzPath, {
          version: 1,
          generation: verified.storedGeneration,
          lastSeq: verified.lastSeq,
          eventCount: verified.eventCount,
          originalBytes: stat.size,
          compressedBytes: gzStat.size,
          originalHash,
        });
      } catch (indexErr) {
        // @ignore-catch — 旁路索引是派生缓存，写入失败不影响已校验压缩文件发布
        logger.warn('kernel 冷日志压缩：旁路索引写入失败，回退流式尾扫', {
          sessionId: options.sessionId,
          error:
            indexErr instanceof Error ? indexErr.message : String(indexErr),
        });
      }
      await fs.rm(plainPath, { force: true });
      kernelMetrics.inc(KERNEL_METRIC.compressionCompressed);
      logger.info('kernel 冷日志压缩完成', {
        sessionId: options.sessionId,
        originalBytes: stat.size,
        compressedBytes: gzStat.size,
      });
      return {
        sessionId: options.sessionId,
        compressed: true,
        dryRun: false,
        originalBytes: stat.size,
        compressedBytes: gzStat.size,
      };
    } catch (err) {
      kernelMetrics.inc(KERNEL_METRIC.compressionFailures);
      logger.warn('kernel 冷日志压缩失败，保留原文件', {
        sessionId: options.sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        await fs.rm(tmpPath, { force: true });
      } catch (rmErr) {
        logger.debug('kernel 清理压缩临时文件失败', {
          tmpPath,
          error: rmErr instanceof Error ? rmErr.message : String(rmErr),
        });
      }
      throw err;
    }
  });
}
