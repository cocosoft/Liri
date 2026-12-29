/**
 * #1966：EnhancedCommandHistory.getNavigationState 深拷贝隔离。
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { EnhancedCommandHistory } from '../../src/commands/history/EnhancedCommandHistory';

describe('#1966 导航状态引用隔离', () => {
  it('修改返回 state 的 filteredHistory 条目不影响内部导航', () => {
    const h = new EnhancedCommandHistory(
      join(tmpdir(), `enh-nav-${randomUUID().slice(0, 8)}.json`),
      10
    );
    h.addHistory('help', '', true);
    h.startNavigation();
    const state = h.getNavigationState();
    state.filteredHistory.length = 0;
    state.filteredHistory.push({
      command: 'injected',
      args: '',
      timestamp: 1,
      success: true,
    });
    expect(h.getPreviousCommand()).toBe('help');
  });

  it('修改返回条目字段不影响内部导航', () => {
    const h = new EnhancedCommandHistory(
      join(tmpdir(), `enh-nav2-${randomUUID().slice(0, 8)}.json`),
      10
    );
    h.addHistory('help', '', true);
    h.startNavigation();
    const state = h.getNavigationState();
    if (state.filteredHistory[0]) {
      state.filteredHistory[0].command = 'hacked';
    }
    expect(h.getPreviousCommand()).toBe('help');
  });
});
