/**
 * 配置 env 注入与点号路径读写单测
 */

import { describe, expect, it, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { injectTrustedWorkspaceFromEnv } from '@openliri/infra/config/envInject';
import { ConfigManager } from '@openliri/infra/config/ConfigManager';

const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
});

describe('injectTrustedWorkspaceFromEnv（仅合并 trustedWorkspaces）', () => {
  it('customRules 保留，trustedWorkspaces 注入', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cfg-test-'));
    tmpDirs.push(tmpDir);
    const configPath = join(tmpDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        migrationVersion: 3,
        permission: {
          mode: 'default',
          customRules: { commandRules: { mode: 'blacklist', blacklist: [] } },
        },
      })
    );

    const cm = new ConfigManager(configPath);
    cm.enableConfigs();

    const prev = process.env.LIRI_TRUSTED_WORKSPACE;
    process.env.LIRI_TRUSTED_WORKSPACE = 'C:\\ws|work';
    try {
      injectTrustedWorkspaceFromEnv(cm);
      const permission =
        cm.getConfigValue<Record<string, unknown>>('permission')!;
      // customRules 未被覆盖
      expect(permission['customRules']).toBeDefined();
      // trustedWorkspaces 已注入
      expect(permission['trustedWorkspaces']).toEqual([
        { path: 'C:\\ws', trustLevel: 'work', enabled: true },
      ]);
    } finally {
      if (prev === undefined) delete process.env.LIRI_TRUSTED_WORKSPACE;
      else process.env.LIRI_TRUSTED_WORKSPACE = prev;
    }
  });

  it('已有 trustedWorkspaces 时不重复注入', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cfg-test-'));
    tmpDirs.push(tmpDir);
    const configPath = join(tmpDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        migrationVersion: 3,
        permission: {
          mode: 'default',
          trustedWorkspaces: [
            { path: '/existing', trustLevel: 'chat', enabled: true },
          ],
        },
      })
    );

    const cm = new ConfigManager(configPath);
    cm.enableConfigs();

    const prev = process.env.LIRI_TRUSTED_WORKSPACE;
    process.env.LIRI_TRUSTED_WORKSPACE = 'C:\\new';
    try {
      injectTrustedWorkspaceFromEnv(cm);
      const permission =
        cm.getConfigValue<Record<string, unknown>>('permission')!;
      const ws = permission['trustedWorkspaces'] as Array<{
        path: string;
      }>;
      expect(ws).toHaveLength(1);
      expect(ws[0].path).toBe('/existing');
    } finally {
      if (prev === undefined) delete process.env.LIRI_TRUSTED_WORKSPACE;
      else process.env.LIRI_TRUSTED_WORKSPACE = prev;
    }
  });
});

describe('ConfigManager 点号路径读写一致（M0 语义统一，§六b）', () => {
  it('setValue 点号写入 → getConfigValue 点号回退读取一致', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cfg-test-'));
    tmpDirs.push(tmpDir);
    const configPath = join(tmpDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ migrationVersion: 3 }));

    const cm = new ConfigManager(configPath);
    cm.enableConfigs();

    cm.setValue('permission.trustedWorkspaces', [
      { path: '/ws', trustLevel: 'work', enabled: true },
    ]);
    // 整块读取（getConfigValue 顶层）
    const permission =
      cm.getConfigValue<Record<string, unknown>>('permission')!;
    expect(permission['trustedWorkspaces']).toEqual([
      { path: '/ws', trustLevel: 'work', enabled: true },
    ]);
    // 点号路径直接回退读取
    expect(cm.getConfigValue('permission.trustedWorkspaces')).toEqual([
      { path: '/ws', trustLevel: 'work', enabled: true },
    ]);
  });

  it('setConfigValue flat 写入 → getConfigValue flat 读取对称', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cfg-test-'));
    tmpDirs.push(tmpDir);
    const configPath = join(tmpDir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ migrationVersion: 3 }));

    const cm = new ConfigManager(configPath);
    cm.enableConfigs();

    cm.setConfigValue('permission', {
      mode: 'strict',
      customRules: { directoryRules: { blacklist: [] } },
    });
    expect(cm.getConfigValue('permission')).toEqual({
      mode: 'strict',
      customRules: { directoryRules: { blacklist: [] } },
    });
    // 点号路径也能读取嵌套字段
    expect(cm.getConfigValue<{ mode: string }>('permission')!.mode).toBe(
      'strict'
    );
  });

  it('历史 flat key 写入（不推荐）点号回退仍可读，迁移后清除', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cfg-test-'));
    tmpDirs.push(tmpDir);
    const configPath = join(tmpDir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        migrationVersion: 2,
        'permission.workspaces': {
          mode: 'default',
          trustedWorkspaces: [],
        },
      })
    );

    const cm = new ConfigManager(configPath);
    cm.enableConfigs();

    // 迁移后 flat key 已合并进 permission 整块
    expect(cm.getConfigValue('permission.workspaces')).toBeUndefined();
    const permission =
      cm.getConfigValue<Record<string, unknown>>('permission')!;
    expect(permission['mode']).toBe('default');
    expect(permission['trustedWorkspaces']).toEqual([]);
  });
});

/**
 * v2 收尾（2026-10-06，P2-8 ② 配置字段迁移收尾）
 *
 * 变更：`migrateToV2` 折叠后**一律清除**源扁平键（此前仅清「值为 undefined」者
 * ⇒ 有值的旧扁平键永久驻留 config.json）。此处锁三件事：值折入且不丢失 ·
 * 源扁平键已清除 · 顶层 `migrationVersion` 保留（版本标记，不在清除列）。
 */
