/**
 * 会话内核目录 fsync 的统一封装：
 * - 正常平台执行目录 fsync；
 * - Windows/不支持目录 fsync 的平台按错误码降级并记录 debug；
 * - 句柄关闭失败只记录 debug，不掩盖主流程。
 */
import fs from "fs/promises";

const UNSUPPORTED_DIR_SYNC_CODES = new Set([
  "EISDIR",
  "EPERM",
  "EACCES",
  "ENOTSUP",
  "EINVAL",
]);

export interface DurableDirectoryOptions {
  fsImpl?: typeof fs;
  logDebug?: (message: string, meta?: Record<string, unknown>) => void;
  label?: string;
}

export async function syncDirectoryBestEffort(
  dir: string,
  options: DurableDirectoryOptions = {},
): Promise<void> {
  const fsImpl = options.fsImpl ?? fs;
  const label = options.label ?? "durableDirectory";
  const logDebug = options.logDebug;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fsImpl.open(dir, "r");
    await handle.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== undefined && UNSUPPORTED_DIR_SYNC_CODES.has(code)) {
      // @ignore-catch — 平台不支持目录 fsync 的显式降级，记录 debug
      logDebug?.(`${label}: 当前平台不支持目录 fsync`, { dir, code });
      return;
    }
    throw err;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch (closeErr) {
        // @ignore-catch — 关闭目录句柄失败不影响主流程，记录 debug
        logDebug?.(`${label}: 关闭目录 fsync 句柄失败`, {
          dir,
          error:
            closeErr instanceof Error ? closeErr.message : String(closeErr),
        });
      }
    }
  }
}
