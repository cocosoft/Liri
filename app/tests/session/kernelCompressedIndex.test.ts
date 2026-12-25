/**
 * Task 20：压缩日志旁路索引加速 list/stat，损坏/缺失时回退流式尾扫。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { compressKernelSessionLog } from '@modules/session/kernel/SessionLogCompression';
import { compressedLogIndexPath } from '@modules/session/kernel/SessionCompressedLogIndex';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-compressed-index-'));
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

async function seed(root: string) {
  const kernelRoot = join(root, 'kernel');
  const port = new JsonlSessionPersistence(kernelRoot, {
    currentGeneration: 1,
  });
  const writer = await port.openForWrite('s-index');
  await writer.append({
    type: 'turn/start',
    time: 1,
    data: { turn: 1 },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'user/message',
    time: 2,
    data: { content: 'hello', messageId: 'u1' },
    schemaVersion: 1,
  });
  await writer.append({
    type: 'turn/end',
    time: 3,
    data: { turn: 1, finishReason: 'stop' },
    schemaVersion: 1,
  });
  await writer.close();
  const compressed = await compressKernelSessionLog({
    kernelRoot,
    sessionId: 's-index',
    minAgeMs: 0,
    now: Date.now() + 10_000,
  });
  expect(compressed.compressed).toBe(true);
  return { kernelRoot, port, sessionId: 's-index' };
}

describe('Task 20 压缩日志旁路索引', () => {
  test('压缩后写索引，list/stat 返回正确 lastSeq', async () => {
    const root = newRoot();
    const { kernelRoot, port, sessionId } = await seed(root);
    const gzPath = join(
      kernelRoot,
      `s_${encodeURIComponent(sessionId)}`,
      'events.jsonl.gz'
    );
    expect(compressedLogIndexPath(gzPath)).toBe(`${gzPath}.index.json`);
    expect(await Bun.file(compressedLogIndexPath(gzPath)).exists()).toBe(true);
    const listed = await port.list();
    expect(listed.find((s) => s.sessionId === sessionId)?.lastSeq).toBe(3);
    const stat = await port.stat(sessionId);
    expect(stat.lastSeq).toBe(3);
  });

  test('索引损坏/过期时回退流式解压尾扫，结果仍正确', async () => {
    const root = newRoot();
    const { kernelRoot, port, sessionId } = await seed(root);
    const gzPath = join(
      kernelRoot,
      `s_${encodeURIComponent(sessionId)}`,
      'events.jsonl.gz'
    );
    const indexPath = compressedLogIndexPath(gzPath);
    writeFileSync(indexPath, '{broken', 'utf-8');
    expect(
      (await port.list()).find((s) => s.sessionId === sessionId)?.lastSeq
    ).toBe(3);
    writeFileSync(
      indexPath,
      JSON.stringify({ version: 1, lastSeq: 999, compressedBytes: -1 }),
      'utf-8'
    );
    expect((await port.stat(sessionId)).lastSeq).toBe(3);
  });
});
