/**
 * 配置备份「可发现性」（T1/1.3–1.5，2026-12-14）
 *
 * 方案：`dev_docs/fix_plans/release-readiness-gates-20261213.md` §3
 * 覆盖验收：
 *  - A3：改动配置触发落盘 ⇒ `getLastBackupPath()` 返回真实存在的备份路径，内容等于改动前内容
 *  - A4（T1 侧）：`getLatestBackupInfo()` 能读到该备份（诊断包 `lastBackupPath` 的来源）
 *  - A5（回归）：原子写语义不变 —— 配置文件仍能正常读回新值
 *
 * ⚠️ 全程在系统临时目录内进行，不触碰真实 `~/.pyapp`。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { ConfigManager } from '@openliri/infra/config';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('配置备份可发现性', () => {
  it('A3/A4：落盘时返回真实备份路径，且可被诊断探针读到', () => {
    const root = mkdtempSync(join(tmpdir(), 'cfg-backup-'));
    createdDirs.push(root);
    const configPath = join(root, 'config.json');
    const manager = new ConfigManager(configPath);

    // 尚无任何备份
    expect(manager.getLatestBackupInfo()).toBeNull();

    // 第一次写：原文件不存在 ⇒ 不产生备份
    manager.setConfigValue('theme', 'dark');
    expect(manager.getLastBackupPath()).toBeNull();
    const beforeSecondWrite = readFileSync(configPath, 'utf-8');

    // 第二次写：先备份旧内容，再原子替换
    manager.setConfigValue('theme', 'light');

    const backupPath = manager.getLastBackupPath();
    expect(backupPath).not.toBeNull();
    expect(existsSync(backupPath!)).toBe(true);
    expect(backupPath!.startsWith(join(dirname(configPath), 'backups'))).toBe(
      true
    );

    // 备份内容 = 第二次写入前的文件内容（逐字节一致）
    expect(readFileSync(backupPath!, 'utf-8')).toBe(beforeSecondWrite);

    // 诊断探针可发现最近一份备份
    const latest = manager.getLatestBackupInfo();
    expect(latest?.path).toBe(backupPath!);
    expect(latest!.createdAt).toBeGreaterThan(0);

    // 回归：新值已落盘
    expect(manager.getValue('theme')).toBe('light');
    expect(readFileSync(configPath, 'utf-8')).toContain('"light"');
  });
});
