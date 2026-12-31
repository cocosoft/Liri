/**
 * Issue #2791：大仓库根不能进入递归 icacls 授权，否则 shell 工具 fail-closed 不可用。
 */
import { afterEach, describe, expect, test, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  filterOversizedWindowsGrantTargets,
  isOversizedWindowsGrantTree,
  resetWindowsGrantTargetFilterCacheForTest,
} from '../../../packages/tool-runtime/src/tool-runtime/bash/windowsGrantTargetFilter';
import {
  buildPowerShellInvocation,
  runPowerShellInWindowsSandbox,
} from '@openliri/tool-runtime/PowerShellTool/powershellWindowsSandbox';
import {
  resetWindowsBashGrantsForTest,
  type IcaclsResult,
  type IcaclsRunner,
} from '@openliri/tool-runtime/bash/bashWindowsSandbox';
import { resolveWindowsSandboxTempDir } from '@openliri/tool-runtime/shell/windowsShellSandbox';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 清理失败不影响断言
    }
  }
});

function makeTree(prefix: string, files: number): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(root);
  mkdirSync(join(root, 'sub'), { recursive: true });
  for (let i = 0; i < files; i += 1) {
    writeFileSync(join(root, 'sub', `f${i}.txt`), 'x');
  }
  return root;
}

function okIcacls(): { run: IcaclsRunner; calls: string[][] } {
  const levels = new Map<string, string>();
  const calls: string[][] = [];
  const run: IcaclsRunner = async (args): Promise<IcaclsResult> => {
    calls.push(args);
    const [dir, op, arg] = args;
    if (op === '/setintegritylevel' && arg) {
      levels.set(dir, arg.replace('(OI)(CI)', ''));
      return { ok: true, stdout: '', stderr: '' };
    }
    if (op === '/remove:g') {
      levels.delete(dir);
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
  return { run, calls };
}

beforeEach(() => {
  resetWindowsGrantTargetFilterCacheForTest();
  resetWindowsBashGrantsForTest();
});

describe('Windows 授权大目录过滤', () => {
  test('有界扫描按阈值识别超大目录，并跳过 symlink/普通小目录', async () => {
    const big = makeTree('grant-big-', 20);
    const small = makeTree('grant-small-', 2);
    expect(await isOversizedWindowsGrantTree(big, { maxEntries: 5 })).toBe(
      true
    );
    expect(await isOversizedWindowsGrantTree(small, { maxEntries: 100 })).toBe(
      false
    );
    const filtered = await filterOversizedWindowsGrantTargets([big, small], {
      maxEntries: 5,
    });
    expect(filtered.skipped).toEqual([big]);
    expect(filtered.kept).toEqual([small]);
  });

  test('PowerShell 写隔离过滤超大 cwd，仅保留推导写目标/受管落点', async () => {
    const workRoot = makeTree('grant-ps-', 2);
    const targetDir = join(workRoot, 'target-dir');
    mkdirSync(targetDir, { recursive: true });
    const icacls = okIcacls();
    const runs: unknown[] = [];
    const attempt = await runPowerShellInWindowsSandbox(
      {
        invocation: buildPowerShellInvocation('Get-ChildItem .', 'Bypass'),
        cwd: workRoot,
        timeoutMs: 5000,
        env: { PATH: 'C:\\Windows' },
        writeTargetDirs: [targetDir],
      },
      { failClosed: true, extraWritablePaths: [] },
      {
        journalPath: join(workRoot, 'grants.json'),
        pathExists: () => true,
        resolveUserSid: async () => 'S-1-5-21-0-0-0-1001',
        runIcacls: icacls.run,
        isOversizedGrantDir: async (dir) =>
          resolve(dir).toLowerCase() === resolve(workRoot).toLowerCase(),
        detect: () => ({ available: true }),
        run: async (input) => {
          runs.push(input);
          return {
            stdout: 'ok',
            stderr: '',
            exitCode: 0,
            timedOut: false,
            helperFailed: false,
          };
        },
      }
    );
    expect(attempt.kind).toBe('sandboxed');
    expect(runs).toHaveLength(1);
    const setTargets = icacls.calls
      .filter((args) => args[1] === '/setintegritylevel')
      .map((args) => resolve(args[0]!));
    expect(setTargets).not.toContain(resolve(workRoot));
    expect(setTargets).toContain(resolve(targetDir));
    expect(setTargets).toContain(resolve(resolveWindowsSandboxTempDir()));
  });
});
