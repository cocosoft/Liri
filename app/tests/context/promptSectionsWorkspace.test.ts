/**
 * P1-5（2026-12-05）：系统提示的项目类段落按**会话工作区**取值。
 *
 * 覆盖 `projectRules` / `toolsConvention` / `projectMeta` / `gitContext`：
 * 切换 `MemorySessionContext.workspacePath` 后内容随之变化（不再固定应用根），
 * 且 git 在会话工作区仓库内执行。
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { setCurrentSessionContext } from '@openliri/service/services/prompt/MemoryPromptProvider';
import { clearGitCache } from '../../src/context/GitDetector';
import { BUILTIN_SECTIONS } from '../../src/context/promptSections/builtinSections';

const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWorkspace(rules: string, tools: string, readme: string): string {
  const dir = makeDir('liri-prompt-ws-');
  writeFileSync(join(dir, 'AGENTS.md'), `# AGENTS\n\n${rules}\n`, 'utf8');
  writeFileSync(join(dir, 'TOOLS.md'), `# TOOLS\n\n${tools}\n`, 'utf8');
  writeFileSync(join(dir, 'README.md'), `# ${readme}\n`, 'utf8');
  return dir;
}

function useWorkspace(workspacePath: string): void {
  setCurrentSessionContext({
    sessionId: 's-test',
    turnCount: 1,
    duration: 0,
    startedAt: 0,
    workspacePath,
  });
}

describe('提示词项目类段落按会话工作区取值', () => {
  afterEach(() => {
    setCurrentSessionContext(null);
    clearGitCache();
  });

  it('projectRules / toolsConvention 随 workspacePath 切换（不读应用根）', async () => {
    const a = makeWorkspace('A-RULES', 'A-TOOLS', 'A-README');
    const b = makeWorkspace('B-RULES', 'B-TOOLS', 'B-README');

    useWorkspace(a);
    const rulesA = await Promise.resolve(
      BUILTIN_SECTIONS.projectRules.compute()
    );
    const toolsA = await Promise.resolve(
      BUILTIN_SECTIONS.toolsConvention.compute()
    );
    expect(rulesA).toContain('A-RULES');
    expect(toolsA).toContain('A-TOOLS');

    useWorkspace(b);
    const rulesB = await Promise.resolve(
      BUILTIN_SECTIONS.projectRules.compute()
    );
    const toolsB = await Promise.resolve(
      BUILTIN_SECTIONS.toolsConvention.compute()
    );
    expect(rulesB).toContain('B-RULES');
    expect(rulesB).not.toContain('A-RULES');
    expect(toolsB).toContain('B-TOOLS');
    expect(toolsB).not.toContain('A-TOOLS');
  });

  it('projectMeta 使用工作区 README 与目录名', async () => {
    const ws = makeWorkspace('RULES', 'TOOLS', 'WORKSPACE-README');
    useWorkspace(ws);

    const meta = await Promise.resolve(BUILTIN_SECTIONS.projectMeta.compute());

    expect(meta).toContain(`项目名称: ${basename(ws)}`);
    expect(meta).toContain('WORKSPACE-README');
  });

  it('gitContext 在 workspacePath 指向的仓库执行 git', async () => {
    const repo = makeDir('liri-prompt-git-');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '--allow-empty',
        '-m',
        'init',
        '-q',
      ],
      { cwd: repo }
    );
    execFileSync('git', ['checkout', '-q', '-b', 'liri-test-branch'], {
      cwd: repo,
    });

    clearGitCache();
    useWorkspace(repo);
    const text = await Promise.resolve(BUILTIN_SECTIONS.gitContext.compute());

    expect(text).toContain('## Git 上下文');
    expect(text).toContain('liri-test-branch');
  });
});

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});
