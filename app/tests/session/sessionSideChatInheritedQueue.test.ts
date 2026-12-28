import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import {
  deriveSessionInputQueue,
  SESSION_INPUT_STATUS,
} from '@modules/session/kernel/SessionInputQueue';
import { seedKernelFork } from '@modules/session/kernel/SessionFork';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { forkSessionFrom } from '@modules/session/gateway/forkSession';
import {
  buildSideChatQueueCleanupEvents,
  type SideChatQueueCleanupEvent,
} from '@modules/session/gateway/sideChatPolicy';
import { resetSessionLineage } from '@modules/session/lineage/sessionLineage';
import type { LiriEvent } from '@modules/session/types/events';
import type { UnifiedSession } from '@modules/session/types/UnifiedSession';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sidechat-queue-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  resetSessionLineage();
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's1'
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

function queuedInputEvent(
  seq: number,
  inputId = 'q1',
  sessionId = 's1'
): LiriEvent {
  return ev(
    seq,
    'context/steering',
    {
      text: 'parent queued input',
      message: 'parent queued input',
      source: 'user',
      inputId,
      status: 'queued',
      createdAt: 1,
    },
    sessionId
  );
}

describe('sidechat 继承输入队列清理（Issue #63）', () => {
  test('buildSideChatQueueCleanupEvents 仅取消 queued 输入，追加后不再 queued', () => {
    const events = [
      ev(1, 'turn/start', { turn: 1 }),
      queuedInputEvent(2, 'q1'),
      ev(3, 'context/steering', {
        text: 'already admitted',
        message: 'already admitted',
        source: 'user',
        inputId: 'q0',
        status: 'admitted',
        createdAt: 1,
      }),
      ev(4, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    const cleanup = buildSideChatQueueCleanupEvents(events);
    expect(cleanup).toHaveLength(1);
    expect(cleanup[0]).toMatchObject({
      type: 'context/steering',
      data: {
        inputId: 'q1',
        status: SESSION_INPUT_STATUS.canceled,
        text: 'parent queued input',
      },
    });

    const withCleanup = [
      ...events,
      ...cleanup.map(
        (item, index) =>
          ({
            ...item,
            seq: 100 + index,
            time: 1700000001000 + index,
            sessionId: 's1',
          }) as LiriEvent
      ),
    ];
    const queued = deriveSessionInputQueue(withCleanup).filter(
      (item) => item.status === SESSION_INPUT_STATUS.queued
    );
    expect(queued).toEqual([]);
  });

  test('legacy fork sideChat 复制后追加取消事件，普通 fork 不清理', async () => {
    const root = newRoot();
    const hash = 'default';
    mkdirSync(join(root, hash, 's1'), { recursive: true });
    const sourceLog = new EventLogStorage('s1', hash, root);
    await sourceLog.append(ev(0, 'turn/start', { turn: 1 }));
    await sourceLog.append(queuedInputEvent(0, 'q1'));
    await sourceLog.append(
      ev(0, 'turn/end', { turn: 1, finishReason: 'stop' })
    );

    let childId = 'child-1';
    const deps = {
      getSession: async (id: string) =>
        id === 's1'
          ? ({ id: 's1', metadata: {} } as UnifiedSession)
          : ({ id, metadata: {} } as UnifiedSession),
      createSession: async (params: {
        id?: string;
        metadata?: Record<string, unknown>;
      }) => {
        const id = params.id ?? childId;
        mkdirSync(join(root, hash, id), { recursive: true });
        return {
          id,
          metadata: { ...(params.metadata ?? {}) },
        } as unknown as UnifiedSession;
      },
      deleteSession: async (id: string) => {
        rmSync(join(root, hash, id), { recursive: true, force: true });
      },
      storageBasePath: join(root, hash),
    };

    const side = await forkSessionFrom(
      's1',
      { childId: 'child-side', sideChat: true },
      deps
    );
    expect(side.success).toBe(true);
    const childLog = new EventLogStorage('child-side', hash, root);
    const childEvents = await childLog.read({
      fromSeq: 1,
      toSeq: 1000,
      limit: 10000,
    });
    expect(
      deriveSessionInputQueue(childEvents).filter(
        (item) => item.status === SESSION_INPUT_STATUS.queued
      )
    ).toEqual([]);
    expect(
      childEvents.some(
        (e) =>
          e.type === 'context/steering' &&
          (e.data as Record<string, unknown>)['inputId'] === 'q1' &&
          (e.data as Record<string, unknown>)['status'] === 'canceled'
      )
    ).toBe(true);

    const normal = await forkSessionFrom(
      's1',
      { childId: 'child-normal' },
      deps
    );
    expect(normal.success).toBe(true);
    const normalLog = new EventLogStorage('child-normal', hash, root);
    const normalEvents = await normalLog.read({
      fromSeq: 1,
      toSeq: 1000,
      limit: 10000,
    });
    expect(
      deriveSessionInputQueue(normalEvents).filter(
        (item) => item.status === SESSION_INPUT_STATUS.queued
      )
    ).toHaveLength(1);
  });

  test('seedKernelFork 追加 postSeedEvents 且 copied 只计前缀', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(root);
    const prefix = [
      ev(1, 'turn/start', { turn: 1 }),
      queuedInputEvent(2, 'q1'),
      ev(3, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    const cleanup = buildSideChatQueueCleanupEvents(prefix);
    const postSeedEvents: SideChatQueueCleanupEvent[] = cleanup;
    const seed = await seedKernelFork(
      port,
      's-child',
      prefix,
      [],
      postSeedEvents
    );
    expect(seed).toEqual({ ok: true, copied: 3 });
    const reader = await port.openReadOnly('s-child');
    const events: LiriEvent[] = [];
    for await (const event of reader.readAll()) events.push(event);
    await reader.close();
    expect(events).toHaveLength(4);
    expect(events[3]).toMatchObject({
      type: 'context/steering',
      sessionId: 's-child',
      data: { inputId: 'q1', status: 'canceled' },
    });
  });
});
