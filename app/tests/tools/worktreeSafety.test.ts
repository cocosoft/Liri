/**
 * worktree 安全回归（来源：session_mxea0490cddd2065b9 的受控实验）
 *
 * 覆盖四个已确证缺陷：
 * 1. branch 注入（`&` 在 cmd.exe 下无条件执行）⇒ 白名单 + check-ref-format 拒绝；
 * 2. exit 子串匹配误命中（slug="a" 命中 abc-worktree）⇒ basename 精确匹配；
 * 3. remove flag 语义反转 ⇒ 默认拒绝脏工作树，remove=true 才允许强制；
 * 4. 目录删除但注册残留 ⇒ enter 前 prune 重试可自愈。
 *
 * 全部在临时仓库执行；git 不可用时跳过（return），不影响其他用例。
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  enterWorktree,
  exitWorktree,
} from '../../../packages/workspaces/src/workspaces/commands/session';

const bases: string[] = [];

afterAll(() => {
  for (const base of bases) {
    try {
      rmSync(base, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
});

/** 建一个带首个提交的临时仓库；git 不可用返回 null */
function createRepo(): string | null {
  const base = mkdtempSync(join(tmpdir(), 'worktree-safety-'));
  bases.push(base);
  const repo = join(base, 'repo');
  try {
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repo,
    });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    writeFileSync(join(repo, 'a.txt'), 'x');
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
    return repo;
  } catch {
    return null;
  }
}

function dataOf(result: unknown): Record<string, unknown> {
  return (result as { data?: Record<string, unknown> }).data ?? {};
}

describe('worktree 安全回归（session_mxea）', () => {
  it('branch 注入：含 & / 引号的 branch 被拒绝，marker 不会被创建', async () => {
    const repo = createRepo();
    if (!repo) return;

    const marker = join(repo, 'PWNED.txt');
    const result = await enterWorktree(
      'inj',
      `evil & echo PWNED> "${marker}" &`,
      repo
    );

    expect(result.success).toBe(false);
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it('branch 路径穿越：含 ".." 的 branch 被拒绝', async () => {
    const repo = createRepo();
    if (!repo) return;

    const result = await enterWorktree('trav', '../evil', repo);
    expect(result.success).toBe(false);
  }, 30_000);

  it('exit 精确匹配：slug="a" 不会误命中 abc', async () => {
    const repo = createRepo();
    if (!repo) return;

    const entered = await enterWorktree('abc', undefined, repo);
    expect(entered.success).toBe(true);
    const path = String(dataOf(entered)['worktree_path'] ?? '');
    expect(basename(path)).toBe('abc');
    expect(basename(dirname(path))).toBe('worktrees');
    expect(existsSync(path)).toBe(true);

    const missed = await exitWorktree('a', true, repo);
    expect(missed.success).toBe(false);
    expect(existsSync(path)).toBe(true);

    const cleaned = await exitWorktree('abc', true, repo);
    expect(cleaned.success).toBe(true);
  }, 30_000);

  it('remove 语义：默认拒绝脏工作树，remove=true 才强制移除', async () => {
    const repo = createRepo();
    if (!repo) return;

    const entered = await enterWorktree('dirty', undefined, repo);
    expect(entered.success).toBe(true);
    const path = String(dataOf(entered)['worktree_path'] ?? '');
    writeFileSync(join(path, 'dirty.txt'), 'uncommitted');

    const refused = await exitWorktree('dirty', false, repo);
    expect(refused.success).toBe(false);
    expect(refused.reason).toBe('dirty_worktree');
    expect(existsSync(path)).toBe(true);

    const forced = await exitWorktree('dirty', true, repo);
    expect(forced.success).toBe(true);
    expect(existsSync(path)).toBe(false);
  }, 30_000);

  it('注册残留自愈：目录被删后再次 enter 同一 slug 会 prune 并重试成功', async () => {
    const repo = createRepo();
    if (!repo) return;

    const entered = await enterWorktree('stale', undefined, repo);
    expect(entered.success).toBe(true);
    const path = String(dataOf(entered)['worktree_path'] ?? '');
    rmSync(path, { recursive: true, force: true });

    const again = await enterWorktree('stale', undefined, repo);
    expect(again.success).toBe(true);
    expect(existsSync(String(dataOf(again)['worktree_path'] ?? ''))).toBe(true);

    const cleaned = await exitWorktree('stale', true, repo);
    expect(cleaned.success).toBe(true);
  }, 30_000);
});
