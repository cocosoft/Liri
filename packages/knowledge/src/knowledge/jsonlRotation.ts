/**
 * JSONL 日志文件轮转（指标与审计日志共用）。
 */
import { rename, rm, stat } from 'fs/promises';

export type JsonlRotationReason = 'expired' | 'oversized';

export interface JsonlRotationOptions {
  retentionMs: number;
  maxBytes: number;
}

export async function rotateJsonlFileIfNeeded(
  filePath: string,
  options: JsonlRotationOptions
): Promise<JsonlRotationReason | null> {
  try {
    const info = await stat(filePath);
    const expired = Date.now() - info.mtimeMs > options.retentionMs;
    const oversized = info.size >= options.maxBytes;
    if (!expired && !oversized) return null;
    const rotatedPath = `${filePath}.1`;
    await rm(rotatedPath, { force: true });
    await rename(filePath, rotatedPath);
    return expired ? 'expired' : 'oversized';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}
