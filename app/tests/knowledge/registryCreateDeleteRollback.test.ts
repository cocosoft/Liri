/**
 * Issue #1292：KnowledgeBaseRegistry createBase/deleteBase 失败回滚一致性。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-create-delete-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
  await registry.createBase('src', 'Source');
  writeFileSync(join(root, 'src', 'a.md'), 'SRC', 'utf-8');
  await registry.listBases();
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry 创建/删除失败回滚', () => {
  it('persist 失败不留下孤儿目录或丢失已删除 base 目录', async () => {
    const regPath = registry.getRegistryPath();
    rmSync(regPath, { force: true });
    mkdirSync(regPath);

    await expect(registry.createBase('failBase', 'Fail')).rejects.toThrow();
    expect(existsSync(join(root, 'failBase'))).toBe(false);

    await expect(registry.deleteBase('src')).rejects.toThrow();
    expect(existsSync(join(root, 'src', 'a.md'))).toBe(true);

    rmSync(regPath, { recursive: true, force: true });
    const bases = await registry.listBases();
    const names = bases.map((b) => b.name);
    expect(names).toContain('src');
    expect(names).not.toContain('failBase');

    await registry.deleteBase('src');
    expect(existsSync(join(root, 'src'))).toBe(false);
    expect((await registry.listBases()).map((b) => b.name)).not.toContain(
      'src'
    );
  });
});
