/**
 * Issue #1400：ScopedKnowledgeGraph 初始化失败后可重试。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeGraph } from '@openliri/knowledge/graph/KnowledgeGraph';
import { ScopedKnowledgeGraph } from '@openliri/knowledge/graph/ScopedKnowledgeGraph';

let home: string;
let previousOverride: string | null;
let scoped: ScopedKnowledgeGraph | null = null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-scoped-graph-retry-'));
  setUserDataDirOverride(home);
});

afterEach(async () => {
  if (scoped) {
    await scoped.close();
    scoped = null;
  }
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('ScopedKnowledgeGraph 初始化失败重试', () => {
  it('首次 init 失败后 pending 清理，后续 init 可成功', async () => {
    const originalInit = KnowledgeGraph.prototype.init;
    let calls = 0;
    const spy = spyOn(KnowledgeGraph.prototype, 'init').mockImplementation(
      function (this: KnowledgeGraph) {
        calls++;
        if (calls === 1) return Promise.reject(new Error('boom'));
        return originalInit.call(this);
      }
    );
    try {
      scoped = new ScopedKnowledgeGraph();
      await expect(scoped.init()).rejects.toThrow('boom');
      await expect(scoped.init()).resolves.toBeUndefined();
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });
});
