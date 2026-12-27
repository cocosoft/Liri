/**
 * Issue #1242：cloneBase 失败不留孤儿目录/幽灵注册条目。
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
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-rollback-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
  await registry.createBase('src', '源');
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

describe('KnowledgeBaseRegistry 失败回滚', () => {
  it('cloneBase persist 失败后清理目标目录与内存条目', async () => {
    const regPath = registry.getRegistryPath();
    rmSync(regPath, { force: true });
    mkdirSync(regPath);
    await expect(registry.cloneBase('src', 'cloneFail')).rejects.toThrow();
    expect(existsSync(join(root, 'cloneFail'))).toBe(false);
    expect(readFileSync(join(root, 'src', 'a.md'), 'utf-8')).toBe('SRC');

    rmSync(regPath, { recursive: true, force: true });
    const bases = await registry.listBases();
    expect(bases.map((b) => b.name)).not.toContain('cloneFail');

    const ok = await registry.cloneBase('src', 'cloneOk');
    expect(ok.name).toBe('cloneOk');
    expect(existsSync(join(root, 'cloneOk', 'a.md'))).toBe(true);
  });
});
