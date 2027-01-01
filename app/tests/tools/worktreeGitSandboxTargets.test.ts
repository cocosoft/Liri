import { beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  collectWorkspaceWriteTargetsForCommand,
  resolveGitWriteContext,
} from '@openliri/tool-runtime/bash/bashLandlockExec';
import {
  beginWindowsBashGrants,
  detectBroadGrantRoot,
  resetWindowsBashGrantsForTest,
  type IcaclsRunner,
} from '@openliri/tool-runtime/bash/bashWindowsSandbox';
import { collectSessionIntegrityRoots } from '@openliri/tool-runtime/bash/windowsIntegrityScan';
import {
  buildWindowsShellSandboxEnv,
  cleanupStaleWindowsSandboxTempDirs,
  resolveWindowsSandboxTempDir,
} from '@openliri/tool-runtime/shell/windowsShellSandbox';

const TEST_SID = 'S-1-5-21-1-2-3-1001';
const resolveUserSid = async (): Promise<string | null> => TEST_SID;

function fakeIcacls(): {
  calls: string[][];
  levels: Map<string, string>;
  run: IcaclsRunner;
} {
  const calls: string[][] = [];
  const levels = new Map<string, string>();
  const writeOwner = new Set<string>();
  const run: IcaclsRunner = async (args) => {
    calls.push([...args]);
    const [dir, op, arg] = args;
    if (op === '/grant') {
      writeOwner.add(dir);
      return { ok: true, stdout: '', stderr: '' };
    }
    if (op === '/remove:g') {
      if (arg === '*S-1-16-4096') {
        if (writeOwner.has(dir))
          return { ok: false, stdout: '', stderr: 'Access is denied.' };
        levels.delete(dir);
        return { ok: true, stdout: '', stderr: '' };
      }
      writeOwner.delete(dir);
      return { ok: true, stdout: '', stderr: '' };
    }
    if (op === '/setintegritylevel') {
      if (!writeOwner.has(dir)) {
        return { ok: false, stdout: '', stderr: 'Access is denied.' };
      }
      const level = arg.replace('(OI)(CI)', '');
      if (level === 'Medium') levels.delete(dir);
      else levels.set(dir, level);
      return { ok: true, stdout: '', stderr: '' };
    }
    const level = levels.get(dir);
    return {
      ok: true,
      stdout: level
        ? `${dir} Mandatory Label\\${level} Mandatory Level:(OI)(CI)(NW)`
        : `${dir} NT AUTHORITY\\SYSTEM:(I)(F)`,
      stderr: '',
    };
  };
  return { calls, levels, run };
}

beforeEach(() => {
  resetWindowsBashGrantsForTest();
});

describe('linked worktree gitdir 写授权', () => {
  it('resolveGitWriteContext 与 collectWorkspaceWriteTargetsForCommand 覆盖 worktree gitdir 和 commonGitDir', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-wt-git-targets-'));
    try {
      const main = join(root, 'main');
      const worktree = join(main, '.agents', 'worktrees', 'wt');
      const gitDir = join(main, '.git', 'worktrees', 'wt');
      const commonGitDir = join(main, '.git');
      mkdirSync(gitDir, { recursive: true });
      mkdirSync(join(worktree, 'app'), { recursive: true });
      writeFileSync(join(gitDir, 'commondir'), '../..\n');
      writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/wt\n');
      writeFileSync(join(commonGitDir, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);

      const context = resolveGitWriteContext(worktree);
      expect(context).toEqual({
        gitDir: resolve(gitDir),
        commonGitDir: resolve(commonGitDir),
        repoRoot: resolve(main),
      });

      const targets = collectWorkspaceWriteTargetsForCommand(
        `git -C "${worktree}" fetch`,
        [],
        worktree
      );
      expect(targets.map((p) => resolve(p))).toContain(resolve(gitDir));
      expect(targets.map((p) => resolve(p))).toContain(resolve(commonGitDir));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('恶意 .git 指针指向项目外仓库 ⇒ 拒绝写授权与完整性作用域', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-wt-git-evil-'));
    try {
      const project = join(root, 'project');
      const outsideRepo = join(root, 'outside');
      const outsideGitDir = join(outsideRepo, '.git', 'worktrees', 'wt');
      mkdirSync(join(project, 'app'), { recursive: true });
      mkdirSync(outsideGitDir, { recursive: true });
      writeFileSync(join(outsideGitDir, 'commondir'), '../..\n');
      writeFileSync(join(outsideGitDir, 'HEAD'), 'ref: refs/heads/evil\n');
      writeFileSync(join(project, '.git'), `gitdir: ${outsideGitDir}\n`);

      expect(resolveGitWriteContext(project)).toBeNull();
      expect(
        collectWorkspaceWriteTargetsForCommand('git fetch', [], project).some(
          (target) => resolve(target).startsWith(resolve(outsideRepo))
        )
      ).toBe(false);
      expect(
        collectSessionIntegrityRoots({
          projectRoot: project,
          sessionCwd: project,
        })
      ).not.toContain(resolve(outsideGitDir));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('beginWindowsBashGrants 对 worktree gitdir 发起授权而非只覆盖主 .git', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-wt-git-grant-'));
    try {
      const main = join(root, 'main');
      const worktree = join(main, '.agents', 'worktrees', 'wt');
      const gitDir = join(main, '.git', 'worktrees', 'wt');
      mkdirSync(gitDir, { recursive: true });
      mkdirSync(join(worktree, 'app'), { recursive: true });
      writeFileSync(join(gitDir, 'commondir'), '../..\n');
      writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/wt\n');
      writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);

      const targets = collectWorkspaceWriteTargetsForCommand(
        `git -C "${worktree}" fetch`,
        [],
        worktree
      );
      const icacls = fakeIcacls();
      const session = await beginWindowsBashGrants(targets, {
        runIcacls: icacls.run,
        journalPath: join(root, 'grants.json'),
        pathExists: existsSync,
        resolveUserSid,
        dataDir: join(root, 'data'),
      });
      try {
        expect(session.ok).toBe(true);
        const grantedDirs = icacls.calls
          .filter(
            (args) =>
              args[1] === '/setintegritylevel' && args[2] === '(OI)(CI)Low'
          )
          .map((args) => resolve(args[0]));
        expect(grantedDirs).toContain(resolve(gitDir));
      } finally {
        await session.release();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Windows 沙箱专用 Temp 与裸 Temp 根拒绝', () => {
  it('清理历史 liri-sandbox-*：删除超龄目录，保留当前 pid / 新鲜目录 / 非沙箱目录', () => {
    const base = mkdtempSync(join(tmpdir(), 'liri-temp-cleanup-'));
    try {
      const oldDir = join(base, 'liri-sandbox-111');
      const freshDir = join(base, 'liri-sandbox-222');
      const currentDir = join(base, `liri-sandbox-${process.pid}`);
      const otherDir = join(base, 'other');
      for (const dir of [oldDir, freshDir, currentDir, otherDir]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'probe.txt'), 'x');
      }
      const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      utimesSync(oldDir, oldDate, oldDate);
      utimesSync(currentDir, oldDate, oldDate);
      const removed = cleanupStaleWindowsSandboxTempDirs({
        baseTmp: base,
        maxAgeMs: 60 * 60 * 1000,
      });
      expect(removed).toContain(resolve(oldDir));
      expect(existsSync(oldDir)).toBe(false);
      expect(existsSync(freshDir)).toBe(true);
      expect(existsSync(currentDir)).toBe(true);
      expect(existsSync(otherDir)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('resolveWindowsSandboxTempDir 指向 liri-sandbox-<pid>，buildWindowsShellSandboxEnv 注入 TEMP/TMP/TMPDIR', () => {
    const pid = 424242;
    const expected = resolve(tmpdir(), `liri-sandbox-${pid}`);
    expect(resolveWindowsSandboxTempDir(pid)).toBe(expected);
    try {
      const env = buildWindowsShellSandboxEnv(
        { TEMP: 'C:\\old-temp', TMP: 'C:\\old-temp' },
        pid
      );
      expect(resolve(env.TEMP ?? '')).toBe(expected);
      expect(resolve(env.TMP ?? '')).toBe(expected);
      expect(resolve(env.TMPDIR ?? '')).toBe(expected);
      expect(existsSync(expected)).toBe(true);
    } finally {
      rmSync(expected, { recursive: true, force: true });
    }
  });

  it('包含 %TEMP% 的命令不得授权系统 Temp 根，只授权 liri-sandbox-* 子目录', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-wt-temp-targets-'));
    try {
      const worktree = join(root, 'worktree');
      mkdirSync(join(worktree, 'app'), { recursive: true });
      writeFileSync(join(worktree, 'app', 'package.json'), '{}\n');
      const targets = collectWorkspaceWriteTargetsForCommand(
        'echo hi > %TEMP%\\liri-sandbox-probe.txt',
        [],
        worktree
      ).map((p) => resolve(p));
      expect(targets).not.toContain(resolve(tmpdir()));
      expect(targets).toContain(resolve(resolveWindowsSandboxTempDir()));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('detectBroadGrantRoot 识别系统临时根并阻止递归授权', async () => {
    expect(detectBroadGrantRoot(tmpdir())).toBe('系统临时根');
    const root = mkdtempSync(join(tmpdir(), 'liri-wt-broad-'));
    try {
      const icacls = fakeIcacls();
      const session = await beginWindowsBashGrants([resolve(tmpdir())], {
        runIcacls: icacls.run,
        journalPath: join(root, 'grants.json'),
        pathExists: existsSync,
        resolveUserSid,
        dataDir: join(root, 'data'),
      });
      try {
        expect(session.ok).toBe(false);
        expect(session.failures.some((f) => f.kind === 'oversized-root')).toBe(
          true
        );
        expect(
          icacls.calls.some(
            (args) =>
              resolve(args[0]) === resolve(tmpdir()) &&
              args[1] === '/setintegritylevel'
          )
        ).toBe(false);
      } finally {
        await session.release();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
