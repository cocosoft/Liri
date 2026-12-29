import { describe, expect, it } from 'bun:test';

import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';

function sync(catalog: CommandCatalog, names: string[]): void {
  catalog.syncCommands(
    names.map((name) => ({
      type: 'action',
      name,
      description: name,
      loadedFrom: 'builtin',
    })) as never[]
  );
}

describe('CommandCatalog 引用隔离', () => {
  it('修改 getUsageStats 返回对象不影响内部收藏与统计', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['help']);
    catalog.toggleFavorite('help');

    const stats = catalog.getUsageStats();
    expect(stats[0]?.favorite).toBe(true);
    stats[0].favorite = false;
    stats[0].invokeCount = 99;

    expect(catalog.getFavorites()).toHaveLength(1);
    expect(catalog.getFavorites()[0]?.name).toBe('help');
    expect(catalog.getUsageStats()[0]?.favorite).toBe(true);
    expect(catalog.getUsageStats()[0]?.invokeCount).toBe(0);
  });

  it('修改 getCategory/getCategories 返回分类不影响内部目录', () => {
    const catalog = new CommandCatalog();
    const base = catalog.getCategory('基础操作');
    expect(base).toBeDefined();

    base!.commands.push('injected');
    base!.name = 'hacked';
    base!.subcategories?.push({
      name: '注入分类',
      description: '',
      icon: '',
      commands: ['injected-sub'],
    });

    const again = catalog.getCategory('基础操作');
    expect(again?.name).toBe('基础操作');
    expect(again?.commands).not.toContain('injected');
    expect(again?.subcategories?.some((s) => s.name === '注入分类')).toBe(
      false
    );

    const first = catalog.getCategories()[0];
    first.commands.push('injected-top');
    expect(catalog.getCategory('基础操作')?.commands).not.toContain(
      'injected-top'
    );
  });

  it('registerRelated 入参与 getRelated 返回值隔离', () => {
    const catalog = new CommandCatalog();
    const related = ['status'];
    catalog.registerRelated('help', related);
    related.push('injected');

    expect(catalog.getRelated('help')).toEqual(['status']);
    catalog.getRelated('help').push('mutated');
    expect(catalog.getRelated('help')).toEqual(['status']);
    expect(catalog.getRelated('missing')).toEqual([]);
  });

  it('正常查询内容与排序保持正确', () => {
    const catalog = new CommandCatalog();
    sync(catalog, ['a', 'b']);
    catalog.recordInvocation('a', 10);
    catalog.recordInvocation('b', 5);
    catalog.recordInvocation('b', 5);

    expect(catalog.getUsageStats().map((s) => s.name)).toEqual(['b', 'a']);
    expect(catalog.getCategories().length).toBeGreaterThan(0);
  });
});
