/**
 * 共享会话持久化契约测试套件（阶段 P1/P2）。
 *
 * 任一持久化后端（现有或新内核）都应对同一套 create/open/read/append/flush/close、
 * 单写者、只读不改盘、torn-tail、未知事件/未来格式 fail-closed、删除契约保持等价。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionNotFoundError,
  type SessionEventInput,
  type SessionPersistencePort,
} from '../../../../packages/service/src/session/contracts/sessionPersistenceContract';
import type { LiriEvent } from '../../../../packages/service/src/session/types/events';

export interface PersistenceContractHarness {
  /** 测试名（用于 describe 标题） */
  name: string;
  /** 在给定根目录上创建待测持久化端口（不得在构造时提前创建子目录） */
  create(
    rootDir: string
  ): Promise<SessionPersistencePort> | SessionPersistencePort;
  /** 读取底层会话的原始事件文件（用于 torn-tail / 篡改注入）；无文件返回 null */
  eventsFile?(
    rootDir: string,
    sessionId: string
  ): Promise<string | null> | string | null;
  /** 读取/篡改格式文件（用于未来格式注入） */
  formatFile?(
    rootDir: string,
    sessionId: string
  ): Promise<string | null> | string | null;
}

function userEvent(content: string): SessionEventInput<'user/message'> {
  return {
    type: 'user/message',
    time: 1700000000000,
    data: { content, messageId: `m-${content}` },
    schemaVersion: 1,
  };
}

async function collect(reader: {
  readAll(): AsyncIterable<LiriEvent>;
}): Promise<LiriEvent[]> {
  const out: LiriEvent[] = [];
  for await (const e of reader.readAll()) out.push(e);
  return out;
}

export function runSessionPersistenceContractSuite(
  harness: PersistenceContractHarness
): void {
  const roots: string[] = [];
  const newRoot = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'session-kernel-contract-'));
    roots.push(dir);
    return dir;
  };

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

  describe(`共享会话持久化契约：${harness.name}`, () => {
    test('create/open/append/flush/close 与只读读取等价', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      const writer = await port.openForWrite('s-basic');
      const a = await writer.append(userEvent('one'));
      const b = await writer.append(userEvent('two'));
      expect(a).toEqual({ ok: true, seq: 1 });
      expect(b).toEqual({ ok: true, seq: 2 });
      await writer.flush();
      await writer.close();

      const reader = await port.openReadOnly('s-basic');
      const events = await collect(reader);
      await reader.close();
      expect(events.map((e) => [e.seq, e.type, e.sessionId])).toEqual([
        [1, 'user/message', 's-basic'],
        [2, 'user/message', 's-basic'],
      ]);
      expect(
        events.map((e) => (e.data as { content: string }).content)
      ).toEqual(['one', 'two']);

      const list = await port.list();
      expect(list).toEqual([
        { sessionId: 's-basic', generation: 1, lastSeq: 2 },
      ]);
    });

    test('并发 append 串行分配唯一递增 seq 且全部落盘', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      const writer = await port.openForWrite('s-concurrent');
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) => writer.append(userEvent(`m${i}`)))
      );
      const seqs = results.map((r) => (r.ok ? r.seq : -1));
      expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      await writer.close();

      const reader = await port.openReadOnly('s-concurrent');
      const events = await collect(reader);
      expect(events.map((e) => e.seq)).toEqual(seqs);
    });

    test('单写者：第二个写句柄被拒；关闭后可重新打开', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      const first = await port.openForWrite('s-owner');
      await expect(port.openForWrite('s-owner')).rejects.toBeInstanceOf(
        SessionAlreadyOwnedError
      );
      await first.close();
      const second = await port.openForWrite('s-owner');
      const r = await second.append(userEvent('again'));
      expect(r).toEqual({ ok: true, seq: 1 });
      await second.close();
    });

    test('只读句柄绝不改盘；不存在的会话不创建目录', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      const writer = await port.openForWrite('s-ro');
      await writer.append(userEvent('hello'));
      await writer.close();

      const file = harness.eventsFile
        ? await harness.eventsFile(root, 's-ro')
        : null;
      const before = file ? await readFile(file, 'utf-8') : null;

      const reader = await port.openReadOnly('s-ro');
      await collect(reader);
      await reader.close();

      const after = file ? await readFile(file, 'utf-8') : null;
      expect(after).toBe(before);

      const missingRoot = newRoot();
      const missingPort = await harness.create(missingRoot);
      await expect(
        missingPort.openReadOnly('s-missing')
      ).rejects.toBeInstanceOf(SessionNotFoundError);
    });

    test('torn-tail：只读忽略尾部半行且不修盘；写句柄打开时截断物理尾', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      const writer = await port.openForWrite('s-torn');
      await writer.append(userEvent('valid'));
      await writer.close();
      const file = harness.eventsFile
        ? await harness.eventsFile(root, 's-torn')
        : null;
      expect(file).not.toBeNull();
      // 模拟崩溃半行（无换行结尾）
      await writeFile(
        file!,
        `${await readFile(file!, 'utf-8')}{"type":"user/mess`,
        'utf-8'
      );
      const before = await readFile(file!, 'utf-8');

      const reader = await port.openReadOnly('s-torn');
      const events = await collect(reader);
      expect(events.map((e) => e.seq)).toEqual([1]);
      await reader.close();
      expect(await readFile(file!, 'utf-8')).toBe(before);

      const writer2 = await port.openForWrite('s-torn');
      const r = await writer2.append(userEvent('after'));
      expect(r).toEqual({ ok: true, seq: 2 });
      await writer2.close();

      const reader2 = await port.openReadOnly('s-torn');
      const events2 = await collect(reader2);
      expect(events2.map((e) => e.seq)).toEqual([1, 2]);
    });

    test('未知事件类型 fail-closed（只读拒绝）', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      const writer = await port.openForWrite('s-unknown');
      await writer.append(userEvent('ok'));
      await writer.close();
      const file = harness.eventsFile
        ? await harness.eventsFile(root, 's-unknown')
        : null;
      expect(file).not.toBeNull();
      await writeFile(
        file!,
        `${await readFile(file!, 'utf-8')}${JSON.stringify({
          type: 'unknown/event',
          schemaVersion: 1,
          seq: 2,
          time: 1,
          sessionId: 's-unknown',
          data: {},
        })}\n`,
        'utf-8'
      );
      const reader = await port.openReadOnly('s-unknown');
      await expect(collect(reader)).rejects.toBeInstanceOf(
        SessionFormatUnsupportedError
      );
    });

    test('未来格式代次 fail-closed', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      const writer = await port.openForWrite('s-future');
      await writer.append(userEvent('ok'));
      await writer.close();
      const format = harness.formatFile
        ? await harness.formatFile(root, 's-future')
        : null;
      expect(format).not.toBeNull();
      await writeFile(format!, JSON.stringify({ generation: 999 }), 'utf-8');
      await expect(port.openReadOnly('s-future')).rejects.toBeInstanceOf(
        SessionFormatUnsupportedError
      );
      await expect(port.openForWrite('s-future')).rejects.toBeInstanceOf(
        SessionFormatUnsupportedError
      );
    });

    test('close 后 append 返回 SESSION_READ_ONLY；delete 后不可读', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      const writer = await port.openForWrite('s-close');
      await writer.append(userEvent('x'));
      await writer.close();
      const after = await writer.append(userEvent('late'));
      expect(after).toEqual({
        ok: false,
        code: 'SESSION_READ_ONLY',
        message: 'session handle is closed',
      });

      await port.delete('s-close');
      await expect(port.openReadOnly('s-close')).rejects.toBeInstanceOf(
        SessionNotFoundError
      );
      expect(await port.list()).toEqual([]);
    });

    test('非法 sessionId（路径穿越）被拒', async () => {
      const root = newRoot();
      const port = await harness.create(root);
      await expect(port.openForWrite('..')).rejects.toBeInstanceOf(
        SessionFormatUnsupportedError
      );
    });
  });
}
