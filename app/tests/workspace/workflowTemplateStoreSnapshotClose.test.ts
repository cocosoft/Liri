/**
 * WorkflowTemplateStore.close 清理同步快照缓存回归（issue #2516）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkflowTemplateStore } from '../../src/workspace/WorkflowTemplateStore';
import type { WorkflowTemplate } from '../../src/workspace/types';

function template(id: string): WorkflowTemplate {
  return {
    id,
    name: '模板',
    description: '',
    category: 'custom',
    steps: [{ id: 'a', name: 'A', description: 'A', type: 'auto' }],
    author: 'user',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('WorkflowTemplateStore.close 快照缓存（issue #2516）', () => {
  it('close 后 listSync 返回空；重开后重新 list 恢复正常', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-store-snapshot-close-'));
    const store = new WorkflowTemplateStore(
      join(dir, `templates-${randomUUID().slice(0, 6)}.db`)
    );
    try {
      await store.init();
      await store.upsert(template('user_a'));
      await store.list();
      expect(store.listSync().map((t) => t.id)).toEqual(['user_a']);

      store.close();
      expect(store.listSync()).toEqual([]);

      await store.init();
      // doInit 会从 DB 预热当前 owner 的新鲜快照（非关闭前旧缓存）
      expect(store.listSync().map((t) => t.id)).toEqual(['user_a']);
      expect((await store.list()).map((t) => t.id)).toEqual(['user_a']);
      expect(store.listSync().map((t) => t.id)).toEqual(['user_a']);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
