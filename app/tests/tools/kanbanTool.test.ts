// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Q-18（2026-10-23）：`kanban` 由影子工具 `rewrite` 后接线的回归锁。
 *
 * 锁定四点：
 * ① **数据源唯一** —— 读写经 `getTaskOpsPort()`（SQLite `kanban_cards`），不再有进程内 Map；
 * ② 列 / 优先级 **fail-closed** 校验（非法值明确报错，不静默修正）；
 * ③ `update` 是**合并**（`saveKanbanCard` 整行 upsert ⇒ 未提供字段不能被清空）；
 * ④ 工具声明：本地写（风险 `write`）、参数面只保留卡片 CRUD。
 */
import { describe, expect, it } from 'bun:test';

import {
  CARD_PRIORITIES,
  KanbanTool,
  KANBAN_COLUMNS,
  normalizeColumn,
  normalizePriority,
  type KanbanCard,
  type KanbanPort,
} from '@openliri/tool-task';
import { deriveToolRiskClass } from '../../src/tools/toolRiskClass';

/** 内存替身：模拟端口（仅测试用，生产走 SQLite）；支持 CAS / 墓碑 / 新任务板字段 */
function makePort(initial: KanbanCard[] = []): {
  port: KanbanPort;
  cards: Map<string, KanbanCard>;
} {
  const cards = new Map<string, KanbanCard>(
    initial.map((c) => [
      c.id,
      {
        ...c,
        blockedBy: c.blockedBy ?? [],
        writeScopes: c.writeScopes ?? [],
        revision: c.revision ?? 1,
      },
    ])
  );
  const port: KanbanPort = {
    listKanbanCards: async (options) =>
      Array.from(cards.values()).filter(
        (c) => options?.includeDeleted === true || c.deletedAt === undefined
      ),
    saveKanbanCard: async (card) => {
      const existing = cards.get(card.id);
      if (existing) {
        cards.set(card.id, {
          ...existing,
          ...(card as Partial<KanbanCard>),
          assignee:
            card.assignee === null
              ? undefined
              : (card.assignee ?? existing.assignee),
          revision:
            card.revision !== undefined &&
            card.revision > (existing.revision ?? 1)
              ? card.revision
              : (existing.revision ?? 1) + 1,
        } as KanbanCard);
        return;
      }
      cards.set(card.id, {
        id: card.id,
        title: card.title,
        description: card.description ?? '',
        columnId: card.columnId ?? 'todo',
        priority: card.priority ?? 'medium',
        tags: card.tags ?? [],
        sortOrder: card.sortOrder ?? 0,
        createdAt: 1,
        updatedAt: 1,
        blockedBy: card.blockedBy ?? [],
        writeScopes: card.writeScopes ?? [],
        revision: card.revision ?? 1,
        ...(card.assignee ? { assignee: card.assignee } : {}),
        ...(card.ownerAgentId ? { ownerAgentId: card.ownerAgentId } : {}),
        ...(card.ownerName ? { ownerName: card.ownerName } : {}),
        ...(card.teamId ? { teamId: card.teamId } : {}),
        ...(card.deletedAt ? { deletedAt: card.deletedAt } : {}),
      });
    },
    deleteKanbanCard: async (id) => {
      const existing = cards.get(id);
      if (existing && existing.deletedAt === undefined) {
        cards.set(id, {
          ...existing,
          deletedAt: Date.now(),
          revision: (existing.revision ?? 1) + 1,
        });
      }
    },
    moveKanbanCard: async (id, columnId, sortOrder) => {
      const existing = cards.get(id);
      if (existing) {
        cards.set(id, {
          ...existing,
          columnId,
          sortOrder,
          revision: (existing.revision ?? 1) + 1,
        });
      }
    },
    updateKanbanCardIfRevision: async (card, expectedRevision) => {
      const existing = cards.get(card.id);
      if (
        !existing ||
        existing.deletedAt !== undefined ||
        (existing.revision ?? 1) !== expectedRevision
      ) {
        return false;
      }
      cards.set(card.id, {
        id: card.id,
        title: card.title,
        description: card.description ?? '',
        columnId: card.columnId ?? 'todo',
        assignee: card.assignee ?? undefined,
        priority: card.priority ?? 'medium',
        tags: card.tags ?? [],
        sortOrder: card.sortOrder ?? existing.sortOrder,
        createdAt: existing.createdAt,
        updatedAt: Date.now(),
        blockedBy: card.blockedBy ?? [],
        writeScopes: card.writeScopes ?? [],
        revision: expectedRevision + 1,
        ...(card.ownerAgentId ? { ownerAgentId: card.ownerAgentId } : {}),
        ...(card.ownerName ? { ownerName: card.ownerName } : {}),
        ...(card.teamId ? { teamId: card.teamId } : {}),
        ...(card.deletedAt ? { deletedAt: card.deletedAt } : {}),
      });
      return true;
    },
  };
  return { port, cards };
}

const ALICE = {
  agentId: 'agent-a',
  agentType: 'researcher',
  sessionId: 's-1',
} as never;
const BOB = {
  agentId: 'agent-b',
  agentType: 'coder',
  sessionId: 's-2',
} as never;

const CARD: KanbanCard = {
  id: 'kb_1',
  title: 'Ship Q-18',
  description: 'desc',
  columnId: 'todo',
  assignee: 'me',
  priority: 'medium',
  tags: ['a'],
  sortOrder: 1,
  createdAt: 1,
  updatedAt: 1,
};

describe('kanban：列 / 优先级校验（fail-closed）', () => {
  it('列白名单与客户端一致；缺省 todo；非法 ⇒ 报错', () => {
    expect([...KANBAN_COLUMNS]).toEqual([
      'backlog',
      'todo',
      'in_progress',
      'done',
    ]);
    expect(normalizeColumn(undefined)).toEqual({ ok: true, columnId: 'todo' });
    expect(normalizeColumn('done')).toEqual({ ok: true, columnId: 'done' });

    const bad = normalizeColumn('archived');
    expect(bad.ok).toBe(false);
  });

  it('优先级三档；缺省 medium；非法 ⇒ 报错', () => {
    expect([...CARD_PRIORITIES]).toEqual(['low', 'medium', 'high']);
    expect(normalizePriority(undefined)).toEqual({
      ok: true,
      priority: 'medium',
    });
    expect(normalizePriority('unknown').ok).toBe(false);
  });
});

describe('kanban：卡片 CRUD 走端口（无内存 Map）', () => {
  it('create：写入端口，列/优先级取默认值', async () => {
    const { port, cards } = makePort();
    const tool = new KanbanTool(port);

    const result = await tool.execute(
      { action: 'create', title: 'New card' },
      {} as never
    );

    expect(result.success).toBe(true);
    const created = Array.from(cards.values());
    expect(created).toHaveLength(1);
    expect(created[0]?.title).toBe('New card');
    expect(created[0]?.columnId).toBe('todo');
    expect(created[0]?.priority).toBe('medium');
  });

  it('list：可选 columnId 过滤', async () => {
    const { port } = makePort([
      CARD,
      { ...CARD, id: 'kb_2', columnId: 'done' },
    ]);
    const tool = new KanbanTool(port);

    const all = await tool.execute({ action: 'list' }, {} as never);
    expect((all.data as { total: number }).total).toBe(2);

    const done = await tool.execute(
      { action: 'list', columnId: 'done' },
      {} as never
    );
    expect(
      (done.data as { cards: KanbanCard[] }).cards.map((c) => c.id)
    ).toEqual(['kb_2']);
  });

  it('update：合并旧值（未提供字段不被清空）', async () => {
    const { port, cards } = makePort([CARD]);
    const tool = new KanbanTool(port);

    const result = await tool.execute(
      { action: 'update', cardId: 'kb_1', title: 'Renamed' },
      {} as never
    );

    expect(result.success).toBe(true);
    const updated = cards.get('kb_1');
    expect(updated?.title).toBe('Renamed');
    expect(updated?.description).toBe('desc');
    expect(updated?.assignee).toBe('me');
    expect(updated?.tags).toEqual(['a']);
  });

  it('move / delete：走端口并保留错误语义（卡不存在 ⇒ 失败）', async () => {
    const { port, cards } = makePort([CARD]);
    const tool = new KanbanTool(port);

    const moved = await tool.execute(
      { action: 'move', cardId: 'kb_1', columnId: 'in_progress' },
      {} as never
    );
    expect(moved.success).toBe(true);
    expect(cards.get('kb_1')?.columnId).toBe('in_progress');

    const deleted = await tool.execute(
      { action: 'delete', cardId: 'kb_1' },
      {} as never
    );
    expect(deleted.success).toBe(true);
    // Phase 2 Task 2-1：delete 改为墓碑软删除（活动列表不可见，但保留记录）
    expect(cards.get('kb_1')?.deletedAt).toBeDefined();
    const active = await tool.execute({ action: 'list' }, {} as never);
    expect((active.data as { total: number }).total).toBe(0);
    const withDeleted = await tool.execute(
      { action: 'list', includeDeleted: true },
      {} as never
    );
    expect((withDeleted.data as { total: number }).total).toBe(1);

    const missing = await tool.execute(
      { action: 'delete', cardId: 'kb_1' },
      {} as never
    );
    expect(missing.success).toBe(false);
  });

  it('非法列 / 缺 title ⇒ 失败且不落库', async () => {
    const { port, cards } = makePort();
    const tool = new KanbanTool(port);

    const badColumn = await tool.execute(
      { action: 'create', title: 'x', columnId: 'nope' },
      {} as never
    );
    expect(badColumn.success).toBe(false);

    const noTitle = await tool.execute({ action: 'create' }, {} as never);
    expect(noTitle.success).toBe(false);
    expect(cards.size).toBe(0);
  });
});

describe('kanban：团队共享任务板语义（Phase 2 Task 2-1）', () => {
  it('DAG：被阻塞任务不可认领，前置完成后 ready 并可认领', async () => {
    const tool = new KanbanTool(makePort().port);
    const createdA = await tool.execute(
      { action: 'create', title: '前置 A' },
      {} as never
    );
    const aId = (createdA.data as { cardId: string }).cardId;
    const createdB = await tool.execute(
      { action: 'create', title: '后续 B', blockedBy: [aId] },
      {} as never
    );
    const bId = (createdB.data as { cardId: string }).cardId;

    const bView = await tool.execute(
      { action: 'get', cardId: bId },
      {} as never
    );
    expect((bView.data as { card: { ready: boolean } }).card.ready).toBe(false);

    const blocked = await tool.execute({ action: 'claim', cardId: bId }, ALICE);
    expect(blocked.success).toBe(false);
    expect(blocked.error).toContain('TEAM_TASK_BLOCKED');

    expect(
      (await tool.execute({ action: 'claim', cardId: aId }, ALICE)).success
    ).toBe(true);
    expect(
      (await tool.execute({ action: 'complete', cardId: aId }, ALICE)).success
    ).toBe(true);

    const readyView = await tool.execute(
      { action: 'get', cardId: bId },
      {} as never
    );
    expect((readyView.data as { card: { ready: boolean } }).card.ready).toBe(
      true
    );
    const claimed = await tool.execute({ action: 'claim', cardId: bId }, ALICE);
    expect(claimed.success).toBe(true);
    expect(claimed.data as unknown).toMatchObject({
      card: { status: 'in_progress', ownerAgentId: 'agent-a' },
    });
  });

  it('DAG：悬空依赖与成环引用均拒绝（fail-closed）', async () => {
    const tool = new KanbanTool(makePort().port);
    const dangling = await tool.execute(
      { action: 'create', title: 'X', blockedBy: ['missing'] },
      {} as never
    );
    expect(dangling.success).toBe(false);
    expect(dangling.error).toContain('TEAM_TASK_DEPENDENCY_INVALID');

    const a = await tool.execute({ action: 'create', title: 'A' }, {} as never);
    const b = await tool.execute({ action: 'create', title: 'B' }, {} as never);
    const aId = (a.data as { cardId: string }).cardId;
    const bId = (b.data as { cardId: string }).cardId;

    expect(
      (
        await tool.execute(
          { action: 'update', cardId: bId, blockedBy: [aId] },
          {} as never
        )
      ).success
    ).toBe(true);
    const cyclic = await tool.execute(
      { action: 'update', cardId: aId, blockedBy: [bId] },
      {} as never
    );
    expect(cyclic.success).toBe(false);
    expect(cyclic.error).toContain('TEAM_TASK_DEPENDENCY_INVALID');
  });

  it('CAS：expectedRevision 失配拒绝；并发认领只有一个成功', async () => {
    const tool = new KanbanTool(makePort().port);
    const created = await tool.execute(
      { action: 'create', title: '并发任务' },
      {} as never
    );
    const id = (created.data as { cardId: string }).cardId;

    const stale = await tool.execute(
      { action: 'update', cardId: id, title: 'x', expectedRevision: 99 },
      {} as never
    );
    expect(stale.success).toBe(false);
    expect(stale.error).toContain('TEAM_TASK_STALE_REVISION');

    const results = await Promise.all([
      tool.execute({ action: 'claim', cardId: id, expectedRevision: 1 }, ALICE),
      tool.execute({ action: 'claim', cardId: id, expectedRevision: 1 }, BOB),
    ]);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    const failed = results.find((r) => !r.success);
    expect(failed?.error).toContain('TEAM_TASK_');
  });

  it('认领/完成/释放/重开 + 调用者身份与 owner 校验', async () => {
    const tool = new KanbanTool(makePort().port);
    const created = await tool.execute(
      { action: 'create', title: '生命周期', teamId: 'team-1' },
      {} as never
    );
    const id = (created.data as { cardId: string }).cardId;

    const noIdentity = await tool.execute(
      { action: 'claim', cardId: id },
      {} as never
    );
    expect(noIdentity.success).toBe(false);
    expect(noIdentity.error).toContain('TEAM_TASK_IDENTITY_REQUIRED');

    expect(
      (await tool.execute({ action: 'claim', cardId: id }, ALICE)).success
    ).toBe(true);
    // 无身份写团队任务被拒（teamId 存在）
    const teamUpdateNoIdentity = await tool.execute(
      { action: 'update', cardId: id, title: 'hack' },
      {} as never
    );
    expect(teamUpdateNoIdentity.success).toBe(false);
    expect(teamUpdateNoIdentity.error).toContain('TEAM_TASK_IDENTITY_REQUIRED');
    // 非 owner 不能完成
    const wrongOwner = await tool.execute(
      { action: 'complete', cardId: id },
      BOB
    );
    expect(wrongOwner.success).toBe(false);
    expect(wrongOwner.error).toContain('TEAM_TASK_NOT_OWNER');

    const released = await tool.execute(
      { action: 'release', cardId: id },
      ALICE
    );
    expect(released.success).toBe(true);
    expect(released.data as unknown).toMatchObject({
      card: { status: 'pending' },
    });
    expect(
      (released.data as { card: { ownerAgentId?: string } }).card.ownerAgentId
    ).toBeUndefined();

    expect(
      (await tool.execute({ action: 'claim', cardId: id }, ALICE)).success
    ).toBe(true);
    const completed = await tool.execute(
      { action: 'complete', cardId: id },
      ALICE
    );
    expect(completed.success).toBe(true);
    expect(completed.data as unknown).toMatchObject({
      card: { status: 'completed' },
    });

    const reopenByOther = await tool.execute(
      { action: 'reopen', cardId: id },
      BOB
    );
    expect(reopenByOther.success).toBe(false);
    const reopened = await tool.execute(
      { action: 'reopen', cardId: id },
      ALICE
    );
    expect(reopened.success).toBe(true);
    expect(reopened.data as unknown).toMatchObject({
      card: { status: 'pending' },
    });
  });

  it('writeScopes 仅告警不阻断', async () => {
    const tool = new KanbanTool(makePort().port);
    const created = await tool.execute(
      {
        action: 'create',
        title: 'scope',
        writeScopes: ['src/a.ts', '/abs/path'],
      },
      {} as never
    );
    const card = (created.data as { card: { writeScopeWarnings: string[] } })
      .card;
    expect(card.writeScopeWarnings.join(';')).toContain('工作区相对路径');
  });
});

describe('kanban：工具声明', () => {
  it('本地写（风险 write）；动作面包含任务板操作', () => {
    const tool = new KanbanTool(makePort().port);

    expect(deriveToolRiskClass(tool, {})).toBe('write');
    expect(tool.getInfo().riskClass).toBe('write');
    expect(tool.params.map((p) => p.name)).toEqual([
      'action',
      'cardId',
      'title',
      'description',
      'columnId',
      'priority',
      'assignee',
      'tags',
      'blockedBy',
      'writeScopes',
      'teamId',
      'expectedRevision',
      'status',
      'owner',
      'includeDeleted',
      'readyOnly',
    ]);
    expect(tool.params[0]?.enum).toEqual([
      'list',
      'get',
      'create',
      'update',
      'move',
      'delete',
      'claim',
      'complete',
      'release',
      'reopen',
    ]);
  });
});
