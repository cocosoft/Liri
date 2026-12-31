/**
 * Issue #2787：超大行隔离重写事件文件后必须失效 events.idx，且 idx seek 需行首校验。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { MAX_EVENT_BYTES } from '@modules/session/storage/eventSizeGuard';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 清理失败不影响断言
    }
  }
});

function eventLine(seq: number, content: string): string {
  return (
    JSON.stringify({
      type: 'user/message',
      schemaVersion: 1,
      seq,
      time: 1700000000000 + seq,
      sessionId: 's-idx',
      data: { content, messageId: `u${seq}` },
    }) + '\n'
  );
}

function makeStorage(sessionId: string): {
  storage: EventLogStorage;
  dir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'evtlog-quarantine-idx-'));
  dirs.push(dir);
  const sessionDir = join(dir, 'default', sessionId);
  mkdirSync(sessionDir, { recursive: true });
  const storage = new EventLogStorage(sessionId, 'default', dir);
  return { storage, dir };
}

describe('超大行隔离后的 events.idx 失效', () => {
  test('隔离摘除索引区间之前的超大行后，旧 idx 字节偏移不会导致漏读', async () => {
    const sessionId = 's-quarantine-idx';
    const { storage, dir } = makeStorage(sessionId);
    const sessionDir = join(dir, 'default', sessionId);
    const lines: string[] = [];
    const offsets: number[] = [];
    let offset = 0;
    for (let seq = 1; seq <= 270; seq += 1) {
      offsets[seq] = offset;
      const content =
        seq === 150 ? 'x'.repeat(MAX_EVENT_BYTES + 128) : `m${seq}`;
      const line = eventLine(seq, content);
      lines.push(line);
      offset += Buffer.byteLength(line, 'utf-8');
    }
    writeFileSync(join(sessionDir, 'events.jsonl'), lines.join(''), 'utf-8');
    // 旧 idx：batch2 的 byteOffset 指向原文件中 seq257 起点（超大行被摘除后将前移）
    const idx = [
      { fromSeq: 1, toSeq: 256, byteOffset: 0, count: 256 },
      {
        fromSeq: 257,
        toSeq: 270,
        byteOffset: offsets[257],
        count: 14,
      },
    ];
    writeFileSync(
      join(sessionDir, 'events.idx'),
      idx.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf-8'
    );

    // 先读取 tail 把旧 idx 条目载入内存，再触发首读隔离修复
    await storage.getTailSeq();
    const page = await storage.read({ fromSeq: 257, limit: 5 });
    expect(page.map((e) => e.seq)).toEqual([257, 258, 259, 260, 261]);
    expect(existsSync(join(sessionDir, 'events.idx'))).toBe(false);
  });

  test('events.idx byteOffset 不在行首时回退全扫而非 seek 到行中间', async () => {
    const sessionId = 's-bad-idx-offset';
    const { storage, dir } = makeStorage(sessionId);
    const sessionDir = join(dir, 'default', sessionId);
    const lines: string[] = [];
    const offsets: number[] = [];
    let offset = 0;
    for (let seq = 1; seq <= 10; seq += 1) {
      offsets[seq] = offset;
      const line = eventLine(seq, `m${seq}`);
      lines.push(line);
      offset += Buffer.byteLength(line, 'utf-8');
    }
    writeFileSync(join(sessionDir, 'events.jsonl'), lines.join(''), 'utf-8');
    const badIdx = [
      {
        fromSeq: 5,
        toSeq: 10,
        byteOffset: offsets[5] + 3,
        count: 6,
      },
    ];
    writeFileSync(
      join(sessionDir, 'events.idx'),
      badIdx.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf-8'
    );
    const page = await storage.read({ fromSeq: 5, limit: 2 });
    expect(page.map((e) => e.seq)).toEqual([5, 6]);
  });
});
