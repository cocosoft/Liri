/**
 * WorkflowTemplateStore 坏 steps 元素行跳过回归（issue #2569）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Database } from '@openliri/infra/external';
import { WorkflowTemplateStore } from '../../src/workspace/WorkflowTemplateStore';
import type { WorkflowTemplate } from '../../src/workspace/types';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

function validTemplate(id: string): WorkflowTemplate {
  return {
    id,
    name: 'ok',
    description: '',
    category: 'custom',
    steps: [
      { id: 'a', name: 'A', description: 'A', type: 'auto', tool: 'grep' },
    ],
    author: 'user',
    isPublic: false,
    usageCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('WorkflowTemplateStore 坏 steps 元素（issue #2569）', () => {
  it('steps 含 null/原始值元素的行被跳过，不影响其他模板', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-store-corrupt-steps-'));
    dirs.push(dir);
    const dbPath = join(dir, `templates-${randomUUID().slice(0, 6)}.db`);
    const store = new WorkflowTemplateStore(dbPath);
    await store.init();
    await store.upsert(validTemplate('user_ok'));
    store.close();

    const db = await new Promise<Database>((resolve, reject) => {
      const opened = new Database(dbPath, (err: Error | null) =>
        err ? reject(err) : resolve(opened)
      );
    });
    await new Promise<void>((resolve, reject) => {
      db.run(
        `INSERT INTO workflow_templates
          (id, owner_key, name, description, category, steps, author, is_public, usage_count, created_at, updated_at, tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          'user_bad',
          'local:local',
          'bad',
          '',
          'custom',
          '[null]',
          'user',
          0,
          0,
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z',
          '[]',
        ],
        (err: Error | null) => (err ? reject(err) : resolve())
      );
    });
    db.close();

    const reopened = new WorkflowTemplateStore(dbPath);
    try {
      await reopened.init();
      const list = await reopened.list();
      expect(list.map((t) => t.id)).toEqual(['user_ok']);
    } finally {
      reopened.close();
    }
  });
});
