import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolvePluginsConfigDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import PluginConfigManager from '@openliri/plugins/management/PluginConfigManager';
import { pluginConfigPortFromManager } from '@openliri/plugins/host/pluginConfigPort';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-plugin-config-manager-'));
  setUserDataDirOverride(root);
});

afterEach(() => {
  setUserDataDirOverride(null);
  rmSync(root, { recursive: true, force: true });
});

describe('PluginConfigManager 持久化（Issue #929）', () => {
  test('loadPersistedConfigs 忽略非对象配置条目', () => {
    const dir = resolvePluginsConfigDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        good: { theme: 'dark' },
        bad: 'oops',
        arr: [1, 2],
        nul: null,
      }),
      'utf-8'
    );
    const manager = new PluginConfigManager();
    manager.loadPersistedConfigs();
    expect(manager.getConfig('good')).toEqual({ theme: 'dark' });
    expect(manager.getConfig('bad')).toEqual({});
    expect(manager.getConfig('arr')).toEqual({});
    expect(manager.getConfig('nul')).toEqual({});
  });

  test('setConfig 持久化可回读且不残留临时文件', () => {
    const manager = new PluginConfigManager();
    manager.setConfig('demo', { a: 1 });
    const configPath = join(resolvePluginsConfigDir(), 'config.json');
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))).toEqual({
      demo: { a: 1 },
    });
    expect(existsSync(`${configPath}.tmp`)).toBe(false);

    const reloaded = new PluginConfigManager();
    reloaded.loadPersistedConfigs();
    expect(reloaded.getConfig('demo')).toEqual({ a: 1 });
  });

  test('写盘失败时 setConfig 抛错并回滚内存', () => {
    const configDir = resolvePluginsConfigDir();
    mkdirSync(join(configDir, '..'), { recursive: true });
    writeFileSync(configDir, 'blocked', 'utf-8');
    const manager = new PluginConfigManager();
    expect(() => manager.setConfig('demo', { a: 1 })).toThrow();
    expect(manager.getConfig('demo')).toEqual({});
  });

  test('配置端口写失败返回 ok:false 且带错误信息', () => {
    const port = pluginConfigPortFromManager({
      getConfig: () => ({}),
      setConfigValue: () => {
        throw new Error('disk full');
      },
    });
    const result = port.write('demo', 'a', 1);
    expect(result.ok).toBe(false);
    expect(result.errors.join()).toContain('disk full');
  });
});
