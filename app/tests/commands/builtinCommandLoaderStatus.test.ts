/**
 * BuiltinCommandLoader 重载状态重建回归（issue #2541）。
 */
import { describe, expect, it } from 'bun:test';
import { BuiltinCommandLoader } from '../../src/commands/loader/CommandLoader';

describe('BuiltinCommandLoader 重载状态（issue #2541）', () => {
  it('重载后清理历史失败/陈旧 loaded 状态', async () => {
    const loader = new BuiltinCommandLoader();
    await loader.loadCommands();
    const internals = loader as unknown as {
      loadErrors: Map<string, string>;
      loadedCommands: Map<string, unknown>;
    };

    internals.loadErrors.set('demo', 'old-error');
    internals.loadedCommands.delete('demo');
    internals.loadedCommands.set('ghost', {} as never);
    internals.loadErrors.set('ghost', 'ghost-error');

    await loader.loadCommands();

    const status = loader.getLoadStatus();
    expect(status.failed).toEqual([]);
    expect(status.loaded).toContain('demo');
    expect(status.loaded).not.toContain('ghost');
    expect(loader.isCommandLoaded('demo')).toBe(true);
    expect(loader.isCommandLoaded('ghost')).toBe(false);
  });
});
