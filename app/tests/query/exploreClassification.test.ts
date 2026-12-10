/**
 * 2026-12-07（会话 `session_mxd9pwvi7a66313739`）：探索/产出分类回归。
 *
 * 旧口径：探索预算只统计 web/skill/tool_search；`bash` 无条件算"产出型"
 * ⇒ 222 次只读 shell + 256 次 file_read 完全绕过探索预算/疲劳。
 * 新口径：本地检索计入探索；只读 shell 属探索、写/执行 shell 才算产出。
 */
import { describe, expect, it } from 'bun:test';

import {
  countCompletedTodos,
  isExploreCall,
  isProductiveCall,
} from '@modules/query/ReActLoop';

function call(name: string, input: Record<string, unknown> = {}) {
  return { id: 'c1', name, input };
}

describe('探索/产出分类（2026-12-07）', () => {
  it('本地检索工具计入探索', () => {
    for (const name of ['file_read', 'grep', 'glob']) {
      expect({ name, explore: isExploreCall(call(name)) }).toEqual({
        name,
        explore: true,
      });
    }
  });

  it('外部抓取工具仍计入探索', () => {
    expect(isExploreCall(call('web_fetch', { url: 'https://x' }))).toBe(true);
    expect(isExploreCall(call('web_search', { query: 'x' }))).toBe(true);
  });

  it('只读 shell ⇒ 探索，不算产出', () => {
    const readOnly = call('bash', { command: 'ls -la' });
    expect(isExploreCall(readOnly)).toBe(true);
    expect(isProductiveCall(readOnly)).toBe(false);
  });

  it('写/执行 shell ⇒ 不算探索，算产出', () => {
    const write = call('bash', { command: 'mkdir out' });
    expect(isExploreCall(write)).toBe(false);
    expect(isProductiveCall(write)).toBe(true);
  });

  it('写文件仍是产出型（不因新分类被误判为探索）', () => {
    const write = call('file_write', { file_path: 'a.txt', content: 'x' });
    expect(isProductiveCall(write)).toBe(true);
    expect(isExploreCall(write)).toBe(false);
  });

  // 2026-12-10（真机 `session_mxhlesj1a944eadb81`）：`todo_write` 本身**不**直接算产出
  // （防"刷 todo"绕过疲劳守卫）；只有 completed 条目数增加（弱信号）才算进展。
  it('todo_write 不计入 PRODUCTIVE_TOOLS，但 completed 增加可作弱信号', () => {
    expect(isProductiveCall(call('todo_write', { todos: [] }))).toBe(false);
    expect(
      countCompletedTodos(
        call('todo_write', {
          todos: [
            { id: 1, status: 'completed' },
            { id: 2, status: 'in_progress' },
          ],
        })
      )
    ).toBe(1);
    expect(countCompletedTodos(call('todo_write', {}))).toBe(0);
  });
});
