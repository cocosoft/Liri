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
});
