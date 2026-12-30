/**
 * BuiltinCommandLoader 别名查询一致性回归（issue #2539）。
 */
import { describe, expect, it } from 'bun:test';
import { BuiltinCommandLoader } from '../../src/commands/loader/CommandLoader';

describe('BuiltinCommandLoader 别名查询（issue #2539）', () => {
  it('getLoadedCommand/isCommandLoaded 支持声明别名', async () => {
    const loader = new BuiltinCommandLoader();
    await loader.loadCommands();

    const demo = loader.getLoadedCommand('demo');
    expect(demo).toBeDefined();
    expect(demo?.aliases).toContain('preview');
    expect(loader.getLoadedCommand('preview')).toBe(demo);
    expect(loader.isCommandLoaded('preview')).toBe(true);
    expect(loader.getLoadedCommand('preview')).toBe(
      loader.getLoadedCommand('example')
    );
    expect(loader.isCommandLoaded('definitely-not-a-command')).toBe(false);
  });
});
