/**
 * Issue #1600：IndexManager.appendLog 入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IndexManager } from '@openliri/knowledge/IndexManager';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-index-log-guard-'));
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('IndexManager appendLog 守卫', () => {
  it('非法 entry/timestamp/pages 不抛错；合法日志不回归', async () => {
    const index = new IndexManager(root);
    await expect(index.appendLog(null as never)).resolves.toBeUndefined();
    await expect(
      index.appendLog({
        timestamp: Number.NaN,
        action: 'update',
        source: 's',
        pages: [],
      } as never)
    ).resolves.toBeUndefined();
    await expect(
      index.appendLog({
        timestamp: Date.now(),
        action: 'update',
        source: 's',
        pages: 'x' as never,
      } as never)
    ).resolves.toBeUndefined();

    await index.appendLog({
      timestamp: Date.now(),
      action: 'update',
      source: 'src',
      pages: ['p1', 'p2'],
      detail: 'd',
    });
    const log = readFileSync(join(root, 'log.md'), 'utf-8');
    expect(log).toContain('src');
    expect(log).toContain('p1, p2');
    expect(log).toContain('d');
  });
});
