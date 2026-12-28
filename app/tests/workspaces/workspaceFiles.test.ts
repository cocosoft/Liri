/**
 * Phase 2.1：工作区只读文件服务（对标 DSH workspace-files 的核心能力）。
 * 覆盖：行分页读取、字节区间、目录列举、搜索、越界拒绝、二进制/非文本拒绝。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  getWorkspacePathVersion,
  listWorkspaceDirectory,
  readWorkspaceFileBytes,
  readWorkspaceFileText,
  searchWorkspaceFiles,
  statWorkspaceFile,
  WorkspaceFileError,
} from '../../../packages/workspaces/src/workspaces/files/WorkspaceFiles';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function makeWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ws-files-'));
  roots.push(root);
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'a.ts'), 'line1\nline2\nline3\n', 'utf-8');
  writeFileSync(join(root, 'README.md'), 'hello\n', 'utf-8');
  writeFileSync(join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  return root;
}

describe('WorkspaceFiles — 读取与边界', () => {
  it('readText 按 1 起算行窗口返回 lines/eof', async () => {
    const root = makeWorkspace();
    const page = await readWorkspaceFileText(root, 'src/a.ts', {
      offset: 2,
      limit: 1,
    });
    expect(page.text).toBe('line2');
    expect(page.lines).toBe(1);
    expect(page.offset).toBe(2);
    expect(page.eof).toBe(false);

    const last = await readWorkspaceFileText(root, 'src/a.ts', {
      offset: 3,
    });
    expect(last.text).toBe('line3');
    expect(last.eof).toBe(true);
  });

  it('readBytes 按字节窗口读取二进制且不按文本拒绝', async () => {
    const root = makeWorkspace();
    const part = await readWorkspaceFileBytes(root, 'binary.bin', {
      offset: 1,
      length: 2,
    });
    expect(Array.from(part.data)).toEqual([1, 2]);
    expect(part.eof).toBe(false);
  });

  it('二进制文件按文本读取 ⇒ not-text', async () => {
    const root = makeWorkspace();
    await expect(
      readWorkspaceFileText(root, 'binary.bin')
    ).rejects.toMatchObject({
      code: 'not-text',
    });
  });

  it('越界路径（.. / 绝对路径在根外）⇒ outside-workspace', async () => {
    const root = makeWorkspace();
    await expect(
      readWorkspaceFileText(root, '../outside.txt')
    ).rejects.toBeInstanceOf(WorkspaceFileError);
    await expect(
      statWorkspaceFile(root, join(root, '..', 'outside.txt'))
    ).rejects.toMatchObject({ code: 'outside-workspace' });
  });

  it('非法分页参数 ⇒ invalid-request', async () => {
    const root = makeWorkspace();
    await expect(
      readWorkspaceFileText(root, 'README.md', { offset: 0 })
    ).rejects.toMatchObject({ code: 'invalid-request' });
  });

  it('目录列举返回直接子项并排序', async () => {
    const root = makeWorkspace();
    const listing = await listWorkspaceDirectory(root, '');
    expect(listing.entries.map((e) => e.name)).toEqual([
      'binary.bin',
      'README.md',
      'src',
    ]);
    expect(listing.entries.find((e) => e.name === 'src')?.kind).toBe(
      'directory'
    );
    expect(listing.truncated).toBe(false);
  });

  it('目录列举拒绝指向根外的符号链接/目录联接', async () => {
    const root = makeWorkspace();
    const outside = mkdtempSync(join(tmpdir(), 'ws-files-out-'));
    roots.push(outside);
    writeFileSync(join(outside, 'secret.txt'), 'secret', 'utf-8');
    const link = join(root, 'escape');
    try {
      symlinkSync(
        outside,
        link,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch {
      return; // 环境不允许创建链接时跳过
    }
    await expect(listWorkspaceDirectory(root, 'escape')).rejects.toMatchObject({
      code: 'outside-workspace',
    });
  });

  it('路径版本指纹：新增/修改文件后 version 变化，文件目标单独计算', async () => {
    const root = makeWorkspace();
    const before = await getWorkspacePathVersion(root);
    expect(before.truncated).toBe(false);

    writeFileSync(
      join(root, 'src', 'new-file.ts'),
      'export const x = 1;\n',
      'utf-8'
    );
    const afterAdd = await getWorkspacePathVersion(root);
    expect(afterAdd.version).not.toBe(before.version);

    // Windows 文件时间戳按系统时钟粒度刷新；同尺寸快速覆写需等待时间戳可见。
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeFileSync(
      join(root, 'src', 'new-file.ts'),
      'export const x = 2;\n',
      'utf-8'
    );
    const afterModify = await getWorkspacePathVersion(root);
    expect(afterModify.version).not.toBe(afterAdd.version);

    const fileV1 = await getWorkspacePathVersion(root, 'README.md');
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeFileSync(join(root, 'README.md'), 'changed\n', 'utf-8');
    const fileV2 = await getWorkspacePathVersion(root, 'README.md');
    expect(fileV2.version).not.toBe(fileV1.version);
  });

  it('路径版本指纹跳过 .git/node_modules 子目录，但直接目标仍计算', async () => {
    const root = makeWorkspace();
    const depDir = join(root, 'node_modules', 'pkg');
    mkdirSync(depDir, { recursive: true });
    writeFileSync(join(depDir, 'a.js'), 'v1', 'utf-8');
    const before = await getWorkspacePathVersion(root);

    writeFileSync(join(depDir, 'a.js'), 'v2', 'utf-8');
    const afterDepChange = await getWorkspacePathVersion(root);
    expect(afterDepChange.version).toBe(before.version);

    writeFileSync(join(root, 'root-change.txt'), 'x', 'utf-8');
    const afterRootChange = await getWorkspacePathVersion(root);
    expect(afterRootChange.version).not.toBe(before.version);

    const depFileBefore = await getWorkspacePathVersion(
      root,
      'node_modules/pkg/a.js'
    );
    writeFileSync(join(depDir, 'a.js'), 'v3', 'utf-8');
    const depFileAfter = await getWorkspacePathVersion(
      root,
      'node_modules/pkg/a.js'
    );
    expect(depFileAfter.version).not.toBe(depFileBefore.version);
  });

  it('搜索默认遵循 .gitignore；respectGitignore=false 时包含忽略项', async () => {
    const root = makeWorkspace();
    writeFileSync(
      join(root, '.gitignore'),
      'secret.txt\nignored-dir/\n',
      'utf-8'
    );
    writeFileSync(join(root, 'secret.txt'), 'x', 'utf-8');
    mkdirSync(join(root, 'ignored-dir'), { recursive: true });
    writeFileSync(join(root, 'ignored-dir', 'deep.txt'), 'x', 'utf-8');

    const defaultResult = await searchWorkspaceFiles(root, { query: '' });
    const defaultPaths = defaultResult.matches.map((m) => m.path);
    expect(defaultPaths).not.toContain('secret.txt');
    expect(defaultPaths.some((p) => p.startsWith('ignored-dir'))).toBe(false);

    const rawResult = await searchWorkspaceFiles(root, {
      query: '',
      respectGitignore: false,
    });
    const rawPaths = rawResult.matches.map((m) => m.path);
    expect(rawPaths).toContain('secret.txt');
    expect(rawPaths).toContain('ignored-dir/deep.txt');
  });

  it('搜索遵循嵌套 .gitignore、反选与 .git/info/exclude', async () => {
    const root = makeWorkspace();
    mkdirSync(join(root, 'src', 'ignored-dir'), { recursive: true });
    writeFileSync(
      join(root, 'src', '.gitignore'),
      '*.generated.ts\n!keep.generated.ts\nignored-dir/\n',
      'utf-8'
    );
    writeFileSync(join(root, 'src', 'a.generated.ts'), 'x', 'utf-8');
    writeFileSync(join(root, 'src', 'keep.generated.ts'), 'x', 'utf-8');
    writeFileSync(join(root, 'src', 'ignored-dir', 'deep.txt'), 'x', 'utf-8');
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    writeFileSync(
      join(root, '.git', 'info', 'exclude'),
      'local-secret.txt\n',
      'utf-8'
    );
    writeFileSync(join(root, 'local-secret.txt'), 'x', 'utf-8');

    const result = await searchWorkspaceFiles(root, { query: '' });
    const paths = result.matches.map((m) => m.path);
    expect(paths).not.toContain('src/a.generated.ts');
    expect(paths).not.toContain('src/ignored-dir');
    expect(paths).not.toContain('src/ignored-dir/deep.txt');
    expect(paths).not.toContain('local-secret.txt');
    expect(paths).toContain('src/keep.generated.ts');

    const raw = await searchWorkspaceFiles(root, {
      query: '',
      respectGitignore: false,
    });
    const rawPaths = raw.matches.map((m) => m.path);
    expect(rawPaths).toContain('src/a.generated.ts');
    expect(rawPaths).toContain('src/ignored-dir/deep.txt');
    expect(rawPaths).toContain('local-secret.txt');
    expect(rawPaths).toContain('src/keep.generated.ts');
  });

  it('搜索按名称/相对路径匹配并支持 limit/truncated', async () => {
    const root = makeWorkspace();
    const result = await searchWorkspaceFiles(root, { query: 'src/a' });
    expect(result.matches.some((m) => m.path === 'src/a.ts')).toBe(true);

    const limited = await searchWorkspaceFiles(root, {
      query: '',
      limit: 1,
    });
    expect(limited.matches).toHaveLength(1);
  });
});
