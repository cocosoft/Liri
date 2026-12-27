/**
 * GitHub #200：LLM 精选返回无效/幻觉 ID 时不得丢弃本来召回的 top-K 候选。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveAiAccess } from '@openliri/kernel/spi';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];
const restores: Array<() => void> = [];

function patchChatWithRole(content: string): void {
  const access = resolveAiAccess() as unknown as {
    chatWithRole: (...args: unknown[]) => Promise<unknown>;
  };
  const original = access.chatWithRole;
  access.chatWithRole = async () => ({
    content,
    model: 'fake-model',
    providerId: 'fake-provider',
    raw: {},
  });
  restores.push(() => {
    access.chatWithRole = original;
  });
}

afterEach(() => {
  while (restores.length > 0) restores.pop()?.();
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('LLM 精选无效 ID 降级（#200）', () => {
  it('全部无效 ID 时仍返回 top-K 召回候选', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-llm-fallback-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    for (let i = 0; i < 4; i++) {
      await manager.createMemory({
        content: `部署门禁 检查 规则 alpha 第${i}条`,
        metadata: createMemoryMetadata({
          name: `部署门禁${i}`,
          type: 'decision',
        }),
      });
    }
    patchChatWithRole('["nonexistent-id"]');

    const results = await manager.getRelevantMemories('部署门禁', 2);
    expect(results).toHaveLength(2);
  });

  it('返回有效 ID 子集时仍按 LLM 精选结果返回', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-llm-valid-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const created = [];
    for (let i = 0; i < 4; i++) {
      created.push(
        await manager.createMemory({
          content: `部署门禁 检查 规则 alpha 第${i}条`,
          metadata: createMemoryMetadata({
            name: `部署门禁${i}`,
            type: 'decision',
          }),
        })
      );
    }
    const target = created[0];
    patchChatWithRole(JSON.stringify([target.id]));

    const results = await manager.getRelevantMemories('部署门禁', 2);
    expect(results.map((m) => m.id)).toEqual([target.id]);
  });
});
