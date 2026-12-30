/**
 * P1（issue #2577）：worktree 环境脚本的 spawn 环境必须剥离敏感变量。
 *
 * `<workspace>/.liri/environments/worktree.json` 随仓库提交、在受信工作区自动执行
 * `setup`/`cleanup`/`actions`，此前直接 `...process.env` ⇒ 恶意/被污染的仓库脚本
 * 可读取并外传模型供应商 API Key、数据库令牌等。
 *
 * 现口径：父进程敏感键走 `stripSensitiveEnv`，仓库配置的 `env` 再走
 * `sanitizeCallerEnv`（敏感键 + PATH/NODE_OPTIONS 等执行控制键），与 BashTool 同源。
 */
import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildWorktreeScriptEnv,
  runWorktreeEnvironmentPhase,
} from '../../../packages/workspaces/src/workspaces/WorktreeEnvironment';

const tempRoots: string[] = [];
const envBackup: Record<string, string | undefined> = {};

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-env-'));
  tempRoots.push(dir);
  return dir;
}

function setEnv(key: string, value: string): void {
  if (!(key in envBackup)) envBackup[key] = process.env[key];
  process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete envBackup[key];
  }
});

afterAll(() => {
  for (const dir of tempRoots.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('#2577 worktree 脚本 env 剥离', () => {
  it('buildWorktreeScriptEnv：敏感键与执行控制键被剥离，非敏感键保留', () => {
    const { env, stripped } = buildWorktreeScriptEnv({
      worktreePath: '/tmp/wt',
      envPhase: 'setup',
      baseEnv: {
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-parent',
        DB_SECRET: 'parent-secret',
        GITHUB_TOKEN: 'parent-token',
      },
      env: {
        REPO_CONFIGURED: 'keep-me',
        REPO_API_KEY: 'repo-key',
        REPO_TOKEN: 'repo-token',
        NODE_OPTIONS: '--require evil.js',
      },
    });

    expect(env.PATH).toBe('/usr/bin');
    expect(env.REPO_CONFIGURED).toBe('keep-me');
    expect(env.LIRI_WORKTREE_PATH).toBe('/tmp/wt');
    expect(env.LIRI_WORKTREE_PHASE).toBe('setup');
    for (const key of [
      'OPENAI_API_KEY',
      'DB_SECRET',
      'GITHUB_TOKEN',
      'REPO_API_KEY',
      'REPO_TOKEN',
      'NODE_OPTIONS',
    ]) {
      expect(env[key], key).toBeUndefined();
    }
    expect(stripped.sort()).toEqual(
      ['NODE_OPTIONS', 'REPO_API_KEY', 'REPO_TOKEN'].sort()
    );
  });

  it('实际子进程拿不到敏感键（setup 脚本 dump process.env）', async () => {
    const root = makeTempRoot();
    const worktreePath = path.join(root, 'wt');
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.mkdirSync(path.join(root, '.liri', 'environments'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.liri', 'environments', 'worktree.json'),
      JSON.stringify({ setup: 'node dump-env.cjs', timeoutMs: 30_000 })
    );
    fs.writeFileSync(
      path.join(worktreePath, 'dump-env.cjs'),
      [
        "const fs = require('fs');",
        'const keys = [',
        "  'MY_TEST_API_KEY', 'MY_LIRI_PLAIN', 'REPO_CONFIGURED', 'REPO_TOKEN',",
        "  'LIRI_WORKTREE_PHASE', 'PATH',",
        '];',
        'const out = {};',
        'for (const key of keys) {',
        '  if (process.env[key] !== undefined) out[key] = process.env[key];',
        '}',
        "fs.writeFileSync('env-dump.json', JSON.stringify(out));",
        '',
      ].join('\n')
    );

    setEnv('MY_TEST_API_KEY', 'parent-secret');
    setEnv('MY_LIRI_PLAIN', 'plain-value');

    const result = await runWorktreeEnvironmentPhase({
      workspaceRoot: root,
      worktreePath,
      phase: 'setup',
      trusted: true,
      env: { REPO_CONFIGURED: 'keep-me', REPO_TOKEN: 'repo-token' },
    });

    expect(result.ran).toBe(true);
    expect(result.ok, String(result.stderr ?? '')).toBe(true);

    const dumped = JSON.parse(
      fs.readFileSync(path.join(worktreePath, 'env-dump.json'), 'utf-8')
    ) as Record<string, string>;
    expect(dumped.MY_TEST_API_KEY).toBeUndefined();
    expect(dumped.REPO_TOKEN).toBeUndefined();
    expect(dumped.MY_LIRI_PLAIN).toBe('plain-value');
    expect(dumped.REPO_CONFIGURED).toBe('keep-me');
    expect(dumped.LIRI_WORKTREE_PHASE).toBe('setup');
    expect(typeof dumped.PATH).toBe('string');
  });
});
