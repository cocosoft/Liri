/**
 * Phase 3.1：AGENTS.md / TOOLS.md 按 cwd → 工作区根层级合并（根在前、近 cwd 在后）。
 * 根外目录不读取根内文件；缺省 root 保持原顶层行为。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  readAgentsMd,
  readToolsMd,
} from '../../../packages/workspaces/src/workspaces/WorkspaceScanner';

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

function makeWorkspace(): { root: string; sub: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), 'ws-scan-root-'));
  roots.push(root);
  const sub = join(root, 'packages', 'app');
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(root, 'AGENTS.md'), 'ROOT-AGENTS\n', 'utf-8');
  writeFileSync(join(root, 'TOOLS.md'), 'ROOT-TOOLS\n', 'utf-8');
  writeFileSync(join(sub, 'AGENTS.md'), 'SUB-AGENTS\n', 'utf-8');
  writeFileSync(join(sub, 'TOOLS.md'), 'SUB-TOOLS\n', 'utf-8');
  const outside = mkdtempSync(join(tmpdir(), 'ws-scan-out-'));
  roots.push(outside);
  writeFileSync(join(outside, 'AGENTS.md'), 'OUT-AGENTS\n', 'utf-8');
  return { root, sub, outside };
}

describe('WorkspaceScanner — 指令层级合并', () => {
  it('指定 workspace root ⇒ 合并 root→cwd 的 AGENTS/TOOLS（根在前）', () => {
    const { root, sub } = makeWorkspace();

    const agents = readAgentsMd(sub, root);
    expect(agents).toContain('ROOT-AGENTS');
    expect(agents).toContain('SUB-AGENTS');
    expect(agents!.indexOf('ROOT-AGENTS')).toBeLessThan(
      agents!.indexOf('SUB-AGENTS')
    );

    const tools = readToolsMd(sub, root);
    expect(tools).toContain('ROOT-TOOLS');
    expect(tools).toContain('SUB-TOOLS');
    expect(tools!.indexOf('ROOT-TOOLS')).toBeLessThan(
      tools!.indexOf('SUB-TOOLS')
    );
  });

  it('cwd 在工作区根外 ⇒ 不读取根内文件', () => {
    const { root, outside } = makeWorkspace();
    const agents = readAgentsMd(outside, root);
    expect(agents).toContain('OUT-AGENTS');
    expect(agents).not.toContain('ROOT-AGENTS');
  });

  it('不传 root ⇒ 保持原顶层行为（不向上合并）', () => {
    const { root, sub } = makeWorkspace();
    const agents = readAgentsMd(sub);
    expect(agents).toContain('SUB-AGENTS');
    expect(agents).not.toContain('ROOT-AGENTS');
    void root;
  });
});
