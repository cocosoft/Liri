import { describe, expect, it, spyOn } from 'bun:test';

import { CommandCompletionManager } from '../../src/commands/completion/CommandCompletionManager';
import { CommandRegistry } from '../../src/commands/registry/CommandRegistry';
import { commandCatalog } from '@modules/commands';
import type { Command } from '../../src/commands/types/index';

describe('CommandCompletionManager 注入注册表的热门/收藏补全', () => {
  it('getHotCommands / getFavoriteCommands 从注入 registry 查找命令', () => {
    const name = `__injected_hot_test_${Date.now()}`;
    const registry = new CommandRegistry();
    const command: Command = {
      type: 'action',
      name,
      description: 'injected registry description',
      loadedFrom: 'builtin',
    };
    expect(registry.register(command)).toBe(true);

    const hotSpy = spyOn(commandCatalog, 'getMostUsedCommands').mockReturnValue(
      [
        {
          name,
          invokeCount: 3,
          lastUsed: 1,
          avgDuration: 5,
          favorite: false,
        },
      ]
    );
    const favoriteSpy = spyOn(commandCatalog, 'getFavorites').mockReturnValue([
      {
        name,
        invokeCount: 3,
        lastUsed: 1,
        avgDuration: 5,
        favorite: true,
      },
    ]);

    try {
      const completion = new CommandCompletionManager(registry);

      const hot = completion.getHotCommands();
      expect(hot).toHaveLength(1);
      expect(hot[0]?.value).toBe(`/${name}`);
      expect(hot[0]?.description).toContain('injected registry description');
      expect(hot[0]?.description).toContain('3 次');

      const favorites = completion.getFavoriteCommands();
      expect(favorites).toHaveLength(1);
      expect(favorites[0]?.value).toBe(`/${name}`);
      expect(favorites[0]?.description).toBe('injected registry description');
    } finally {
      hotSpy.mockRestore();
      favoriteSpy.mockRestore();
    }
  });
});
