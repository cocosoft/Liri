/**
 * 阶段 P2：带不变量校验的新内核持久化包装测试。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { InvariantSessionPersistence } from '@modules/session/kernel/InvariantSessionPersistence';
import { SessionFormatUnsupportedError } from '@modules/session/contracts/sessionPersistenceContract';
import type { SessionEventInput } from '@modules/session/contracts/sessionPersistenceContract';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-invariant-'));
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

function input(
  type: SessionEventInput['type'],
  data: Record<string, unknown>,
  time = 1000
): SessionEventInput {
  return { type, data, time, schemaVersion: 1 } as SessionEventInput;
}

async function readEvents(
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

describe('不变量校验的新内核持久化包装（P2）', () => {
  test('违规事件返回 SESSION_INVARIANT_VIOLATION 且不落盘，正常事件继续', async () => {
    const root = newRoot();
    const base = new JsonlSessionPersistence(join(root, 'kernel'));
    const port = new InvariantSessionPersistence(base);
    const handle = await port.openForWrite('s-inv');

    expect(await handle.append(input('turn/start', { turn: 1 }))).toEqual({
      ok: true,
      seq: 1,
    });
    // 同 turn 重复 start ⇒ 不变量违规，不落盘
    const bad = await handle.append(input('turn/start', { turn: 1 }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.code).toBe('SESSION_INVARIANT_VIOLATION');
      expect(bad.violation?.code).toBe('TURN_OVERLAP');
      expect(bad.violation?.detail).toMatchObject({
        activeTurnId: 1,
        newTurn: 1,
      });
    }

    expect(
      await handle.append(
        input('user/message', { content: 'hi', messageId: 'u1' })
      )
    ).toEqual({ ok: true, seq: 2 });
    expect(
      await handle.append(input('turn/end', { turn: 1, finishReason: 'stop' }))
    ).toEqual({ ok: true, seq: 3 });
    await handle.close();

    const events = await readEvents(base, 's-inv');
    expect(events.map((e) => e.type)).toEqual([
      'turn/start',
      'user/message',
      'turn/end',
    ]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  test('已有事件回放后继续校验 seq 与状态', async () => {
    const root = newRoot();
    const base = new JsonlSessionPersistence(join(root, 'kernel'));
    const direct = await base.openForWrite('s-existing');
    await direct.append(input('turn/start', { turn: 1 }));
    await direct.close();

    const port = new InvariantSessionPersistence(base);
    const handle = await port.openForWrite('s-existing');
    const r = await handle.append(
      input('user/message', { content: 'hi', messageId: 'u1' })
    );
    expect(r).toEqual({ ok: true, seq: 2 });
    const bad = await handle.append(
      input('turn/end', { turn: 2, finishReason: 'stop' })
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.code).toBe('SESSION_INVARIANT_VIOLATION');
    await handle.close();
    expect((await readEvents(base, 's-existing')).length).toBe(2);
  });

  test('并发 append 串行校验，seq 连续且不重复', async () => {
    const root = newRoot();
    const base = new JsonlSessionPersistence(join(root, 'kernel'));
    const port = new InvariantSessionPersistence(base);
    const handle = await port.openForWrite('s-conc');
    const results = await Promise.all([
      handle.append(input('turn/start', { turn: 1 })),
      handle.append(input('user/message', { content: 'hi', messageId: 'u1' })),
      handle.append(
        input('assistant/text', { content: 'yo', messageId: 'a1' })
      ),
      handle.append(input('turn/end', { turn: 1, finishReason: 'stop' })),
    ]);
    expect(results).toEqual([
      { ok: true, seq: 1 },
      { ok: true, seq: 2 },
      { ok: true, seq: 3 },
      { ok: true, seq: 4 },
    ]);
    await handle.close();
    expect((await readEvents(base, 's-conc')).map((e) => e.seq)).toEqual([
      1, 2, 3, 4,
    ]);
  });

  test('已有日志含违规事件时 openForWrite fail-closed', async () => {
    const root = newRoot();
    const base = new JsonlSessionPersistence(join(root, 'kernel'));
    const direct = await base.openForWrite('s-bad');
    await direct.append(input('turn/start', { turn: 1 }));
    await direct.append(input('turn/start', { turn: 1 }));
    await direct.close();

    const port = new InvariantSessionPersistence(base);
    await expect(port.openForWrite('s-bad')).rejects.toBeInstanceOf(
      SessionFormatUnsupportedError
    );
    // 失败路径释放锁，后续只读仍可读取原始事件
    const reader = await base.openReadOnly('s-bad');
    const events: LiriEvent[] = [];
    for await (const e of reader.readAll()) events.push(e);
    await reader.close();
    expect(events.length).toBe(2);
  });
});
