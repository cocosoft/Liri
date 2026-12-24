/**
 * 迁移源文件身份签名（size + mtime），用于写打开迁移前后检测并发改写。
 */
import fs from "fs/promises";

export async function migrationSourceSignature(
  fsImpl: typeof fs,
  oldEventsPath: string,
): Promise<string | null> {
  for (const sourcePath of [oldEventsPath, `${oldEventsPath}.gz`]) {
    try {
      const st = await fsImpl.stat(sourcePath);
      return `${sourcePath}:${st.size}:${st.mtimeMs}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
  }
  return null;
}
