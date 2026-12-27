import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { resolvePluginsInstalledDir } from '@openliri/infra/environment';
import { resolveInstalledPluginManifestPath } from '@openliri/plugins/utils/pluginManifestLookup';

let root: string;

function writeManifest(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'plugin.json');
  writeFileSync(file, JSON.stringify({ id: 'demo' }), 'utf-8');
  return file;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-manifest-lookup-'));
  setUserDataDirOverride(root);
});

afterEach(() => {
  setUserDataDirOverride(null);
  rmSync(root, { recursive: true, force: true });
});

describe('resolveInstalledPluginManifestPath（Issue #756）', () => {
  test('命中顶层目录与 node_modules 普通/scoped 包', () => {
    const installed = resolvePluginsInstalledDir();
    const top = writeManifest(join(installed, 'top-cap'));
    const plain = writeManifest(join(installed, 'node_modules', 'npm-cap'));
    const scoped = writeManifest(
      join(installed, 'node_modules', '@scope', 'scoped-cap')
    );

    expect(resolveInstalledPluginManifestPath('top-cap')).toBe(top);
    expect(resolveInstalledPluginManifestPath('npm-cap')).toBe(plain);
    expect(resolveInstalledPluginManifestPath('@scope/scoped-cap')).toBe(
      scoped
    );
  });

  test('knownPluginPath 优先，缺失返回 null', () => {
    const installed = resolvePluginsInstalledDir();
    const knownDir = join(root, 'custom', 'known');
    const known = writeManifest(knownDir);
    writeManifest(join(installed, 'known'));

    expect(resolveInstalledPluginManifestPath('known', knownDir)).toBe(known);
    expect(resolveInstalledPluginManifestPath('missing-plugin')).toBeNull();
  });
});
