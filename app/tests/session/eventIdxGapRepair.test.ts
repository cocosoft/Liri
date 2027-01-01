/**
 * Issue #2790：events.idx 不能因重启/部分批/历史不连续而永久断档。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { repairEventLogIdxInSessionsRoot } from '@modules/session/storage/eventLogIdxRepair';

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

interface IdxEntry {
  fromSeq: number;
  toSeq: number;
  byteOffset: number;
  count: number;
}

function readIdx(path: string): IdxEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as IdxEntry);
}

function expectContiguous(entries: IdxEntry[], first: number, last: number): void {
  expect(entries.length).toBeGreaterThan(0);
  expect(entries[0].fromSeq).toBe(first);
  expect(entries.at(-1)!.toSeq).toBe(last);
  for (let i = 1; i < entries.length; i += 1) {
    expect(entries[i].fromSeq).toBe(entries[i - 1].toSeq + 1);
  }
}

function ev(seq: number) {
  return {
    type: 'user/message',
    schemaVersion: 1,
    seq,
    time: 1700000000000 + seq,
    sessionId: 's-idx-gap',
    data: { content: `m${seq}`, messageId: `u${seq}` },
  };
}

function makeStorage(sessionId: string): {
  storage: EventLogStorage;
  dir: string;
  sessionDir: string;
  idxPath: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'evtlog-idx-gap-'));
  dirs.push(dir);
  const sessionDir = join(dir, 'default', sessionId);
  mkdirSync(sessionDir, { recursive: true });
  return {
    storage: new EventLogStorage(sessionId, 'default', dir),
    dir,
    sessionDir,
    idxPath: join(sessionDir, 'events.idx'),
  };
}

describe('events.idx 断档修复', () => {
  test('进程在部分批未落盘时重启，加载时补齐索引且后续重启不再断档', async () => {
    const sessionId = 's-partial-restart';
    const a = makeStorage(sessionId);
    // 事件文件已到 500，但旧 idx 只折叠到 256（尾部 244 条未落盘）
    const lines: string[] = [];
    const offsets: number[] = [];
    let offset = 0;
    for (let seq = 1; seq <= 500; seq += 1) {
      offsets[seq] = offset;
      const line = JSON.stringify(ev(seq)) + '\n';
      lines.push(line);
      offset += Buffer.byteLength(line, 'utf-8');
    }
    writeFileSync(join(a.sessionDir, 'events.jsonl'), lines.join(''), 'utf-8');
    writeFileSync(
      a.idxPath,
      JSON.stringify({
        fromSeq: 1,
        toSeq: 256,
        byteOffset: 0,
        count: 256,
      }) + '\n',
      'utf-8'
    );

    // 模拟重启：新实例加载旧 idx（1–256），未索引尾部 257–500 装回内存批。
    const b = new EventLogStorage(sessionId, 'default', a.dir);
    const page = await b.read({ fromSeq: 257, limit: 5 });
    expect(page.map((e) => e.seq)).toEqual([257, 258, 259, 260, 261]);
    expectContiguous(readIdx(a.idxPath), 1, 256);

    // 继续追加 12 条（244+12=256）⇒ 跨重启尾部折叠为 [257..512]。
    for (let seq = 501; seq <= 512; seq += 1) {
      const r = await b.append(ev(seq) as never);
      expect(r.ok).toBe(true);
    }
    const entries = readIdx(a.idxPath);
    expectContiguous(entries, 1, 512);
    expect(entries[1]).toMatchObject({
      fromSeq: 257,
      toSeq: 512,
      byteOffset: offsets[257],
      count: 256,
    });
    const c = new EventLogStorage(sessionId, 'default', a.dir);
    const page2 = await c.read({ fromSeq: 500, limit: 5 });
    expect(page2.map((e) => e.seq)).toEqual([500, 501, 502, 503, 504]);
  });

  test('历史索引中间断档时读取后自动重建为连续索引', async () => {
    const sessionId = 's-middle-gap';
    const s = makeStorage(sessionId);
    const lines: string[] = [];
    const offsets: number[] = [];
    let offset = 0;
    for (let seq = 1; seq <= 10; seq += 1) {
      offsets[seq] = offset;
      const line = JSON.stringify(ev(seq)) + '\n';
      lines.push(line);
      offset += Buffer.byteLength(line, 'utf-8');
    }
    writeFileSync(join(s.sessionDir, 'events.jsonl'), lines.join(''), 'utf-8');
    const oldIdx = [
      { fromSeq: 1, toSeq: 3, byteOffset: 0, count: 3 },
      { fromSeq: 7, toSeq: 10, byteOffset: offsets[7], count: 4 },
    ];
    writeFileSync(
      s.idxPath,
      oldIdx.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf-8'
    );
    const storage = new EventLogStorage(sessionId, 'default', s.dir);
    const page = await storage.read({ fromSeq: 4, limit: 3 });
    expect(page.map((e) => e.seq)).toEqual([4, 5, 6]);
    expectContiguous(readIdx(s.idxPath), 1, 10);
  });

  test('启动巡检修复 sessions 根下断档 idx，健康索引不改动且幂等', async () => {
    const root = mkdtempSync(join(tmpdir(), 'evtlog-idx-sweep-'));
    dirs.push(root);
    const makeSession = (
      relDir: string,
      lines: string[],
      offsets: number[],
      idx: IdxEntry[]
    ) => {
      const dir = join(root, relDir);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'events.jsonl'), lines.join(''), 'utf-8');
      const idxPath = join(dir, 'events.idx');
      writeFileSync(
        idxPath,
        idx.map((e) => JSON.stringify(e)).join('\n') + '\n',
        'utf-8'
      );
      return { idxPath, offsets };
    };
    const linesOf = (count: number) => {
      const lines: string[] = [];
      const offsets: number[] = [];
      let offset = 0;
      for (let seq = 1; seq <= count; seq += 1) {
        offsets[seq] = offset;
        const line = JSON.stringify(ev(seq)) + '\n';
        lines.push(line);
        offset += Buffer.byteLength(line, 'utf-8');
      }
      return { lines, offsets };
    };

    const aData = linesOf(10);
    const a = makeSession(
      join('hashA', 'session_gap'),
      aData.lines,
      aData.offsets,
      [
        { fromSeq: 1, toSeq: 3, byteOffset: 0, count: 3 },
        { fromSeq: 7, toSeq: 10, byteOffset: aData.offsets[7], count: 4 },
      ]
    );
    const bData = linesOf(5);
    const b = makeSession('session_healthy', bData.lines, bData.offsets, [
      { fromSeq: 1, toSeq: 5, byteOffset: 0, count: 5 },
    ]);
    const bBefore = readFileSync(b.idxPath, 'utf-8');

    const first = await repairEventLogIdxInSessionsRoot(root);
    expect(first.scanned).toBe(2);
    expect(first.repaired).toBe(1);
    expectContiguous(readIdx(a.idxPath), 1, 10);
    expect(readFileSync(b.idxPath, 'utf-8')).toBe(bBefore);

    const second = await repairEventLogIdxInSessionsRoot(root);
    expect(second.repaired).toBe(0);
    expect(second.scanned).toBe(2);
  });
});
