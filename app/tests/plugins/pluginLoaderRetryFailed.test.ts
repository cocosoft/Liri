import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginLoader } from '@openliri/plugins/core/PluginLoader';
import { PluginState } from '@openliri/plugins/types/PluginTypes';

let root: string;
let loader: PluginLoader | null = null;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  'LIRI_HOME',
  'LIRI_PLUGIN_TRUSTED_IDS',
  'LIRI_PLUGIN_REQUIRE_SIGNATURE',
  'LIRI_PLUGIN_CAPABILITY_GRANTS',
  'FEATURE_PLUGIN_HOST_PROCESS',
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-plugin-retry-'));
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.LIRI_HOME = root;
  process.env.LIRI_PLUGIN_TRUSTED_IDS = 'retry-probe';
  process.env.LIRI_PLUGIN_REQUIRE_SIGNATURE = 'false';
  delete process.env.LIRI_PLUGIN_CAPABILITY_GRANTS;
  process.env.FEATURE_PLUGIN_HOST_PROCESS = 'false';
});

afterEach(async () => {
  if (loader) {
    await loader.destroy();
    loader = null;
  }
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('PluginLoader FAILED 状态重试（Issue #930）', () => {
  test('entryPoint 越出插件目录被拒绝且外部文件不执行', async () => {
    const pluginDir = join(root, 'escape-probe');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'escape-probe',
        name: 'Escape Probe',
        version: '1.0.0',
        description: 'escape probe',
        entryPoint: '../outside.mjs',
      }),
      'utf-8'
    );
    writeFileSync(
      join(root, 'outside.mjs'),
      'globalThis.__liriEscapeExecuted = true;\nexport default {};\n',
      'utf-8'
    );
    process.env.LIRI_PLUGIN_TRUSTED_IDS = 'escape-probe';
    delete (globalThis as { __liriEscapeExecuted?: boolean })
      .__liriEscapeExecuted;
    loader = new PluginLoader({
      pluginDirectories: [root],
      autoLoad: false,
    });
    await loader.initialize();
    const result = await loader.loadPlugin('escape-probe');
    expect(result.success).toBe(false);
    expect(
      (globalThis as { __liriEscapeExecuted?: boolean }).__liriEscapeExecuted
    ).toBeUndefined();
    delete (globalThis as { __liriEscapeExecuted?: boolean })
      .__liriEscapeExecuted;
  });

  test('入口修复后再次 loadPlugin 可成功', async () => {
    const pluginDir = join(root, 'retry-probe');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        id: 'retry-probe',
        name: 'Retry Probe',
        version: '1.0.0',
        description: 'retry probe',
        entryPoint: 'index.mjs',
      }),
      'utf-8'
    );

    loader = new PluginLoader({
      pluginDirectories: [root],
      autoLoad: false,
    });
    await loader.initialize();
    const first = await loader.loadPlugin('retry-probe');
    expect(first.success).toBe(false);
    expect(loader.getPlugin('retry-probe')?.state).toBe(PluginState.FAILED);

    writeFileSync(
      join(pluginDir, 'index.mjs'),
      "export default { name: 'retry-probe' };\n",
      'utf-8'
    );
    const second = await loader.loadPlugin('retry-probe');
    expect(second.success).toBe(true);
    expect(loader.getPlugin('retry-probe')?.state).toBe(PluginState.LOADED);
  });
});
