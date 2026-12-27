/**
 * GitHub #160：本地长期记忆写入（create/update/import）统一接入密钥扫描，
 * 命中即 fail-closed，不把敏感内容写入磁盘。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const FAKE_OPENAI_KEY = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
const FAKE_PEM =
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEfakebody\n-----END RSA PRIVATE KEY-----';
const dirs: string[] = [];

function makeManager(): { root: string; manager: MemoryManagerImpl } {
  const root = mkdtempSync(join(tmpdir(), 'memory-secret-scan-'));
  dirs.push(root);
  return { root, manager: new MemoryManagerImpl(root) };
}

function listMdFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.md') && entry.name !== 'MEMORY.md')
        out.push(full);
    }
  };
  walk(join(root, 'global'));
  walk(join(root, 'sessions'));
  return out;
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

describe('本地记忆写入密钥扫描（#160）', () => {
  it('createMemory 命中正文密钥 ⇒ 拒绝且不落盘', async () => {
    const { root, manager } = makeManager();
    await expect(
      manager.createMemory({
        content: `请记住这个 key: ${FAKE_OPENAI_KEY}`,
        metadata: createMemoryMetadata({ name: 'token', type: 'user_fact' }),
      })
    ).rejects.toThrow(/敏感信息/);
    expect(await manager.getAllMemories()).toHaveLength(0);
    expect(listMdFiles(root)).toHaveLength(0);
  });

  it('createMemory 命中 metadata（description/name/tags）⇒ 拒绝', async () => {
    const { root, manager } = makeManager();
    await expect(
      manager.createMemory({
        content: '普通正文',
        metadata: createMemoryMetadata({
          name: '账号',
          description: FAKE_PEM,
          type: 'user_fact',
        }),
      })
    ).rejects.toThrow(/敏感信息/);
    expect(await manager.getAllMemories()).toHaveLength(0);
    expect(listMdFiles(root)).toHaveLength(0);
  });

  it('updateMemory 写入密钥 ⇒ 拒绝且保留原内容', async () => {
    const { root, manager } = makeManager();
    const created = await manager.createMemory({
      content: '原始安全内容',
      metadata: createMemoryMetadata({ name: 'n', type: 'user_fact' }),
    });
    await manager.getAllMemories();

    await expect(
      manager.updateMemory(created.id, {
        content: `新内容 ${FAKE_OPENAI_KEY}`,
      })
    ).rejects.toThrow(/敏感信息/);

    const after = await manager.getMemory(created.id);
    expect(after?.content).toBe('原始安全内容');
    expect(listMdFiles(root).some((p) => p.includes(created.id))).toBe(true);
  });

  it('importMemoryFromMarkdown 含密钥 ⇒ 拒绝且不落盘', async () => {
    const { root, manager } = makeManager();
    const importDir = join(root, 'imports');
    mkdirSync(importDir, { recursive: true });
    const markdownPath = join(importDir, 'secret.md');
    writeFileSync(
      markdownPath,
      `---\nname: imported\ntype: reference\n---\n\n密钥 ${FAKE_OPENAI_KEY}\n`,
      'utf-8'
    );

    await expect(
      manager.importMemoryFromMarkdown(markdownPath)
    ).rejects.toThrow(/敏感信息/);
    expect(await manager.getAllMemories()).toHaveLength(0);
    expect(listMdFiles(root)).toHaveLength(0);
  });
});
