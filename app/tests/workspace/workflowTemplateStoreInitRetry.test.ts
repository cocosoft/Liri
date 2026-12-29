/**
 * #1918：WorkflowTemplateStore.init 失败后不缓存 rejected promise，可重试恢复；
 * close 重置 initPromise，允许重新初始化。
 */
import { describe, expect, it } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { WorkflowTemplateStore } from '../../src/workspace/WorkflowTemplateStore';

describe('#1918 WorkflowTemplateStore init 失败重试', () => {
  it('首次打开失败后修复路径，第二次 init 成功', async () => {
    const dir = join(tmpdir(), `wf-store-retry-${randomUUID().slice(0, 8)}`);
    const blocker = join(dir, 'blocker');
    const dbPath = join(blocker, 'templates.db');
    mkdirSync(dir, { recursive: true });
    // 父路径是普通文件 ⇒ sqlite 打开失败；随后替换为目录再重试
    writeFileSync(blocker, 'not-a-directory', 'utf-8');
    const store = new WorkflowTemplateStore(dbPath);
    try {
      await expect(store.init()).rejects.toThrow();
      rmSync(blocker, { recursive: true, force: true });
      mkdirSync(blocker, { recursive: true });
      await store.init();
      expect(await store.list()).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('close 后可重新 init', async () => {
    const dir = join(tmpdir(), `wf-store-reinit-${randomUUID().slice(0, 8)}`);
    mkdirSync(dir, { recursive: true });
    const store = new WorkflowTemplateStore(join(dir, 'templates.db'));
    try {
      await store.init();
      store.close();
      await store.init();
      expect(await store.list()).toEqual([]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
