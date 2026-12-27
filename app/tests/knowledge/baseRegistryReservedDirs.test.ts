/**
 * Issue #156：知识库注册表不得把内部保留目录登记为知识库。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let home: string;
let previousOverride: string | null;
let root: string;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-registry-reserved-'));
  setUserDataDirOverride(home);
  root = join(home, 'knowledge');
  for (const dir of [
    'default',
    'concept',
    'entity',
    'summary',
    'event-schema',
    'raw',
    'domains',
    'notes',
  ]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  const meta = (label: string, source: 'system' | 'user') => ({
    label,
    enabled: true,
    icon: '📁',
    createdAt: 1,
    source,
  });
  writeFileSync(
    join(root, '.pyapp-knowledge.json'),
    JSON.stringify({
      version: 1,
      bases: {
        default: meta('默认知识库', 'system'),
        concept: meta('concept', 'user'),
        entity: meta('entity', 'user'),
        'event-schema': meta('event-schema', 'user'),
        summary: meta('summary', 'user'),
      },
    })
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry 保留目录过滤', () => {
  it('扫描跳过保留目录并清理注册表中的历史污染条目', async () => {
    const registry = new KnowledgeBaseRegistry();
    const bases = await registry.listBases();

    expect(bases.map((b) => b.name).sort()).toEqual(['default', 'notes']);
    const persisted = JSON.parse(
      readFileSync(join(root, '.pyapp-knowledge.json'), 'utf-8')
    ) as { bases: Record<string, unknown> };
    for (const reserved of [
      'concept',
      'entity',
      'event-schema',
      'summary',
      'raw',
      'domains',
    ]) {
      expect(persisted.bases[reserved]).toBeUndefined();
      expect(existsSync(join(root, reserved))).toBe(true);
    }
  });

  it('创建知识库拒绝保留目录名', async () => {
    const registry = new KnowledgeBaseRegistry();
    await expect(registry.createBase('raw', '原始目录')).rejects.toThrow();
  });
});
