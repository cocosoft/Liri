/**
 * Issue #435：KnowledgeBaseRegistry.updateBase 校验字段类型与空值。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-base-update-validation-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry.updateBase 字段校验', () => {
  it('非法字段保留原值，合法字段生效并驱动 active 过滤', async () => {
    await registry.listBases();

    const invalid = await registry.updateBase('default', {
      enabled: 'false',
      label: '   ',
      icon: 123,
    } as never);
    expect(invalid.enabled).toBe(true);
    expect(invalid.label).toBe('默认知识库');
    expect(invalid.icon).toBe('📚');
    expect((await registry.listActiveBases()).map((b) => b.name)).toContain(
      'default'
    );

    const valid = await registry.updateBase('default', {
      enabled: false,
      label: ' 新名称 ',
    });
    expect(valid.enabled).toBe(false);
    expect(valid.label).toBe('新名称');
    expect((await registry.listActiveBases()).map((b) => b.name)).not.toContain(
      'default'
    );
    const persisted = JSON.parse(
      readFileSync(join(root, '.pyapp-knowledge.json'), 'utf-8')
    ) as { bases: { default: { enabled: boolean; label: string } } };
    expect(persisted.bases.default.enabled).toBe(false);
    expect(persisted.bases.default.label).toBe('新名称');
  });
});
