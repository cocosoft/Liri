/**
 * PluginConfigManager 引用隔离与导入校验回归（issue #2249）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolvePluginsConfigDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import PluginConfigManager from '@openliri/plugins/management/PluginConfigManager';

let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'plugin-config-safety-'));
  setUserDataDirOverride(root);
});
afterEach(() => {
  setUserDataDirOverride(null);
  rmSync(root, { recursive: true, force: true });
});

describe('PluginConfigManager 安全（issue #2249）', () => {
  test('导出/全量查询返回深拷贝，修改不影响内部配置', () => {
    const manager = new PluginConfigManager();
    manager.setConfig('demo', { nested: { a: 1 } });
    const all = manager.getAllConfigs();
    const exported = manager.exportConfigs();
    (all.get('demo')!.nested as Record<string, unknown>)['a'] = 2;
    (exported['demo']!.nested as Record<string, unknown>)['a'] = 3;
    expect(manager.getConfig('demo').nested).toEqual({ a: 1 });
  });

  test('损坏 config.json 加载时备份 .corrupt（issue #2166）', () => {
    const dir = resolvePluginsConfigDir();

    const fs = require('node:fs') as typeof import('node:fs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, 'config.json'), '{ broken json', 'utf-8');
    const manager = new PluginConfigManager();
    manager.loadPersistedConfigs();
    expect(fs.existsSync(join(dir, 'config.json.corrupt'))).toBe(true);
  });

  test('importConfigs 拒绝非法形状且校验后整体导入', () => {
    const manager = new PluginConfigManager();
    expect(() => manager.importConfigs({ demo: 'bad' as never })).toThrow(
      /invalid config/
    );
    expect(manager.getConfig('demo')).toEqual({});
    expect(() =>
      manager.importConfigs({ a: { x: 1 }, b: ['bad'] as never })
    ).toThrow(/invalid config/);
    expect(manager.getConfig('a')).toEqual({});
    manager.importConfigs({ a: { x: 1 }, b: { y: 2 } });
    expect(manager.getConfig('a')).toEqual({ x: 1 });
    expect(manager.getConfig('b')).toEqual({ y: 2 });
  });
});
