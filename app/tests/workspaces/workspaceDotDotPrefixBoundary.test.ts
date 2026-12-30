/**
 * 合法 `..` 前缀目录在工作区 ignore/指令层级判定中的回归（issue #2514）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { searchWorkspaceFiles } from '../../../packages/workspaces/src/workspaces/files/WorkspaceFiles';
import {
  clearWorkspaceCache,
  readAgentsMd,
} from '../../../packages/workspaces/src/workspaces/WorkspaceScanner';

const roots: string[] = [];

afterAll(() => {
  clearWorkspaceCache();
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('`..` 前缀合法目录边界（issue #2514）', () => {
  it('..cache 正常应用 .gitignore', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-dotdot-ignore-'));
    roots.push(root);
    mkdirSync(join(root, '..cache'), { recursive: true });
    writeFileSync(join(root, '.gitignore'), '..cache/\n', 'utf-8');
    writeFileSync(join(root, '..cache', 'x.txt'), 'x', 'utf-8');

    const result = await searchWorkspaceFiles(root, {
      query: 'x',
      includeHidden: true,
      respectGitignore: true,
    });
    expect(result.matches.map((m) => m.path)).not.toContain('..cache/x.txt');
  });

  it('..cache 中读取根层 AGENTS.md', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-dotdot-agents-'));
    roots.push(root);
    mkdirSync(join(root, '..cache'), { recursive: true });
    writeFileSync(join(root, 'AGENTS.md'), 'ROOT-RULE\n', 'utf-8');

    const merged = readAgentsMd(join(root, '..cache'), root);
    expect(merged ?? '').toContain('ROOT-RULE');
  });
});
