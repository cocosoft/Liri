/**
 * GitHub #96：压缩/大小上限必须覆盖所有实际写入路径（saveProgress / appendToMemory /
 * writeRawMemory），受保护类型同样受全局条目预算约束。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionMemoryManager } from '@openliri/service/session/memory/SessionMemoryManager';
import type { MemoryItem } from '@openliri/service/session/memory/types';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

/** 与实现中的 MAX_MEMORY_FILE_SIZE 同口径（10KB） */
const MAX_MEMORY_FILE_SIZE = 10_000;
const MAX_ITEMS = 60;
const RECENT_PER_TYPE = 15;

function makeService(): { service: SessionMemoryManager; baseDir: string } {
  const baseDir = mkdtempSync(join(tmpdir(), 'session-memory-live-compact-'));
  createdDirs.push(baseDir);
  return { service: new SessionMemoryManager(baseDir), baseDir };
}

function byteSize(path: string): number {
  return Buffer.byteLength(readFileSync(path, 'utf-8'), 'utf8');
}

describe('appendToMemory（实际提炼/降级追加路径）触发压缩', () => {
  it('追加 120 条文件变更 ⇒ 条目按类型上限裁剪且最新条目保留', () => {
    const { service } = makeService();
    const sessionId = 'sess-append-many';
    service.initMemory(sessionId);

    const items: MemoryItem[] = Array.from({ length: 120 }, (_, i) => ({
      type: 'file_change' as const,
      content: `工具 edit → src/very/long/path/file_${i}.ts（${'填充'.repeat(30)}）`,
    }));
    const memory = service.loadMemory(sessionId);
    service.appendToMemory(memory, items, { resetProgress: false });

    const path = service.getMemoryPath(sessionId);
    const reloaded = service.loadMemory(sessionId);
    expect(reloaded.items.length).toBeLessThanOrEqual(MAX_ITEMS);
    expect(
      reloaded.items.filter((item) => item.type === 'file_change').length
    ).toBeLessThanOrEqual(RECENT_PER_TYPE);
    expect(readFileSync(path, 'utf-8')).toContain('file_119.ts');
    expect(byteSize(path)).toBeLessThanOrEqual(MAX_MEMORY_FILE_SIZE);
  });
});

describe('saveProgress（未达阈值落盘进度路径）触发压缩', () => {
  it('受保护类型（决策）也受全局条目预算约束', () => {
    const { service } = makeService();
    const sessionId = 'sess-save-protected';
    service.initMemory(sessionId);

    const memory = service.loadMemory(sessionId);
    memory.items = Array.from({ length: 100 }, (_, i) => ({
      type: 'decision' as const,
      content: `决策 ${i}`,
    }));
    service.saveProgress(memory);

    const reloaded = service.loadMemory(sessionId);
    expect(reloaded.items.length).toBeLessThanOrEqual(MAX_ITEMS);
    expect(
      reloaded.items.filter((item) => item.type === 'decision').length
    ).toBeLessThanOrEqual(MAX_ITEMS);
  });

  it('超长内容写盘后文件仍不超过大小上限', () => {
    const { service } = makeService();
    const sessionId = 'sess-save-size';
    service.initMemory(sessionId);

    const memory = service.loadMemory(sessionId);
    memory.items = Array.from({ length: 30 }, (_, i) => ({
      type: 'discussion' as const,
      content: `讨论 ${i} ${'很长的内容'.repeat(450)}`,
    }));
    service.saveProgress(memory);

    const path = service.getMemoryPath(sessionId);
    expect(byteSize(path)).toBeLessThanOrEqual(MAX_MEMORY_FILE_SIZE);
    // 至少保留最近条目
    expect(readFileSync(path, 'utf-8')).toContain('讨论 29');
  });
});

describe('writeRawMemory（LLM 提炼覆写路径）触发压缩', () => {
  it('超限的原始 Markdown 写盘后不超过大小上限', () => {
    const { service } = makeService();
    const sessionId = 'sess-raw-size';
    service.initMemory(sessionId);

    const lines = ['# Session Memory', '', '## 关键讨论', ''];
    for (let i = 0; i < 200; i++) {
      lines.push(`- 讨论 ${i} ${'内容'.repeat(40)}`);
    }
    service.writeRawMemory(sessionId, lines.join('\n'));

    const path = service.getMemoryPath(sessionId);
    expect(byteSize(path)).toBeLessThanOrEqual(MAX_MEMORY_FILE_SIZE);
  });
});
