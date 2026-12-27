import { describe, expect, test } from 'bun:test';
import { PluginMarketplace } from '@openliri/plugins/marketplace';
import {
  buildPluginIdentifier,
  parsePluginIdentifier,
  validatePluginIdentifier,
} from '@openliri/plugins/utils/pluginIdentifier';
import { PluginIdSchema } from '@openliri/plugins/utils/schemas';

describe('scoped 插件标识符（Issue #809）', () => {
  test('parse/build/validate 支持 scoped 包名与 marketplace', () => {
    expect(parsePluginIdentifier('pkg@marketplace')).toEqual({
      name: 'pkg',
      marketplace: 'marketplace',
    });
    expect(parsePluginIdentifier('@scope/pkg')).toEqual({
      name: '@scope/pkg',
      marketplace: undefined,
    });
    expect(parsePluginIdentifier('@scope/pkg@marketplace')).toEqual({
      name: '@scope/pkg',
      marketplace: 'marketplace',
    });
    expect(buildPluginIdentifier('@scope/pkg', 'marketplace')).toBe(
      '@scope/pkg@marketplace'
    );
    expect(validatePluginIdentifier('@scope/pkg')).toBe(true);
    expect(validatePluginIdentifier('@scope/pkg@marketplace')).toBe(true);
    expect(validatePluginIdentifier('pkg@marketplace')).toBe(true);
    expect(PluginIdSchema.safeParse('@scope/pkg').success).toBe(true);
    expect(PluginIdSchema.safeParse('@scope/pkg@marketplace').success).toBe(
      true
    );
  });

  test('installFromMarket 解析 scoped 依赖闭包', async () => {
    const marketplace = new PluginMarketplace('http://127.0.0.1:1/plugins');
    const mk = (id: string, name: string) => ({
      id,
      name,
      description: 'demo',
      version: '1.0.0',
      author: 'tester',
      tags: [],
      downloads: 0,
      rating: 0,
      updatedAt: '2026-01-01',
    });
    marketplace.registerPlugin(mk('@scope/app', 'Scoped App'));
    marketplace.registerPlugin(mk('@scope/dep', 'Scoped Dep'));
    marketplace.registerPluginVersion('@scope/app', {
      version: '1.0.0',
      publishedAt: '2026-01-01T00:00:00Z',
      dependencies: [{ name: '@scope/dep', version: '*' }],
    });
    marketplace.registerPluginVersion('@scope/dep', {
      version: '1.0.0',
      publishedAt: '2026-01-01T00:00:00Z',
    });

    const result = await marketplace.installFromMarket('@scope/app');
    expect(result.success).toBe(true);
    expect(result.warnings).toEqual([]);
    expect(result.resolvedDependencies).toEqual([
      { name: '@scope/dep', version: '1.0.0' },
    ]);
  });
});
