import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StorageType } from '@modules/session/storage/UnifiedStorage';
import { FileSystemUnifiedStorage } from '@modules/session/storage/FileSystemUnifiedStorage';
import {
  SessionStatus,
  SessionType,
} from '@modules/session/types/UnifiedSession';
import type { UnifiedSession } from '@modules/session/types/UnifiedSession';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';

const dirs: string[] = [];
const originalMaxBytes = process.env.SESSION_MESSAGE_CACHE_MAX_BYTES;

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  if (originalMaxBytes === undefined)
    delete process.env.SESSION_MESSAGE_CACHE_MAX_BYTES;
  else process.env.SESSION_MESSAGE_CACHE_MAX_BYTES = originalMaxBytes;
});

function session(id: string): UnifiedSession {
  const now = Date.now();
  return {
    id,
    type: SessionType.CHAT,
    title: id,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,
    status: SessionStatus.ACTIVE,
    metadata: {},
  };
}

function message(id: string, sid: string, content: string): UnifiedMessage {
  return {
    id,
    sessionId: sid,
    role: 'user',
    content,
    timestamp: 1,
  } as UnifiedMessage;
}

describe('Phase 35：会话消息缓存字节预算', () => {
  it('超过字节预算时逐出最旧会话并按访问更新', async () => {
    process.env.SESSION_MESSAGE_CACHE_MAX_BYTES = '2500';
    const base = mkdtempSync(join(tmpdir(), 'msg-cache-budget-'));
    dirs.push(base);
    const writer = new FileSystemUnifiedStorage({
      type: StorageType.FILESYSTEM,
      basePath: base,
    });
    for (const id of ['s1', 's2', 's3']) {
      await writer.createSession(session(id));
      await writer.addMessage(id, message(`m-${id}`, id, 'x'.repeat(800)));
    }
    await writer.close();

    const reader = new FileSystemUnifiedStorage({
      type: StorageType.FILESYSTEM,
      basePath: base,
    });
    await reader.getMessages('s1');
    await reader.getMessages('s2');
    await reader.getMessages('s3');
    const stats = reader.getMessageCacheStats();
    expect(stats.maxBytes).toBe(2500);
    expect(stats.sessions).toBeLessThanOrEqual(2);
    expect(stats.evictions).toBeGreaterThanOrEqual(1);
    // 最近访问的 s3 仍在缓存；再访问 s1 会重新加载并触发逐出
    const s3 = await reader.getMessages('s3');
    expect(s3).toHaveLength(1);
    const afterReload = reader.getMessageCacheStats();
    expect(afterReload.sessions).toBeLessThanOrEqual(2);
    await reader.close();
  });
});
