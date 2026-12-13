/**
 * 配置迁移「可恢复性验证」（T2，2026-12-14）
 *
 * 方案：`dev_docs/fix_plans/release-readiness-gates-20261213.md` §4
 * 覆盖验收：
 *  - B1：迁移落盘产生的备份，能原样恢复被写坏的配置（backup → restore 这条路真能走通）
 *  - B2/B3：迁移落盘失败时记录 `degraded:config-migration-failed` 现场（含备份路径，若已备份）
 *  - B4：修好配置后重启（新实例）⇒ 降级清除
 *  - B5（回归）：正常迁移路径行为不变（迁移后文件可解析、含新版本标记）
 *
 * ⚠️ 全程在系统临时目录内进行，不触碰真实 `~/.pyapp`。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ConfigManager,
  CONFIG_MIGRATION_FAILED_STATE,
} from '@openliri/infra/config';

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

/** 旧版本配置（无 `migrationVersion` ⇒ 触发迁移链） */
const LEGACY_CONFIG = JSON.stringify(
  {
    theme: 'light',
    'permission.workspaces': { mode: 'trusted', trustedWorkspaces: ['E:/x'] },
  },
  null,
  2
);

function makeConfigDir(prefix: string): { root: string; configPath: string } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(root);
  const configPath = join(root, 'config.json');
  writeFileSync(configPath, LEGACY_CONFIG, 'utf-8');
  return { root, configPath };
}

describe('配置迁移可恢复性', () => {
  it('B1/B5：迁移前备份可原样恢复被写坏的配置', () => {
    const { configPath } = makeConfigDir('cfg-recover-');
    const manager = new ConfigManager(configPath);

    manager.enableConfigs(); // 触发迁移 + 落盘（备用备份）

    // 回归：迁移已落盘（文件内容变化、版本标记为当前版本）
    const migratedContent = readFileSync(configPath, 'utf-8');
    expect(migratedContent).not.toBe(LEGACY_CONFIG);
    expect(JSON.parse(migratedContent).migrationVersion).toBeGreaterThan(0);

    // 备份 = 迁移前原文件（逐字节一致）
    const backupPath = manager.getLastBackupPath();
    expect(backupPath).not.toBeNull();
    expect(readFileSync(backupPath!, 'utf-8')).toBe(LEGACY_CONFIG);

    // 手工模拟"迁移把配置写坏"
    writeFileSync(configPath, '{"theme": "light",', 'utf-8');
    expect(() => JSON.parse(readFileSync(configPath, 'utf-8'))).toThrow();

    // 恢复路线：备份 → 临时文件 → 原子替换
    ConfigManager.restoreFromBackup(backupPath!, configPath);
    expect(readFileSync(configPath, 'utf-8')).toBe(LEGACY_CONFIG);
    expect(() => JSON.parse(readFileSync(configPath, 'utf-8'))).not.toThrow();
  });

  it('B2/B3/B4：迁移落盘失败记录降级现场，修好后重启清除', () => {
    const { configPath } = makeConfigDir('cfg-degraded-');
    const manager = new ConfigManager(configPath);

    // 注入 I/O 失败（模拟锁获取失败；不改产品代码，只在用例内替换协作者）
    const io = (
      manager as unknown as {
        configIO: { acquireLock: (path: string) => void };
      }
    ).configIO;
    io.acquireLock = () => {
      throw new Error('simulated-lock-failure');
    };

    manager.enableConfigs(); // 不阻断启动：失败只记录降级

    const failure = manager.getMigrationFailure();
    expect(failure).not.toBeNull();
    expect(failure!.state).toBe(CONFIG_MIGRATION_FAILED_STATE);
    expect(failure!.state).toBe('degraded:config-migration-failed');
    expect(failure!.error).toContain('simulated-lock-failure');
    // 锁获取即失败 ⇒ 尚未产生备份，如实为 null（不得伪造成路径）
    expect(failure!.backupPath).toBeNull();

    // 用户手动修好配置（恢复为可迁移的合法 JSON）后重启：新实例无降级
    writeFileSync(configPath, LEGACY_CONFIG, 'utf-8');
    const restarted = new ConfigManager(configPath);
    restarted.enableConfigs();
    expect(restarted.getMigrationFailure()).toBeNull();
    expect(existsSync(configPath)).toBe(true);
  });
});
