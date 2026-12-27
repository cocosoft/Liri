/**
 * GitHub #331：AutoMemoryService 单轮不超过 maxMemoriesPerConversation，相似更新不重复占名额。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { AutoMemoryService } from '@openliri/infra/memory/services/AutoMemoryService';

const dirs: string[] = [];

function makeManager(): MemoryManagerImpl {
  const dir = mkdtempSync(join(tmpdir(), 'memory-auto-cap-'));
  dirs.push(dir);
  return new MemoryManagerImpl(dir);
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

describe('AutoMemoryService 会话上限（#331）', () => {
  it('单轮提取多条时只创建 maxMemoriesPerConversation 条', async () => {
    const manager = makeManager();
    const service = new AutoMemoryService(manager, {
      maxMemoriesPerConversation: 2,
    });
    const created = await service.processConversation('conv-1', [
      {
        role: 'user',
        content: '记住：项目里程碑是下周一发布',
        timestamp: new Date(),
      },
      { role: 'user', content: '我喜欢用 Rust 写后端', timestamp: new Date() },
      { role: 'user', content: '姓名：张三', timestamp: new Date() },
    ]);

    expect(created).toHaveLength(2);
    expect((await manager.getAllMemories()) as unknown[]).toHaveLength(2);
  });

  it('相似记忆重复更新不重复占名额，后续新记忆仍能写入', async () => {
    const manager = makeManager();
    const service = new AutoMemoryService(manager, {
      maxMemoriesPerConversation: 2,
    });
    const msgA = [
      { role: 'user', content: '我喜欢用 TypeScript', timestamp: new Date() },
    ];
    await service.processConversation('conv-2', msgA);
    await service.processConversation('conv-2', msgA);

    const createdB = await service.processConversation('conv-2', [
      { role: 'user', content: '我喜欢用 Rust', timestamp: new Date() },
    ]);

    expect(createdB).toHaveLength(1);
    expect((await manager.getAllMemories()) as unknown[]).toHaveLength(2);
  });
});
