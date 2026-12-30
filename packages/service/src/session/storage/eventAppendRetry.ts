/**
 * 事件行追加（带 Windows EBUSY/EPERM/EACCES 有限重试）。
 * 从 EventLogStorage 外移（控制单文件行数），导出路径保持兼容 re-export。
 */
import { promises as fs } from 'fs';

/** #2656：Windows 文件锁/权限类瞬时错误可重试码（仅对 append 做有限指数退避） */
const RETRYABLE_APPEND_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

/**
 * 事件行追加（带 Windows EBUSY/EPERM/EACCES 有限重试）。
 * 只有 append 成功才返回；重试耗尽抛出最后一次错误，由调用方记录失败且不推进 seq。
 */
export async function appendEventLineWithRetry(
  filePath: string,
  line: string,
  options: {
    maxAttempts?: number;
    append?: (path: string, data: string, encoding: 'utf-8') => Promise<void>;
  } = {}
): Promise<void> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const append =
    options.append ??
    ((path: string, data: string, encoding: 'utf-8') =>
      fs.appendFile(path, data, encoding));
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await append(filePath, line, 'utf-8');
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (!code || !RETRYABLE_APPEND_CODES.has(code)) throw error;
      if (attempt >= maxAttempts - 1) break;
      const baseDelay = 25 * 2 ** attempt;
      const jitter = Math.floor(Math.random() * 15);
      await new Promise((resolve) => setTimeout(resolve, baseDelay + jitter));
    }
  }
  throw lastError;
}
