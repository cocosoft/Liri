/**
 * Issue #846：空/损坏锁文件必须被清理，不能导致作业锁永久无法获取
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { createCronLock } from '@openliri/tasks/CrossProcessLock';

describe('CrossProcessLock 损坏锁文件恢复', () => {
  it('空字符串/非法内容锁文件被清理后 tryAcquire 成功', () => {
    for (const content of ['', 'not-a-pid']) {
      const lock = createCronLock(
        `corrupt-lock-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
      );
      const lockPath = (lock as unknown as { lockPath: string }).lockPath;
      mkdirSync(dirname(lockPath), { recursive: true });
      writeFileSync(lockPath, content, 'utf-8');
      try {
        expect(lock.tryAcquire()).toBe(true);
      } finally {
        lock.release();
        if (existsSync(lockPath)) rmSync(lockPath, { force: true });
      }
      expect(existsSync(lockPath)).toBe(false);
    }
  });
});
