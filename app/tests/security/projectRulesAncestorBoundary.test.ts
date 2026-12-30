/**
 * P1（issue #2571）：项目规则只加载「cwd → 最近版本库根」链，不再读到文件系统根。
 *
 * 修复前 `discoverProjectDirs` 从 cwd 一路向上到磁盘根，于是共享临时目录、
 * 家目录父级、磁盘根上的 `ProjectRules.md` / `.project-rules/**` 都会被当成
 * 项目规则注入当前工作区提示词（规则污染 / 跨项目信息泄露）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createProjectRulesLoader } from '../../src/context/ProjectRulesLoader';

const tempRoots: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-ancestor-'));
  tempRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempRoots.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('#2571 项目规则祖先边界', () => {
  it('工作区外的祖先 ProjectRules.md 不再加载', async () => {
    const base = makeTempRoot();
    const ws = path.join(base, 'ws');
    fs.mkdirSync(ws);
    fs.writeFileSync(
      path.join(base, 'ProjectRules.md'),
      '# Ancestor\nOUTSIDE-RULE'
    );

    const files = await createProjectRulesLoader().getMemoryFiles(ws);
    expect(files.some((f) => f.content.includes('OUTSIDE-RULE'))).toBe(false);
  });

  it('版本库根（祖先）内的 ProjectRules.md 仍加载（不误伤）', async () => {
    const repo = makeTempRoot();
    fs.mkdirSync(path.join(repo, '.git'));
    const sub = path.join(repo, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'ProjectRules.md'),
      '# Repo\nREPO-ROOT-RULE'
    );

    const files = await createProjectRulesLoader().getMemoryFiles(sub);
    expect(files.some((f) => f.content.includes('REPO-ROOT-RULE'))).toBe(true);
  });
});
