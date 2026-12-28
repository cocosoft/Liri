/**
 * GitHub #874：readMemory 读-写竞态不缓存陈旧内容签名。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function memFile(id: string, body: string): string {
  return `---\nname: ${id}\ntype: decision\n---\n${body}\n`;
}

describe('readMemory 缓存签名竞态（#874）', () => {
  it('读后立即外部写入 v2，第二次读取返回 v2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-read-race-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'global'), { recursive: true });
    const target = join(dir, 'global', 'race.md');
    writeFileSync(target, memFile('race', 'v1'), 'utf-8');
    const store = new MemoryStoreImpl(dir);

    let firstTargetRead = true;
    const originalReadFile = fsPromises.readFile;
    (
      fsPromises as unknown as { readFile: typeof fsPromises.readFile }
    ).readFile = (async (...args: Parameters<typeof fsPromises.readFile>) => {
      const result = await originalReadFile(...args);
      const first = args[0];
      if (
        firstTargetRead &&
        typeof first === 'string' &&
        resolve(first) === resolve(target)
      ) {
        firstTargetRead = false;
        // 等过 Windows 文件时间戳刷新粒度，确保外部写入的签名可见。
        await new Promise((resolve) => setTimeout(resolve, 50));
        writeFileSync(target, memFile('race', 'v2'), 'utf-8');
      }
      return result as never;
    }) as typeof fsPromises.readFile;
    try {
      const m1 = await store.readMemory('race');
      expect(m1?.content).toBe('v1');
      const m2 = await store.readMemory('race');
      expect(m2?.content).toBe('v2');
    } finally {
      (
        fsPromises as unknown as { readFile: typeof fsPromises.readFile }
      ).readFile = originalReadFile;
    }
  });
});
