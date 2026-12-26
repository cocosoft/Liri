/**
 * 任务板 HTTP 动作端到端（WF-BMK-6）：
 * 创建 → claim → complete → reopen 走 kanban 工具单点语义；
 * expectedRevision 失配 → 409 team_task_stale_revision；路由 `/v1/kanban/:id/<action>` 可达。
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';

interface CardRow {
  id: string;
  title: string;
  description: string;
  columnId: string;
  priority: string;
  tags: string[];
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  blockedBy: string[];
  writeScopes: string[];
  revision: number;
  ownerAgentId?: string;
  ownerName?: string;
  teamId?: string;
  deletedAt?: number;
}

const rows = new Map<string, CardRow>();

const taskOps = {
  listKanbanCards: async (options?: { includeDeleted?: boolean }) =>
    Array.from(rows.values()).filter(
      (card) =>
        options?.includeDeleted === true ||
        card.deletedAt === undefined ||
        card.deletedAt === null
    ),
  saveKanbanCard: async (card: Partial<CardRow> & { id: string }) => {
    const existing = rows.get(card.id);
    if (existing) {
      const next = {
        ...existing,
        ...card,
        revision: Math.max(
          existing.revision + 1,
          typeof card.revision === 'number' ? card.revision : 1
        ),
      } as CardRow;
      rows.set(card.id, {
        ...next,
        ...(next.deletedAt === null ? { deletedAt: undefined } : {}),
      });
      return;
    }
    rows.set(card.id, {
      id: card.id,
      title: card.title ?? '',
      description: card.description ?? '',
      columnId: card.columnId ?? 'todo',
      priority: card.priority ?? 'medium',
      tags: card.tags ?? [],
      sortOrder: card.sortOrder ?? 0,
      createdAt: 1,
      updatedAt: 1,
      blockedBy: card.blockedBy ?? [],
      writeScopes: card.writeScopes ?? [],
      revision: 1,
      ...(card.ownerAgentId ? { ownerAgentId: card.ownerAgentId } : {}),
      ...(card.ownerName ? { ownerName: card.ownerName } : {}),
      ...(card.teamId ? { teamId: card.teamId } : {}),
    });
  },
  deleteKanbanCard: async (id: string) => {
    const existing = rows.get(id);
    if (
      existing &&
      (existing.deletedAt === undefined || existing.deletedAt === null)
    ) {
      rows.set(id, {
        ...existing,
        deletedAt: Date.now(),
        revision: existing.revision + 1,
      });
    }
  },
  moveKanbanCard: async (id: string, columnId: string, sortOrder: number) => {
    const existing = rows.get(id);
    if (existing) {
      rows.set(id, {
        ...existing,
        columnId,
        sortOrder,
        revision: existing.revision + 1,
      });
    }
  },
  updateKanbanCardIfRevision: async (
    card: Partial<CardRow> & { id: string },
    expectedRevision: number
  ) => {
    const existing = rows.get(card.id);
    if (
      !existing ||
      (existing.deletedAt !== undefined && existing.deletedAt !== null) ||
      existing.revision !== expectedRevision
    ) {
      return false;
    }
    const next = {
      ...existing,
      ...card,
      revision: expectedRevision + 1,
      updatedAt: Date.now(),
    } as CardRow;
    rows.set(card.id, {
      ...next,
      ...(next.deletedAt === null ? { deletedAt: undefined } : {}),
    });
    return true;
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getTaskOpsPort: async () => taskOps,
} as never);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

const { handleKanbanCreate, handleKanbanTaskAction } =
  await import('../../src/infrastructure/http/handlers/kanban-handlers');
const { dispatchPlanFlowRoutes } =
  await import('../../src/infrastructure/http/handlers/routes/plan-flow-routes');

function makeReq(
  method: string,
  url: string,
  body?: unknown
): http.IncomingMessage {
  const text = body === undefined ? '' : JSON.stringify(body);
  return {
    method,
    url,
    headers: {},
    on(event: string, cb: (chunk?: Buffer) => void) {
      if (event === 'data' && text) cb(Buffer.from(text));
      if (event === 'end') cb();
      return this;
    },
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
  };
}

describe('kanban HTTP 动作（claim/complete/release/reopen）', () => {
  test('create → claim → complete → reopen；CAS 失配 409', async () => {
    rows.clear();
    const created = makeRes();
    await handleKanbanCreate(
      makeReq('POST', '/v1/kanban', {
        title: '建库',
        priority: 'high',
        teamId: 'team-1',
      }),
      created.res
    );
    const createdRes = created.read();
    expect(createdRes.status).toBe(200);
    const cardId = createdRes.body.id as string;
    expect(cardId).toBeTruthy();
    expect(createdRes.body.status).toBe('pending');

    const claim = makeRes();
    await handleKanbanTaskAction(
      makeReq('POST', `/v1/kanban/${cardId}/claim`, { expectedRevision: 1 }),
      claim.res,
      cardId,
      'claim'
    );
    const claimRes = claim.read();
    expect(claimRes.status).toBe(200);
    const claimed = claimRes.body.card as Record<string, unknown>;
    expect(claimed.status).toBe('in_progress');
    expect(claimed.ownerAgentId).toBe('local-board');

    const stale = makeRes();
    await handleKanbanTaskAction(
      makeReq('POST', `/v1/kanban/${cardId}/complete`, {
        expectedRevision: 1,
      }),
      stale.res,
      cardId,
      'complete'
    );
    const staleRes = stale.read();
    expect(staleRes.status).toBe(409);
    expect((staleRes.body.error as { code?: string }).code).toBe(
      'team_task_stale_revision'
    );

    const complete = makeRes();
    await handleKanbanTaskAction(
      makeReq('POST', `/v1/kanban/${cardId}/complete`, {
        expectedRevision: 2,
      }),
      complete.res,
      cardId,
      'complete'
    );
    expect(complete.read().status).toBe(200);
    expect((complete.read().body.card as Record<string, unknown>).status).toBe(
      'completed'
    );

    const reopen = makeRes();
    await handleKanbanTaskAction(
      makeReq('POST', `/v1/kanban/${cardId}/reopen`, {
        expectedRevision: 3,
      }),
      reopen.res,
      cardId,
      'reopen'
    );
    expect(reopen.read().status).toBe(200);
    const reopened = reopen.read().body.card as Record<string, unknown>;
    expect(reopened.status).toBe('pending');
    expect(reopened.columnId).toBe('todo');
  });

  test('路由：POST /v1/kanban/:id/claim 命中动作端点', async () => {
    rows.clear();
    const created = makeRes();
    await handleKanbanCreate(
      makeReq('POST', '/v1/kanban', { title: '路由测试' }),
      created.res
    );
    const cardId = created.read().body.id as string;

    const out = makeRes();
    const matched = await dispatchPlanFlowRoutes(
      makeReq('POST', `/v1/kanban/${cardId}/claim`, { expectedRevision: 1 }),
      out.res,
      `/v1/kanban/${cardId}/claim`,
      () => {},
      {} as HandlerCtx
    );
    expect(matched).toBe(true);
    const res = out.read();
    expect(res.status).toBe(200);
    expect((res.body.card as Record<string, unknown>).status).toBe(
      'in_progress'
    );
  });
});
