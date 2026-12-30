/**
 * P0（issue #2597）：`resolveInstructionDirs` 在 Windows 上必须按**大小写不敏感**判定
 * 「已到工作区根」，否则大小写变体的 workspaceRoot 会让扫描越过根、读取工作区外的祖先
 * `AGENTS.md` / `TOOLS.md` 并注入提示词。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  clearWorkspaceCache,
  readAgentsMd,
} from '../../../packages/workspaces/src/workspaces/WorkspaceScanner';

const created: string[] = [];
const windowsOnly = process.platform === 'win32' ? it : it.skip;

function makeTree(): { base: string; root: string; sub: string } {
  const base = mkdtempSync(join(tmpdir(), 'scanner-case-'));
  created.push(base);
  const root = join(base, 'WorkspaceRoot');
  const sub = join(root, 'Sub');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(base, 'AGENTS.md'), 'OUTSIDE-PARENT-RULE\n', 'utf-8');
  writeFileSync(join(root, 'AGENTS.md'), 'WORKSPACE-ROOT-RULE\n', 'utf-8');
  return { base, root, sub };
}

afterEach(() => {
  clearWorkspaceCache();
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('WorkspaceScanner.resolveInstructionDirs — 工作区根边界（#2597）', () => {
  windowsOnly('大小写变体的 workspaceRoot 不越界读取父目录规则', () => {
    const { sub, root } = makeTree();

    const merged = readAgentsMd(sub, root.toLowerCase());

    expect(merged).toContain('WORKSPACE-ROOT-RULE');
    expect(merged).not.toContain('OUTSIDE-PARENT-RULE');
  });

  windowsOnly('同大小写调用仍只读到工作区根为止', () => {
    const { sub, root } = makeTree();

    const merged = readAgentsMd(sub, root);

    expect(merged).toContain('WORKSPACE-ROOT-RULE');
    expect(merged).not.toContain('OUTSIDE-PARENT-RULE');
  });
});
