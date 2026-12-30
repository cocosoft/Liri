/**
 * IndexManager.appendLog action 白名单回归（issue #2227）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IndexManager } from '@openliri/knowledge/IndexManager';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-index-log-action-'));
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统清理
  }
});

describe('IndexManager action 白名单（issue #2227）', () => {
  it('非法 action 不写 log.md，合法 action 正常写入', async () => {
    const index = new IndexManager(root);
    await index.appendLog({
      timestamp: Date.now(),
      action: 'drop' as never,
      source: 's',
      pages: [],
    });
    expect(existsSync(join(root, 'log.md'))).toBe(false);

    for (const action of ['compile', 'update', 'delete', 'lint'] as const) {
      await index.appendLog({
        timestamp: Date.now(),
        action,
        source: action,
        pages: ['p.md'],
      });
    }
    const log = readFileSync(join(root, 'log.md'), 'utf-8');
    expect(log).toContain('编译');
    expect(log).toContain('更新');
    expect(log).toContain('删除');
    expect(log).toContain('检查');
    expect(log).not.toContain('drop');
  });
});
