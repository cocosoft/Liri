/**
 * 新内核写锁所有权加固测试（DSH 单写者 lease 对齐）：
 * - 死亡 pid / 同 pid 旧代次残留锁可回收；
 * - 当前存活写者的锁仍拒绝第二写者；
 * - 锁被其他写者替换后，旧句柄 close 不会误删对方锁。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { SessionAlreadyOwnedError } from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-writer-lock-'));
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

function lockPath(root: string, sessionId: string): string {
  return join(root, `s_${encodeURIComponent(sessionId)}`, '.writer.lock');
}

function currentProcessStartedAt(): number {
  return Math.round(Date.now() - process.uptime() * 1000);
}

async function initSession(root: string, sessionId: string): Promise<void> {
  const port = new JsonlSessionPersistence(root);
  const writer = await port.openForWrite(sessionId);
  await writer.append({
    type: 'user/message',
    time: 1700000000000,
    data: { content: 'seed', messageId: 'm-seed' },
    schemaVersion: 1,
  });
  await writer.close();
}

describe('新内核写锁所有权（W1-2）', () => {
  test('死亡 pid 的陈旧锁可安全回收并重新加锁', async () => {
    const root = newRoot();
    await initSession(root, 's-dead');
    writeFileSync(
      lockPath(root, 's-dead'),
      JSON.stringify({
        pid: 999999,
        startedAt: Date.now() - 10_000,
        processStartedAt: 1,
        nonce: 'dead-owner',
      }),
      'utf-8'
    );

    const port = new JsonlSessionPersistence(root);
    const writer = await port.openForWrite('s-dead');
    expect(
      (
        await writer.append({
          type: 'user/message',
          time: 1700000000001,
          data: { content: 'after-reclaim', messageId: 'm-next' },
          schemaVersion: 1,
        })
      ).ok
    ).toBe(true);
    await writer.close();
    expect(existsSync(lockPath(root, 's-dead'))).toBe(false);
  });

  test('同 pid 旧代次残留锁（进程启动时间不符/缺失）可回收', async () => {
    const root = newRoot();
    await initSession(root, 's-reuse');
    writeFileSync(
      lockPath(root, 's-reuse'),
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now() - 5000,
        processStartedAt: 1,
        nonce: 'old-generation',
      }),
      'utf-8'
    );

    const port = new JsonlSessionPersistence(root);
    const writer = await port.openForWrite('s-reuse');
    await writer.close();
  });

  test('当前存活写者的锁仍拒绝第二写者（fail-closed）', async () => {
    const root = newRoot();
    await initSession(root, 's-live');
    writeFileSync(
      lockPath(root, 's-live'),
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
        processStartedAt: currentProcessStartedAt(),
        nonce: 'live-owner',
      }),
      'utf-8'
    );

    const port = new JsonlSessionPersistence(root);
    await expect(port.openForWrite('s-live')).rejects.toBeInstanceOf(
      SessionAlreadyOwnedError
    );
  });

  test('锁被其他写者替换后，旧句柄 close 显式失败且不误删对方锁', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(root);
    const writer = await port.openForWrite('s-foreign');
    const foreignRaw = JSON.stringify({
      pid: process.pid,
      startedAt: Date.now(),
      processStartedAt: currentProcessStartedAt(),
      nonce: 'foreign-owner',
    });
    writeFileSync(lockPath(root, 's-foreign'), foreignRaw, 'utf-8');

    await expect(writer.close()).rejects.toThrow(/ownership lost/);

    expect(readFileSync(lockPath(root, 's-foreign'), 'utf-8')).toBe(foreignRaw);
  });
});
