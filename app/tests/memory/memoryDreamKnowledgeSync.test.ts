/**
 * GitHub #90：知识文件同步水位线只能推进到“已成功处理”的文件 mtime。
 *
 * 回归点：旧实现循环结束后写 `Date.now()` ⇒ 失败的、同步期间被修改的文件
 * 都会被水位线越过，下一轮不再同步。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { syncKnowledgeFiles } from '@openliri/infra/memory/consolidation/MemoryDreamService';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-dream-sync-'));
  dirs.push(dir);
  return dir;
}

function writeKnowledgeFile(
  dir: string,
  name: string,
  body: string,
  mtimeMs: number
): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(
    path,
    `---\ntitle: ${name}\ntype: project\n---\n\n${body}\n`,
    'utf-8'
  );
  utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
  return path;
}

function createManager(
  options: {
    failWhen?: (content: string) => boolean;
    onCreated?: (input: { content: string }) => void;
  } = {}
) {
  const created: string[] = [];
  let buildIndexCount = 0;
  return {
    created,
    get buildIndexCount() {
      return buildIndexCount;
    },
    impl: {
      async createMemory(input: { content: string }): Promise<{ id: string }> {
        if (options.failWhen?.(input.content)) {
          throw new Error('create failed');
        }
        created.push(input.content);
        options.onCreated?.(input);
        return { id: `memory_${created.length}` };
      },
      async buildMemoryIndex(): Promise<void> {
        buildIndexCount++;
      },
    },
  };
}

function readWatermark(path: string): number | null {
  if (!existsSync(path)) return null;
  return Number.parseInt(readFileSync(path, 'utf-8').trim(), 10);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('syncKnowledgeFiles 水位线', () => {
  const base = 1_700_000_000_000;

  it('失败文件不会被水位线越过，下一轮会重试', async () => {
    const dir = tempDir();
    const lastSyncFilePath = join(dir, 'last_sync');
    const knowledgeDir = join(dir, 'knowledge');
    writeKnowledgeFile(
      knowledgeDir,
      'fail.md',
      'FAIL content long enough',
      base + 1000
    );
    writeKnowledgeFile(
      knowledgeDir,
      'ok.md',
      'OK content long enough',
      base + 2000
    );
    const failure = { active: true };
    const fake = createManager({
      failWhen: (content) => failure.active && content.includes('FAIL'),
    });
    const options = { knowledgeDir, lastSyncFilePath };

    const first = await syncKnowledgeFiles(fake.impl, options);
    expect(first).toBe(1);
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]).toContain('OK content');

    const watermark = readWatermark(lastSyncFilePath);
    expect(watermark).not.toBeNull();
    expect(watermark!).toBeLessThan(base + 1000);

    // 失败文件修复后，下一轮必须被重新处理
    failure.active = false;
    const second = await syncKnowledgeFiles(fake.impl, options);
    expect(second).toBeGreaterThanOrEqual(1);
    expect(fake.created.some((content) => content.includes('FAIL'))).toBe(true);
    expect(readWatermark(lastSyncFilePath)).toBe(base + 2000);
  });

  it('只有失败文件时不推进水位线', async () => {
    const dir = tempDir();
    const lastSyncFilePath = join(dir, 'last_sync');
    const knowledgeDir = join(dir, 'knowledge');
    writeKnowledgeFile(
      knowledgeDir,
      'fail.md',
      'FAIL content long enough',
      base
    );
    const fake = createManager({ failWhen: () => true });

    const synced = await syncKnowledgeFiles(fake.impl, {
      knowledgeDir,
      lastSyncFilePath,
    });

    expect(synced).toBe(0);
    expect(readWatermark(lastSyncFilePath)).toBeNull();
  });

  it('没有新文件时不推进水位线', async () => {
    const dir = tempDir();
    const lastSyncFilePath = join(dir, 'last_sync');
    const knowledgeDir = join(dir, 'knowledge');
    writeKnowledgeFile(knowledgeDir, 'ok.md', 'OK content long enough', base);
    const fake = createManager({});
    const options = { knowledgeDir, lastSyncFilePath };

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    expect(readWatermark(lastSyncFilePath)).toBe(base);
    expect(fake.created).toHaveLength(1);

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(0);
    expect(fake.created).toHaveLength(1);
    expect(readWatermark(lastSyncFilePath)).toBe(base);
  });

  it('同步期间被修改的文件：水位线只到读取前 stat 的 mtime，下一轮重同步', async () => {
    const dir = tempDir();
    const lastSyncFilePath = join(dir, 'last_sync');
    const knowledgeDir = join(dir, 'knowledge');
    const filePath = writeKnowledgeFile(
      knowledgeDir,
      'changed.md',
      'OLD body long enough',
      base
    );
    let modified = false;
    const fake = createManager({
      onCreated: () => {
        if (modified) return;
        modified = true;
        writeFileSync(
          filePath,
          '---\ntitle: changed\ntype: project\n---\n\nNEW body long enough\n',
          'utf-8'
        );
        utimesSync(filePath, new Date(base + 1000), new Date(base + 1000));
      },
    });
    const options = { knowledgeDir, lastSyncFilePath };

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    // 读取前 stat 是 base ⇒ 水位线为 base，而不是修改后的 base+1000
    expect(readWatermark(lastSyncFilePath)).toBe(base);

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    expect(fake.created).toHaveLength(2);
    expect(fake.created[1]).toContain('NEW body');
    expect(readWatermark(lastSyncFilePath)).toBe(base + 1000);
  });

  it('过短文件视为已处理（推进水位线但不导入），后续变长可重新同步', async () => {
    const dir = tempDir();
    const lastSyncFilePath = join(dir, 'last_sync');
    const knowledgeDir = join(dir, 'knowledge');
    writeKnowledgeFile(knowledgeDir, 'short.md', 'tiny', base);
    const fake = createManager({});
    const options = { knowledgeDir, lastSyncFilePath };

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(0);
    expect(fake.created).toEqual([]);
    expect(readWatermark(lastSyncFilePath)).toBe(base);
    expect(fake.buildIndexCount).toBe(0);

    writeKnowledgeFile(
      knowledgeDir,
      'short.md',
      'now long enough body',
      base + 1000
    );
    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    expect(fake.created).toHaveLength(1);
    expect(readWatermark(lastSyncFilePath)).toBe(base + 1000);
    expect(fake.buildIndexCount).toBe(1);
  });
});
