/**
 * `/git` 内置命令回归（2026-12-30，#1878）。
 *
 * 锁四类行为：
 *  ① 参数解析：`--file=...`、`-n <count>`、`tag -d <name>`、带引号 stash 消息；
 *  ② 安全执行：用户参数不经 shell（`&` / `>` 等元字符不得被解释）；
 *  ③ 状态归因：detached HEAD 正确识别，真实 git 仓下子命令输出正确；
 *  ④ 调用隔离：并发调用不同仓库不串根目录。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import GitCommand from '../../src/commands/builtin/git/Git';
import type { CommandContext } from '../../src/commands/types';

const tempRepos: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createRepo(prefix: string): string {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  tempRepos.push(repo);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.name', 'Liri Test']);
  git(repo, ['config', 'user.email', 'liri@test.local']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, ['add', 'a.txt']);
  git(repo, ['commit', '-q', '-m', 'init']);
  return repo;
}

function ctx(cwd: string): CommandContext {
  return { cwd } as unknown as CommandContext;
}

let repo: string;

beforeEach(() => {
  repo = createRepo('liri-git-cmd-');
});

afterEach(() => {
  while (tempRepos.length > 0) {
    const dir = tempRepos.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('/git 参数解析', () => {
  it('支持 --file=路径 写法并输出文件历史', async () => {
    const result = await GitCommand.call('log --file=a.txt', ctx(repo));
    expect(result.type).toBe('text');
    expect(result.value).toContain('文件: a.txt');
    expect(result.value).toContain('init');
  });

  it('支持 -n <条数> 短选项带值', async () => {
    const result = await GitCommand.call('log -n 1', ctx(repo));
    expect(result.type).toBe('text');
    expect(result.value).toContain('最近 1 条');
  });

  it('支持 tag -d <标签名> 删除标签', async () => {
    git(repo, ['tag', 'v1-test']);
    const result = await GitCommand.call('tag -d v1-test', ctx(repo));
    expect(result.type).toBe('text');
    expect(result.value).toContain('已删除标签: v1-test');
    expect(git(repo, ['tag', '--list'])).not.toContain('v1-test');
  });

  it('引号内 Windows 路径反斜杠不被吞掉', async () => {
    const result = await GitCommand.call('log --format "%h C:\\x"', ctx(repo));
    expect(result.type).toBe('text');
    expect(result.value).toContain('C:\\x');
  });

  it('支持带空格的 stash 消息', async () => {
    writeFileSync(join(repo, 'a.txt'), 'two\n');
    const saved = await GitCommand.call(
      'stash --save "msg with space"',
      ctx(repo)
    );
    expect(saved.type).toBe('text');
    const list = await GitCommand.call('stash', ctx(repo));
    expect(list.value).toContain('msg with space');
  });

  it('stash --save "" 空消息仍按保存处理', async () => {
    writeFileSync(join(repo, 'a.txt'), 'three\n');
    const saved = await GitCommand.call('stash --save ""', ctx(repo));
    expect(saved.type).toBe('text');
    expect(saved.value).toContain('已保存stash');
  });
});

describe('/git 安全执行与子命令', () => {
  it('用户参数不经 shell，不执行注入的 & 命令', async () => {
    const marker = join(repo, 'pwned.txt');
    const result = await GitCommand.call(
      'log --file a.txt&pwd>pwned.txt',
      ctx(repo)
    );
    expect(existsSync(marker)).toBe(false);
    expect(result.type).toBe('text');
  });

  it('submodule 子命令可达', async () => {
    const result = await GitCommand.call('submodule status', ctx(repo));
    expect(result.type).toBe('text');
    expect(result.value).toContain('子模块状态');
  });

  it('branch -a 同时展示本地分支', async () => {
    git(repo, ['checkout', '-q', '-b', 'feature-x']);
    git(repo, ['branch', 'other-b']);
    const result = await GitCommand.call('branch -a', ctx(repo));
    expect(result.type).toBe('text');
    expect(result.value).toContain('feature-x');
    expect(result.value).toContain('other-b');
  });

  it('branch -r 展示远程分支', async () => {
    git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const result = await GitCommand.call('branch -r', ctx(repo));
    expect(result.type).toBe('text');
    expect(result.value).toContain('origin/main');
  });

  it('detached HEAD 被正确识别', async () => {
    git(repo, ['checkout', '-q', '--detach', 'HEAD']);
    const result = await GitCommand.call('status', ctx(repo));
    expect(result.type).toBe('text');
    expect(result.value).toContain('detached');
  });
});

describe('/git 并发调用隔离', () => {
  it('并发查询两个仓库时各自返回自己的分支与同步状态', async () => {
    const repoA = createRepo('liri-git-cmd-a-');
    const repoB = createRepo('liri-git-cmd-b-');
    const baseBranch = git(repoA, ['branch', '--show-current']);
    git(repoA, ['checkout', '-q', '-b', 'branch-one']);
    git(repoA, ['branch', '--set-upstream-to=' + baseBranch, 'branch-one']);
    writeFileSync(join(repoA, 'a.txt'), 'ahead\n');
    git(repoA, ['add', 'a.txt']);
    git(repoA, ['commit', '-q', '-m', 'ahead']);
    git(repoB, ['checkout', '-q', '-b', 'branch-two']);

    const [resultA, resultB] = await Promise.all([
      GitCommand.call('status', ctx(repoA)),
      GitCommand.call('status', ctx(repoB)),
    ]);

    expect(resultA.value).toContain('branch-one');
    expect(resultA.value).toContain('↑1');
    expect(resultA.value).not.toContain('branch-two');
    expect(resultB.value).toContain('branch-two');
    expect(resultB.value).not.toContain('branch-one');
  });
});
