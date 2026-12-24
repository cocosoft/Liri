/**
 * P1-7：消息缓存按需加载并发单飞 + 淘汰不得淘汰写队列/加载中的会话。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FileSystemUnifiedStorage } from '@modules/session/storage/FileSystemUnifiedStorage';
import { StorageType } from '@modules/session/storage/UnifiedStorage';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

function setup(sessionId: string) {
  const base = mkdtempSync(join(tmpdir(), 'msg-cache-race-'));
  roots.push(base);
  const dir = join(base, sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'messages.jsonl'),
    JSON.stringify({
      id: 'm1',
      sessionId,
      role: 'user',
      content: 'hello',
      timestamp: 1,
    }) + '\n',
    'utf-8'
  );
  const storage = new FileSystemUnifiedStorage({
    type: StorageType.FILESYSTEM,
    basePath: base,
  });
  return { base, storage };
}

describe('FileSystemUnifiedStorage 消息缓存竞态（P1-7）', () => {
  it('并发首次 getMessages 只触发一次 loadMessages', async () => {
    const sessionId = 'race-sess';
    const { storage } = setup(sessionId);
    const internal = storage as unknown as {
      loadMessages: (id: string) => Promise<void>;
    };
    const orig = internal.loadMessages.bind(storage);
    let calls = 0;
    internal.loadMessages = async (id: string) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return orig(id);
    };

    await Promise.all([
      storage.getMessages(sessionId),
      storage.getMessages(sessionId),
      storage.getMessages(sessionId),
    ]);
    expect(calls).toBe(1);
  });

  it('写队列中的会话不被消息缓存淘汰（避免从空数组起步丢历史）', () => {
    const sessionId = 'pinned-sess';
    const { storage } = setup(sessionId);
    const internal = storage as unknown as {
      messages: Map<string, unknown[]>;
      messageAccessOrder: string[];
      writeQueues: Map<string, Promise<void>>;
      evictMessageCacheIfNeeded: () => void;
    };
    internal.messages.clear();
    internal.messages.set(sessionId, [{ id: 'm1' }]);
    internal.messageAccessOrder.length = 0;
    internal.messageAccessOrder.push(sessionId);
    for (let i = 0; i < 51; i++) {
      const id = `other-${i}`;
      internal.messages.set(id, [{ id: `m-${i}` }]);
      internal.messageAccessOrder.push(id);
    }
    internal.writeQueues.set(sessionId, new Promise<void>(() => {}));

    internal.evictMessageCacheIfNeeded();

    expect(internal.messages.has(sessionId)).toBe(true);
  });
});
