/**
 * 直接事件写者（模型输入快照）在提供统一 appendEventChecked 时走内核路由，
 * 不再绕过 canary 直写旧 EventLogStorage.append。
 */
import { describe, expect, test } from 'bun:test';
import type { EventLogStorage } from '@modules/session';
import type { LiriEvent } from '@modules/session/types/events';
import { RequestSnapshotService } from '../../src/chat/services/RequestSnapshotService';

describe('会话直接写入统一入口（内核 canary 路由）', () => {
  test('RequestSnapshotService 优先使用 appendEventChecked，不走旧 log.append', async () => {
    const calls: Array<{ sessionId: string; event: LiriEvent }> = [];
    const log = {
      exists: () => true,
      read: async () => [],
      append: async () => {
        throw new Error('should not write legacy log');
      },
    } as unknown as EventLogStorage;
    const service = new RequestSnapshotService(
      () => log,
      async (sessionId, event) => {
        calls.push({ sessionId, event });
        return { ok: true, tailSeq: 7 };
      }
    );

    await service.record('s-kernel', {
      sections: [{ name: 'system', content: 'prompt' }],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].sessionId).toBe('s-kernel');
    expect(calls[0].event.type).toBe('context/model-input');
  });

  test('RequestSnapshotService 索引重建优先读内核事件，二轮未变只写 refSeq', async () => {
    const kernelEvents: LiriEvent[] = [];
    let seq = 0;
    const append = async (sessionId: string, event: LiriEvent) => {
      seq += 1;
      kernelEvents.push({ ...event, seq, sessionId });
      return { ok: true, tailSeq: seq };
    };
    const reader = async () => kernelEvents;
    const legacyLog = {
      exists: () => true,
      read: async () => [],
      append: async () => {
        throw new Error('should not write legacy log');
      },
    } as unknown as EventLogStorage;
    const service1 = new RequestSnapshotService(
      () => legacyLog,
      append,
      reader
    );
    const input = { sections: [{ name: 'system', content: 'prompt' }] };
    await service1.record('s-snap', input);

    // 新实例从内核事件重建索引，同内容只落 refSeq
    const service2 = new RequestSnapshotService(
      () => legacyLog,
      append,
      reader
    );
    await service2.record('s-snap', input);
    expect(kernelEvents).toHaveLength(2);
    const second = kernelEvents[1].data as {
      sections?: Array<{ refSeq?: number; content?: string }>;
    };
    expect(second.sections?.[0]?.content).toBeUndefined();
    expect(second.sections?.[0]?.refSeq).toBe(1);
  });
});
