/**
 * GitHub #90 + #147：知识文件同步水位线只能推进到“已成功处理”的文件 mtime。
 *
 * 回归点：
 * - 旧实现循环结束后写 `Date.now()` ⇒ 失败的、同步期间被修改的文件都会被越过；
 * - 单数值水位会让失败文件回退整个水位，导致成功文件重复回写；现改为 per-file 水位。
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

function readState(path: string): { files: Record<string, number> } | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, 'utf-8').trim();
  if (!raw) return { files: {} };
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw) as {
      version?: number;
      files?: Record<string, number>;
    };
    return { files: parsed.files ?? {} };
  }
  return null;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('syncKnowledgeFiles 水位线（per-file）', () => {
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

    const state1 = readState(lastSyncFilePath);
    expect(state1).not.toBeNull();
    expect(state1!.files['ok.md']).toBe(base + 2000);
    expect(state1!.files['fail.md']).toBeUndefined();

    // 失败文件修复后，下一轮必须被重新处理，且成功文件不会重复回写
    failure.active = false;
    const second = await syncKnowledgeFiles(fake.impl, options);
    expect(second).toBe(1);
    expect(fake.created.some((content) => content.includes('FAIL'))).toBe(true);
    expect(fake.created).toHaveLength(2);
    expect(readState(lastSyncFilePath)?.files['fail.md']).toBe(base + 1000);
  });

  it('只有失败文件时不写水位线', async () => {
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
    expect(readState(lastSyncFilePath)).toBeNull();
  });

  it('没有新文件时水位不变且不重复回写', async () => {
    const dir = tempDir();
    const lastSyncFilePath = join(dir, 'last_sync');
    const knowledgeDir = join(dir, 'knowledge');
    writeKnowledgeFile(knowledgeDir, 'ok.md', 'OK content long enough', base);
    const fake = createManager({});
    const options = { knowledgeDir, lastSyncFilePath };

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    expect(readState(lastSyncFilePath)?.files['ok.md']).toBe(base);
    expect(fake.created).toHaveLength(1);

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(0);
    expect(fake.created).toHaveLength(1);
    expect(readState(lastSyncFilePath)?.files['ok.md']).toBe(base);
  });

  it('同步期间被修改的文件：水位只到读取前 stat 的 mtime，下一轮重同步', async () => {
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
    expect(readState(lastSyncFilePath)?.files['changed.md']).toBe(base);

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    expect(fake.created).toHaveLength(2);
    expect(fake.created[1]).toContain('NEW body');
    expect(readState(lastSyncFilePath)?.files['changed.md']).toBe(base + 1000);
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
    expect(readState(lastSyncFilePath)?.files['short.md']).toBe(base);
    expect(fake.buildIndexCount).toBe(0);

    writeKnowledgeFile(
      knowledgeDir,
      'short.md',
      'now long enough body',
      base + 1000
    );
    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    expect(fake.created).toHaveLength(1);
    expect(readState(lastSyncFilePath)?.files['short.md']).toBe(base + 1000);
    expect(fake.buildIndexCount).toBe(1);
  });

  it('旧失败文件不影响新成功文件，也只会回写失败文件（#147）', async () => {
    const dir = tempDir();
    const lastSyncFilePath = join(dir, 'last_sync');
    const knowledgeDir = join(dir, 'knowledge');
    writeKnowledgeFile(
      knowledgeDir,
      'a-fail.md',
      'FAIL long enough content',
      base + 1000
    );
    writeKnowledgeFile(
      knowledgeDir,
      'b-ok.md',
      'OK long enough content',
      base + 2000
    );
    const failure = { active: true };
    const fake = createManager({
      failWhen: (content) => failure.active && content.includes('FAIL'),
    });
    const options = { knowledgeDir, lastSyncFilePath };

    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    expect(readState(lastSyncFilePath)?.files['b-ok.md']).toBe(base + 2000);

    // A 仍失败、B 未变化 ⇒ B 不重复回写
    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(0);
    expect(fake.created).toHaveLength(1);

    // A 修复后只回写 A
    failure.active = false;
    expect(await syncKnowledgeFiles(fake.impl, options)).toBe(1);
    expect(fake.created).toHaveLength(2);
    expect(fake.created[1]).toContain('FAIL');
    expect(readState(lastSyncFilePath)?.files['a-fail.md']).toBe(base + 1000);
  });

  it('兼容旧版单数值水位：旧文件不重复回写，新文件可同步', async () => {
    const dir = tempDir();
    const lastSyncFilePath = join(dir, 'last_sync');
    const knowledgeDir = join(dir, 'knowledge');
    writeFileSync(lastSyncFilePath, String(base + 500), 'utf-8');
    writeKnowledgeFile(knowledgeDir, 'old.md', 'OLD long enough content', base);
    writeKnowledgeFile(
      knowledgeDir,
      'new.md',
      'NEW long enough content',
      base + 1000
    );
    const fake = createManager({});

    expect(
      await syncKnowledgeFiles(fake.impl, {
        knowledgeDir,
        lastSyncFilePath,
      })
    ).toBe(1);
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]).toContain('NEW');

    // 迁移后旧文件基线保留：下一轮不再回写旧文件
    expect(
      await syncKnowledgeFiles(fake.impl, {
        knowledgeDir,
        lastSyncFilePath,
      })
    ).toBe(0);
    expect(fake.created).toHaveLength(1);
  });
});
