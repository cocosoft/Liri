/**
 * 团队任务板 SQLite 持久化（Phase 2 Task 2-1）：
 * 字段往返 / CAS 并发认领唯一成功 / 墓碑软删除 / 租户 owner_key 隔离。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope.js';
import { SqliteTaskStore } from '../../src/tasks/db/SqliteTaskStore.js';

const dirs: string[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-team-board-'));
  dirs.push(dir);
  return join(dir, 'tasks.db');
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const U1 = { tenantId: 't1', userId: 'u1', roles: [] };
const U2 = { tenantId: 't1', userId: 'u2', roles: [] };

describe('团队任务板：SqliteTaskStore 持久化', () => {
  it('字段往返：blockedBy/revision/writeScopes/teamId/owner 持久化且重开可读', async () => {
    const dbPath = tempDb();
    const store = new SqliteTaskStore(dbPath);
    await store.init();
    await runWithPrincipal(U1, () =>
      store.saveKanbanCard({
        id: 'kb_1',
        title: '建库',
        description: 'desc',
        columnId: 'todo',
        priority: 'high',
        tags: ['team'],
        blockedBy: [],
        writeScopes: ['src/db'],
        teamId: 'team-1',
        revision: 1,
      })
    );
    await runWithPrincipal(U1, () =>
      store.saveKanbanCard({
        id: 'kb_2',
        title: '迁移',
        columnId: 'todo',
        blockedBy: ['kb_1'],
        writeScopes: ['src/db'],
        teamId: 'team-1',
      })
    );
    await store.close();

    const reopened = new SqliteTaskStore(dbPath);
    await reopened.init();
    const cards = (await runWithPrincipal(U1, () =>
      reopened.loadKanbanCards()
    )) as Array<Record<string, unknown>>;
    expect(cards).toHaveLength(2);
    const second = cards.find((c) => c.id === 'kb_2')!;
    expect(second).toMatchObject({
      blockedBy: ['kb_1'],
      revision: 1,
      writeScopes: ['src/db'],
      teamId: 'team-1',
    });
    await reopened.close();
  });

  it('CAS：并发认领（同 expectedRevision）只有一个成功；过期 revision 拒绝', async () => {
    const store = new SqliteTaskStore(tempDb());
    await store.init();
    await runWithPrincipal(U1, () =>
      store.saveKanbanCard({
        id: 'kb_claim',
        title: '并发认领',
        columnId: 'todo',
        revision: 1,
      })
    );
    const base = {
      id: 'kb_claim',
      title: '并发认领',
      columnId: 'in_progress',
      revision: 2,
      ownerAgentId: 'agent-a',
      ownerName: 'Alice',
    };
    const results = await runWithPrincipal(U1, () =>
      Promise.all([
        store.updateKanbanCardIfRevision(
          { ...base, ownerAgentId: 'agent-a', ownerName: 'Alice' },
          1
        ),
        store.updateKanbanCardIfRevision(
          { ...base, ownerAgentId: 'agent-b', ownerName: 'Bob' },
          1
        ),
      ])
    );
    expect(results.filter(Boolean)).toHaveLength(1);

    const stale = await runWithPrincipal(U1, () =>
      store.updateKanbanCardIfRevision(
        { ...base, ownerAgentId: 'agent-c', ownerName: 'Carol' },
        1
      )
    );
    expect(stale).toBe(false);
    const cards = (await runWithPrincipal(U1, () =>
      store.loadKanbanCards()
    )) as Array<Record<string, unknown>>;
    expect(cards[0]?.revision).toBe(2);
    await store.close();
  });

  it('墓碑：delete 软删除后活动列表不可见，includeDeleted 可见且 revision 前进', async () => {
    const store = new SqliteTaskStore(tempDb());
    await store.init();
    await runWithPrincipal(U1, () =>
      store.saveKanbanCard({ id: 'kb_del', title: '待删', revision: 1 })
    );
    await runWithPrincipal(U1, () => store.deleteKanbanCard('kb_del'));

    const active = (await runWithPrincipal(U1, () =>
      store.loadKanbanCards()
    )) as unknown[];
    expect(active).toHaveLength(0);
    const all = (await runWithPrincipal(U1, () =>
      store.loadKanbanCards({ includeDeleted: true })
    )) as Array<Record<string, unknown>>;
    expect(all).toHaveLength(1);
    expect(typeof all[0]?.deletedAt).toBe('number');
    expect(all[0]?.revision).toBe(2);
    await store.close();
  });

  it('租户隔离：不同 owner_key 互不可见', async () => {
    const store = new SqliteTaskStore(tempDb());
    await store.init();
    await runWithPrincipal(U1, () =>
      store.saveKanbanCard({ id: 'kb_owner', title: 'u1 的任务' })
    );
    const forU2 = (await runWithPrincipal(U2, () =>
      store.loadKanbanCards()
    )) as unknown[];
    expect(forU2).toHaveLength(0);
    const forU1 = (await runWithPrincipal(U1, () =>
      store.loadKanbanCards()
    )) as unknown[];
    expect(forU1).toHaveLength(1);
    await store.close();
  });
});
