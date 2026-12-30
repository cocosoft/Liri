/**
 * Phase 4.5：项目工作树状态（供工作树 UI 展示 Local/Worktree、分支、脏状态）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  handoffProjectWorktree,
  listProjectWorktrees,
  removeProjectWorktree,
  runProjectWorktreeAction,
} from '../../src/workspace/ProjectWorktrees';
import { resolveWorktreeCleanupLogPath } from '../../src/workspace/ProjectWorktreeCleanupLog';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(resolveWorktreeCleanupLogPath(join(root, 'repo')), {
        force: true,
      });
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function makeRepo(): { root: string; repo: string; linked: string } {
  const root = mkdtempSync(join(tmpdir(), 'ws-project-wt-'));
  roots.push(root);
  const repo = join(root, 'repo');
  const linked = join(root, 'linked');
  mkdirSync(repo, { recursive: true });
  const git = (args: string[], cwd = repo) =>
    execFileSync('git', args, { cwd, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.name', 'test']);
  git(['config', 'user.email', 'test@example.com']);
  writeFileSync(join(repo, 'README.md'), 'init\n', 'utf-8');
  git(['add', '.']);
  git(['commit', '-qm', 'init']);
  git(['worktree', 'add', '-q', '-b', 'feat-one', linked]);
  return { root, repo, linked };
}

describe('listProjectWorktrees', () => {
  it('列出主工作树与 linked worktree（分支/head/isMain/dirty）', async () => {
    const { repo, linked } = makeRepo();
    const result = await listProjectWorktrees(repo);
    expect(result.isGitRepo).toBe(true);
    expect(result.worktrees.length).toBe(2);

    const main = result.worktrees.find((w) => w.isMain)!;
    expect(main.isMain).toBe(true);
    expect(main.branch).toBeTruthy();
    expect(main.dirty).toBe(false);

    const linkedEntry = result.worktrees.find((w) =>
      w.path.endsWith('linked')
    )!;
    expect(linkedEntry.isMain).toBe(false);
    expect(linkedEntry.branch).toBe('feat-one');
    expect(linkedEntry.dirty).toBe(false);
    expect(linkedEntry.head).toBeTruthy();

    writeFileSync(join(linked, 'dirty.txt'), 'x', 'utf-8');
    const after = await listProjectWorktrees(repo);
    expect(after.worktrees.find((w) => w.path.endsWith('linked'))?.dirty).toBe(
      true
    );
  }, 20_000);

  it('移交工作树改动到主项目，工作树保留', async () => {
    const { repo, linked } = makeRepo();
    writeFileSync(join(linked, 'handoff.txt'), 'agent work\n', 'utf-8');
    const result = await handoffProjectWorktree(repo, linked);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(repo, 'handoff.txt'), 'utf-8').trim()).toBe(
      'agent work'
    );
    expect(existsSync(linked)).toBe(true);
  }, 20_000);

  it('移交冲突时返回 diff 并保留双方改动', async () => {
    const { repo, linked } = makeRepo();
    writeFileSync(join(repo, 'README.md'), 'main change\n', 'utf-8');
    writeFileSync(join(linked, 'README.md'), 'worktree change\n', 'utf-8');
    const result = await handoffProjectWorktree(repo, linked);
    expect(result.ok).toBe(false);
    expect(result.diff).toContain('README.md');
    expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toContain(
      'main change'
    );
    expect(readFileSync(join(linked, 'README.md'), 'utf-8')).toContain(
      'worktree change'
    );
  }, 20_000);

  it('清理工作树：脏工作树拒绝移除并保留；干净工作树移除', async () => {
    const { repo, linked } = makeRepo();
    writeFileSync(join(linked, 'dirty.txt'), 'x', 'utf-8');
    const dirty = await removeProjectWorktree(repo, linked);
    expect(dirty.ok).toBe(false);
    expect(existsSync(linked)).toBe(true);
    const afterDirty = await listProjectWorktrees(repo);
    expect(afterDirty.cleanupHistory?.[0]?.worktreePath).toBe(linked);
    expect(afterDirty.cleanupHistory?.[0]?.status).toBe('retained');
    expect(afterDirty.cleanupHistory?.[0]?.reason).toBe('dirty_worktree');

    rmSync(join(linked, 'dirty.txt'));
    const clean = await removeProjectWorktree(repo, linked);
    expect(clean.ok).toBe(true);
    expect(existsSync(linked)).toBe(false);
    const afterClean = await listProjectWorktrees(repo);
    expect(afterClean.cleanupHistory?.[0]?.worktreePath).toBe(linked);
    expect(afterClean.cleanupHistory?.[0]?.status).toBe('removed');
  }, 20_000);

  it('快照清理：提交脏改动后移除工作树并保留分支快照', async () => {
    const { repo, linked } = makeRepo();
    writeFileSync(join(linked, 'snap.txt'), 'snap\n', 'utf-8');
    const result = await removeProjectWorktree(repo, linked, {
      snapshot: true,
    });
    expect(result.ok).toBe(true);
    expect(result.snapshot).toBeTruthy();
    expect(existsSync(linked)).toBe(false);
    const content = execFileSync('git', ['show', 'feat-one:snap.txt'], {
      cwd: repo,
      encoding: 'utf-8',
    });
    expect(content.trim()).toBe('snap');
    const listed = await listProjectWorktrees(repo);
    expect(listed.snapshots?.length).toBe(1);
    expect(listed.snapshots?.[0]?.hash).toBe(result.snapshot);
    expect(listed.snapshots?.[0]?.subject).toContain('linked');
    expect(listed.snapshots?.[0]?.committedAt).toBeTruthy();
    expect(listed.cleanupHistory?.[0]?.status).toBe('removed');
    expect(listed.cleanupHistory?.[0]?.snapshot).toBe(result.snapshot);
  }, 20_000);

  it('blockedReason 记录 retained 审计且不执行快照/清理，后续成功覆盖为 removed', async () => {
    const { repo, linked } = makeRepo();
    writeFileSync(join(linked, 'dirty.txt'), 'x', 'utf-8');
    const blocked = await removeProjectWorktree(repo, linked, {
      blockedReason: 'retained_by_active_session',
      snapshot: true,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe('retained_by_active_session');
    expect(existsSync(linked)).toBe(true);
    const afterBlocked = await listProjectWorktrees(repo);
    expect(afterBlocked.cleanupHistory?.[0]?.status).toBe('retained');
    expect(afterBlocked.cleanupHistory?.[0]?.reason).toBe(
      'retained_by_active_session'
    );
    expect(afterBlocked.snapshots).toBeUndefined();

    rmSync(join(linked, 'dirty.txt'));
    const removed = await removeProjectWorktree(repo, linked);
    expect(removed.ok).toBe(true);
    const afterRemoved = await listProjectWorktrees(repo);
    expect(afterRemoved.cleanupHistory?.[0]?.status).toBe('removed');
  }, 20_000);

  it('执行环境 action：未受信不执行、未知/非法名称拒绝、受信执行并记录', async () => {
    const { repo, linked } = makeRepo();
    mkdirSync(join(repo, '.liri', 'environments'), { recursive: true });
    writeFileSync(
      join(repo, '.liri', 'environments', 'worktree.json'),
      JSON.stringify({
        actions: {
          test: `node -e "require('fs').writeFileSync('action.txt','ok')"`,
        },
      }),
      'utf-8'
    );

    const untrusted = await runProjectWorktreeAction(repo, linked, 'test', {
      trusted: false,
    });
    expect(untrusted.ok).toBe(false);
    expect(untrusted.ran).toBe(false);
    expect(untrusted.reason).toBe('untrusted');
    expect(existsSync(join(linked, 'action.txt'))).toBe(false);

    const unknown = await runProjectWorktreeAction(repo, linked, 'missing', {
      trusted: true,
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.reason).toBe('no_action');

    // issue #2572：原型链键不得被误判为「已配置但无命令」
    for (const action of ['toString', 'constructor', '__proto__']) {
      const protoKey = await runProjectWorktreeAction(repo, linked, action, {
        trusted: true,
      });
      expect(protoKey.ok).toBe(false);
      expect(protoKey.reason).toBe('no_action');
    }

    const invalid = await runProjectWorktreeAction(repo, linked, 'bad name', {
      trusted: true,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.reason).toBe('invalid_action');

    const ok = await runProjectWorktreeAction(repo, linked, 'test', {
      trusted: true,
    });
    expect(ok.ok).toBe(true);
    expect(ok.ran).toBe(true);
    expect(readFileSync(join(linked, 'action.txt'), 'utf-8')).toBe('ok');
    const listed = await listProjectWorktrees(repo);
    expect(listed.environment?.lastRun?.phase).toBe('action');
    expect(listed.environment?.lastRun?.action).toBe('test');
  }, 20_000);

  it('返回工作树环境配置摘要（setup/cleanup/actions）', async () => {
    const { repo } = makeRepo();
    mkdirSync(join(repo, '.liri', 'environments'), { recursive: true });
    writeFileSync(
      join(repo, '.liri', 'environments', 'worktree.json'),
      JSON.stringify({
        setup: 'npm install',
        cleanup: 'npm run clean',
        actions: { test: 'npm test' },
      }),
      'utf-8'
    );
    writeFileSync(
      join(repo, '.liri', 'environments', 'last-run.json'),
      JSON.stringify({
        worktreePath: join(repo, '..', 'linked'),
        phase: 'setup',
        ok: true,
        exitCode: 0,
        finishedAt: 123,
      }),
      'utf-8'
    );
    const result = await listProjectWorktrees(repo);
    expect(result.environment).toMatchObject({
      configured: true,
      setup: true,
      cleanup: true,
      actions: ['test'],
      lastRun: { phase: 'setup', ok: true, finishedAt: 123 },
      lastRuns: [{ phase: 'setup', ok: true, finishedAt: 123 }],
    });
  }, 20_000);

  it('retainWorktrees=true ⇒ 清理被拒绝且保留工作树', async () => {
    const { repo } = makeRepo();
    const worktree = join(repo, '..', 'retained');
    execFileSync('git', ['worktree', 'add', '-b', 'retained', worktree], {
      cwd: repo,
      stdio: 'ignore',
    });
    mkdirSync(join(repo, '.liri', 'environments'), { recursive: true });
    writeFileSync(
      join(repo, '.liri', 'environments', 'worktree.json'),
      JSON.stringify({ retainWorktrees: true }),
      'utf-8'
    );
    const result = await removeProjectWorktree(repo, worktree);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('retained_by_config');
    expect(existsSync(worktree)).toBe(true);
    const listed = await listProjectWorktrees(repo);
    expect(listed.environment?.retainWorktrees).toBe(true);
    expect(listed.cleanupHistory?.[0]?.status).toBe('retained');
    expect(listed.cleanupHistory?.[0]?.reason).toBe('retained_by_config');
  }, 20_000);

  it('非 git 目录 ⇒ isGitRepo=false 且空列表', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-project-wt-non-'));
    roots.push(root);
    const result = await listProjectWorktrees(root);
    expect(result.isGitRepo).toBe(false);
    expect(result.worktrees).toEqual([]);
  }, 20_000);

  it('拒绝同 basename 的伪路径：不删除/不移交真实 worktree（#1888）', async () => {
    const { root, repo, linked } = makeRepo();
    const bogus = join(root, 'other', 'linked');
    writeFileSync(join(linked, 'keep.txt'), 'keep\n', 'utf-8');

    const removed = await removeProjectWorktree(repo, bogus);
    expect(removed.ok).toBe(false);
    expect(removed.error).toBe('worktree_not_found');
    expect(existsSync(linked)).toBe(true);

    const handed = await handoffProjectWorktree(repo, bogus);
    expect(handed.ok).toBe(false);
    expect(handed.error).toBe('worktree_not_found');
    expect(existsSync(join(repo, 'keep.txt'))).toBe(false);
    expect(existsSync(linked)).toBe(true);
  }, 20_000);

  it('git status 失败 ⇒ dirty=null + dirtyError，不冒充 clean（#1890）', async () => {
    const { repo, linked } = makeRepo();
    unlinkSync(join(linked, '.git'));

    const result = await listProjectWorktrees(repo);
    const entry = result.worktrees.find((w) => w.path.endsWith('linked'));

    expect(entry?.exists).toBe(true);
    expect(entry?.dirty).toBeNull();
    expect(entry?.dirtyError).toBeTruthy();
  }, 20_000);
});
