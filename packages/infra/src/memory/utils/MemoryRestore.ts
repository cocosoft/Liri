/**
 * GitHub #696：记忆目录恢复安全替换。
 * 先 staging 复制备份并校验，再 rename 交换；失败保持当前目录不变。
 */
import { promises as fs } from 'fs';
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function restoreMemoryDirectorySafely(
  storeDir: string,
  backupDir: string
): Promise<void> {
  const backupStat = await fs.stat(backupDir).catch(() => null);
  if (!backupStat || !backupStat.isDirectory()) {
    throw new AppError(
      `Backup directory ${backupDir} does not exist or is not a directory`,
      ErrorCategory.EXECUTION,
      ErrorSeverity.HIGH,
      '1000'
    );
  }

  const parent = dirname(storeDir);
  await fs.mkdir(parent, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const staging = join(parent, `.memory-restore-staging-${suffix}`);
  const rollback = join(parent, `.memory-restore-old-${suffix}`);
  let movedCurrent = false;

  try {
    await fs.mkdir(staging, { recursive: true });
    const files = await fs.readdir(backupDir);
    for (const file of files) {
      await fs.cp(
        join(backupDir, file),
        join(staging, file),
        { recursive: true }
      );
    }

    const hadCurrent = await pathExists(storeDir);
    if (hadCurrent) {
      await fs.rename(storeDir, rollback);
      movedCurrent = true;
    }
    try {
      await fs.rename(staging, storeDir);
    } catch (err) {
      if (movedCurrent) {
        await fs.rename(rollback, storeDir).catch(() => undefined);
      }
      throw err;
    }
    if (movedCurrent) {
      await fs.rm(rollback, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}
