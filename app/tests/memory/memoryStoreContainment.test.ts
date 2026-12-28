// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * GitHub #92（MemoryStore 部分）：会话目录路径穿越 / 根目录约束 / 换目录后的旧文件清理。
 *
 * 攻击面：`metadata.sessionId` 来自记忆数据（可能来自导入/同步），旧实现直接
 * `join(memoryDir, "sessions", sessionId)` 并先 `ensureDir`，`../` 可在记忆根外建目录；
 * 且切换 sessionId 后旧文件留在原目录，`listMemories` 会看到同一 id 的两份副本。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import type { Memory } from '@openliri/infra/memory/types/Memory';

const createdDirs: string[] = [];

function makeRoot(): { root: string; memoryDir: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'mem-containment-'));
  createdDirs.push(root);
  return {
    root,
    memoryDir: join(root, 'memory'),
    dbPath: join(root, 'app.db'),
  };
}

function makeMemory(
  id: string,
  sessionId?: string,
  content: string = `内容 ${id}`
): Memory {
  const now = new Date();
  return {
    id,
    content,
    metadata: createMemoryMetadata({
      name: id,
      type: 'user_fact',
      sessionId,
    }),
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 下向量库句柄可能未即时释放；清理失败不影响断言
    }
  }
});

describe('MemoryStore sessionId 路径约束（#92）', () => {
  it('拒绝路径穿越 / 分隔符 / 驱动器根 / 空字节，且不在根外建目录', async () => {
    const malicious = [
      '../escape',
      '..',
      '.',
      'a/b',
      'a\\b',
      'C:\\evil',
      'sess\0x',
    ];

    for (const sessionId of malicious) {
      const { root, memoryDir, dbPath } = makeRoot();
      const store = new MemoryStoreImpl(memoryDir, dbPath);

      await expect(
        store.saveMemory(makeMemory('m1', sessionId))
      ).rejects.toThrow();
      // 旧实现会在校验前 ensureDir(join(memoryDir, 'sessions', '../escape'))
      expect(existsSync(join(root, 'escape'))).toBe(false);
      expect(existsSync(join(root, 'evil'))).toBe(false);
      await store.close();
    }
  });

  it('合法 sessionId 仍按 sessions/{id}/ 落盘', async () => {
    const { memoryDir, dbPath } = makeRoot();
    const store = new MemoryStoreImpl(memoryDir, dbPath);

    await store.saveMemory(makeMemory('m1', 'session_ok'));
    await store.flushBatch();

    expect(existsSync(join(memoryDir, 'sessions', 'session_ok', 'm1.md'))).toBe(
      true
    );
    await store.close();
  });

  it('切换 sessionId（找到旧文件的新实例）⇒ 清理旧副本，列表不重复', async () => {
    const { memoryDir, dbPath } = makeRoot();
    const id = `memory_move_${randomUUID().slice(0, 8)}`;

    const first = new MemoryStoreImpl(memoryDir, dbPath);
    await first.saveMemory(makeMemory(id, 'session_a'));
    await first.flushBatch();
    await first.close();

    const second = new MemoryStoreImpl(memoryDir, dbPath);
    // 触发从磁盘找到旧路径并写入缓存
    expect((await second.readMemory(id))?.metadata.sessionId).toBe('session_a');

    await second.saveMemory(makeMemory(id, 'session_b', '新内容'));
    await second.flushBatch();

    const oldPath = join(memoryDir, 'sessions', 'session_a', `${id}.md`);
    const newPath = join(memoryDir, 'sessions', 'session_b', `${id}.md`);
    expect(existsSync(newPath)).toBe(true);
    expect(existsSync(oldPath)).toBe(false);

    const listed = await second.listMemories();
    expect(listed.filter((item) => item === id)).toHaveLength(1);
    await second.close();
  });

  it('global → session 切换同样清理旧副本', async () => {
    const { memoryDir, dbPath } = makeRoot();
    const id = `memory_global_${randomUUID().slice(0, 8)}`;
    const store = new MemoryStoreImpl(memoryDir, dbPath);

    await store.saveMemory(makeMemory(id));
    await store.flushBatch();
    const oldPath = join(memoryDir, 'global', `${id}.md`);
    expect(existsSync(oldPath)).toBe(true);

    await store.saveMemory(makeMemory(id, 'session_c', '搬走了'));
    await store.flushBatch();

    expect(existsSync(oldPath)).toBe(false);
    expect(
      existsSync(join(memoryDir, 'sessions', 'session_c', `${id}.md`))
    ).toBe(true);
    await store.close();
  });

  it('读接口对非法 id 抛错（不从缓存/根外读取）', async () => {
    const { root, memoryDir, dbPath } = makeRoot();
    mkdirSync(join(root, 'memory'), { recursive: true });
    writeFileSync(join(root, 'outside.md'), '外部文件', 'utf-8');
    const store = new MemoryStoreImpl(memoryDir, dbPath);

    await expect(store.readMemory('../outside')).rejects.toThrow();
    await store.close();
  });
});
