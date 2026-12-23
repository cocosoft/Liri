/**
 * 对账/归档读取内核事件：
 * - ReconcileService 对内核承载会话读取内核事件（不读旧 events.jsonl）；
 * - SessionArchiver 归档打包内核事件日志（非旧日志）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { LiriEvent } from '@modules/session/types/events';
import {
  ReconcileService,
  setSessionGatewayKernelReadProvider,
} from '@modules/session';
import { deriveMessagesFromEvents } from '@modules/session/storage/EventMessageDeriver';
import { SessionArchiver } from '@modules/session/archive/SessionArchiver';
import type { UnifiedSession } from '@modules/session/types/UnifiedSession';
import {
  SessionStatus,
  SessionType,
} from '@modules/session/types/UnifiedSession';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-archive-reconcile-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  setSessionGatewayKernelReadProvider(null);
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

const events: LiriEvent[] = [
  {
    type: 'turn/start',
    seq: 1,
    time: 1000,
    sessionId: 's-arch',
    data: { turn: 1 },
    schemaVersion: 1,
  } as LiriEvent,
  {
    type: 'user/message',
    seq: 2,
    time: 1001,
    sessionId: 's-arch',
    data: { content: 'hi', messageId: 'u1' },
    schemaVersion: 1,
  } as LiriEvent,
  {
    type: 'assistant/text',
    seq: 3,
    time: 1002,
    sessionId: 's-arch',
    data: { content: 'ok', messageId: 'a1' },
    schemaVersion: 1,
  } as LiriEvent,
  {
    type: 'turn/end',
    seq: 4,
    time: 1003,
    sessionId: 's-arch',
    data: { turn: 1, finishReason: 'stop' },
    schemaVersion: 1,
  } as LiriEvent,
];

describe('对账与归档读取内核事件（W4）', () => {
  test('SessionArchiver 归档打包内核事件', async () => {
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-arch' ? events : null,
    }));
    const root = newRoot();
    const archiver = new SessionArchiver({ archiveRootDir: root });
    await archiver.initialize();
    const session: UnifiedSession = {
      id: 's-arch',
      type: SessionType.CHAT,
      title: 'Archive',
      createdAt: 100,
      updatedAt: 200,
      lastActivityAt: 200,
      status: SessionStatus.IDLE,
      metadata: {},
    };
    const result = await archiver.archiveSession({
      id: 's-arch',
      status: 'idle',
      messageCount: 0,
      totalTokens: 0,
      createdAt: 100,
      updatedAt: 200,
      lastActivityAt: 200,
      toUnifiedSession: () => session,
      toUnifiedMessages: () => [],
    });
    expect(result.success).toBe(true);
    const payload = JSON.parse(readFileSync(result.archivePath!, 'utf-8')) as {
      events?: string;
      metadata?: { eventCount?: number };
    };
    expect(payload.metadata?.eventCount).toBe(4);
    expect(payload.events?.trim().split('\n').length).toBe(4);
    expect(payload.events).toContain('assistant/text');
  });

  test('ReconcileService 读取内核事件而非旧日志', async () => {
    setSessionGatewayKernelReadProvider(() => ({
      readSessionEvents: async (sessionId) =>
        sessionId === 's-arch' ? events : null,
    }));
    const derived = deriveMessagesFromEvents(events, []).map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      timestamp: m.timestamp,
      blocks: m.blocks as Array<Record<string, unknown>> | undefined,
      lastEventSeq: m.lastEventSeq,
    }));
    const service = new ReconcileService({
      getEventLog: () => {
        throw new Error('should not read legacy log');
      },
      getProjections: async () => derived,
      getSessionMeta: async () => ({}),
    });
    const report = await service.reconcileSession('s-arch');
    expect(report.drifts.filter((d) => d.kind === 'event-missing')).toEqual([]);
  });
});
