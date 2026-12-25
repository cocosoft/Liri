import { afterEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { discoverExternalSessionJsonlFiles } from '../../../packages/service/src/session/kernel/SessionExternalImportDiscovery';

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'liri-ext-discover-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('外部会话 JSONL 发现扫描（Codex external-agent-sessions detect 对齐）', () => {
  it('递归扫描 .jsonl，跳过非目标/跳过目录，按 mtime 降序并支持 limit 截断', async () => {
    const root = await makeTempDir();
    await fs.mkdir(join(root, 'nested'), { recursive: true });
    await fs.mkdir(join(root, 'node_modules'), { recursive: true });
    const older = join(root, 'older.jsonl');
    const newer = join(root, 'nested', 'newer.jsonl');
    await fs.writeFile(older, '{"role":"user","content":"older"}\n');
    await fs.writeFile(newer, '{"role":"user","content":"newer"}\n');
    await fs.writeFile(join(root, 'ignored.txt'), 'x');
    await fs.writeFile(
      join(root, 'node_modules', 'skip.jsonl'),
      '{"role":"user","content":"skip"}\n'
    );
    const base = new Date('2026-01-01T00:00:00Z');
    await fs.utimes(older, base, base);
    const later = new Date('2026-01-02T00:00:00Z');
    await fs.utimes(newer, later, later);

    const all = await discoverExternalSessionJsonlFiles({ roots: [root] });
    expect(all.files.map((f) => f.fileName)).toEqual([
      'newer.jsonl',
      'older.jsonl',
    ]);
    expect(all.scannedFiles).toBe(2);
    expect(all.truncated).toBe(false);
    expect(all.errors).toEqual([]);

    const limited = await discoverExternalSessionJsonlFiles({
      roots: [root],
      limit: 1,
    });
    expect(limited.files).toHaveLength(1);
    expect(limited.files[0].fileName).toBe('newer.jsonl');
    expect(limited.truncated).toBe(true);
  });

  it('不可访问目录记录 errors，maxDepth 截断生效', async () => {
    const root = await makeTempDir();
    await fs.mkdir(join(root, 'a', 'b'), { recursive: true });
    await fs.writeFile(
      join(root, 'a', 'b', 'deep.jsonl'),
      '{"role":"user","content":"deep"}\n'
    );
    const shallow = await discoverExternalSessionJsonlFiles({
      roots: [root],
      maxDepth: 1,
    });
    expect(shallow.files).toEqual([]);
    expect(shallow.truncated).toBe(true);
    const missing = await discoverExternalSessionJsonlFiles({
      roots: [join(root, 'does-not-exist')],
    });
    expect(missing.files).toEqual([]);
    expect(missing.errors).toHaveLength(1);
    expect(missing.errors[0].path).toContain('does-not-exist');
  });
});
