/**
 * git 命令安全策略回归（2026-12-30，#1878）。
 *
 * 锁住此前不可达 / 误判的判据：
 *  - force push / 受保护分支 / rebase 重写策略确实生效；
 *  - 显式 deny 必 deny、ask 对已知子命令生效；
 *  - 全局选项（-C / -c）与短选项合写解析正确；
 *  - 只读子命令判定不放过写形态；
 *  - commandSemantics 的 git 只读判定复用单一事实源。
 */
import { describe, it, expect } from 'bun:test';
import {
  validateGitCommand,
  parseGitCommand,
  isGitSafeSubcommand,
  isProtectedBranch,
} from '../../../packages/infra/src/security/git/gitSafety';
import { CommandSemanticsAnalyzer } from '../../../packages/infra/src/security/commandSemantics';

describe('gitSafety 强制推送与受保护分支', () => {
  it('git push --force origin main 报 force-push 与 protected-branch 并 deny', () => {
    const result = validateGitCommand('git push --force origin main');
    const types = result.issues.map((issue) => issue.type);
    expect(types).toContain('force-push');
    expect(types).toContain('protected-branch');
    expect(result.behavior).toBe('deny');
    expect(result.safe).toBe(false);
  });

  it('--force-with-lease 与 -fu 合写也识别为强制推送', () => {
    for (const command of [
      'git push --force-with-lease origin main',
      'git push -fu origin main',
    ]) {
      const result = validateGitCommand(command);
      expect(result.parsedCommand.hasForceFlag).toBe(true);
      expect(result.issues.map((issue) => issue.type)).toContain('force-push');
    }
  });

  it('push refspec 目标分支参与受保护分支判定', () => {
    const result = validateGitCommand(
      'git push --force origin HEAD:refs/heads/main'
    );
    expect(result.parsedCommand.targetBranch).toBe('main');
    expect(result.issues.map((issue) => issue.type)).toContain(
      'protected-branch'
    );
  });

  it('allowForcePush 放行且非保护分支时仅需确认', () => {
    const result = validateGitCommand('git push --force origin feature', {
      allowForcePush: true,
    });
    expect(result.behavior).toBe('ask');
    expect(result.issues).toEqual([]);
  });

  it('+refspec 视为强制推送并检查保护分支', () => {
    const result = validateGitCommand('git push origin +main');
    expect(result.parsedCommand.hasForceFlag).toBe(true);
    const types = result.issues.map((issue) => issue.type);
    expect(types).toContain('force-push');
    expect(types).toContain('protected-branch');
    expect(result.behavior).toBe('deny');
  });

  it('多 refspec / --all / --delete 也检查保护分支', () => {
    expect(
      validateGitCommand('git push --force origin feature main').issues.map(
        (issue) => issue.type
      )
    ).toContain('protected-branch');
    expect(
      validateGitCommand('git push --force origin --all').issues.map(
        (issue) => issue.type
      )
    ).toContain('protected-branch');
    expect(
      validateGitCommand('git push --delete origin main').issues.map(
        (issue) => issue.type
      )
    ).toContain('protected-branch');
  });
});

describe('gitSafety 其它破坏性策略', () => {
  it('reset --hard 触发 hard-reset', () => {
    const result = validateGitCommand('git reset --hard main');
    expect(result.issues.map((issue) => issue.type)).toContain('hard-reset');
  });

  it('clean -fdx 合写触发 destructive clean', () => {
    const result = validateGitCommand('git clean -fdx');
    expect(result.issues.map((issue) => issue.type)).toContain(
      'history-rewrite'
    );
  });

  it('rebase -i 触发 history-rewrite', () => {
    const result = validateGitCommand('git rebase -i HEAD~2');
    expect(result.issues.map((issue) => issue.type)).toContain(
      'history-rewrite'
    );
  });

  it('rebase --interactive / -ri 与 filter-branch 均触发 history-rewrite', () => {
    for (const command of [
      'git rebase --interactive HEAD~2',
      'git rebase -ri HEAD~2',
      'git filter-branch HEAD',
    ]) {
      expect(
        validateGitCommand(command).issues.map((issue) => issue.type)
      ).toContain('history-rewrite');
    }
  });

  it('clean dry-run 不误报，--forc 前缀仍触发', () => {
    expect(
      validateGitCommand('git clean -nd').issues.map((issue) => issue.type)
    ).not.toContain('history-rewrite');
    expect(
      validateGitCommand('git clean --forc').issues.map((issue) => issue.type)
    ).toContain('history-rewrite');
  });
});

describe('gitSafety 显式 deny / ask', () => {
  it('denySubcommands 命中已知子命令 ⇒ deny（不是 ask）', () => {
    const result = validateGitCommand('git status', {
      denySubcommands: ['status'],
    });
    expect(result.behavior).toBe('deny');
    expect(result.safe).toBe(false);
    expect(result.issues.map((issue) => issue.type)).toContain(
      'denied-subcommand'
    );
  });

  it('denySubcommands 命中未知子命令也 ⇒ deny（不被未知早返回吞掉）', () => {
    const result = validateGitCommand('git custom-cmd', {
      denySubcommands: ['custom-cmd'],
    });
    expect(result.behavior).toBe('deny');
    expect(result.safe).toBe(false);
  });

  it('askSubcommands 对已知子命令生效', () => {
    const result = validateGitCommand('git status', {
      askSubcommands: ['status'],
    });
    expect(result.behavior).toBe('ask');
  });
});

describe('gitSafety 解析与只读判定', () => {
  it('跳过全局选项 -C / -c 后再取子命令', () => {
    expect(parseGitCommand('git -C /tmp status').subcommand).toBe('status');
    expect(
      parseGitCommand('git -c core.pager=sh log --oneline').subcommand
    ).toBe('log');
  });

  it('跳过 --attr-source 带值全局选项', () => {
    const command = 'git --attr-source HEAD push --force origin main';
    expect(parseGitCommand(command).subcommand).toBe('push');
    const result = validateGitCommand(command);
    expect(result.issues.map((issue) => issue.type)).toContain('force-push');
    expect(result.behavior).toBe('deny');
  });

  it('push 的 remote 与目标分支解析正确', () => {
    const parsed = parseGitCommand('git push --force origin main');
    expect(parsed.remoteUrl).toBe('origin');
    expect(parsed.targetBranch).toBe('main');
  });

  it('isGitSafeSubcommand 拒绝可写的 branch/tag/config/remote 形态', () => {
    expect(isGitSafeSubcommand('git branch -D feat')).toBe(false);
    expect(isGitSafeSubcommand('git tag -d v1')).toBe(false);
    expect(isGitSafeSubcommand('git config user.name x')).toBe(false);
    expect(isGitSafeSubcommand('git remote add origin x')).toBe(false);
    expect(isGitSafeSubcommand('git reflog expire --all')).toBe(false);
  });

  it('isGitSafeSubcommand 保留只读查询形态', () => {
    expect(isGitSafeSubcommand('git status')).toBe(true);
    expect(isGitSafeSubcommand('git log --oneline -5')).toBe(true);
    expect(isGitSafeSubcommand('git branch --list')).toBe(true);
    expect(isGitSafeSubcommand('git tag --list')).toBe(true);
    expect(isGitSafeSubcommand('git config --get user.name')).toBe(true);
    expect(isGitSafeSubcommand('git remote -v')).toBe(true);
  });

  it('isGitSafeSubcommand 拒绝 -c 配置注入（含贴写）与 archive 落盘', () => {
    expect(isGitSafeSubcommand('git -c core.pager=sh log')).toBe(false);
    expect(isGitSafeSubcommand('git -cfoo=bar log')).toBe(false);
    expect(isGitSafeSubcommand('git archive -o out.zip HEAD')).toBe(false);
    expect(isGitSafeSubcommand('git grep TODO')).toBe(false);
    expect(isGitSafeSubcommand('git grep -Osh foo')).toBe(false);
    expect(isGitSafeSubcommand('git config -ef /tmp/x')).toBe(false);
  });

  it('解析支持 tab 分隔的 git 命令', () => {
    expect(parseGitCommand('git\t-C\t/tmp\tstatus').subcommand).toBe('status');
  });

  it('validateGitCommand 对只读子命令的写形态 / 配置注入不再 allow', () => {
    expect(validateGitCommand('git config user.name x').behavior).not.toBe(
      'allow'
    );
    expect(validateGitCommand('git branch -D feat').behavior).not.toBe('allow');
    expect(validateGitCommand('git -c core.pager=sh log').behavior).not.toBe(
      'allow'
    );
    expect(validateGitCommand('git status').behavior).toBe('allow');
  });

  it('短选项贴写值不误判为 force flag', () => {
    expect(parseGitCommand('git -cfoo=bar log').hasForceFlag).toBe(false);
  });
});

describe('commandSemantics git 只读判定复用单一事实源', () => {
  const analyzer = new CommandSemanticsAnalyzer();

  it('写形态不再被前缀 startsWith 误判为只读', () => {
    expect(analyzer.isReadOnlyGitCommand('git branch -D feat')).toBe(false);
    expect(analyzer.isReadOnlyGitCommand('git tag -d v1')).toBe(false);
    expect(analyzer.isReadOnlyGitCommand('git remote add origin x')).toBe(
      false
    );
  });

  it('只读形态保持放行', () => {
    expect(analyzer.isReadOnlyGitCommand('git status')).toBe(true);
    expect(analyzer.isReadOnlyGitCommand('git branch --list')).toBe(true);
    expect(analyzer.isReadOnlyGitCommand('git log --oneline -5')).toBe(true);
  });

  it('只读清单不再包含可写子命令', () => {
    const list = analyzer.getReadOnlyGitCommands()['git'] ?? [];
    expect(list).toContain('status');
    expect(list).not.toContain('branch');
    expect(list).not.toContain('tag');
    expect(list).not.toContain('remote');
    expect(list).not.toContain('config');
  });
});

describe('gitSafety 策略选项与通配匹配（#2562）', () => {
  it('release/* 只匹配 release/ 前缀，不误伤 release-notes', () => {
    expect(isProtectedBranch('release/1.0', ['release/*'])).toBe(true);
    expect(isProtectedBranch('release-notes', ['release/*'])).toBe(false);
    const result = validateGitCommand('git push --force origin release-notes', {
      allowForcePush: true,
    });
    expect(result.issues.map((issue) => issue.type)).not.toContain(
      'protected-branch'
    );
    expect(result.behavior).toBe('ask');
  });

  it('--list 混入删除/写标志不再判为安全', () => {
    expect(isGitSafeSubcommand('git branch --list -D feat')).toBe(false);
    expect(isGitSafeSubcommand('git branch --list --delete feat')).toBe(false);
    expect(isGitSafeSubcommand('git tag --list -d v1')).toBe(false);
    expect(isGitSafeSubcommand('git tag -l -f v1')).toBe(false);
  });

  it('requireGpgSignature 生效：未签名提交类命令需确认，-S 放行', () => {
    const unsigned = validateGitCommand('git commit -m msg', {
      requireGpgSignature: true,
    });
    expect(unsigned.issues.map((issue) => issue.type)).toContain(
      'gpg-signature-required'
    );
    expect(unsigned.behavior).toBe('ask');

    for (const command of [
      'git commit -S -m msg',
      'git commit --gpg-sign=KEYID -m msg',
      'git tag -s v1',
      'git rebase -S main',
    ]) {
      expect(
        validateGitCommand(command, { requireGpgSignature: true }).issues.map(
          (issue) => issue.type
        )
      ).not.toContain('gpg-signature-required');
    }
  });

  it('requireGpgSignature 默认关闭，且只读形态不受影响', () => {
    expect(
      validateGitCommand('git commit -m msg').issues.map((issue) => issue.type)
    ).not.toContain('gpg-signature-required');
    expect(
      validateGitCommand('git tag --list', {
        requireGpgSignature: true,
      }).issues.map((issue) => issue.type)
    ).not.toContain('gpg-signature-required');
  });
});
