/**
 * CFG-4：ConfigLayersService 边界守卫。
 *
 * 决策（2027-01-02）：YAML layers 是 CLI `config dump/explain/reload` 的只读解析/诊断能力，
 * 不写回 ConfigManager / RuntimeConfigSnapshot；运行时配置唯一源是 ConfigManager。
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { getConfigFileOwner } from '@openliri/infra/config';

const repoRoot = resolve(import.meta.dir, '../../..');

function walkTs(dir: string): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === 'node_modules' ||
          entry.name === 'dist' ||
          entry.name === '__tests__' ||
          entry.name === 'tests'
        ) {
          continue;
        }
        stack.push(abs);
      } else if (
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.d.ts') &&
        !entry.name.endsWith('.test.ts') &&
        !entry.name.endsWith('.spec.ts')
      ) {
        out.push(abs);
      }
    }
  }
  return out;
}

const productionFiles = [
  join(repoRoot, 'app/src'),
  ...readdirSync(join(repoRoot, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(repoRoot, 'packages', entry.name, 'src'))
    .filter((dir) => existsSync(dir)),
].flatMap(walkTs);

function rel(file: string): string {
  return relative(repoRoot, file).replace(/\\/g, '/');
}

describe('ConfigLayersService 边界（CLI 只读解析/诊断）', () => {
  test('resolveLayersConfig 的生产调用点仅在 CLI configHandler', () => {
    const consumers = productionFiles
      .filter((file) =>
        /\.resolveLayersConfig\s*\(/.test(readFileSync(file, 'utf-8'))
      )
      .map(rel)
      .sort();
    expect(consumers).toEqual(['app/src/cli/handlers/configHandler.ts']);
  });

  test('resolveLayers 仅由 UnifiedConfigManager 委托；ConfigManager 不依赖 layers', () => {
    const callers = productionFiles
      .filter((file) =>
        /\bresolveLayers\s*\(/.test(readFileSync(file, 'utf-8'))
      )
      .map(rel)
      .sort();
    expect(callers).toEqual(
      [
        'packages/infra/src/config/UnifiedConfigManager.ts',
        'packages/infra/src/config/layers/ConfigLayersService.ts',
      ].sort()
    );

    const configManager = readFileSync(
      join(repoRoot, 'packages/infra/src/config/ConfigManager.ts'),
      'utf-8'
    );
    expect(/ConfigLayers|resolveLayers\b/.test(configManager)).toBe(false);
  });

  test('ConfigLayersService 不调用 ConfigManager 写 API / 不写运行时快照', () => {
    const src = readFileSync(
      join(repoRoot, 'packages/infra/src/config/layers/ConfigLayersService.ts'),
      'utf-8'
    );
    const writeApi =
      /configManager\s*\.\s*(setSourceConfig|setValue|setConfigValue|saveGlobalConfig|mutateConfigFile|setEnv|unsetEnv|setRuntimeConfigSnapshot|resetConfig|reloadConfig|clearCache|loadSyncSources)\s*\(/;
    expect(src).not.toMatch(writeApi);
    expect(src).not.toMatch(/setRuntimeConfigSnapshot\s*\(/);
    // 只读 API 仍在用，保证守卫非空转
    expect(src).toMatch(
      /configManager\s*\.\s*(getMergedConfig|getSourceConfig)\s*\(/
    );
  });

  test('config-layers owner 登记为 cli-diagnostic（非 config-source）', () => {
    const owner = getConfigFileOwner('config-layers');
    expect(owner?.role).toBe('cli-diagnostic');
    expect(owner?.description).toContain('不写回 ConfigManager');
  });
});
