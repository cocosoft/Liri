// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-11-07（方案 §10）：Windows bash **真写隔离**。
 *
 * 锁六件事：
 *  ① 授权形态：`icacls <dir> /setintegritylevel (OI)(CI)Low`（真机取证过：
 *     `/grant *S-1-16-4096` 不足以让 Low IL 进程写入）；
 *  ② `finally` 必恢复：成功 / 失败 / 取消都要把标签恢复成授权前的级别（引用计数）；
 *  ③ 崩溃兜底：台账落盘 + 启动清理（恢复失败的条目保留重试）；
 *  ④ 失败走向：helper 缺失 / 授权失败 / helper 自身失败（126）按 `failClosed` 拒绝或降级；
 *  ⑤ 命令转交：经环境变量交给 `cmd.exe`（helper 的 argv 引号规则会破坏含引号的命令）；
 *  ⑥ 归因：`Access is denied` ⇒ `sandbox_denied: write`。
 *
 * ⚠️ 用例**不真的改 ACL**（全部注入 `runIcacls` / `runWinSandbox`）。
 */

import { beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
import { SandboxManager } from '@modules/sandbox/SandboxManager';
import {
  collectSessionIntegrityRoots,
  resolveLinkedWorktreeGitDir,
} from '@openliri/tool-runtime/bash/windowsIntegrityScan';
import {
  beginWindowsBashGrants,
  buildIntegrityLevelArgs,
  buildWindowsBashInvocation,
  cleanupStaleWindowsBashGrants,
  describeIcaclsFailure,
  expandWindowsEnvVars,
  getCurrentIntegrityOwnerToken,
  getIntegrityJournalOwnerKey,
  healWindowsIntegrityPosture,
  inspectWindowsIntegrityPosture,
  isWindowsAccessDenied,
  isWriteDeniedWithZeroExit,
  LOW_INTEGRITY_SID,
  parseIntegrityLevel,
  readGrantJournal,
  readIntegrityJournal,
  resetWindowsBashGrantsForTest,
  runWithWindowsWriteIsolation,
  WINDOWS_BASH_CMD_ENV,
  type IcaclsRunner,
} from '@openliri/tool-runtime/bash/bashWindowsSandbox';
import {
  execBashCommand,
  type BashExecDeps,
} from '@openliri/tool-runtime/bash/bashLandlockExec';
import {
  DEFAULT_LANDLOCK_CONFIG,
  type LandlockConfig,
  type WinSandboxRunInput,
  type WinSandboxRunResult,
} from '@modules/sandbox';

function cfg(over: Partial<LandlockConfig> = {}): LandlockConfig {
  return { ...DEFAULT_LANDLOCK_CONFIG, enabled: true, ...over };
}

function tempJournal(): string {
  return join(mkdtempSync(join(tmpdir(), 'bashwin-')), 'grants.json');
}

/**
 * 假的 icacls：记录调用，并在内存里维护「目录 → { 显式标签, 临时 WO ACE }」。
 *
 * `needWriteOwner=true` 用来复现真机取证：常见仓库目录只给 `Authenticated Users:(M)`，
 * 不含 `WRITE_OWNER` ⇒ 不补 `(WO)` 时 `/setintegritylevel` 会 `Access is denied`。
 */
function fakeIcacls(
  options: {
    failOnSet?: boolean;
    needWriteOwner?: boolean;
    /** `/setintegritylevel` 返回成功但**不改变**级别（复现"命令成功、标签未恢复"） */
    noEffectOnSet?: boolean;
    /** `/remove:g "*S-1-16-4096"` 也失败（拒绝一切兜底恢复） */
    failRemoveLow?: boolean;
  } = {}
): {
  calls: string[][];
  levels: Map<string, string>;
  writeOwner: Set<string>;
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
      if (arg === `*${LOW_INTEGRITY_SID}`) {
        if (options.failRemoveLow) {
          return { ok: false, stdout: '', stderr: 'Access is denied.' };
        }
        // 摘掉显式 Low 标签 ⇒ 回落到父目录的继承级别
        levels.delete(dir);
        return { ok: true, stdout: '', stderr: '' };
      }
      writeOwner.delete(dir);
      return { ok: true, stdout: '', stderr: '' };
    }
    if (op === '/setintegritylevel') {
      if (options.failOnSet) {
        return { ok: false, stdout: '', stderr: 'Access is denied.' };
      }
      if (options.needWriteOwner && !writeOwner.has(dir)) {
        return { ok: false, stdout: '', stderr: 'Access is denied.' };
      }
      if (!options.noEffectOnSet) {
        levels.set(dir, arg.replace('(OI)(CI)', ''));
      }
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
  return { calls, levels, writeOwner, run };
}

const TEST_SID = 'S-1-5-21-1-2-3-1001';
const resolveUserSid = async (): Promise<string | null> => TEST_SID;

const setCalls = (calls: string[][]): string[][] =>
  calls.filter((args) => args[1] === '/setintegritylevel');

beforeEach(() => {
  resetWindowsBashGrantsForTest();
});

describe('§10 授权形态与解析', () => {
  it('argv：`icacls <dir> /setintegritylevel (OI)(CI)<level>`', () => {
    expect(buildIntegrityLevelArgs('C:\\ws', 'Low')).toEqual([
      'C:\\ws',
      '/setintegritylevel',
      '(OI)(CI)Low',
    ]);
  });

  // 2026-12-15（P0-5）：文件不接受 (OI)(CI)（icacls 返回 0 但标签未变）⇒ 纯级别
  it('既有文件 ⇒ 纯 level（不带 OI/CI）；目录仍带 (OI)(CI)', () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-label-args-'));
    try {
      const file = join(root, 'a.txt');
      writeFileSync(file, 'x');
      expect(buildIntegrityLevelArgs(root, 'Low')).toEqual([
        root,
        '/setintegritylevel',
        '(OI)(CI)Low',
      ]);
      expect(buildIntegrityLevelArgs(file, 'Low')).toEqual([
        file,
        '/setintegritylevel',
        'Low',
      ]);
      expect(buildIntegrityLevelArgs(file, 'Medium')).toEqual([
        file,
        '/setintegritylevel',
        'Medium',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('解析显式标签（中英文），无标签 ⇒ null', () => {
    expect(
      parseIntegrityLevel('X Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)')
    ).toBe('Low');
    expect(
      parseIntegrityLevel(
        'X Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)'
      )
    ).toBe('Medium');
    expect(parseIntegrityLevel('X 强制标签\\低强制级别:(OI)(CI)(NW)')).toBe(
      'Low'
    );
    expect(parseIntegrityLevel('X 强制标签\\中强制级别:(OI)(CI)(NW)')).toBe(
      'Medium'
    );
    expect(parseIntegrityLevel('X NT AUTHORITY\\SYSTEM:(I)(F)')).toBeNull();
  });

  it('同一对象残留 Low + Medium 标签 ⇒ 按 Low 判定（与输出顺序无关，R-03）', () => {
    const low = 'X Mandatory Label\\Low Mandatory Level:(OI)(CI)(M)';
    const medium = 'X Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)';
    expect(parseIntegrityLevel(`${low}\n${medium}`)).toBe('Low');
    expect(parseIntegrityLevel(`${medium}\n${low}`)).toBe('Low');
  });

  it('显式标签优先于继承标签（2026-12-07 子目录写失败根因）', () => {
    const explicitMedium =
      'X Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)';
    const inheritedLow =
      'X Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)';
    expect(parseIntegrityLevel(`${explicitMedium}\n${inheritedLow}`)).toBe(
      'Medium'
    );
    expect(parseIntegrityLevel(`${inheritedLow}\n${explicitMedium}`)).toBe(
      'Medium'
    );
    // 只有继承 Low（自身无显式标签）⇒ 生效级别仍是 Low
    expect(parseIntegrityLevel(inheritedLow)).toBe('Low');
  });

  it('`(IO)`（inherit-only）标签不算本对象级别（2026-11-27 真机根因）', () => {
    // 本机 `C:\` 的形态：只用于向下继承，对 `C:\` 自己不生效
    expect(
      parseIntegrityLevel(
        'C:\\ Mandatory Label\\High Mandatory Level:(OI)(NP)(IO)(NW)'
      )
    ).toBeNull();
  });

  it('拒绝访问的归因关键词', () => {
    expect(isWindowsAccessDenied('Access is denied.')).toBe(true);
    expect(isWindowsAccessDenied('拒绝访问。')).toBe(true);
    expect(isWindowsAccessDenied('boom')).toBe(false);
    expect(isWindowsAccessDenied(undefined)).toBe(false);
  });

  /**
   * 2026-12-06 真机 `session_mxa7h10r0a91d1ba17`：`bun test tests/governance` 全部通过
   * （exit 0），但测试日志里出现「拒绝访问」措辞 ⇒ 旧判据把成功改判成"写被沙箱拒绝"。
   * 弱证据必须结合命令写意图；强证据（路径/EPERM/Errno 13）不受限。
   */
  it('弱拒绝措辞需命令含写意图，避免把测试日志判成沙箱写拒绝', () => {
    expect(
      isWindowsAccessDenied('Access is denied.', 'bun test tests/governance')
    ).toBe(false);
    expect(
      isWindowsAccessDenied('拒绝访问。', 'bun test tests/governance')
    ).toBe(false);
    expect(
      isWindowsAccessDenied('permission denied', 'node -e "console.log(1)"')
    ).toBe(false);
    expect(isWindowsAccessDenied('Access is denied.', 'mkdir C:\\probe')).toBe(
      true
    );
    expect(
      isWindowsAccessDenied(
        '拒绝访问。',
        'New-Item C:\\probe -ItemType Directory'
      )
    ).toBe(true);
    // 强证据：即使命令是测试/脚本，也能识别真实写拒绝
    expect(
      isWindowsAccessDenied(
        "EPERM: operation not permitted, open 'C:\\probe'",
        'bun test'
      )
    ).toBe(true);
    expect(
      isWindowsAccessDenied(
        "PermissionError: [Errno 13] Permission denied: 'C:/probe'",
        'bun run probe.ts'
      )
    ).toBe(true);
  });

  // 2026-11-28（11-26 盘点 §7.10）：退出码为 0 但写被沙箱拒绝（bash/powershell 同源判据）
  it('退出码为 0 + stderr 拒绝访问 ⇒ 仅「非只读命令」判为写拒绝', () => {
    const base = {
      sandboxRequired: true,
      exitCode: 0,
      stderr: 'Access is denied.',
      windowsLowIl: true,
    };
    expect(isWriteDeniedWithZeroExit(base)).toBe(true);
    // 只读命令不据此改判（Windows 普通权限报错会被误伤）
    expect(isWriteDeniedWithZeroExit({ ...base, sandboxRequired: false })).toBe(
      false
    );
    // 非 0 退出走既有分支，不重复判定
    expect(isWriteDeniedWithZeroExit({ ...base, exitCode: 1 })).toBe(false);
    // 非 Low IL（plain 降级）没有写隔离，不能归因
    expect(isWriteDeniedWithZeroExit({ ...base, windowsLowIl: false })).toBe(
      false
    );
    expect(isWriteDeniedWithZeroExit({ ...base, stderr: 'boom' })).toBe(false);
    // 2026-12-06：命令本身无写意图（测试/脚本日志）⇒ 不把 exit 0 改判为失败
    expect(
      isWriteDeniedWithZeroExit({
        ...base,
        command: 'bun test tests/governance',
      })
    ).toBe(false);
    // 命令本身含写意图 ⇒ 保留"写被拒但退出码 0"的如实归因
    expect(
      isWriteDeniedWithZeroExit({ ...base, command: 'mkdir C:\\probe' })
    ).toBe(true);
  });
});

// Windows 专用：授权/撤销依赖 `icacls` 与路径归一化的 Windows 语义（POSIX 上 beginWindowsBashGrants 不适用）
const win = process.platform === 'win32';
describe.skipIf(!win)('§10 授权 / 撤销（引用计数 + 台账）', () => {
  it('授权打 Low，释放后恢复到授权前级别（无显式标签 ⇒ 继承 Medium）', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(session.ok).toBe(true);
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Low');
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'C:\\work\\ws', restoreLevel: 'Medium' },
    ]);

    await session.release();
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Medium');
    expect(readGrantJournal(journal)).toEqual([]);
  });

  it('并发共用同一目录：最后一个释放才恢复', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    const deps = {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    };
    const first = await beginWindowsBashGrants(['C:\\work\\ws'], deps);
    const second = await beginWindowsBashGrants(['C:\\work\\ws'], deps);

    await first.release();
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Low');
    await second.release();
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Medium');
  });

  it('不存在的目录跳过（不算失败）', async () => {
    const icacls = fakeIcacls();
    const session = await beginWindowsBashGrants(['C:\\nope'], {
      runIcacls: icacls.run,
      journalPath: tempJournal(),
      pathExists: () => false,
      resolveUserSid,
    });
    expect(session).toMatchObject({ ok: true, granted: [], failures: [] });
    expect(icacls.calls).toEqual([]);
  });

  it('目录当前级别为 High ⇒ 跳过（降级后无法恢复），不算失败、不改 ACL', async () => {
    const journal = tempJournal();
    const calls: string[][] = [];
    const run: IcaclsRunner = async (args) => {
      calls.push([...args]);
      const dir = args[0];
      // 目标目录自身无显式标签；任一父目录返回 High（提升级别需 SeRelabelPrivilege ⇒ 不可恢复）
      if (args[1] === '/setintegritylevel') {
        return { ok: true, stdout: '', stderr: '' };
      }
      const isTarget = dir.toLowerCase().endsWith('ws');
      return {
        ok: true,
        stdout: isTarget
          ? `${dir} NT AUTHORITY\\SYSTEM:(I)(F)`
          : `${dir} Mandatory Label\\High Mandatory Level:(OI)(CI)(NW)`,
        stderr: '',
      };
    };

    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(session).toMatchObject({
      ok: true,
      granted: [],
      failures: [],
      skipped: ['C:\\work\\ws'],
    });
    expect(calls.some((c) => c[1] === '/setintegritylevel')).toBe(false);
    expect(readGrantJournal(journal)).toEqual([]);
  });

  it('WAL：打 Low 之前先把 restoreLevel 与 owner 写入台账', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    let journalAtSet: unknown = null;
    const run: IcaclsRunner = async (args) => {
      if (args[1] === '/setintegritylevel' && args[2] === '(OI)(CI)Low') {
        journalAtSet = readIntegrityJournal(journal);
      }
      return icacls.run(args);
    };
    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });
    expect(session.ok).toBe(true);
    expect(journalAtSet).toMatchObject({
      entries: [{ dir: 'C:\\work\\ws', restoreLevel: 'Medium' }],
    });
    expect(
      (journalAtSet as { owners: Record<string, string[]> }).owners[
        getIntegrityJournalOwnerKey('C:\\work\\ws')
      ]
    ).toEqual([getCurrentIntegrityOwnerToken()]);
    await session.release();
  });

  it('授权失败但目录已被部分打成 Low ⇒ 释放本进程 owner 租约并保留恢复条目', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    const dir = 'C:\\work\\ws';
    const run: IcaclsRunner = async (args) => {
      if (args[1] === '/setintegritylevel' && args[2] === '(OI)(CI)Low') {
        icacls.levels.set(dir, 'Low');
        return { ok: false, stdout: '', stderr: 'Access is denied.' };
      }
      return icacls.run(args);
    };
    const session = await beginWindowsBashGrants([dir], {
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid: async () => null,
    });
    expect(session.ok).toBe(false);
    expect(readGrantJournal(journal)).toEqual([
      { dir, restoreLevel: 'Medium' },
    ]);
    expect(
      readIntegrityJournal(journal).owners[getIntegrityJournalOwnerKey(dir)] ??
        []
    ).toEqual([]);

    const cleanup = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });
    expect(cleanup.restored).toEqual([dir]);
    expect(icacls.levels.get(dir)).toBe('Medium');
    expect(readGrantJournal(journal)).toEqual([]);
  });

  it('台账写入失败 ⇒ fail-closed 拒绝授权，且不改任何标签', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bashwin-bad-journal-'));
    const blocker = join(root, 'blocker');
    writeFileSync(blocker, 'not-a-directory', 'utf8');
    const journal = join(blocker, 'grants.json');
    const icacls = fakeIcacls();
    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });
    expect(session.ok).toBe(false);
    expect(session.failures[0]?.kind).toBe('journal');
    expect(setCalls(icacls.calls)).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it('同目录存在其他存活 owner ⇒ 本进程释放后不恢复标签、保留对方租约', async () => {
    const journal = tempJournal();
    const key = getIntegrityJournalOwnerKey('E:\\repo');
    const [pid, startedAt] = getCurrentIntegrityOwnerToken().split('@');
    const otherOwner = `${pid}@${startedAt}@other-process`;
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'E:\\repo', restoreLevel: 'Medium' }],
        writeOwners: [],
        owners: { [key]: [otherOwner] },
      }),
      'utf8'
    );
    const icacls = fakeIcacls();
    const session = await beginWindowsBashGrants(['E:\\repo'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });
    expect(session.ok).toBe(true);

    await session.release();

    expect(icacls.levels.get('E:\\repo')).toBe('Low');
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'E:\\repo', restoreLevel: 'Medium' },
    ]);
    expect(readIntegrityJournal(journal).owners[key]).toEqual([otherOwner]);
  });

  it('设置标签失败 ⇒ ok=false（带原因），且不记台账', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls({ failOnSet: true });
    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });
    expect(session.ok).toBe(false);
    expect(session.failures[0]?.dir).toBe('C:\\work\\ws');
    expect(session.failures[0]?.error).toContain('denied');
    expect(readGrantJournal(journal)).toEqual([]);
  });

  it('缺 WRITE_OWNER 的仓库目录：补一次 (WO) 后打标签成功，ACE 进程内缓存', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls({ needWriteOwner: true });
    const session = await beginWindowsBashGrants(['E:\\repo'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(session.ok).toBe(true);
    expect(icacls.levels.get('E:\\repo')).toBe('Low');
    expect(icacls.writeOwner.has('E:\\repo')).toBe(true);
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'E:\\repo', restoreLevel: 'Medium' },
    ]);
    // 台账里同时记下"这个目录有临时 WO ACE"（供下次启动撤销）
    expect(readIntegrityJournal(journal).writeOwners).toEqual(['E:\\repo']);
    // 授权顺序：先失败一次 → 补 WO → 重试成功
    expect(
      icacls.calls.filter((args) => args[1] === '/grant').map((a) => a[2])
    ).toEqual([`*${TEST_SID}:(WO)`]);

    await session.release();
    // 标签必须恢复；WO ACE 按决策**进程内保留**（下次启动统一撤）
    expect(icacls.levels.get('E:\\repo')).toBe('Medium');
    expect(icacls.writeOwner.has('E:\\repo')).toBe(true);
    expect(readGrantJournal(journal)).toEqual([]);
    expect(readIntegrityJournal(journal).writeOwners).toEqual(['E:\\repo']);
  });

  it('WAL：补临时 WO ACE 之前先记 writeOwners', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls({ needWriteOwner: true });
    let writeOwnersAtGrant: string[] | null = null;
    const run: IcaclsRunner = async (args) => {
      if (args[1] === '/grant') {
        writeOwnersAtGrant = readIntegrityJournal(journal).writeOwners;
      }
      return icacls.run(args);
    };
    const session = await beginWindowsBashGrants(['E:\\repo'], {
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });
    expect(session.ok).toBe(true);
    expect(writeOwnersAtGrant).toEqual(['E:\\repo']);
    await session.release();
  });

  it('第二次命令复用已补的 WO ACE（不再触发 ACL 传播）', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls({ needWriteOwner: true });
    const deps = {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    };
    await (await beginWindowsBashGrants(['E:\\repo'], deps)).release();
    const grantCalls = icacls.calls.filter(
      (args) => args[1] === '/grant'
    ).length;

    const second = await beginWindowsBashGrants(['E:\\repo'], deps);
    expect(second.ok).toBe(true);
    await second.release();
    expect(icacls.calls.filter((args) => args[1] === '/grant').length).toBe(
      grantCalls
    );
  });

  it('台账记有 WO ACE 但实际已被撤销（漂移）⇒ 校验性补授后重试成功，不盲信台账', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [],
        writeOwners: ['E:\\repo'],
      }),
      'utf8'
    );
    const icacls = fakeIcacls({ needWriteOwner: true });
    // 关键：台账有记录，但真实 ACL 没有 WO ACE（多进程/启动清理已撤销）
    expect(icacls.writeOwner.has('E:\\repo')).toBe(false);

    const session = await beginWindowsBashGrants(['E:\\repo'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(session.ok).toBe(true);
    expect(icacls.levels.get('E:\\repo')).toBe('Low');
    expect(
      icacls.calls.filter((args) => args[1] === '/grant').map((a) => a[2])
    ).toEqual([`*${TEST_SID}:(WO)`]);
    // 台账补齐但去重（不重复追加同一路径）
    expect(readIntegrityJournal(journal).writeOwners).toEqual(['E:\\repo']);
    await session.release();
  });

  it('台账残留（上次释放失败）⇒ 重新授权沿用最原始 restoreLevel，不把 Low 当目标', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'E:\\repo', restoreLevel: 'Medium' }],
        writeOwners: ['E:\\repo'],
      }),
      'utf8'
    );
    const icacls = fakeIcacls({ needWriteOwner: true });
    icacls.writeOwner.add('E:\\repo'); // 与台账一致：上次补的 ACE 仍在
    icacls.levels.set('E:\\repo', 'Low'); // 上次留下的 Low 标签

    const session = await beginWindowsBashGrants(['E:\\repo'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(session.ok).toBe(true);
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'E:\\repo', restoreLevel: 'Medium' },
    ]);

    await session.release();
    expect(icacls.levels.get('E:\\repo')).toBe('Medium');
  });
});

// Windows 专用：完整性标签（Low IL）预检/自愈只在 Windows 有语义
describe.skipIf(!win)('R-01/R-02/R-04 安全门禁（2026-12-05 事故整改）', () => {
  const TEST_DATA_DIR = 'C:\\Users\\u\\.pyapp\\data';
  const TEST_APP_ROOT = 'C:\\Users\\u\\.pyapp';

  it('控制面目录（~/.pyapp 根 / data）⇒ 拒绝授权，且不改任何标签', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    const session = await beginWindowsBashGrants(
      [TEST_APP_ROOT, TEST_DATA_DIR, `${TEST_DATA_DIR}\\sessions`],
      {
        runIcacls: icacls.run,
        journalPath: journal,
        pathExists: () => true,
        resolveUserSid,
        dataDir: TEST_DATA_DIR,
      }
    );

    expect(session.ok).toBe(false);
    expect(session.blocked).toBe(true);
    expect(session.granted).toEqual([]);
    expect(session.failures.every((f) => f.kind === 'control-plane')).toBe(
      true
    );
    expect(icacls.calls.some((args) => args[1] === '/setintegritylevel')).toBe(
      false
    );
    expect(readGrantJournal(journal)).toEqual([]);
  });

  it('祖先目录已为 Low ⇒ 拒绝授权（不可把 Low 当恢复目标）', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\work', 'Low');

    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });

    expect(session.ok).toBe(false);
    expect(session.blocked).toBe(true);
    expect(session.failures[0]?.kind).toBe('integrity-low');
    expect(session.failures[0]?.error).toContain('C:\\work');
    expect(icacls.calls.some((args) => args[1] === '/setintegritylevel')).toBe(
      false
    );
  });

  // 2026-12-07（N2）：祖先由本进程临时降级 ⇒ 子目录已被继承覆盖，不再重复打标签/记账。
  it('本进程祖先已授权 ⇒ 子目录跳过（只记祖先一条台账）', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    const deps = {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    };
    const parent = await beginWindowsBashGrants(['C:\\work'], deps);
    expect(parent.ok).toBe(true);

    const child = await beginWindowsBashGrants(['C:\\work\\ws'], deps);
    expect(child).toMatchObject({
      ok: true,
      granted: [],
      failures: [],
      skipped: ['C:\\work\\ws'],
    });
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'C:\\work', restoreLevel: 'Medium' },
    ]);
    // 子目录没有被显式打 Low（继承父目录即可写）
    expect(icacls.levels.get('C:\\work\\ws')).toBeUndefined();

    await child.release();
    await parent.release();
    expect(icacls.levels.get('C:\\work')).toBe('Medium');
  });

  it('同一次调用里的嵌套目录：父目录先授权，子目录仍需显式授权（2026-12-07 修正）', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    const session = await beginWindowsBashGrants(['C:\\work\\ws', 'C:\\work'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });

    // 真机 `mkdir app/...`：父目录降 Low 后，既有子目录**不会**随继承变得可写
    //（显式/继承标签传播差异）⇒ preflight 有可恢复级别时必须显式授权。
    expect(session).toMatchObject({
      ok: true,
      granted: ['C:\\work', 'C:\\work\\ws'],
      failures: [],
      skipped: [],
    });
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'C:\\work', restoreLevel: 'Medium' },
      { dir: 'C:\\work\\ws', restoreLevel: 'Medium' },
    ]);
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Low');

    await session.release();
    expect(icacls.levels.get('C:\\work')).toBe('Medium');
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Medium');
  });

  it('目标自身已为 Low 且无台账记录 ⇒ 拒绝授权', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\work\\ws', 'Low');

    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });

    expect(session.ok).toBe(false);
    expect(session.blocked).toBe(true);
    expect(session.failures[0]?.kind).toBe('integrity-low');
    // 归因：不只说"怎么修"，还说清"台账有没有记录 / 台账在哪"
    expect(session.failures[0]?.error).toContain('本进程授权台账无记录');
    expect(session.failures[0]?.error).toContain(journal);
    expect(session.failures[0]?.error).toContain('只读命令不受写隔离限制');
  });

  it('Low 归因：台账内有祖先授权记录 ⇒ 指出疑似释放失败（可自愈）', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'C:\\work', restoreLevel: 'Medium' }],
        writeOwners: [],
      }),
      'utf8'
    );
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\work\\ws', 'Low');

    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });

    expect(session.ok).toBe(false);
    expect(session.failures[0]?.kind).toBe('integrity-low');
    expect(session.failures[0]?.error).toContain('本进程授权台账有记录');
    expect(session.failures[0]?.error).toContain('重启或重试可自愈');
  });

  it('受管落点（~/.pyapp/output）已为 Low 且无台账 ⇒ 视为可写，不再自愈死锁', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    const landing = `${TEST_APP_ROOT}\\output`;
    icacls.levels.set(landing, 'Low');

    const session = await beginWindowsBashGrants([landing], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });

    expect(session.ok).toBe(true);
    expect(session.failures).toEqual([]);
    expect(session.granted).toEqual([]);
    expect(session.skipped).toEqual([landing]);
    // 不改标签、也不记恢复台账（本轮没有降级它）
    expect(icacls.levels.get(landing)).toBe('Low');
    expect(readGrantJournal(journal)).toEqual([]);
  });

  it('目标 Low 但属本进程台账可恢复残留 ⇒ 允许重试授权', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'C:\\work\\ws', restoreLevel: 'Medium' }],
        writeOwners: [],
      }),
      'utf8'
    );
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\work\\ws', 'Low');

    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });

    expect(session.ok).toBe(true);
    expect(session.granted).toEqual(['C:\\work\\ws']);
  });

  it('授权命令成功但回读不是 Low ⇒ 判失败且不记台账（R-11）', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls({ noEffectOnSet: true });

    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });

    expect(session.ok).toBe(false);
    expect(session.granted).toEqual([]);
    expect(session.failures[0]?.dir).toBe('C:\\work\\ws');
    expect(session.failures[0]?.kind).toBe('icacls');
    expect(session.failures[0]?.error).toContain('回读');
    expect(readGrantJournal(journal)).toEqual([]);
  });

  it('icacls 返回成功但标签未恢复、兜底也失败 ⇒ 判失败并保留台账条目（R-02/R-03）', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'C:\\work\\ws', restoreLevel: 'Medium' }],
        writeOwners: [],
      }),
      'utf8'
    );
    const icacls = fakeIcacls({ noEffectOnSet: true, failRemoveLow: true });
    icacls.levels.set('C:\\work\\ws', 'Low');

    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });
    expect(session.ok).toBe(true);

    await session.release();
    // 恢复命令"成功"但回读仍是 Low ⇒ 必须判失败，条目保留供下次启动重试
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'C:\\work\\ws', restoreLevel: 'Medium' },
    ]);
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Low');
  });

  it('`/setintegritylevel` 无效时用 `/remove:g *S-1-16-4096` 兜底恢复（R-03）', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'C:\\work\\ws', restoreLevel: 'Medium' }],
        writeOwners: [],
      }),
      'utf8'
    );
    const icacls = fakeIcacls({ noEffectOnSet: true });
    icacls.levels.set('C:\\work\\ws', 'Low');

    const session = await beginWindowsBashGrants(['C:\\work\\ws'], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });
    expect(session.ok).toBe(true);

    await session.release();
    // 兜底摘掉 Low 标签后，回落到父目录继承的 Medium ⇒ 台账清空
    expect(readGrantJournal(journal)).toEqual([]);
    expect(icacls.levels.has('C:\\work\\ws')).toBe(false);
    expect(
      icacls.calls.some(
        (args) => args[1] === '/remove:g' && args[2] === `*${LOW_INTEGRITY_SID}`
      )
    ).toBe(true);
  });

  it('启动清理回读失败且兜底失败 ⇒ 保留条目，不伪装成已恢复', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'C:\\a', restoreLevel: 'Medium' }],
        writeOwners: [],
      }),
      'utf8'
    );
    const icacls = fakeIcacls({ noEffectOnSet: true, failRemoveLow: true });
    icacls.levels.set('C:\\a', 'Low');

    const result = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(result.restored).toEqual([]);
    expect(result.failures.map((failure) => failure.dir)).toEqual(['C:\\a']);
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'C:\\a', restoreLevel: 'Medium' },
    ]);
  });

  it('释放恢复 Access denied ⇒ 补 WO 后重试 set Medium 成功，随后撤 WO、清台账', async () => {
    const journal = tempJournal();
    const dir = 'C:\\work\\ws';
    const icacls = fakeIcacls();
    const run: IcaclsRunner = async (args) => {
      if (
        args[1] === '/setintegritylevel' &&
        args[2] === '(OI)(CI)Medium' &&
        !icacls.writeOwner.has(args[0])
      ) {
        return { ok: false, stdout: '', stderr: 'Access is denied.' };
      }
      return icacls.run(args);
    };
    const session = await beginWindowsBashGrants([dir], {
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });
    expect(session.ok).toBe(true);
    try {
      await session.release();
    } finally {
      // 断言在 try 内失败也能释放测试状态
    }
    expect(icacls.levels.get(dir)).toBe('Medium');
    expect(readGrantJournal(journal)).toEqual([]);
    expect(icacls.writeOwner.has(dir)).toBe(false);
    expect(readIntegrityJournal(journal).writeOwners).toEqual([]);
    expect(
      icacls.calls.some(
        (args) =>
          args[1] === '/grant' &&
          args[2] === `*${TEST_SID}:(WO)` &&
          args[0] === dir
      )
    ).toBe(true);
  });

  it('释放恢复首次超时 ⇒ 自动重试 set Medium 成功（不依赖 remove:g 兜底）', async () => {
    const journal = tempJournal();
    const dir = 'C:\\work\\ws';
    const icacls = fakeIcacls();
    let mediumAttempts = 0;
    const run: IcaclsRunner = async (args) => {
      if (args[1] === '/setintegritylevel' && args[2] === '(OI)(CI)Medium') {
        mediumAttempts += 1;
        if (mediumAttempts === 1) {
          return {
            ok: false,
            stdout: '',
            stderr: '',
            error:
              'icacls 超时（120s；大仓库改 DACL 会触发整树继承传播，属已知耗时）',
          };
        }
      }
      return icacls.run(args);
    };
    const session = await beginWindowsBashGrants([dir], {
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });
    expect(session.ok).toBe(true);
    await session.release();
    expect(mediumAttempts).toBe(2);
    expect(icacls.levels.get(dir)).toBe('Medium');
    expect(readGrantJournal(journal)).toEqual([]);
    expect(
      icacls.calls.some(
        (args) => args[1] === '/remove:g' && args[2] === `*${LOW_INTEGRITY_SID}`
      )
    ).toBe(false);
  });

  it('revoke：journal 记有 WO 但实际 ACE 缺失（漂移）⇒ 仍补授 WO 恢复 Medium', async () => {
    const journal = tempJournal();
    const dir = 'C:\\work\\ws';
    const icacls = fakeIcacls({ needWriteOwner: true });
    const session = await beginWindowsBashGrants([dir], {
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
      dataDir: TEST_DATA_DIR,
    });
    expect(session.ok).toBe(true);
    expect(icacls.writeOwner.has(dir)).toBe(true);
    // 模拟台账与真实 ACL 漂移：journal 仍记录 WO，但实际 ACE 已丢失
    icacls.writeOwner.delete(dir);
    await session.release();
    expect(icacls.levels.get(dir)).toBe('Medium');
    expect(icacls.writeOwner.has(dir)).toBe(true);
  });

  it('启动清理恢复失败 ⇒ 保留条目与临时 WO；下次清理重试成功并撤 WO', async () => {
    const journal = tempJournal();
    const dir = 'C:\\a';
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir, restoreLevel: 'Medium' }],
        writeOwners: [],
      }),
      'utf8'
    );
    const icacls = fakeIcacls();
    icacls.levels.set(dir, 'Low');
    let allowRestore = false;
    const run: IcaclsRunner = async (args) => {
      if (!allowRestore) {
        if (args[1] === '/setintegritylevel' && args[2] === '(OI)(CI)Medium') {
          return { ok: false, stdout: '', stderr: 'Access is denied.' };
        }
        if (args[1] === '/remove:g' && args[2] === `*${LOW_INTEGRITY_SID}`) {
          return { ok: false, stdout: '', stderr: 'Access is denied.' };
        }
      }
      return icacls.run(args);
    };
    const first = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });
    expect(first.restored).toEqual([]);
    expect(first.failures.map((f) => f.dir)).toEqual([dir]);
    expect(icacls.levels.get(dir)).toBe('Low');
    expect(readGrantJournal(journal)).toEqual([
      { dir, restoreLevel: 'Medium' },
    ]);
    // 失败条目的临时 WO 必须保留，供下次清理继续恢复
    expect(readIntegrityJournal(journal).writeOwners).toContain(dir);

    allowRestore = true;
    const second = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });
    expect(second.restored).toEqual([dir]);
    expect(icacls.levels.get(dir)).toBe('Medium');
    expect(readGrantJournal(journal)).toEqual([]);
    expect(readIntegrityJournal(journal).writeOwners).toEqual([]);
    expect(icacls.writeOwner.has(dir)).toBe(false);
  });

  it('启动自检：标签不可读 ⇒ ok=false（fail-closed，AR-3）', async () => {
    const run: IcaclsRunner = async () => ({
      ok: false,
      stdout: '',
      stderr: 'Access is denied',
    });
    const posture = await inspectWindowsIntegrityPosture({
      runIcacls: run,
      dataDir: TEST_DATA_DIR,
      projectRoot: 'C:\\proj',
      pathExists: () => true,
    });
    expect(posture.ok).toBe(false);
    expect(posture.unreadable.length).toBeGreaterThan(0);
  });

  it('启动自检：控制面根为 Low ⇒ ok=false 并指明来源（R-04）', async () => {
    const icacls = fakeIcacls();
    icacls.levels.set(TEST_APP_ROOT, 'Low');

    const posture = await inspectWindowsIntegrityPosture({
      runIcacls: icacls.run,
      dataDir: TEST_DATA_DIR,
      projectRoot: 'C:\\proj',
      pathExists: () => true,
    });

    expect(posture.ok).toBe(false);
    expect(posture.low.map((entry) => entry.path)).toContain(TEST_APP_ROOT);
    expect(posture.low[0]?.source).toBe(TEST_APP_ROOT);
  });

  it('P0 自愈：应用控制面 Low ⇒ 自动恢复到 Medium（去重）', async () => {
    const icacls = fakeIcacls();
    icacls.levels.set(TEST_APP_ROOT, 'Low');

    const heal = await healWindowsIntegrityPosture({
      runIcacls: icacls.run,
      dataDir: TEST_DATA_DIR,
      projectRoot: 'C:\\proj',
      pathExists: () => true,
      platform: 'win32',
    });

    expect(heal.repaired).toEqual([TEST_APP_ROOT]);
    expect(heal.posture.ok).toBe(true);
    expect(icacls.levels.get(TEST_APP_ROOT)).toBe('Medium');
  });

  it('P0 自愈：项目根 Low 不替用户改标签（跳过并如实返回）', async () => {
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\proj', 'Low');

    const heal = await healWindowsIntegrityPosture({
      runIcacls: icacls.run,
      dataDir: TEST_DATA_DIR,
      projectRoot: 'C:\\proj',
      pathExists: () => true,
      platform: 'win32',
    });

    expect(heal.repaired).toEqual([]);
    expect(heal.skipped).toContain('C:\\proj');
    expect(heal.posture.ok).toBe(false);
    expect(icacls.levels.get('C:\\proj')).toBe('Low');
  });

  it('显式 includeProjectRoot 才修复项目根自身显式 Low', async () => {
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\proj', 'Low');

    const heal = await healWindowsIntegrityPosture({
      runIcacls: icacls.run,
      dataDir: TEST_DATA_DIR,
      projectRoot: 'C:\\proj',
      pathExists: () => true,
      platform: 'win32',
      includeProjectRoot: true,
    });

    expect(heal.repaired).toEqual(['C:\\proj']);
    expect(heal.posture.ok).toBe(true);
    expect(icacls.levels.get('C:\\proj')).toBe('Medium');
  });

  it('includeProjectRoot 不修复项目根之外的祖先 Low', async () => {
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\ancestor', 'Low');

    const heal = await healWindowsIntegrityPosture({
      runIcacls: icacls.run,
      dataDir: TEST_DATA_DIR,
      projectRoot: 'C:\\ancestor\\proj',
      pathExists: () => true,
      platform: 'win32',
      includeProjectRoot: true,
    });

    expect(heal.repaired).toEqual([]);
    expect(
      heal.failures.some((failure) => failure.path === 'C:\\ancestor\\proj')
    ).toBe(true);
    expect(icacls.levels.get('C:\\ancestor')).toBe('Low');
  });

  it('P0 自愈：恢复失败 ⇒ 保留失败原因，不阻断', async () => {
    const icacls = fakeIcacls({ failOnSet: true });
    icacls.levels.set(TEST_APP_ROOT, 'Low');

    const heal = await healWindowsIntegrityPosture({
      runIcacls: icacls.run,
      dataDir: TEST_DATA_DIR,
      projectRoot: 'C:\\proj',
      pathExists: () => true,
      platform: 'win32',
    });

    expect(heal.repaired).toEqual([]);
    expect(heal.failures.length).toBeGreaterThan(0);
    expect(heal.posture.ok).toBe(false);
  });

  it('后代扫描并发执行（受上限约束），Low/正常判定结果不变', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bashwin-scan-concurrency-'));
    try {
      const childFiles = new Set<string>();
      for (let i = 0; i < 40; i += 1) {
        const file = join(root, `child-${i}.txt`);
        writeFileSync(file, 'x');
        childFiles.add(file);
      }
      const lowChild = join(root, 'child-0.txt');
      const icacls = fakeIcacls();
      icacls.levels.set(lowChild, 'Low');
      let active = 0;
      let maxActive = 0;
      const run: IcaclsRunner = async (args) => {
        if (childFiles.has(args[0])) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 20));
          active -= 1;
        }
        return icacls.run(args);
      };
      const posture = await inspectWindowsIntegrityPosture({
        runIcacls: run,
        dataDir: join(root, 'data'),
        projectRoot: root,
        scanProjectDescendants: true,
        pathExists: () => true,
      });
      expect(maxActive).toBeGreaterThan(16);
      expect(maxActive).toBeLessThanOrEqual(64);
      expect(posture.low.map((entry) => entry.path)).toContain(lowChild);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('heal：目标文件 Low 且 ACL 缺 WO ⇒ 补 WO 重试恢复 Medium 后撤 WO', async () => {
    const root = 'C:\\work';
    const target = 'C:\\work\\app\\package.json';
    const icacls = fakeIcacls();
    icacls.levels.set(target, 'Low');
    const run: IcaclsRunner = async (args) => {
      if (
        args[1] === '/setintegritylevel' &&
        args[0] === target &&
        !icacls.writeOwner.has(target)
      ) {
        return { ok: false, stdout: '', stderr: 'Access is denied.' };
      }
      return icacls.run(args);
    };
    const heal = await healWindowsIntegrityPosture({
      runIcacls: run,
      dataDir: TEST_DATA_DIR,
      projectRoot: root,
      sessionCwd: target,
      includeProjectRoot: true,
      scanProjectDescendants: false,
      pathExists: () => true,
      platform: 'win32',
      resolveUserSid,
    });
    expect(heal.repaired).toContain(target);
    expect(heal.posture.ok).toBe(true);
    expect(icacls.levels.get(target)).toBe('Medium');
    expect(icacls.writeOwner.has(target)).toBe(false);
  });

  it('heal：scanProjectDescendants=false 时 includeProjectRoot 不隐式全树扫描', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bashwin-heal-scan-'));
    try {
      const child = join(root, 'child.txt');
      writeFileSync(child, 'x');
      const icacls = fakeIcacls();
      icacls.levels.set(child, 'Low');
      const common = {
        runIcacls: icacls.run,
        dataDir: join(root, 'data'),
        projectRoot: root,
        includeProjectRoot: true,
        pathExists: () => true,
        platform: 'win32' as const,
        resolveUserSid,
      };
      const noScan = await healWindowsIntegrityPosture({
        ...common,
        scanProjectDescendants: false,
      });
      expect(noScan.repaired).not.toContain(child);
      expect(icacls.levels.get(child)).toBe('Low');

      const scan = await healWindowsIntegrityPosture({
        ...common,
        scanProjectDescendants: true,
      });
      expect(scan.repaired).toContain(child);
      expect(icacls.levels.get(child)).toBe('Medium');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('linked worktree sessionCwd：解析 gitdir、巡检 Low 文件并修复为 Medium', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bashwin-linked-wt-'));
    try {
      const main = join(root, 'main');
      const worktree = join(main, '.agents', 'worktrees', 'wt');
      const gitDir = join(main, '.git', 'worktrees', 'wt');
      mkdirSync(gitDir, { recursive: true });
      writeFileSync(join(gitDir, 'commondir'), '../..\n');
      writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/wt\n');
      mkdirSync(join(worktree, 'app'), { recursive: true });
      writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
      const pkg = join(worktree, 'app', 'package.json');
      writeFileSync(pkg, '{"name":"wt"}\n');

      expect(resolveLinkedWorktreeGitDir(worktree)).toBe(resolve(gitDir));
      const roots = collectSessionIntegrityRoots({
        projectRoot: main,
        sessionCwd: worktree,
      });
      expect(roots).toContain(resolve(main));
      expect(roots).toContain(resolve(worktree));
      expect(roots).toContain(resolve(gitDir));
      expect(roots).toContain(resolve(join(main, '.git')));

      const icacls = fakeIcacls();
      icacls.levels.set(pkg, 'Low');
      icacls.levels.set(join(main, '.git'), 'Low');
      const dataDir = join(root, 'data');
      const posture = await inspectWindowsIntegrityPosture({
        runIcacls: icacls.run,
        dataDir,
        projectRoot: main,
        sessionCwd: worktree,
        scanProjectDescendants: true,
        pathExists: () => true,
      });
      expect(posture.ok).toBe(false);
      expect(posture.low.map((entry) => entry.path)).toContain(pkg);

      const heal = await healWindowsIntegrityPosture({
        runIcacls: icacls.run,
        dataDir,
        projectRoot: main,
        sessionCwd: worktree,
        includeProjectRoot: true,
        scanProjectDescendants: true,
        pathExists: () => true,
        platform: 'win32',
        resolveUserSid,
      });
      expect(heal.repaired).toContain(pkg);
      expect(heal.repaired).toContain(join(main, '.git'));
      expect(heal.posture.ok).toBe(true);
      expect(icacls.levels.get(pkg)).toBe('Medium');
      expect(icacls.levels.get(join(main, '.git'))).toBe('Medium');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Windows 专用：启动清理读取的是 Windows 完整性授权台账（POSIX 无对应语义）
describe.skipIf(!win)('§10 崩溃兜底：启动清理', () => {
  it('按台账恢复并清空；恢复失败的条目保留重试', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 1,
        entries: [
          { dir: 'C:\\a', restoreLevel: 'Medium' },
          { dir: 'C:\\b', restoreLevel: 'High' },
        ],
      }),
      'utf8'
    );
    const icacls = fakeIcacls();
    // 只让 C:\a 恢复成功
    const run: IcaclsRunner = async (args) =>
      args[0] === 'C:\\b'
        ? { ok: false, stdout: '', stderr: 'denied' }
        : icacls.run(args);

    const result = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(result.restored).toEqual(['C:\\a']);
    expect(result.failures.map((f) => f.dir)).toEqual(['C:\\b']);
    expect(readGrantJournal(journal)).toEqual([
      { dir: 'C:\\b', restoreLevel: 'High' },
    ]);
    expect(icacls.levels.get('C:\\a')).toBe('Medium');
  });

  it('非 Windows / 无台账 ⇒ 零动作', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    expect(
      await cleanupStaleWindowsBashGrants({
        platform: 'linux',
        runIcacls: icacls.run,
        journalPath: journal,
      })
    ).toEqual({ restored: [], failures: [] });
    expect(
      await cleanupStaleWindowsBashGrants({
        platform: 'win32',
        runIcacls: icacls.run,
        journalPath: join(journal, '..', 'none.json'),
      })
    ).toEqual({ restored: [], failures: [] });
    expect(icacls.calls).toEqual([]);
  });

  it('台账损坏 ⇒ 视为空表，不抛错', () => {
    const journal = tempJournal();
    writeFileSync(journal, '{ not json', 'utf8');
    expect(readGrantJournal(journal)).toEqual([]);
  });

  it('启动清理跳过仍有存活 owner 的条目与临时 WRITE_OWNER', async () => {
    const journal = tempJournal();
    const key = getIntegrityJournalOwnerKey('C:\\work\\ws');
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'C:\\work\\ws', restoreLevel: 'Medium' }],
        writeOwners: ['C:\\work\\ws'],
        owners: { [key]: [getCurrentIntegrityOwnerToken()] },
      }),
      'utf8'
    );
    const icacls = fakeIcacls();

    const result = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(result).toEqual({ restored: [], failures: [] });
    expect(icacls.calls).toEqual([]);
    expect(readGrantJournal(journal)).toHaveLength(1);
    expect(readIntegrityJournal(journal).writeOwners).toEqual(['C:\\work\\ws']);
  });

  it('启动清理恢复已退出 owner 的条目并清理死租约', async () => {
    const journal = tempJournal();
    const key = getIntegrityJournalOwnerKey('C:\\work\\ws');
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'C:\\work\\ws', restoreLevel: 'Medium' }],
        writeOwners: [],
        owners: { [key]: ['999999@1700000000000@dead'] },
      }),
      'utf8'
    );
    const icacls = fakeIcacls();

    const result = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(result.restored).toEqual(['C:\\work\\ws']);
    expect(readGrantJournal(journal)).toEqual([]);
    expect(readIntegrityJournal(journal).owners).toEqual({});
  });

  it('旧版 WAL 缺口：只有 WO 记录且目录为 Low ⇒ 先恢复 Medium 再撤 WO', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [],
        writeOwners: ['C:\\work\\ws'],
      }),
      'utf8'
    );
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\work\\ws', 'Low');
    icacls.writeOwner.add('C:\\work\\ws');

    const result = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(result.restored).toEqual(['C:\\work\\ws']);
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Medium');
    expect(icacls.writeOwner.has('C:\\work\\ws')).toBe(false);
    expect(readIntegrityJournal(journal).writeOwners).toEqual([]);
  });

  it('启动清理会撤掉上次进程缓存的临时 WRITE_OWNER', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [],
        writeOwners: ['E:\\repo'],
      }),
      'utf8'
    );
    const icacls = fakeIcacls();
    icacls.writeOwner.add('E:\\repo');

    const result = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(result).toEqual({ restored: [], failures: [] });
    expect(icacls.writeOwner.has('E:\\repo')).toBe(false);
    expect(readIntegrityJournal(journal).writeOwners).toEqual([]);
  });

  it('writeOwners 含系统 Temp 根（宽根）⇒ 不调用 icacls，直接剪除，避免启动 120s 超时', async () => {
    const journal = tempJournal();
    const tempRoot = tmpdir();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [],
        writeOwners: [tempRoot],
      }),
      'utf8'
    );
    const calls: string[][] = [];
    const run: IcaclsRunner = async (args) => {
      calls.push(args);
      return { ok: false, stdout: '', stderr: 'icacls timed out' };
    };

    const result = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: run,
      journalPath: journal,
      pathExists: () => true,
      resolveUserSid,
    });

    expect(result).toEqual({ restored: [], failures: [] });
    expect(calls).toEqual([]);
    expect(readIntegrityJournal(journal).writeOwners).toEqual([]);
  });

  // 2026-11-27 真机：临时工作区被删后，台账条目永久残留（每次启动重复读、"台账归零"巡检恒假）
  it('目录已消失 ⇒ 剪除台账条目（无对象可恢复，且不对它跑 icacls）', async () => {
    const journal = tempJournal();
    writeFileSync(
      journal,
      JSON.stringify({
        version: 2,
        entries: [{ dir: 'C:\\gone', restoreLevel: 'Medium' }],
        writeOwners: ['C:\\gone'],
      }),
      'utf8'
    );
    const icacls = fakeIcacls();

    const result = await cleanupStaleWindowsBashGrants({
      platform: 'win32',
      runIcacls: icacls.run,
      journalPath: journal,
      pathExists: () => false,
      resolveUserSid,
    });

    expect(result).toEqual({ restored: [], failures: [] });
    expect(icacls.calls).toEqual([]);
    expect(readGrantJournal(journal)).toEqual([]);
    expect(readIntegrityJournal(journal).writeOwners).toEqual([]);
  });
});

describe('§10 命令转交（环境变量 + cmd.exe）', () => {
  it('不含 % ⇒ 一遍展开；命令文本进环境变量', () => {
    const invocation = buildWindowsBashInvocation({
      command: 'echo "a b"',
      comspec: 'C:\\Windows\\System32\\cmd.exe',
    });
    expect(invocation.program).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(invocation.args).toEqual([
      '/d',
      '/s',
      '/c',
      `%${WINDOWS_BASH_CMD_ENV}%`,
    ]);
    expect(invocation.env[WINDOWS_BASH_CMD_ENV]).toBe('echo "a b"');
  });

  it('`%VAR%` 先在 Node 侧展开（重定向目标里的变量也能用）', () => {
    const invocation = buildWindowsBashInvocation({
      command: 'echo hi > %TEMP%\\x.txt',
      env: { TEMP: 'C:\\Users\\u\\AppData\\Local\\Temp' },
      comspec: 'cmd.exe',
    });
    expect(invocation.env[WINDOWS_BASH_CMD_ENV]).toBe(
      'echo hi > C:\\Users\\u\\AppData\\Local\\Temp\\x.txt'
    );
    // 已无残留 % ⇒ 不再包 call（call 会弄坏重定向）
    expect(invocation.args.slice(-1)).toEqual([`%${WINDOWS_BASH_CMD_ENV}%`]);
  });

  it('动态变量（env 里没有，如 %ERRORLEVEL%）⇒ 交 `call` 第二遍展开', () => {
    const invocation = buildWindowsBashInvocation({
      command: 'echo %ERRORLEVEL%',
      env: { TEMP: 'C:\\t' },
      comspec: 'cmd.exe',
    });
    expect(invocation.args.slice(-1)).toEqual([
      `call %${WINDOWS_BASH_CMD_ENV}%`,
    ]);
    expect(invocation.env[WINDOWS_BASH_CMD_ENV]).toBe('echo %ERRORLEVEL%');
  });

  it('展开大小写不敏感，未定义的原样保留', () => {
    expect(expandWindowsEnvVars('echo %temp% %NOPE%', { TEMP: 'C:\\t' })).toBe(
      'echo C:\\t %NOPE%'
    );
  });
});

// Windows 专用：内部授权链按进程平台判定（注入的 platform 只作用于 execBashCommand 的 helper 选择）
describe.skipIf(!win)('§10 execBashCommand：Windows 写隔离接线', () => {
  const baseDeps = (over: Partial<BashExecDeps> = {}) => {
    const icacls = fakeIcacls();
    const winCalls: WinSandboxRunInput[] = [];
    const plainCalls: string[] = [];
    const journal = tempJournal();
    const deps: BashExecDeps = {
      config: cfg({ bashEnabled: true }),
      platform: 'win32',
      detectWin: () => ({ available: true, path: 'win-sandbox-run.exe' }),
      runWinSandbox: async (
        input: WinSandboxRunInput
      ): Promise<WinSandboxRunResult> => {
        winCalls.push(input);
        return {
          stdout: 'sandboxed-out',
          stderr: '',
          exitCode: 0,
          timedOut: false,
          helperFailed: false,
        };
      },
      runIcacls: icacls.run,
      winGrantJournalPath: journal,
      winPathExists: () => true,
      winResolveUserSid: resolveUserSid,
      runPlain: async (command: string) => {
        plainCalls.push(command);
        return { stdout: 'plain-out', stderr: '' };
      },
      ...over,
    };
    return { icacls, winCalls, plainCalls, journal, deps };
  };

  it('成功：授权 → 在 helper 下执行 → finally 恢复标签', async () => {
    const ctx = baseDeps();
    const out = await execBashCommand({
      command: 'echo "a b"',
      cwd: 'C:\\work\\ws',
      env: { A: '1' },
      timeoutMs: 1000,
      maxBufferChars: 1024,
      deps: ctx.deps,
    });

    expect(out).toEqual({ stdout: 'sandboxed-out', stderr: '' });
    expect(ctx.winCalls).toHaveLength(1);
    const input = ctx.winCalls[0];
    expect(input.args).toEqual(['/d', '/s', '/c', `%${WINDOWS_BASH_CMD_ENV}%`]);
    expect((input.env as Record<string, string>)[WINDOWS_BASH_CMD_ENV]).toBe(
      'echo "a b"'
    );
    expect(input.cwd).toBe('C:\\work\\ws');
    // 执行后必须恢复（Low → Medium），且台账清空
    expect(ctx.icacls.levels.get('C:\\work\\ws')).toBe('Medium');
    expect(setCalls(ctx.icacls.calls)[0][2]).toBe('(OI)(CI)Low');
    expect(readGrantJournal(ctx.journal)).toEqual([]);
  });

  it('#2975：cwd 在 data/logs 且命令为 node -e 时跳过控制面授权但仍进 Low IL 沙箱', async () => {
    const dataDir = 'C:\\Users\\u\\.pyapp\\data';
    const logsDir = `${dataDir}\\logs`;
    const ctx = baseDeps({ winDataDir: dataDir });
    const out = await execBashCommand({
      command: 'node -e "console.log(1)"',
      cwd: logsDir,
      env: {},
      timeoutMs: 1000,
      maxBufferChars: 1024,
      sandboxRequired: true,
      deps: ctx.deps,
    });

    expect(out).toEqual({ stdout: 'sandboxed-out', stderr: '' });
    expect(ctx.plainCalls).toEqual([]);
    expect(ctx.winCalls).toHaveLength(1);
    expect(ctx.winCalls[0].cwd).toBe(logsDir);
    // 控制面目录绝不被打 Low 写标签，其它工作区授权照常并恢复。
    expect(
      ctx.icacls.calls.some(
        (args) => args[0] === logsDir && args[1] === '/setintegritylevel'
      )
    ).toBe(false);
    expect(ctx.icacls.levels.get(logsDir)).toBeUndefined();
  });

  it('helper 不可用 + failClosed=true ⇒ 拒绝（可归因 init），不跑 plain', async () => {
    const ctx = baseDeps({
      config: cfg({ bashEnabled: true, failClosed: true }),
      detectWin: () => ({ available: false, reason: 'helper-missing' }),
    });
    await expect(
      execBashCommand({
        command: 'dir',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: ctx.deps,
      })
    ).rejects.toThrow(/sandbox_denied: init/);
    expect(ctx.plainCalls).toEqual([]);
  });

  it('helper 不可用 + failClosed=false ⇒ 降级 plain', async () => {
    const ctx = baseDeps({
      // S7-b（2026-11-29）：默认已翻为 true ⇒ 本用例显式给出"用户选择回退"
      config: cfg({ bashEnabled: true, failClosed: false }),
      detectWin: () => ({ available: false, reason: 'helper-missing' }),
    });
    // P3-2（复杂度清理）：降级回退必须与"开关关闭"同口径留 exec_ok（mode=plain）日志
    const infoSpy = spyOn(getLogger('tools:bash:landlock-exec'), 'info');
    try {
      const out = await execBashCommand({
        command: 'dir',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: ctx.deps,
      });
      expect(out).toEqual({ stdout: 'plain-out', stderr: '' });
      expect(ctx.plainCalls).toEqual(['dir']);
      const okCalls = (infoSpy.mock.calls as Array<[string, unknown]>).filter(
        (c) => c[0] === 'bash: exec_ok'
      );
      expect(okCalls.length).toBe(1);
      expect(okCalls[0][1]).toMatchObject({ mode: 'plain', exitCode: 0 });
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('授权失败 + failClosed=true ⇒ 拒绝（不执行命令）', async () => {
    const ctx = baseDeps({
      config: cfg({ bashEnabled: true, failClosed: true }),
      runIcacls: fakeIcacls({ failOnSet: true }).run,
    });
    await expect(
      execBashCommand({
        command: 'dir',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: ctx.deps,
      })
    ).rejects.toThrow(/sandbox_denied: init/);
    expect(ctx.winCalls).toEqual([]);
    expect(ctx.plainCalls).toEqual([]);
  });

  it('helper 自身失败（126）+ failClosed=true ⇒ 拒绝', async () => {
    const ctx = baseDeps({
      config: cfg({ bashEnabled: true, failClosed: true }),
      runWinSandbox: async () => ({
        stdout: '',
        stderr: 'helper init failed',
        exitCode: 126,
        timedOut: false,
        helperFailed: true,
      }),
    });
    await expect(
      execBashCommand({
        command: 'dir',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: ctx.deps,
      })
    ).rejects.toThrow(/sandbox_denied: init/);
    expect(ctx.plainCalls).toEqual([]);
  });

  it('helper 自身失败（126）+ failClosed=false ⇒ 降级 plain（并已恢复标签）', async () => {
    const ctx = baseDeps({
      // S7-b（2026-11-29）：默认已翻为 true ⇒ 本用例显式给出"用户选择回退"
      config: cfg({ bashEnabled: true, failClosed: false }),
      runWinSandbox: async () => ({
        stdout: '',
        stderr: 'helper init failed',
        exitCode: 126,
        timedOut: false,
        helperFailed: true,
      }),
    });
    const out = await execBashCommand({
      command: 'dir',
      cwd: 'C:\\work\\ws',
      env: {},
      timeoutMs: 1000,
      maxBufferChars: 1024,
      deps: ctx.deps,
    });
    expect(out).toEqual({ stdout: 'plain-out', stderr: '' });
    expect(ctx.icacls.levels.get('C:\\work\\ws')).toBe('Medium');
  });

  it('越界写被拒（Access is denied）⇒ 错误带 sandbox_denied: write', async () => {
    const ctx = baseDeps({
      runWinSandbox: async () => ({
        stdout: '',
        stderr: 'Access is denied.',
        exitCode: 1,
        timedOut: false,
        helperFailed: false,
      }),
    });
    // P3-2（复杂度清理）：归因同时要进观测面（G4 围栏读这份记录），不只改错误文案
    const manager = SandboxManager.getInstance();
    manager.clearViolations();
    let caught: Error | null = null;
    try {
      await execBashCommand({
        command: 'echo hi > C:\\Desktop\\x.txt',
        cwd: 'C:\\work\\ws',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        deps: ctx.deps,
      });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught?.message).toContain('sandbox_denied: write');
    // 2026-12-06：结构化归因（供 BashTool 写 failureKind=safety_blocked，不解析文案）
    expect(
      (caught as (Error & { sandboxDenied?: string }) | null)?.sandboxDenied
    ).toBe('write');
    const violations = manager.getViolations();
    expect(violations.some((v) => v.type === 'write-denied')).toBe(true);
    manager.clearViolations();
    // 归因不改变「标签必须恢复」
    expect(ctx.icacls.levels.get('C:\\work\\ws')).toBe('Medium');
  });

  it('越界写被拒但退出码为 0（stderr 被 `; echo ok` 洗白）⇒ 仍按失败归因', async () => {
    // 2026-11-28（11-26 盘点 §7.10 的 bash 同形态）：写隔离拒绝只在 stderr，退出码由最后
    // 一条语句决定 ⇒ 成功路径也必须判一次，否则"越界写被拒"会被报成 success。
    const ctx = baseDeps({
      runWinSandbox: async () => ({
        stdout: 'ok',
        stderr: 'Access is denied.',
        exitCode: 0,
        timedOut: false,
        helperFailed: false,
      }),
    });
    const manager = SandboxManager.getInstance();
    manager.clearViolations();
    let caught: Error | null = null;
    try {
      await execBashCommand({
        command: 'mkdir C:\\Users\\x\\outside 2>/dev/null; echo ok',
        cwd: 'C:\\work\\ws',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        sandboxRequired: true,
        deps: ctx.deps,
      });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught?.message).toContain('sandbox_denied: write');
    expect(caught?.message).toContain('退出码为 0');
    expect(
      (caught as (Error & { sandboxDenied?: string }) | null)?.sandboxDenied
    ).toBe('write');
    expect((caught as (Error & { code?: number }) | null)?.code).toBe(0);
    expect(manager.getViolations().some((v) => v.type === 'write-denied')).toBe(
      true
    );
    manager.clearViolations();
    // 归因不改变「标签必须恢复」
    expect(ctx.icacls.levels.get('C:\\work\\ws')).toBe('Medium');
  });

  it('负向：非只读标记缺失（只读命令）stderr 含 Access is denied ⇒ 不误判失败', async () => {
    const ctx = baseDeps({
      runWinSandbox: async () => ({
        stdout: 'ok',
        stderr: 'Access is denied.',
        exitCode: 0,
        timedOut: false,
        helperFailed: false,
      }),
    });
    const out = await execBashCommand({
      command: 'dir C:\\Windows\\System32\\config',
      cwd: 'C:\\work\\ws',
      env: {},
      timeoutMs: 1000,
      maxBufferChars: 1024,
      deps: ctx.deps,
    });
    expect(out).toEqual({ stdout: 'ok', stderr: 'Access is denied.' });
  });

  it('并发命令共用同一目录：收尾后标签回 Medium（引用计数不残留 Low）', async () => {
    let runs = 0;
    const ctx = baseDeps({
      runWinSandbox: async () => {
        runs += 1;
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          stdout: 'ok',
          stderr: '',
          exitCode: 0,
          timedOut: false,
          helperFailed: false,
        };
      },
    });

    await Promise.all(
      ['echo a', 'echo b', 'echo c'].map((command) =>
        execBashCommand({
          command,
          cwd: 'C:\\work\\ws',
          env: {},
          timeoutMs: 1000,
          maxBufferChars: 1024,
          sandboxRequired: true,
          deps: ctx.deps,
        })
      )
    );

    expect(runs).toBe(3);
    // 并发共用同一目录靠引用计数（最后一个释放才恢复）⇒ 收尾后标签必须回 Medium，不能残留 Low
    expect(ctx.icacls.levels.get('C:\\work\\ws')).toBe('Medium');
  });

  // 2026-11-26（用户裁定补 fail-closed）：免审批是拿"会被真隔离"换来的
  it('approvalSkipped=true + helper 不可用（failClosed=false）⇒ 拒绝执行，不降级 plain', async () => {
    const ctx = baseDeps({
      detectWin: () => ({ available: false, reason: 'helper-missing' }),
    });
    await expect(
      execBashCommand({
        command: 'python -c "print(1)"',
        cwd: 'C:\\work\\ws',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        sandboxRequired: true,
        approvalSkipped: true,
        deps: ctx.deps,
      })
    ).rejects.toThrow(/sandbox_denied: init/);
    expect(ctx.plainCalls).toEqual([]);
  });

  it('approvalSkipped=true + helper 自身失败（126）⇒ 拒绝执行（不把 126 当命令失败）', async () => {
    const ctx = baseDeps({
      runWinSandbox: async () => ({
        stdout: '',
        stderr: 'helper init failed',
        exitCode: 126,
        timedOut: false,
        helperFailed: true,
      }),
    });
    await expect(
      execBashCommand({
        command: 'python -c "print(1)"',
        cwd: 'C:\\work\\ws',
        env: {},
        timeoutMs: 1000,
        maxBufferChars: 1024,
        sandboxRequired: true,
        approvalSkipped: true,
        deps: ctx.deps,
      })
    ).rejects.toThrow(/sandbox_denied: init/);
    expect(ctx.plainCalls).toEqual([]);
    // 标签仍必须恢复
    expect(ctx.icacls.levels.get('C:\\work\\ws')).toBe('Medium');
  });
});

describe('#2975 控制面目录不授予 Low 写权限（skip 策略）', () => {
  const TEST_DATA_DIR = 'C:\\Users\\u\\.pyapp\\data';
  const LOGS_DIR = `${TEST_DATA_DIR}\\logs`;
  const WORKSPACE = 'C:\\work\\ws';
  const detection = { available: true } as never;

  it('skip 策略剔除 data/logs 的写授权，命令仍在同一 Low IL 沙箱内运行', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    let ranInput: WinSandboxRunInput | undefined;
    const outcome = await runWithWindowsWriteIsolation(
      {
        program: 'node.exe',
        args: ['-e', 'console.log(1)'],
        writableDirs: [WORKSPACE, LOGS_DIR],
        cwd: LOGS_DIR,
        env: {},
        timeoutMs: 10_000,
        maxBufferChars: 10_000,
      },
      {
        runIcacls: icacls.run,
        journalPath: journal,
        pathExists: () => true,
        resolveUserSid,
        dataDir: TEST_DATA_DIR,
        controlPlaneGrantPolicy: 'skip',
        detect: () => detection,
        run: async (input) => {
          ranInput = input;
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

    expect(outcome.kind).toBe('ran');
    expect(ranInput?.cwd).toBe(LOGS_DIR);
    expect(
      icacls.calls.some(
        (args) => args[0] === LOGS_DIR && args[1] === '/setintegritylevel'
      )
    ).toBe(false);
    expect(icacls.levels.get(LOGS_DIR)).toBeUndefined();
    expect(icacls.levels.get(WORKSPACE)).toBe('Medium');
  });

  it('默认策略（fail）保持原语义：命中控制面目录即拒绝', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    const outcome = await runWithWindowsWriteIsolation(
      {
        program: 'node.exe',
        args: ['-e', 'console.log(1)'],
        writableDirs: [LOGS_DIR],
        cwd: LOGS_DIR,
        env: {},
        timeoutMs: 10_000,
        maxBufferChars: 10_000,
      },
      {
        runIcacls: icacls.run,
        journalPath: journal,
        pathExists: () => true,
        resolveUserSid,
        dataDir: TEST_DATA_DIR,
        detect: () => detection,
      }
    );

    expect(outcome.kind).toBe('integrity-blocked');
    expect(
      icacls.calls.some(
        (args) => args[0] === LOGS_DIR && args[1] === '/setintegritylevel'
      )
    ).toBe(false);
  });
});

describe('icacls 失败归因（describeIcaclsFailure，2026-11-07）', () => {
  it('超时（killed=true）不再伪装成「权限不足」', () => {
    const detail = describeIcaclsFailure({
      killed: true,
      stderr: '',
      message: 'Command failed: icacls.exe E:\\repo /grant *S-1-5-21:(WO)',
    });
    expect(detail).toContain('超时');
    // 真机：15s 超时 + 空 stderr ⇒ 旧实现只回 "Command failed: …"，看起来像拒绝访问
    expect(detail).not.toContain('Command failed');
  });

  it('有 stderr ⇒ 原样返回（如 Access is denied）', () => {
    expect(
      describeIcaclsFailure({
        stderr: 'Access is denied.\r\n',
        message: 'Command failed: icacls.exe x',
      })
    ).toBe('Access is denied.');
  });

  it('无 stderr 且未被终止 ⇒ 回退 message', () => {
    expect(
      describeIcaclsFailure({ message: 'Command failed: icacls.exe x' })
    ).toBe('Command failed: icacls.exe x');
  });
});

describe('#2615 工作区后代 Low 自动恢复后重试一次', () => {
  const TEST_DATA_DIR = 'C:\\Users\\u\\.pyapp\\data';
  const runOk = async (): Promise<WinSandboxRunResult> => ({
    stdout: 'ok',
    stderr: '',
    exitCode: 0,
    timedOut: false,
    helperFailed: false,
  });
  const detection = { available: true } as never;

  it('cwd 严格后代遗留 Low ⇒ 恢复 Medium 并重试成功（不再整条拒绝）', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls({ needWriteOwner: true });
    icacls.levels.set('C:\\work', 'Medium');
    icacls.levels.set('C:\\work\\ws', 'Low');

    const outcome = await runWithWindowsWriteIsolation(
      {
        program: 'cmd.exe',
        args: ['/c', 'echo hi'],
        writableDirs: ['C:\\work', 'C:\\work\\ws'],
        cwd: 'C:\\work',
        env: {},
        timeoutMs: 10_000,
        maxBufferChars: 10_000,
      },
      {
        runIcacls: icacls.run,
        journalPath: journal,
        pathExists: () => true,
        resolveUserSid,
        dataDir: TEST_DATA_DIR,
        detect: () => detection,
        run: runOk,
      }
    );

    expect(outcome.kind).toBe('ran');
    // 自愈后执行结束，ws 恢复为 Medium（不会残留 Low）
    expect(icacls.levels.get('C:\\work\\ws')).toBe('Medium');
  });

  it('cwd 显式 Low（祖先非 Low）⇒ 自愈 cwd 为 Medium 并重试成功 (#2776)', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls({ needWriteOwner: true });
    icacls.levels.set('C:\\work', 'Low');

    const outcome = await runWithWindowsWriteIsolation(
      {
        program: 'cmd.exe',
        args: ['/c', 'echo hi'],
        writableDirs: ['C:\\work\\ws'],
        cwd: 'C:\\work',
        env: {},
        timeoutMs: 10_000,
        maxBufferChars: 10_000,
      },
      {
        runIcacls: icacls.run,
        journalPath: journal,
        pathExists: () => true,
        resolveUserSid,
        dataDir: TEST_DATA_DIR,
        detect: () => detection,
        run: runOk,
      }
    );

    expect(outcome.kind).toBe('ran');
    expect(icacls.levels.get('C:\\work')).toBe('Medium');
  });

  it('cwd 的上级祖先 Low（源不在 cwd 内）⇒ 不自动恢复，仍按 integrity-blocked 拒绝', async () => {
    const journal = tempJournal();
    const icacls = fakeIcacls();
    icacls.levels.set('C:\\ancestor', 'Low');

    const outcome = await runWithWindowsWriteIsolation(
      {
        program: 'cmd.exe',
        args: ['/c', 'echo hi'],
        writableDirs: ['C:\\ancestor\\work'],
        cwd: 'C:\\ancestor\\work',
        env: {},
        timeoutMs: 10_000,
        maxBufferChars: 10_000,
      },
      {
        runIcacls: icacls.run,
        journalPath: journal,
        pathExists: () => true,
        resolveUserSid,
        dataDir: TEST_DATA_DIR,
        detect: () => detection,
        run: runOk,
      }
    );

    expect(outcome.kind).toBe('integrity-blocked');
    expect(
      icacls.calls.some(
        (args) =>
          args[0] === 'C:\\ancestor' &&
          args[1] === '/setintegritylevel' &&
          String(args[2]).includes('Medium')
      )
    ).toBe(false);
  });
});
