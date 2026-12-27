import { describe, expect, it } from 'bun:test';

import { EffectScope } from '@openliri/infra/utils/EffectScope';
import { ToolScopeManager } from '@modules/tool/ToolScopeManager.js';

describe('ToolScopeManager 嵌套作用域恢复', () => {
  it('内层结束后恢复外层作用域，外层结束后清空', async () => {
    const manager = new ToolScopeManager();
    const outer = manager.startToolScope('nested-session');
    const inner = manager.startToolScope('nested-session');
    let disposed = 0;
    inner.onDispose(() => {
      disposed += 1;
    });

    expect(manager.getCurrentToolScope()).toBe(inner);

    await manager.endToolScope(inner);
    expect(disposed).toBe(1);
    expect(manager.getCurrentToolScope()).toBe(outer);

    await manager.endToolScope(outer);
    expect(manager.getCurrentToolScope()).toBeUndefined();
  });

  it('连续顶层作用域结束后恢复 undefined', async () => {
    const manager = new ToolScopeManager();
    const first = manager.startToolScope('top-session');
    expect(manager.getCurrentToolScope()).toBe(first);
    await manager.endToolScope(first);
    expect(manager.getCurrentToolScope()).toBeUndefined();

    const second = manager.startToolScope('top-session');
    expect(manager.getCurrentToolScope()).toBe(second);
    await manager.endToolScope(second);
    expect(manager.getCurrentToolScope()).toBeUndefined();
  });

  it('未知 scope 结束时不清空当前作用域', async () => {
    const manager = new ToolScopeManager();
    const active = manager.startToolScope('active-session');
    const foreign = new EffectScope();
    try {
      await manager.endToolScope(foreign);
      expect(manager.getCurrentToolScope()).toBe(active);
    } finally {
      await manager.endToolScope(active);
      await foreign.dispose();
    }
  });
});
