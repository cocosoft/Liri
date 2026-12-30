/**
 * Phase 1.4：工作树环境配置（`.liri/environments/worktree.json`）与 setup/cleanup 执行。
 *
 * 安全口径：默认不自动执行；仅受信工作区（trusted=true）才运行脚本；
 * 脚本在 worktreePath 内执行，并注入 LIRI_WORKTREE_PATH / LIRI_WORKTREE_PHASE。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  loadWorktreeEnvironment,
  loadWorktreeEnvironmentLastRun,
  loadWorktreeEnvironmentLastRuns,
  resolveWorktreeEnvironmentAction,
  resolveWorktreeEnvironmentCommand,
  resolveWorktreeEnvironmentLastRunPath,
  runWorktreeEnvironmentAction,
  runWorktreeEnvironmentPhase,
} from '../../../packages/workspaces/src/workspaces/WorktreeEnvironment';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    try {
      rmSync(resolveWorktreeEnvironmentLastRunPath(root), { force: true });
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言 */
    }
  }
});

function makeWorkspace(config: unknown): {
  root: string;
  worktree: string;
} {
  const root = mkdtempSync(join(tmpdir(), 'ws-env-root-'));
  const worktree = mkdtempSync(join(tmpdir(), 'ws-env-wt-'));
  roots.push(root, worktree);
  const dir = join(root, '.liri', 'environments');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'worktree.json'), JSON.stringify(config), 'utf-8');
  return { root, worktree };
}

describe('WorktreeEnvironment — 配置解析', () => {
  it('缺省配置 ⇒ null', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-env-empty-'));
    roots.push(root);
    expect(loadWorktreeEnvironment(root)).toBeNull();
  });

  it('解析 setup/cleanup 与平台覆盖命令', () => {
    const { root } = makeWorkspace({
      setup: { windows: 'win-setup', posix: 'posix-setup' },
      cleanup: 'clean-cmd',
      timeoutMs: 1000,
    });
    const env = loadWorktreeEnvironment(root);
    expect(env).not.toBeNull();
    expect(resolveWorktreeEnvironmentCommand(env!.setup, 'win32')).toBe(
      'win-setup'
    );
    expect(resolveWorktreeEnvironmentCommand(env!.setup, 'linux')).toBe(
      'posix-setup'
    );
    expect(resolveWorktreeEnvironmentCommand(env!.cleanup, 'linux')).toBe(
      'clean-cmd'
    );
  });

  it('非法 JSON/非法字段 ⇒ 明确抛错（fail loud）', () => {
    const { root } = makeWorkspace({ setup: 123 });
    expect(() => loadWorktreeEnvironment(root)).toThrow();
  });

  it('解析 actions 与平台覆盖', () => {
    const { root } = makeWorkspace({
      actions: {
        test: { windows: 'win-test', posix: 'posix-test' },
        lint: 'lint-cmd',
      },
      retainWorktrees: true,
    });
    const env = loadWorktreeEnvironment(root);
    expect(env?.retainWorktrees).toBe(true);
    expect(env?.actions?.test).toBeDefined();
    expect(resolveWorktreeEnvironmentAction(env!, 'test', 'win32')).toBe(
      'win-test'
    );
    expect(resolveWorktreeEnvironmentAction(env!, 'lint', 'linux')).toBe(
      'lint-cmd'
    );
    expect(
      resolveWorktreeEnvironmentAction(env!, 'missing', 'linux')
    ).toBeNull();
    // issue #2572：原型链键不得被当作已配置 action
    for (const key of ['toString', 'constructor', '__proto__']) {
      expect(resolveWorktreeEnvironmentAction(env!, key, 'linux')).toBeNull();
    }
  });
});

describe('WorktreeEnvironment — 执行与信任门槛', () => {
  it('原型键 action 判为 no_action（issue #2572）', async () => {
    const cmd = `node -e "require('fs').writeFileSync('action.txt','ok')"`;
    const { root, worktree } = makeWorkspace({ actions: { test: cmd } });
    for (const action of ['toString', 'constructor', '__proto__']) {
      const result = await runWorktreeEnvironmentAction({
        workspaceRoot: root,
        worktreePath: worktree,
        action,
        trusted: true,
      });
      expect(result.ran).toBe(false);
      expect(result.reason).toBe('no_action');
    }
  });

  it('受信工作区执行 setup：在 worktree cwd 写入文件并注入环境变量', async () => {
    const cmd = `node -e "const fs=require('fs');fs.writeFileSync('setup.txt', process.env.LIRI_WORKTREE_PHASE + ':' + (process.env.LIRI_WORKTREE_PATH ? 'path' : 'nopath'))"`;
    const { root, worktree } = makeWorkspace({ setup: cmd });
    const result = await runWorktreeEnvironmentPhase({
      workspaceRoot: root,
      worktreePath: worktree,
      phase: 'setup',
      trusted: true,
    });
    expect(result.ran).toBe(true);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(worktree, 'setup.txt'), 'utf-8')).toBe(
      'setup:path'
    );
  });

  it('未受信工作区 ⇒ 跳过执行，不产生副作用', async () => {
    const cmd = `node -e "require('fs').writeFileSync('setup.txt','should-not-run')"`;
    const { root, worktree } = makeWorkspace({ setup: cmd });
    const result = await runWorktreeEnvironmentPhase({
      workspaceRoot: root,
      worktreePath: worktree,
      phase: 'setup',
      trusted: false,
    });
    expect(result.ran).toBe(false);
    expect(result.reason).toBe('untrusted');
    expect(existsSync(join(worktree, 'setup.txt'))).toBe(false);
  });

  it('受信工作区执行命名 action 并注入 LIRI_WORKTREE_ACTION', async () => {
    const cmd = `node -e "require('fs').writeFileSync('action.txt', process.env.LIRI_WORKTREE_ACTION || '')"`;
    const { root, worktree } = makeWorkspace({ actions: { test: cmd } });
    const result = await runWorktreeEnvironmentAction({
      workspaceRoot: root,
      worktreePath: worktree,
      action: 'test',
      trusted: true,
    });
    expect(result.ran).toBe(true);
    expect(result.ok).toBe(true);
    expect(readFileSync(join(worktree, 'action.txt'), 'utf-8')).toBe('test');
    expect(
      existsSync(join(root, '.liri', 'environments', 'last-run.json'))
    ).toBe(false);
    expect(existsSync(resolveWorktreeEnvironmentLastRunPath(root))).toBe(true);
    const lastRun = loadWorktreeEnvironmentLastRun(root);
    expect(lastRun?.phase).toBe('action');
    expect(lastRun?.action).toBe('test');
    expect(lastRun?.ok).toBe(true);
    expect(lastRun?.worktreePath).toBe(worktree);
  });

  it('按工作树保留最近执行结果，并兼容旧单条格式', async () => {
    const cmd = `node -e "require('fs').writeFileSync('action.txt', process.env.LIRI_WORKTREE_ACTION || '')"`;
    const { root, worktree } = makeWorkspace({ actions: { test: cmd } });
    const worktree2 = join(root, 'wt2');
    mkdirSync(worktree2, { recursive: true });
    await runWorktreeEnvironmentAction({
      workspaceRoot: root,
      worktreePath: worktree,
      action: 'test',
      trusted: true,
    });
    await runWorktreeEnvironmentAction({
      workspaceRoot: root,
      worktreePath: worktree2,
      action: 'test',
      trusted: true,
    });
    const all = loadWorktreeEnvironmentLastRuns(root);
    expect(all.length).toBe(2);
    expect(loadWorktreeEnvironmentLastRun(root, worktree)?.worktreePath).toBe(
      worktree
    );
    expect(loadWorktreeEnvironmentLastRun(root, worktree2)?.worktreePath).toBe(
      worktree2
    );

    const legacy = makeWorkspace({});
    writeFileSync(
      join(legacy.root, '.liri', 'environments', 'last-run.json'),
      JSON.stringify({
        worktreePath: legacy.worktree,
        phase: 'setup',
        ok: true,
        finishedAt: 42,
      }),
      'utf-8'
    );
    expect(
      loadWorktreeEnvironmentLastRun(legacy.root, legacy.worktree)?.phase
    ).toBe('setup');
    expect(loadWorktreeEnvironmentLastRuns(legacy.root).length).toBe(1);
  });

  it('未受信/未知 action ⇒ 不执行', async () => {
    const cmd = `node -e "require('fs').writeFileSync('action.txt','x')"`;
    const { root, worktree } = makeWorkspace({ actions: { test: cmd } });
    const untrusted = await runWorktreeEnvironmentAction({
      workspaceRoot: root,
      worktreePath: worktree,
      action: 'test',
      trusted: false,
    });
    expect(untrusted.ran).toBe(false);
    expect(untrusted.reason).toBe('untrusted');
    expect(existsSync(join(worktree, 'action.txt'))).toBe(false);
    expect(loadWorktreeEnvironmentLastRun(root)).toBeNull();

    const missing = await runWorktreeEnvironmentAction({
      workspaceRoot: root,
      worktreePath: worktree,
      action: 'nope',
      trusted: true,
    });
    expect(missing.ran).toBe(false);
    expect(missing.reason).toBe('no_action');
  });

  it('无配置/无脚本 ⇒ skipped', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-env-none-'));
    const worktree = mkdtempSync(join(tmpdir(), 'ws-env-none-wt-'));
    roots.push(root, worktree);
    const noConfig = await runWorktreeEnvironmentPhase({
      workspaceRoot: root,
      worktreePath: worktree,
      phase: 'setup',
      trusted: true,
    });
    expect(noConfig.ran).toBe(false);
    expect(noConfig.reason).toBe('no_config');

    const ws = makeWorkspace({ cleanup: 'echo hi' });
    const noScript = await runWorktreeEnvironmentPhase({
      workspaceRoot: ws.root,
      worktreePath: ws.worktree,
      phase: 'setup',
      trusted: true,
    });
    expect(noScript.ran).toBe(false);
    expect(noScript.reason).toBe('no_script');
  });
});
