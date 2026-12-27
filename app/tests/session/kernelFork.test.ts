/**
 * 新内核 fork 规划/种子复制与网关 fork 接线测试（对齐 DSH 精确前缀 fork）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import {
  planKernelFork,
  seedKernelFork,
} from '@modules/session/kernel/SessionFork';
import { forkSessionFrom } from '@modules/session/gateway/forkSession';
import {
  getSessionParent,
  resetSessionLineage,
} from '@modules/session/lineage/sessionLineage';
import type { LiriEvent } from '@modules/session/types/events';
import type { UnifiedSession } from '@modules/session/types/UnifiedSession';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-fork-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  resetSessionLineage();
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-src'
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

const closedTurnEvents: LiriEvent[] = [
  ev(1, 'turn/start', { turn: 1 }),
  ev(2, 'user/message', { content: 'hello', messageId: 'u1' }),
  ev(3, 'assistant/text', { content: 'answer', messageId: 'a1' }),
  ev(4, 'turn/end', { turn: 1, finishReason: 'stop' }),
  ev(5, 'turn/start', { turn: 2 }),
  ev(6, 'user/message', { content: 'second', messageId: 'u2' }),
  ev(7, 'turn/end', { turn: 2, finishReason: 'stop' }),
];

describe('新内核 fork（W4 对齐 DSH）', () => {
  test('planKernelFork：默认 tail / 显式 boundary / truncateBeforeMessageId', () => {
    expect(planKernelFork(closedTurnEvents)).toMatchObject({
      ok: true,
      boundary: 7,
      tailSeq: 7,
    });
    const explicit = planKernelFork(closedTurnEvents, { boundary: 4 });
    expect(explicit).toMatchObject({ ok: true, boundary: 4 });
    if (explicit.ok) expect(explicit.prefixEvents).toHaveLength(4);

    const beforeSecond = planKernelFork(closedTurnEvents, {
      truncateBeforeMessageId: 'u2',
    });
    expect(beforeSecond).toMatchObject({ ok: true, boundary: 4 });

    expect(planKernelFork(closedTurnEvents, { boundary: 0 })).toMatchObject({
      ok: false,
    });
    expect(planKernelFork(closedTurnEvents, { boundary: 99 })).toMatchObject({
      ok: false,
    });
    expect(
      planKernelFork(closedTurnEvents, {
        truncateBeforeMessageId: 'missing',
      })
    ).toMatchObject({ ok: false });
  });

  test('planKernelFork：边界落在未闭合 turn 内成功并生成 closer', () => {
    const events = closedTurnEvents.slice(0, 5);
    const plan = planKernelFork(events, { boundary: 5 });
    expect(plan).toMatchObject({
      ok: true,
      boundary: 5,
      tailSeq: 5,
    });
    if (!plan.ok) throw new Error('expected ok');
    expect(plan.prefixEvents).toHaveLength(5);
    expect(plan.syntheticClosers).toEqual([
      { type: 'turn/end', data: { turn: 2, finishReason: 'canceled' } },
    ]);
  });

  test('seedKernelFork：带 syntheticClosers 写入子会话并闭合未完成 turn', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(root);
    const plan = planKernelFork(closedTurnEvents.slice(0, 5), {
      boundary: 5,
    });
    if (!plan.ok) throw new Error('expected ok');
    const seed = await seedKernelFork(
      port,
      's-open-child',
      plan.prefixEvents,
      plan.syntheticClosers
    );
    expect(seed).toEqual({ ok: true, copied: 5 });
    const reader = await port.openReadOnly('s-open-child');
    const events: LiriEvent[] = [];
    for await (const event of reader.readAll()) events.push(event);
    await reader.close();
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(events[5]).toMatchObject({
      type: 'turn/end',
      sessionId: 's-open-child',
      data: { turn: 2, finishReason: 'canceled' },
    });
  });

  test('seedKernelFork：前缀写入子会话、seq 连续、sessionId 重写，重复 seed 拒绝', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(root);
    const prefix = closedTurnEvents.slice(0, 4);
    const seed = await seedKernelFork(port, 's-child', prefix);
    expect(seed).toEqual({ ok: true, copied: 4 });

    const reader = await port.openReadOnly('s-child');
    const events: LiriEvent[] = [];
    for await (const event of reader.readAll()) events.push(event);
    await reader.close();
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(events.every((e) => e.sessionId === 's-child')).toBe(true);
    expect(events[1].type).toBe('user/message');
    expect(events[1].data).toMatchObject({
      content: 'hello',
      messageId: 'u1',
    });

    const second = await seedKernelFork(port, 's-child', prefix);
    expect(second.ok).toBe(false);
    expect(second.error).toContain('already has kernel events');
  });

  test('forkSessionFrom：内核源走内核种子复制、失败可回滚、血缘登记后置', async () => {
    const source: UnifiedSession = {
      id: 's-src',
      type: 'chat',
      createdAt: 1,
      updatedAt: 1,
      lastActivityAt: 1,
      status: 'active',
      metadata: {
        projectId: 'proj-1',
        workspaceId: 'ws-1',
        workspacePath: 'E:\\proj',
        moduleType: 'project',
        workspaceStrict: true,
        workspaceRoots: ['E:\\proj', 'E:\\extra'],
        attachments: [
          {
            type: 'file',
            identityKey: 'shared',
            payload: { path: 'doc.md' },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      },
    } as UnifiedSession;
    let childSession: UnifiedSession | null = null;
    let childEvents: LiriEvent[] = [];
    let deleted = 0;
    const deps = {
      getSession: async (id: string) => (id === 's-src' ? source : null),
      createSession: async (params: {
        id?: string;
        title?: string;
        metadata?: Record<string, unknown>;
      }) => {
        childSession = {
          ...source,
          id: params.id ?? 'child-random',
          title: params.title,
          metadata: { ...(params.metadata ?? {}) },
        } as UnifiedSession;
        return childSession;
      },
      deleteSession: async () => {
        deleted += 1;
      },
      kernelFork: {
        isKernelSession: async (id: string) => id === 's-src',
        readEvents: async (id: string) => {
          if (id === 's-src') return closedTurnEvents;
          return id === childSession?.id ? childEvents : null;
        },
        seedFork: async ({
          childId,
          events,
          syntheticClosers,
        }: {
          sourceId: string;
          childId: string;
          events: readonly LiriEvent[];
          syntheticClosers?: readonly {
            type: 'turn/end';
            data: { turn: number; finishReason: 'canceled' };
          }[];
        }) => {
          let seq = 0;
          const copiedEvents = events.map((event) => {
            seq += 1;
            return { ...event, seq, sessionId: childId };
          });
          for (const closer of syntheticClosers ?? []) {
            seq += 1;
            copiedEvents.push({
              type: closer.type,
              seq,
              time: 1700000000000 + seq,
              sessionId: childId,
              schemaVersion: 1,
              data: closer.data,
            } as LiriEvent);
          }
          childEvents = copiedEvents;
          return { ok: true, copied: events.length };
        },
        deleteFork: async () => {
          childEvents = [];
        },
      },
    };

    const result = await forkSessionFrom(
      's-src',
      { childId: 's-child', childTitle: '分支' },
      deps
    );
    expect(result.success).toBe(true);
    expect(result.boundary).toBe(7);
    expect(result.copied).toBe(7);
    expect((childSession as UnifiedSession | null)?.metadata).toMatchObject({
      parentSessionId: 's-src',
      seedLength: 7,
      projectId: 'proj-1',
      workspaceId: 'ws-1',
      workspacePath: 'E:\\proj',
      moduleType: 'project',
      workspaceStrict: true,
      workspaceRoots: ['E:\\proj', 'E:\\extra'],
      titleStage: 'manual',
      titleLocked: true,
      attachments: [
        expect.objectContaining({
          type: 'file',
          identityKey: 'shared',
          payload: { path: 'doc.md' },
        }),
      ],
    });
    expect(childEvents).toHaveLength(7);
    expect(childEvents.every((e) => e.sessionId === 's-child')).toBe(true);
    expect(getSessionParent('s-child')).toBe('s-src');
    expect(deleted).toBe(0);

    // 边界落在未闭合 turn 内：成功 fork，子会话补 turn/end closer
    const openEvents = closedTurnEvents.slice(0, 5);
    const openDeps = {
      ...deps,
      kernelFork: {
        ...deps.kernelFork,
        readEvents: async (id: string) =>
          id === 's-src' ? openEvents : childEvents,
      },
    };
    childSession = null;
    const open = await forkSessionFrom(
      's-src',
      { childId: 's-open', boundary: 5 },
      openDeps
    );
    expect(open.success).toBe(true);
    expect(open.boundary).toBe(5);
    expect(open.copied).toBe(5);
    expect(childSession).not.toBeNull();
    expect(getSessionParent('s-open')).toBe('s-src');
    expect(childEvents.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(childEvents[5]).toMatchObject({
      type: 'turn/end',
      sessionId: 's-open',
      data: { turn: 2, finishReason: 'canceled' },
    });

    // sidechat：仅显式请求时写 sideChat 标记，普通 fork 不写
    expect(
      'sideChat' in ((childSession as UnifiedSession | null)?.metadata ?? {})
    ).toBe(false);
    childSession = null;
    const side = await forkSessionFrom(
      's-src',
      { childId: 's-side', sideChat: true },
      deps
    );
    expect(side.success).toBe(true);
    expect((childSession as UnifiedSession | null)?.metadata).toMatchObject({
      parentSessionId: 's-src',
      sideChat: true,
    });
    expect(getSessionParent('s-side')).toBe('s-src');
  });
});
