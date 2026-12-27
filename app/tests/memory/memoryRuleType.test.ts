/**
 * GitHub #223：MCP 规则笔记 type=rule 必须是合法记忆类型，扫描/重建索引后仍可检索。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RULE_MEMORY_TYPE,
  isValidMemoryType,
} from '@openliri/infra/memory';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { MemoryScannerImpl } from '@openliri/infra/memory/scanners/MemoryScanner';
import { MemoryRetrieverImpl } from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-rule-type-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('rule 记忆类型注册（#223）', () => {
  it('rule 是合法记忆类型', () => {
    expect(RULE_MEMORY_TYPE).toBe('rule');
    expect(isValidMemoryType('rule')).toBe(true);
  });

  it('rule 记忆可被扫描器读取并在重建索引后检索到', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'alpha 规则内容：发布前跑门禁',
      metadata: createMemoryMetadata({
        name: 'alpha-rule',
        type: RULE_MEMORY_TYPE,
        ruleNote: {
          rule: '发布前跑门禁',
          whyTrue: '避免回归',
          evidenceSeqs: [1],
          traps: ['跳过门禁'],
        },
      }),
    });
    await manager.getAllMemories(); // flush 落盘

    const scanned = await new MemoryScannerImpl().scan(dir);
    expect(scanned.map((m) => m.id)).toContain(created.id);

    const retriever = new MemoryRetrieverImpl(dir);
    await retriever.buildMemoryIndex();
    const hits = await retriever.searchMemories('alpha-rule');
    expect(hits.map((m) => m.id)).toContain(created.id);
    expect(hits.find((m) => m.id === created.id)?.metadata.ruleNote?.rule).toBe(
      '发布前跑门禁'
    );
  });
});
