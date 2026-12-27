import { afterEach, describe, expect, it } from 'bun:test';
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
import { PluginLoader } from '@openliri/plugins/core/PluginLoader';
import { PluginHost } from '@openliri/plugins/host/PluginHost';
import type { PluginHostPorts } from '@openliri/plugins/host/pluginHostPorts';
import { resetKernelServiceRegistry } from '@openliri/plugins/api/KernelServiceRegistry';

const stubPorts: PluginHostPorts = {
  bundled: { scan: () => [] },
  skillsFallback: {
    createFallbackLoader: () => () => undefined,
    attachPluginRegistry: () => {},
  },
  python: {
    create: async () => {
      throw new Error('python runtime not used');
    },
    resolveConfig: () => null,
  },
};

const temps: string[] = [];
const hosts: PluginHost[] = [];

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-npm-discovery-'));
  temps.push(dir);
  return dir;
}

function writeManifest(dir: string, id: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({
      id,
      name: id,
      version: '1.0.0',
      description: 'probe plugin',
    }),
    'utf8'
  );
}

afterEach(async () => {
  for (const host of hosts.splice(0)) {
    try {
      await host.destroy();
    } catch {
      // cleanup best effort
    }
  }
  resetKernelServiceRegistry();
  for (const dir of temps.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // cleanup best effort
    }
  }
});

describe('PluginLoader node_modules 包发现（Issue #712）', () => {
  it('发现 node_modules 普通包与 scoped 包中的 plugin.json', async () => {
    const root = makeRoot();
    writeManifest(join(root, 'node_modules', 'demo-plugin'), 'demo-plugin');
    writeManifest(
      join(root, 'node_modules', '@scope', 'scoped-plugin'),
      'scoped-plugin'
    );
    const loader = new PluginLoader({
      pluginDirectories: [root],
      autoLoad: false,
    });
    await loader.initialize();

    const plain = loader.getPlugin('demo-plugin');
    expect(plain).toBeDefined();
    expect(plain?.path).toBe(join(root, 'node_modules', 'demo-plugin'));
    const scoped = loader.getPlugin('scoped-plugin');
    expect(scoped).toBeDefined();
    expect(scoped?.path).toBe(
      join(root, 'node_modules', '@scope', 'scoped-plugin')
    );
  });

  it('refreshDiscovery 发现初始化后新安装的包且不重复注册', async () => {
    const root = makeRoot();
    const loader = new PluginLoader({
      pluginDirectories: [root],
      autoLoad: false,
    });
    await loader.initialize();
    expect(loader.getPlugin('late-plugin')).toBeUndefined();

    writeManifest(join(root, 'node_modules', 'late-plugin'), 'late-plugin');
    await loader.refreshDiscovery();
    expect(loader.getPlugin('late-plugin')).toBeDefined();

    let registered = 0;
    loader.on('registered', () => {
      registered += 1;
    });
    await loader.refreshDiscovery();
    expect(registered).toBe(0);
  });

  it('初次能力未授权注册为未加载，授权后 loadPlugin 可成功', async () => {
    const root = makeRoot();
    const pluginDir = join(root, 'cap-plugin');
    writeManifest(pluginDir, 'cap-plugin');
    const manifestPath = join(pluginDir, 'plugin.json');
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...parsed, capabilities: ['tools'] }),
      'utf-8'
    );
    const saved = {
      home: process.env.LIRI_HOME,
      trusted: process.env.LIRI_PLUGIN_TRUSTED_IDS,
      signature: process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE,
      grants: process.env.LIRI_PLUGIN_CAPABILITY_GRANTS,
    };
    process.env.LIRI_HOME = root;
    process.env.LIRI_PLUGIN_TRUSTED_IDS = 'cap-plugin';
    process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE = 'false';
    process.env.LIRI_PLUGIN_CAPABILITY_GRANTS = 'other-plugin:tools';
    try {
      const host = new PluginHost(
        { pluginDirectories: [root], autoLoad: false },
        {},
        stubPorts
      );
      hosts.push(host);
      await host.loadInstalledPlugins();
      expect(
        host
          .getRegistry()
          .getAllPlugins()
          .some((p) => p.id === 'cap-plugin')
      ).toBe(true);

      process.env.LIRI_PLUGIN_CAPABILITY_GRANTS = 'cap-plugin:tools';
      const loaded = await host.loadPlugin('cap-plugin');
      expect(loaded.success).toBe(true);
      expect(
        host
          .getRegistry()
          .getAllPlugins()
          .find((p) => p.id === 'cap-plugin')?.state
      ).toBe('loaded');
    } finally {
      if (saved.home === undefined) delete process.env.LIRI_HOME;
      else process.env.LIRI_HOME = saved.home;
      if (saved.trusted === undefined)
        delete process.env.LIRI_PLUGIN_TRUSTED_IDS;
      else process.env.LIRI_PLUGIN_TRUSTED_IDS = saved.trusted;
      if (saved.signature === undefined)
        delete process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE;
      else process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE = saved.signature;
      if (saved.grants === undefined)
        delete process.env.LIRI_PLUGIN_CAPABILITY_GRANTS;
      else process.env.LIRI_PLUGIN_CAPABILITY_GRANTS = saved.grants;
    }
  });

  it('scoped manifest id (@scope/pkg) 可被发现', async () => {
    const root = makeRoot();
    writeManifest(
      join(root, 'node_modules', '@scope', 'scoped-id'),
      '@scope/scoped-id'
    );
    const loader = new PluginLoader({
      pluginDirectories: [root],
      autoLoad: false,
    });
    await loader.initialize();
    expect(loader.getPlugin('@scope/scoped-id')).toBeDefined();
  });

  it('成功加载文件插件 enabled=true，卸载后 enabled=false', async () => {
    const root = makeRoot();
    writeManifest(join(root, 'trusted-plugin'), 'trusted-plugin');
    const saved = {
      home: process.env.LIRI_HOME,
      trusted: process.env.LIRI_PLUGIN_TRUSTED_IDS,
      signature: process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE,
    };
    process.env.LIRI_HOME = root;
    process.env.LIRI_PLUGIN_TRUSTED_IDS = 'trusted-plugin';
    process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE = 'false';
    try {
      const host = new PluginHost(
        { pluginDirectories: [root], autoLoad: false },
        {},
        stubPorts
      );
      hosts.push(host);
      await host.loadInstalledPlugins();
      expect(
        host.getPluginInfoList().find((p) => p.id === 'trusted-plugin')?.enabled
      ).toBe(true);
      expect((await host.loadPlugin('trusted-plugin')).success).toBe(true);

      await host.unloadPlugin('trusted-plugin');
      expect(
        host.getPluginInfoList().find((p) => p.id === 'trusted-plugin')?.enabled
      ).toBe(false);
    } finally {
      if (saved.home === undefined) delete process.env.LIRI_HOME;
      else process.env.LIRI_HOME = saved.home;
      if (saved.trusted === undefined)
        delete process.env.LIRI_PLUGIN_TRUSTED_IDS;
      else process.env.LIRI_PLUGIN_TRUSTED_IDS = saved.trusted;
      if (saved.signature === undefined)
        delete process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE;
      else process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE = saved.signature;
    }
  });

  it('加载失败（未授权）插件在列表中 enabled=false', async () => {
    const root = makeRoot();
    writeManifest(join(root, 'untrusted-plugin'), 'untrusted-plugin');
    const saved = {
      home: process.env.LIRI_HOME,
      trusted: process.env.LIRI_PLUGIN_TRUSTED_IDS,
      signature: process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE,
    };
    process.env.LIRI_HOME = root;
    delete process.env.LIRI_PLUGIN_TRUSTED_IDS;
    delete process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE;
    try {
      const host = new PluginHost(
        { pluginDirectories: [root], autoLoad: false },
        {},
        stubPorts
      );
      hosts.push(host);
      await host.loadInstalledPlugins();
      expect(
        host.getPluginInfoList().find((p) => p.id === 'untrusted-plugin')
          ?.enabled
      ).toBe(false);
    } finally {
      if (saved.home === undefined) delete process.env.LIRI_HOME;
      else process.env.LIRI_HOME = saved.home;
      if (saved.trusted === undefined)
        delete process.env.LIRI_PLUGIN_TRUSTED_IDS;
      else process.env.LIRI_PLUGIN_TRUSTED_IDS = saved.trusted;
      if (saved.signature === undefined)
        delete process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE;
      else process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE = saved.signature;
    }
  });

  it('PluginHost.loadPlugin 在首次找不到时刷新发现新安装的包', async () => {
    const root = makeRoot();
    const host = new PluginHost(
      { pluginDirectories: [root], autoLoad: false },
      {},
      stubPorts
    );
    hosts.push(host);
    const first = await host.loadPlugin('late-plugin');
    expect(first.success).toBe(false);

    writeManifest(join(root, 'node_modules', 'late-plugin'), 'late-plugin');
    await host.loadPlugin('late-plugin');
    expect(host.getPlugin('late-plugin')).toBeDefined();
    expect(host.getPluginInfoList().map((p) => p.id)).toContain('late-plugin');
  });
});

describe('PluginLoader 清理缺失目录条目（Issue #713）', () => {
  it('refreshDiscovery 删除磁盘目录已不存在的插件条目', async () => {
    const root = makeRoot();
    const pluginDir = join(root, 'stale-plugin');
    writeManifest(pluginDir, 'stale-plugin');
    const loader = new PluginLoader({
      pluginDirectories: [root],
      autoLoad: false,
    });
    await loader.initialize();
    expect(loader.getPlugin('stale-plugin')).toBeDefined();

    rmSync(pluginDir, { recursive: true, force: true });
    await loader.refreshDiscovery();
    expect(loader.getPlugin('stale-plugin')).toBeUndefined();
  });

  it('loadPlugin 刷新发现时同步清理已删除插件的 registry 条目', async () => {
    const root = makeRoot();
    writeManifest(join(root, 'old-plugin'), 'old-plugin');
    const host = new PluginHost(
      { pluginDirectories: [root], autoLoad: false },
      {},
      stubPorts
    );
    hosts.push(host);
    await host.loadInstalledPlugins();
    expect(
      host
        .getRegistry()
        .getAllPlugins()
        .some((p) => p.id === 'old-plugin')
    ).toBe(true);

    rmSync(join(root, 'old-plugin'), { recursive: true, force: true });
    writeManifest(join(root, 'new-plugin'), 'new-plugin');
    await host.loadPlugin('new-plugin');
    expect(
      host
        .getRegistry()
        .getAllPlugins()
        .some((p) => p.id === 'old-plugin')
    ).toBe(false);
  });

  it('PluginHost.getPluginInfoList 不返回目录已删除的插件', async () => {
    const root = makeRoot();
    const pluginDir = join(root, 'stale-plugin');
    writeManifest(pluginDir, 'stale-plugin');
    const host = new PluginHost(
      { pluginDirectories: [root], autoLoad: false },
      {},
      stubPorts
    );
    hosts.push(host);
    await host.loadPlugin('stale-plugin');
    expect(host.getPluginInfoList().map((p) => p.id)).toContain('stale-plugin');

    rmSync(pluginDir, { recursive: true, force: true });
    expect(host.getPluginInfoList().map((p) => p.id)).not.toContain(
      'stale-plugin'
    );
    expect(
      host
        .getRegistry()
        .getAllPlugins()
        .some((p) => p.id === 'stale-plugin')
    ).toBe(false);
    expect(existsSync(pluginDir)).toBe(false);
  });
});
