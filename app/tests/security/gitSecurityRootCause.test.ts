/**
 * #1936/#1937/#1994：git 只读/危险配置/保护分支根因修复回归。
 */
import { describe, expect, it } from 'bun:test';
import { isGitReadOnlyCommand } from '@openliri/infra/security';
import { isDangerousGitConfigSurface } from '@openliri/infra/security/patterns/gitCommandPolicy';
import { validateGitCommand } from '@openliri/infra/security/git/gitSafety';
import { CommandSemanticsAnalyzer } from '@openliri/infra/security/commandSemantics';

describe('#1994 shell 词法绕过修复', () => {
  it('引号/反斜杠/贴写危险参数不得判只读', () => {
    for (const cmd of [
      'git diff "--ext-diff"',
      "git diff '--ext-diff'",
      'git diff --ext\\-diff',
      'git log "--output=x"',
      'git show "--textconv"',
      'git -c core.pager=sh log',
      'git "-c" core.pager=sh log',
      'git -ccore.pager=sh log',
    ]) {
      expect(isGitReadOnlyCommand(cmd), cmd).toBe(false);
    }
    expect(isGitReadOnlyCommand('git status')).toBe(true);
    expect(isGitReadOnlyCommand('git log --oneline -5')).toBe(true);
    expect(isGitReadOnlyCommand('git config --get user.name')).toBe(true);
  });

  it('危险配置面识别引号/贴写 -c 与 config 危险键', () => {
    for (const cmd of [
      'git "-c" core.pager=sh log',
      'git -ccore.pager=sh log',
      'git config --global core.pager "sh -c id"',
    ]) {
      expect(isDangerousGitConfigSurface(cmd), cmd).toBe(true);
    }
    expect(isDangerousGitConfigSurface('git config --get user.name')).toBe(
      false
    );
  });
});

describe('#1936 保护分支判定补齐', () => {
  it('refspec 删除 / --mirror / origin/main reset', () => {
    expect(
      validateGitCommand('git push origin :main').issues.map((i) => i.type)
    ).toContain('protected-branch');
    expect(
      validateGitCommand('git push --mirror origin').issues.map((i) => i.type)
    ).toContain('protected-branch');
    expect(
      validateGitCommand('git reset --hard origin/main', {
        allowHardReset: true,
      }).issues.map((i) => i.type)
    ).toContain('protected-branch');
  });
});

describe('#1937 CommandSemantics git 只读/args', () => {
  it('写/破坏 git 命令不再误判只读；args 不含子命令', () => {
    const analyzer = new CommandSemanticsAnalyzer();
    expect(analyzer.analyzeCommand('git status').isReadOnly).toBe(true);
    for (const cmd of [
      'git push --force origin main',
      'git branch -D feat',
      'git config user.name x',
      'git reset --hard origin/main',
    ]) {
      const sem = analyzer.analyzeCommand(cmd);
      expect(sem.isReadOnly, cmd).toBe(false);
      expect(sem.isDestructive, cmd).toBe(true);
    }
    const sem = analyzer.analyzeCommand('git push --force origin main');
    expect(sem.args).toEqual(['origin', 'main']);
  });
});
