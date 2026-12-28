// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GitHub #95：isPinned / accessLevel / encrypted 及既有元数据字段的 frontmatter 往返；
 * 导出/导入 Markdown 同样保留这些字段；旧文件缺字段时向后兼容。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const createdDirs: string[] = [];

function makeDirs(): { root: string; memoryDir: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'mem-metadata-'));
  createdDirs.push(root);
  return {
    root,
    memoryDir: join(root, 'memory'),
    dbPath: join(root, 'app.db'),
  };
}

const VERIFIED_AT = new Date('2026-02-03T04:05:06.000Z');
const TESTED_AT = new Date('2026-02-04T05:06:07.000Z');

function makeRichMemory(id: string): Memory {
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const updatedAt = new Date('2026-01-02T00:00:00.000Z');
  return {
    id,
    content: '带完整元数据的记忆正文',
    metadata: createMemoryMetadata({
      name: 'rich',
      description: 'rich description',
      type: 'decision',
      createdAt,
      updatedAt,
      tags: ['alpha', 'beta'],
      priority: 2,
      importance: 0.9,
      author: 'tester',
      source: 'manual',
      sessionId: 'session_meta',
      isPinned: true,
      accessLevel: 'team',
      encrypted: true,
      verifiedAt: VERIFIED_AT,
      accessCount: 7,
      dreamSource: {
        type: 'conversation',
        ids: ['src-1', 'src-2'],
        dreamCycleId: 'cycle-1',
      },
      ruleNote: {
        rule: '先写测试',
        whyTrue: '验证行为',
        evidenceSeqs: [11, 12],
        traps: ['不要只看 mock'],
        testedAt: TESTED_AT,
      },
    }),
    createdAt,
    updatedAt,
  };
}

function expectRichFields(memory: Memory | null): void {
  expect(memory).not.toBeNull();
  const metadata = memory!.metadata;
  expect(metadata.isPinned).toBe(true);
  expect(metadata.accessLevel).toBe('team');
  expect(metadata.encrypted).toBe(true);
  expect(metadata.importance).toBe(0.9);
  expect(metadata.sessionId).toBe('session_meta');
  expect(metadata.verifiedAt?.toISOString()).toBe(VERIFIED_AT.toISOString());
  expect(metadata.accessCount).toBe(7);
  expect(metadata.dreamSource).toEqual({
    type: 'conversation',
    ids: ['src-1', 'src-2'],
    dreamCycleId: 'cycle-1',
  });
  expect(metadata.ruleNote).toEqual({
    rule: '先写测试',
    whyTrue: '验证行为',
    evidenceSeqs: [11, 12],
    traps: ['不要只看 mock'],
    testedAt: TESTED_AT,
  });
  expect(metadata.tags).toEqual(['alpha', 'beta']);
  expect(metadata.priority).toBe(2);
  expect(metadata.author).toBe('tester');
  expect(metadata.source).toBe('manual');
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('MemoryStore frontmatter 元数据往返（#95）', () => {
  it('isPinned/accessLevel/encrypted 等字段由新实例读回', async () => {
    const { memoryDir, dbPath } = makeDirs();
    const store = new MemoryStoreImpl(memoryDir, dbPath);
    const id = 'memory_rich_roundtrip';

    await store.saveMemory(makeRichMemory(id));
    await store.flushBatch();

    const reloaded = await new MemoryStoreImpl(memoryDir, dbPath).readMemory(
      id
    );
    expectRichFields(reloaded);
    expect(reloaded?.content).toBe('带完整元数据的记忆正文');
    await store.close();
  });

  it('导出 Markdown 写入字段；导入到新库后字段保留', async () => {
    const { root, memoryDir, dbPath } = makeDirs();
    const id = 'memory_export_roundtrip';
    const source = new MemoryStoreImpl(memoryDir, dbPath);
    await source.saveMemory(makeRichMemory(id));
    await source.flushBatch();
    await source.close();

    const exportDir = join(root, 'exports');
    const exported = await source.exportMemoryAsMarkdown(id, exportDir);
    const exportedRaw = readFileSync(exported, 'utf-8');
    expect(exportedRaw).toContain('isPinned: true');
    expect(exportedRaw).toContain('accessLevel: team');
    expect(exportedRaw).toContain('encrypted: true');
    expect(exportedRaw).toContain('importance: 0.9');
    expect(exportedRaw).toContain('sessionId: session_meta');

    const target = new MemoryStoreImpl(join(root, 'other-memory'), dbPath);
    const importedId = await target.importMemoryFromMarkdown(exported);
    await target.flushBatch();
    expect(importedId).toBe(id);

    expectRichFields(await target.readMemory(importedId));
    await target.close();
  });

  it('旧文件缺 isPinned/accessLevel/encrypted ⇒ 读回默认值（兼容）', async () => {
    const { memoryDir, dbPath } = makeDirs();
    const globalDir = join(memoryDir, 'global');
    mkdirSync(globalDir, { recursive: true });
    writeFileSync(
      join(globalDir, 'legacy.md'),
      [
        '---',
        'id: legacy',
        'name: legacy',
        'description: 旧文件',
        'type: user_fact',
        'createdAt: 2026-01-01T00:00:00.000Z',
        'updatedAt: 2026-01-01T00:00:00.000Z',
        '---',
        '',
        '旧内容',
        '',
      ].join('\n'),
      'utf-8'
    );

    const store = new MemoryStoreImpl(memoryDir, dbPath);
    const legacy = await store.readMemory('legacy');
    expect(legacy?.metadata.isPinned).toBe(false);
    expect(legacy?.metadata.encrypted).toBe(false);
    expect(legacy?.metadata.accessLevel).toBeUndefined();
    await store.close();
  });
});
