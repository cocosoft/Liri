/**
 * P1-1：EventLogStorage.append 在文件写队列内不得再入会触发 flush→append 的路径。
 *
 * 复现：写队列中的 append 首次需要初始化 tailSeq（tailSeqInitialized=false），
 * 此时并发 bufferTextChunk 留下 pending；getTailSeq() 若 flush 缓冲，会通过
 * deps.append() 把新任务排到当前队列任务之后，当前任务等待它 ⇒ 永久自锁。
 */

import { describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { enqueueFileWrite } from '@modules/session/storage/fileWriteQueue';
import type { LiriEvent } from '@modules/session/types/events';

const HASH = 'default';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    schemaVersion: 1,
    seq,
    time: 1700000000000 + seq,
    sessionId: 'deadlock',
    data: data as never,
  };
}

describe('EventLogStorage append 写队列重入', () => {
  it('写队列内初始化 tailSeq 时不 flush 缓冲，不会自锁', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'evtlog-deadlock-'));
    try {
      const sessionId = 'deadlock-session';
      mkdirSync(join(dir, HASH, sessionId), { recursive: true });
      writeFileSync(
        join(dir, HASH, sessionId, 'events.jsonl'),
        JSON.stringify(
          ev(1, 'user/message', { content: 'hi', messageId: 'm0' })
        ) + '\n',
        'utf-8'
      );
      const storage = new EventLogStorage(sessionId, HASH, dir);

      // 在容器目标文件上先挂一个可控阻塞任务，让 append 真正进入队列前先停在队列尾部。
      let release!: () => void;
      const barrier = enqueueFileWrite(
        resolve(storage.getFilePath()),
        () =>
          new Promise<void>((r) => {
            release = r;
          })
      );

      // 队列阻塞期间：append 顶部检查已通过（无 pending），随后并发写入正文缓冲。
      const appendPromise = storage.append(
        ev(0, 'assistant/text', { content: 'hello', messageId: 'm1' })
      );
      const buffered = await storage.bufferTextChunk(
        'm1',
        'chunk-during-queue'
      );
      expect(buffered.ok).toBe(true);
      release();
      await barrier;

      const result = await Promise.race([
        appendPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('append-deadlock-timeout')), 1500)
        ),
      ]);
      expect((result as { ok: boolean }).ok).toBe(true);
      // flush 后的事件仍应能由公开 getTailSeq 看到
      expect(await storage.getTailSeq()).toBeGreaterThanOrEqual(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
