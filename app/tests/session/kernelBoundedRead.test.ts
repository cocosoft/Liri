/**
 * 内核有界流式读取、尾扫列表与 read(offset,length) 前缀契约（T5）。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { SessionFormatUnsupportedError } from '@modules/session/contracts/sessionPersistenceContract';
import type { SessionEventInput } from '@modules/session/contracts/sessionPersistenceContract';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-bounded-read-'));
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

function msg(content: string): SessionEventInput<'user/message'> {
  return {
    type: 'user/message',
    time: 1700000000000,
    data: { content, messageId: `m-${content}` },
    schemaVersion: 1,
  };
}

describe('内核有界读取与尾扫列表（T5）', () => {
  test('流式只读：最终物理尾半行忽略；已提交区域坏行拒绝且不当作 torn-tail', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot, {
      currentGeneration: 1,
    });
    const writer = await port.openForWrite('s-stream');
    await writer.append(msg('one'));
    await writer.append(msg('two'));
    await writer.close();
    const eventsPath = join(kernelRoot, 's_s-stream', 'events.jsonl');
    const validText = readFileSync(eventsPath, 'utf-8');

    // 尾半行：忽略且不改盘
    writeFileSync(
      eventsPath,
      `${validText}{"type":"user/message","seq":3,"sessionId":"s-stream"`,
      'utf-8'
    );
    const before = readFileSync(eventsPath, 'utf-8');
    const reader = await port.openReadOnly('s-stream');
    const seen: number[] = [];
    for await (const e of reader.readAll()) seen.push(e.seq);
    await reader.close();
    expect(seen).toEqual([1, 2]);
    expect(readFileSync(eventsPath, 'utf-8')).toBe(before);

    // 已提交区域坏行：即使后面还有完整事件也必须拒绝
    const broken = `${validText}{not-json}\n${JSON.stringify({
      type: 'user/message',
      seq: 3,
      time: 1700000000003,
      sessionId: 's-stream',
      data: { content: 'three', messageId: 'm-three' },
      schemaVersion: 1,
    })}\n`;
    writeFileSync(eventsPath, broken, 'utf-8');
    const reader2 = await port.openReadOnly('s-stream');
    await expect(
      (async () => {
        for await (const _e of reader2.readAll()) {
          void _e;
        }
      })()
    ).rejects.toBeInstanceOf(SessionFormatUnsupportedError);
  });

  test('list 只读尾行 lastSeq 提示，不因中间坏行全量失败；format 缺失仍跳过', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot, {
      currentGeneration: 1,
    });
    const writer = await port.openForWrite('s-list-tail');
    await writer.append(msg('one'));
    await writer.close();
    const sessionDir = join(kernelRoot, 's_s-list-tail');
    const eventsPath = join(sessionDir, 'events.jsonl');
    const line1 = readFileSync(eventsPath, 'utf-8');
    const line3 = `${JSON.stringify({
      type: 'user/message',
      seq: 3,
      time: 1700000000003,
      sessionId: 's-list-tail',
      data: { content: 'three', messageId: 'm-three' },
      schemaVersion: 1,
    })}\n`;
    writeFileSync(eventsPath, `${line1}{not-json}\n${line3}`, 'utf-8');
    const listed = await port.list();
    expect(listed).toEqual([
      { sessionId: 's-list-tail', generation: 1, lastSeq: 3 },
    ]);
  });

  test('read(offset,length) 返回已验证连续前缀，拒绝非法范围', async () => {
    const root = newRoot();
    const kernelRoot = join(root, 'kernel');
    const port = new JsonlSessionPersistence(kernelRoot, {
      currentGeneration: 1,
    });
    const writer = await port.openForWrite('s-read-prefix');
    await writer.append(msg('one'));
    await writer.append(msg('two'));
    await writer.append(msg('three'));
    await writer.close();
    const reader = await port.openReadOnly('s-read-prefix');
    expect(typeof reader.read).toBe('function');
    const part = await reader.read!(1, 1);
    expect(part.map((e) => e.seq)).toEqual([2]);
    const head = await reader.read!(0, 2);
    expect(head.map((e) => e.seq)).toEqual([1, 2]);
    const rest = await reader.read!(2);
    expect(rest.map((e) => e.seq)).toEqual([3]);
    await expect(reader.read!(-1, 1)).rejects.toThrow();
    await expect(reader.read!(0, -1)).rejects.toThrow();
    await reader.close();
  });
});
