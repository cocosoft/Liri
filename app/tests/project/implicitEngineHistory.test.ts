import { describe, it, expect, afterAll } from 'bun:test';
import { rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveDataDir, resolveDataSubDir } from '@openliri/infra/environment';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';
import { ImplicitEngineHook } from '@modules/project/ImplicitEngineHook';
import { createProjectHistoryStore } from '@modules/project/ProjectHistoryStore';

const root = join(
  tmpdir(),
  `implicit-history-test-${Date.now()}-${Math.random().toString(16).slice(2)}`
);
const projectId = `p-implicit-history-${Date.now()}-${Math.random().toString(16).slice(2)}`;

afterAll(() => {
  try {
    rmSync(root, { force: true, recursive: true });
    rmSync(join(resolveDataSubDir('history'), projectId), {
      force: true,
      recursive: true,
    });
    rmSync(join(resolveDataDir(), 'projects', projectId), {
      force: true,
      recursive: true,
    });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('ImplicitEngineHook.persist — 历史只记录实际新增上下文', () => {
  it('同消息包含已存在旧上下文与新上下文时，历史只写新增项', async () => {
    const store = new ProjectItemStore(projectId);
    try {
      await store.initialize();
      await store.upsert({
        id: 'ctx-old-goal',
        projectId,
        kind: 'context',
        type: 'goal',
        title: '旧目标',
        content: '旧目标',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
    } finally {
      await store.close().catch(() => {});
    }

    const result = await ImplicitEngineHook.persist(
      projectId,
      '范围：新范围\n项目目标：旧目标',
      root,
      's-hist'
    );

    expect(result.contexts).toBe(1);
    const historyEntries = createProjectHistoryStore(projectId)
      .read()
      .filter((e) => e.sessionId === 's-hist' && e.type === 'context_change');
    expect(historyEntries).toHaveLength(1);
    expect(historyEntries[0].detail).toBe('新范围');
  });
});
