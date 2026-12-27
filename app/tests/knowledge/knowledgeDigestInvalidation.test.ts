/**
 * Issue #103：知识摘要 digest 内存缓存应随 knowledge:changed 事件失效。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import type { EventBus } from '@openliri/kernel';
import { KnowledgeDigestService } from '@openliri/knowledge/KnowledgeDigestService';

class FakeEventBus {
  private handlers = new Map<string, Set<(event: unknown) => void>>();

  subscribe(
    event: string,
    handler: (event: unknown) => void
  ): { unsubscribe: () => void } {
    const set = this.handlers.get(event) ?? new Set();
    set.add(handler);
    this.handlers.set(event, set);
    return { unsubscribe: () => set.delete(handler) };
  }

  emit(event: string, payload: unknown): void {
    for (const handler of this.handlers.get(event) ?? []) {
      handler(payload);
    }
  }
}

let home: string;
let previousOverride: string | null;
let knowledgeRoot: string;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-digest-invalidate-'));
  setUserDataDirOverride(home);
  knowledgeRoot = join(home, 'knowledge');
  mkdirSync(knowledgeRoot, { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeDigestService 缓存失效', () => {
  it('新增文档触发 knowledge:changed 后摘要检索能命中新内容', async () => {
    const docA = join(knowledgeRoot, 'a.md');
    writeFileSync(docA, '# 旧文档\n旧内容关键词 alpha');

    const bus = new FakeEventBus();
    const service = new KnowledgeDigestService(bus as unknown as EventBus);

    const before = await service.searchDigest('alpha');
    expect(before.map((d) => d.path.replaceAll('\\', '/'))).toContain('a.md');

    const docB = join(knowledgeRoot, 'b.md');
    writeFileSync(docB, '# 新文档\n新增关键词 beta');
    bus.emit('knowledge:changed', { action: 'created', filePath: docB });

    const afterAdd = await service.searchDigest('beta');
    expect(afterAdd.map((d) => d.path.replaceAll('\\', '/'))).toContain('b.md');
  });

  it('删除文档触发 knowledge:changed 后不再命中旧摘要', async () => {
    const docA = join(knowledgeRoot, 'a.md');
    writeFileSync(docA, '# 旧文档\n旧内容关键词 alpha');

    const bus = new FakeEventBus();
    const service = new KnowledgeDigestService(bus as unknown as EventBus);
    expect(await service.searchDigest('alpha')).toHaveLength(1);

    expect(existsSync(docA)).toBe(true);
    unlinkSync(docA);
    bus.emit('knowledge:changed', { action: 'deleted', filePath: docA });

    expect(await service.searchDigest('alpha')).toEqual([]);
  });
});
