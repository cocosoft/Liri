import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { generateLegalSessionEvents } from '@modules/session/kernel/SessionEventGenerator';
import { createKernelRuntimeProvider } from '../../src/chat/manager/kernelRuntimeProvider';

const roots: string[] = [];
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

describe('Phase P2 kernel lite session metadata index', () => {
  test('首次投影生成派生索引，重启后命中索引返回一致结果；删除后索引清理', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kernel-lite-index-'));
    roots.push(dataDir);
    const hash = 'hash-lite-index';
    const kernelRoot = join(dataDir, 'session-kernel');
    const port = new JsonlSessionPersistence(kernelRoot);
    const writer = await port.openForWrite('s-lite-index');
    for (const ev of generateLegalSessionEvents({
      seed: 3,
      turns: 2,
      includeCompaction: false,
    })) {
      await writer.append({
        type: ev.type,
        time: ev.time,
        data: ev.data,
        schemaVersion: 1,
      });
    }
    await writer.close();

    const first = createKernelRuntimeProvider({ dataDir, worktreeHash: hash });
    const list1 = await first.getKernelSessionLiteList();
    expect(list1?.map((s) => s.id)).toEqual(['s-lite-index']);
    expect(existsSync(join(kernelRoot, 'lite-sessions.v1.json'))).toBe(true);
    await first.close();

    const second = createKernelRuntimeProvider({ dataDir, worktreeHash: hash });
    const list2 = await second.getKernelSessionLiteList();
    expect(list2).toEqual(list1);
    await second.close();

    // 删除会话后索引条目被清理
    await port.delete('s-lite-index');
    const third = createKernelRuntimeProvider({ dataDir, worktreeHash: hash });
    expect(await third.getKernelSessionLiteList()).toEqual([]);
    await third.close();
  });
});
