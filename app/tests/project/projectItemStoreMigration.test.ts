import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';
import { Database } from '@openliri/infra/external';

const dataDir = mkdtempSync(join(tmpdir(), 'project-item-migration-'));
const projectId = `p-mig-${Date.now()}`;
const projectDir = join(dataDir, 'projects', projectId);

afterAll(() => {
  try {
    rmSync(dataDir, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('ProjectItemStore — 存量库补 domain 列', () => {
  it('旧表无 domain 列时 initialize 幂等补列并支持 upsert/list', async () => {
    const pid = `p-old-schema-${Date.now()}`;
    const dir = join(dataDir, 'projects', pid);
    mkdirSync(dir, { recursive: true });
    const raw = new Database(join(dir, 'items.db'));
    await new Promise<void>((resolve, reject) => {
      raw.run(
        `CREATE TABLE project_items (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('context', 'artifact')),
          type TEXT,
          title TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          summary TEXT,
          session_id TEXT,
          message_id TEXT,
          work_item_id TEXT,
          assignment_id TEXT,
          ref_ids TEXT,
          phase TEXT,
          tags TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`,
        (err: Error | null) => (err ? reject(err) : resolve())
      );
    });
    raw.close();

    const store = new ProjectItemStore(pid, dataDir);
    try {
      await store.initialize();
      await store.upsert({
        id: 'c1',
        projectId: pid,
        kind: 'context',
        type: 'goal',
        domain: '旧库域',
        title: '目标',
        content: '目标',
        createdAt: '2026-12-27T00:00:00.000Z',
        updatedAt: '2026-12-27T00:00:00.000Z',
      });
      const items = await store.list('context');
      expect(items.find((i) => i.id === 'c1')?.domain).toBe('旧库域');
    } finally {
      await store.close();
    }
  });
});

describe('ProjectItemStore.migrateFromLegacy — legacy 数据完整性', () => {
  it('仅有 summaries.json 时 needsMigration 也识别并可迁移', async () => {
    const pid = `p-mig-sum-only-${Date.now()}`;
    const dir = join(dataDir, 'projects', pid);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'summaries.json'),
      JSON.stringify([
        {
          sessionId: 's2',
          summary: '仅摘要项目',
          createdAt: '2026-12-27T00:00:00.000Z',
        },
      ]),
      'utf8'
    );
    const store = new ProjectItemStore(pid, dataDir);
    expect(store.needsMigration()).toBe(true);
    try {
      await store.initialize();
      const result = await store.migrateFromLegacy();
      expect(result.migrated).toBe(1);
      const items = await store.list('context');
      expect(items).toHaveLength(1);
      expect(items[0].type).toBe('summary');
      expect(JSON.parse(items[0].content).summary).toBe('仅摘要项目');
    } finally {
      await store.close();
    }
  });

  it('按自定义 dataDir 迁移 rules/artifacts/summaries 且保留内容字段', async () => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, 'rules.md'),
      [
        '## 领域',
        '### [goal] 开发工具',
        '### [requirement] 支持导出',
        '- 普通约束',
      ].join('\n'),
      'utf8'
    );
    writeFileSync(
      join(projectDir, 'artifacts.json'),
      JSON.stringify([
        {
          id: 'a1',
          projectId,
          kind: 'output',
          title: '发票',
          content: 'E:\\out\\invoice.pdf',
          createdAt: '2026-12-27T00:00:00.000Z',
          sessionId: 's1',
          refId: 'm1',
          workItemId: 'w1',
          assignmentId: 'as1',
          requirementId: 'req_legacy01',
        },
        {
          id: 'a2',
          projectId,
          kind: 'output',
          title: '旧描述',
          description: 'desc content',
          createdAt: '2026-12-27T00:00:00.000Z',
        },
        {
          id: 'a3',
          projectId,
          kind: 'input',
          title: '会议纪要',
          content: '用户上传资料',
          createdAt: '2026-12-27T00:00:00.000Z',
        },
      ]),
      'utf8'
    );
    writeFileSync(
      join(projectDir, 'summaries.json'),
      JSON.stringify([
        {
          sessionId: 's1',
          summary: '阶段总结文本',
          messageCount: 2,
          createdAt: '2026-12-27T00:00:00.000Z',
          decision: '决定A',
        },
      ]),
      'utf8'
    );

    const store = new ProjectItemStore(projectId, dataDir);
    expect(store.needsMigration()).toBe(true);
    try {
      await store.initialize();
      const result = await store.migrateFromLegacy();
      expect(result.migrated).toBe(7);
    } finally {
      await store.close();
    }

    expect(existsSync(join(projectDir, 'rules.md.bak'))).toBe(true);
    expect(existsSync(join(projectDir, 'artifacts.json.bak'))).toBe(true);
    expect(existsSync(join(projectDir, 'summaries.json.bak'))).toBe(true);

    const verify = new ProjectItemStore(projectId, dataDir);
    try {
      await verify.initialize();
      const contexts = await verify.list('context');
      expect(
        contexts
          .filter((c) => c.type !== 'summary')
          .map((c) => [c.type, c.content, c.domain])
      ).toEqual([
        ['goal', '开发工具', '领域'],
        ['requirement', '支持导出', '领域'],
        ['constraint', '普通约束', '领域'],
      ]);
      const summaryItem = contexts.find((c) => c.type === 'summary');
      expect(summaryItem).toBeDefined();
      const parsedSummary = JSON.parse(summaryItem!.content) as {
        summary?: string;
        decision?: string;
      };
      expect(parsedSummary.summary).toBe('阶段总结文本');
      expect(parsedSummary.decision).toBe('决定A');

      const artifacts = await verify.list('artifact');
      const a1 = artifacts.find((a) => a.id === 'a1');
      expect(a1).toMatchObject({
        title: '发票',
        content: 'E:\\out\\invoice.pdf',
        sessionId: 's1',
        messageId: 'm1',
        workItemId: 'w1',
        assignmentId: 'as1',
        requirementId: 'req_legacy01',
        type: 'artifact',
      });
      const a2 = artifacts.find((a) => a.id === 'a2');
      expect(a2?.content).toBe('desc content');
      const a3 = artifacts.find((a) => a.id === 'a3');
      expect(a3).toMatchObject({
        title: '会议纪要',
        content: '用户上传资料',
        type: 'artifact_input',
      });
    } finally {
      await verify.close();
    }
  });
});
