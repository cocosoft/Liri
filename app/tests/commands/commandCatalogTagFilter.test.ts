/**
 * #1911：CommandCatalog.searchCommands 的 tags 过滤选项。
 */
import { describe, expect, it } from 'bun:test';
import { CommandCatalog } from '../../src/commands/framework/CommandCatalog';
import type { Command } from '../../src/commands/types/index';

function cmd(name: string, tags?: string[]): Command {
  return {
    type: 'action',
    name,
    description: `${name} cmd`,
    loadedFrom: 'builtin',
    ...(tags ? { tags } : {}),
  };
}

describe('#1911 CommandCatalog tags 过滤', () => {
  const catalog = new CommandCatalog();
  catalog.syncCommands([
    cmd('git', ['git', 'dev']),
    cmd('files', ['file']),
    cmd('plain'),
  ]);

  it('匹配标签仅返回对应命令；无匹配返回 []', () => {
    expect(
      catalog.searchCommands({ query: '', tags: ['git'] }).map((c) => c.name)
    ).toEqual(['git']);
    expect(catalog.searchCommands({ query: '', tags: ['不存在'] })).toEqual([]);
  });

  it('tags 为空/省略不限制；与其他过滤 AND 组合', () => {
    expect(catalog.searchCommands({ query: '', tags: [] })).toHaveLength(3);
    expect(catalog.searchCommands({ query: '' })).toHaveLength(3);
    expect(
      catalog
        .searchCommands({ query: 'files', tags: ['file'] })
        .map((c) => c.name)
    ).toEqual(['files']);
    expect(catalog.searchCommands({ query: 'files', tags: ['git'] })).toEqual(
      []
    );
  });

  it('syncCommands 更新后不残留旧标签', () => {
    const next = new CommandCatalog();
    next.syncCommands([cmd('git', ['git'])]);
    next.syncCommands([cmd('git', ['file'])]);
    expect(next.searchCommands({ query: '', tags: ['git'] })).toEqual([]);
    expect(
      next.searchCommands({ query: '', tags: ['file'] }).map((c) => c.name)
    ).toEqual(['git']);
  });
});
