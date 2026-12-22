/**
 * 阶段 P2：新内核写句柄池测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { SessionHandlePool } from '@modules/session/kernel/SessionHandlePool';
import { SessionAlreadyOwnedError } from '@modules/session/contracts/sessionPersistenceContract';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-handle-pool-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function userEvent(content: string) {
  return {
    type: 'user/message' as const,
    time: 1700000000000,
    data: { content, messageId: `m-${content}` },
    schemaVersion: 1 as const,
  };
}

async function readAll(
  port: JsonlSessionPersistence,
  sessionId: string
): Promise<LiriEvent[]> {
  const reader = await port.openReadOnly(sessionId);
  const events: LiriEvent[] = [];
  try {
    for await (const e of reader.readAll()) events.push(e);
  } finally {
    await reader.close();
  }
  return events;
}

describe('新内核写句柄池（P2）', () => {
  test('并发首次 append 单飞，seq 唯一递增且 closeAll 落盘可读', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const pool = new SessionHandlePool(port);

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        pool.append('s1', userEvent(`m${i}`))
      )
    );
    const seqs = results.map((r) => (r.ok ? r.seq : -1)).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(pool.openSessionCount).toBe(1);

    await pool.flushAll();
    await pool.closeAll();
    expect(pool.openSessionCount).toBe(0);

    const events = await readAll(port, 's1');
    expect(events.map((e) => e.seq)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });

  test('多会话独立句柄；closeSession 释放后另一写者可打开', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const pool = new SessionHandlePool(port);
    await pool.append('s-a', userEvent('a'));
    await pool.append('s-b', userEvent('b'));
    expect(pool.openSessionCount).toBe(2);

    await expect(port.openForWrite('s-a')).rejects.toBeInstanceOf(
      SessionAlreadyOwnedError
    );
    await pool.closeSession('s-a');
    const external = await port.openForWrite('s-a');
    expect((await external.append(userEvent('a2'))).ok).toBe(true);
    await external.close();
    await pool.closeAll();
  });

  test('外部已占用会话时池内打开失败，释放后可重试成功', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const external = await port.openForWrite('s-lock');
    await external.append(userEvent('first'));
    const pool = new SessionHandlePool(port);
    await expect(
      pool.append('s-lock', userEvent('second'))
    ).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
    await external.close();
    const ok = await pool.append('s-lock', userEvent('second'));
    expect(ok).toEqual({ ok: true, seq: 2 });
    await pool.closeAll();
    const events = await readAll(port, 's-lock');
    expect(events.map((e) => e.seq)).toEqual([1, 2]);
  });

  test('appendMany 按顺序写入并分配连续 seq', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(join(root, 'kernel'));
    const pool = new SessionHandlePool(port);
    const results = await pool.appendMany('s-many', [
      userEvent('one'),
      userEvent('two'),
    ]);
    expect(results).toEqual([
      { ok: true, seq: 1 },
      { ok: true, seq: 2 },
    ]);
    await pool.closeAll();
    expect((await readAll(port, 's-many')).length).toBe(2);
  });
});
