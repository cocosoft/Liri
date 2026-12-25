/**
 * 知识库名称/克隆目标路径穿越回归（P0-04）
 *
 * 约束：createBase / cloneBase / duplicateConfig 的 name/target 只能是
 * 知识库根下单段安全名称，禁止越出根目录建删或复制目录。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, basename } from 'path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;
let outside: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-kb-name-'));
  outside = join(root, '..', `escape-${basename(root)}`);
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
  await registry.listBases();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('KnowledgeBaseRegistry 名称路径穿越防护', () => {
  it('createBase 拒绝 ../ 目标且不在根外建目录', async () => {
    const target = `../${basename(outside)}`;

    await expect(registry.createBase(target, '越界')).rejects.toThrow();
    expect(existsSync(outside)).toBe(false);
    expect((await registry.listBases()).some((b) => b.name === target)).toBe(
      false
    );
  });

  it('cloneBase 拒绝 ../ 目标且不在根外复制目录', async () => {
    const target = `../${basename(outside)}`;

    await expect(registry.cloneBase('default', target)).rejects.toThrow();
    expect(existsSync(outside)).toBe(false);
  });

  it('duplicateConfig 拒绝 ../ 目标且不在根外建目录', async () => {
    const target = `../${basename(outside)}`;

    await expect(registry.duplicateConfig('default', target)).rejects.toThrow();
    expect(existsSync(outside)).toBe(false);
  });

  it('拒绝多段名称/空名称/点名称', async () => {
    await expect(registry.createBase('a/b', '多段')).rejects.toThrow();
    await expect(registry.createBase('..', '点')).rejects.toThrow();
    await expect(registry.createBase('', '空')).rejects.toThrow();
  });

  it('合法的中文与字母名称仍可创建', async () => {
    const base = await registry.createBase('笔记-notes', '笔记');
    expect(base.name).toBe('笔记-notes');
    expect(existsSync(join(root, '笔记-notes'))).toBe(true);
  });
});
