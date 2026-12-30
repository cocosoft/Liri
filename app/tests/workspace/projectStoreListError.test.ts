/**
 * ProjectStore.list 目录级读取失败不再静默空数组回归（issue #2550）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../../src/workspace/ProjectStore';
import { WorkItemStore } from '../../src/workspace/WorkItemStore';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄释放滞后交给系统清理
    }
  }
});

describe('ProjectStore.list 目录错误（issue #2550）', () => {
  it('storeDir 是普通文件时明确抛错，不返回空数组', () => {
    const liriDir = mkdtempSync(join(tmpdir(), 'proj-list-error-'));
    dirs.push(liriDir);
    writeFileSync(join(liriDir, 'projects'), 'not-a-directory', 'utf-8');
    const store = new ProjectStore(liriDir, new WorkItemStore(liriDir));

    expect(() => store.list()).toThrow();
  });

  it('正常空目录仍返回空数组', () => {
    const liriDir = mkdtempSync(join(tmpdir(), 'proj-list-empty-'));
    dirs.push(liriDir);
    const store = new ProjectStore(liriDir, new WorkItemStore(liriDir));
    expect(store.list()).toEqual([]);
  });
});
