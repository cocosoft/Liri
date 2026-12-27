import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginHost } from '@openliri/plugins/host/PluginHost';
import type { PluginHostPorts } from '@openliri/plugins/host/pluginHostPorts';

let root: string;
let host: PluginHost | null = null;
const created: string[] = [];
const destroyed: string[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'LIRI_HOME',
  'LIRI_PLUGIN_TRUSTED_IDS',
  'LIRI_PLUGIN_REQUIRE_SIGNATURE',
  'LIRI_PLUGIN_CAPABILITY_GRANTS',
  'FEATURE_PLUGIN_HOST_PROCESS',
];

function makePorts(options?: {
  resolveNull?: boolean;
  createThrows?: boolean;
}): PluginHostPorts {
  return {
    bundled: { scan: () => [] },
    skillsFallback: {
      createFallbackLoader: () => () => undefined,
      attachPluginRegistry: () => {},
    },
    python: {
      resolveConfig: (pluginDir) =>
        !options?.resolveNull && pluginDir.endsWith('py-plugin')
          ? {
              pluginId: 'py-plugin',
              pluginName: 'Py Plugin',
              version: '1.0.0',
              pythonPath: 'python',
              workerScript: join(pluginDir, 'main.py'),
            }
          : null,
      create: async (config) => {
        if (options?.createThrows) {
          throw new Error('python runtime missing');
        }
        created.push(config.pluginId);
        return {
          initialize: async () => {},
          activate: async () => {},
          destroy: async () => {
            destroyed.push(config.pluginId);
          },
          getState: () => 'running',
        };
      },
    },
  };
}

function writePythonManifest(): void {
  const dir = join(root, 'py-plugin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({
      id: 'py-plugin',
      name: 'Py Plugin',
      version: '1.0.0',
      description: 'python plugin',
      type: 'python',
      entry: { python: 'main.py' },
    }),
    'utf-8'
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-host-python-'));
  created.length = 0;
  destroyed.length = 0;
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.LIRI_HOME = root;
  process.env.LIRI_PLUGIN_TRUSTED_IDS = 'py-plugin';
  process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE = 'false';
  delete process.env.LIRI_PLUGIN_CAPABILITY_GRANTS;
});

afterEach(async () => {
  if (host) {
    await host.destroy();
    host = null;
  }
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('PluginHost Python 动态生命周期（Issues #1025/#1026）', () => {
  test('运行期 loadPlugin 启动 Python 运行时，unloadPlugin 销毁适配器', async () => {
    host = new PluginHost(
      { pluginDirectories: [root], autoLoad: false },
      {},
      makePorts()
    );
    await host.loadInstalledPlugins();
    writePythonManifest();

    const loaded = await host.loadPlugin('py-plugin');
    expect(loaded.success).toBe(true);
    expect(created).toEqual(['py-plugin']);
    expect(host.getPythonPlugin('py-plugin')).toBeDefined();

    const unloaded = await host.unloadPlugin('py-plugin');
    expect(unloaded.success).toBe(true);
    expect(destroyed).toEqual(['py-plugin']);
    expect(host.getPythonPlugin('py-plugin')).toBeUndefined();
    expect(
      host.getDependencyManager().getAvailablePlugins().has('Py Plugin')
    ).toBe(false);
  });

  test('运行期缺少 Python 运行时配置时 loadPlugin 返回失败', async () => {
    host = new PluginHost(
      { pluginDirectories: [root], autoLoad: false },
      {},
      makePorts({ resolveNull: true })
    );
    await host.loadInstalledPlugins();
    writePythonManifest();
    const loaded = await host.loadPlugin('py-plugin');
    expect(loaded.success).toBe(false);
    expect(host.getPlugin('py-plugin')?.error).toBeTruthy();
    expect(host.getPlugin('py-plugin')?.state).toBe('failed');
    expect(
      host.getPluginInfoList().find((p) => p.id === 'py-plugin')?.enabled
    ).toBe(false);
  });

  test('启动期 Python 运行时创建失败时插件标记为禁用并记录错误', async () => {
    writePythonManifest();
    host = new PluginHost(
      { pluginDirectories: [root], autoLoad: false },
      {},
      makePorts({ createThrows: true })
    );
    await host.loadInstalledPlugins();
    const info = host.getPluginInfoList().find((p) => p.id === 'py-plugin');
    expect(info?.enabled).toBe(false);
    expect(host.getPlugin('py-plugin')?.state).toBe('failed');
    expect(host.getPlugin('py-plugin')?.error).toContain(
      'python runtime missing'
    );
  });
});
