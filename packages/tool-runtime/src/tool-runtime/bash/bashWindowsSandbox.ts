// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * Windows bash 的**真写隔离**（2026-11-07，方案 §10）。
 *
 * **为什么需要这一层**：`win-sandbox-run.exe` 只做「Low IL + Job Object」，**不做路径授权**
 * （见 `sandbox/win/native/win_sandbox_run.c`）。Low IL 进程默认写不了 Medium 目录，而用户仓库
 * 就是 Medium ⇒ 要让 bash 能写工作区，必须**临时**给这些目录打 Low 完整性标签
 * （`icacls /setintegritylevel`），执行完再恢复。
 *
 * **取证（2026-11-07 真机）**：
 * - `icacls <dir> /grant *S-1-16-4096:(OI)(CI)(M)` 只是把 Low SID 当"强制标签"写进 SACL，
 *   实测**不足以**让 Low IL 进程写入（`mkdir` 仍 `Access is denied`）；
 * - `icacls <dir> /setintegritylevel (OI)(CI)Low` 才是有效形态：Low IL 进程可写，且标签按
 *   `(OI)(CI)` 继承到整棵子树；把父目录恢复成 Medium 后，子对象随继承一并恢复；
 * - 恢复会在**被授权目录本身**留下一条显式的 `Medium Mandatory Level:(OI)(CI)(NW)` 标签
 *   （原本无显式标签的目录），语义与"继承 Medium"等价；这是本方案已知的残留，已记录在方案 §10。
 * - **改标签需要目录的 `WRITE_OWNER`**：常见仓库目录只给 `Authenticated Users:(M)`（不含 WO）
 *   ⇒ 首次执行时补一条 `*<SID>:(WO)` ACE 并在**进程内缓存**（补/撤都会触发整棵目录树的 ACL 传播，
 *   15 万文件实测 ≈ 8s），命令结束**不撤**，由下次启动统一撤销。
 *
 * **崩溃兜底**：每次授权立即把 `{dir, restoreLevel}` 落台账（`~/.pyapp/data/`），临时 WO ACE 也记
 * 在同一份台账；进程被杀 / 强退导致 `finally` 没跑到时，下次启动由
 * `cleanupStaleWindowsBashGrants()` 恢复标签并撤掉 ACE。
 *
 * **只做「写」隔离**：读与网络不受限（与 Landlock / Seatbelt 的口径一致，见方案 §7.1）。
 */

import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  resolveDataDir,
  resolveProjectRoot,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import {
  decodeWindowsConsoleOutput,
  detectWindowsSandboxCapability,
  runWithWinSandbox,
} from '@openliri/sandbox';
import type {
  WinSandboxRunInput,
  WinSandboxRunResult,
  WindowsSandboxCapability,
} from '@openliri/sandbox';
import {
  collectProjectDescendantPaths,
  collectSessionIntegrityRoots,
} from './windowsIntegrityScan';
import { readWindowsIntegrityLabelsBatch } from './windowsIntegrityBatchScan';
import { filterOversizedWindowsGrantTargets } from './windowsGrantTargetFilter';
import {
  addGrantOwner,
  getCurrentIntegrityOwnerToken,
  getIntegrityJournalOwnerKey,
  grantKey,
  isOwnerTokenAlive,
  readGrantJournal,
  readIntegrityJournal,
  removeGrantOwner,
  resolveGrantJournalPath,
  updateIntegrityJournal,
  type IntegrityGrantEntry,
  type IntegrityJournal,
  type IntegrityLevel,
} from './windowsIntegrityJournal';
import {
  buildIntegrityLevelArgs,
  controlPlaneTargets,
  defaultIcaclsRunner,
  describeIcaclsFailure,
  describeLowAttribution,
  findCoveringGrantAncestor,
  isSameOrInside,
  managedLandingPoints,
  matchControlPlaneTarget,
  normalizePathForCompare,
  parseIntegrityLevel,
  resolveEffectiveLevel,
  resolveEffectiveLevelDetailed,
  type IcaclsResult,
  type IcaclsRunner,
  type ResolvedIntegrityLevel,
} from './windowsIntegrityIacls';
export {
  buildIntegrityLevelArgs,
  defaultIcaclsRunner,
  describeIcaclsFailure,
  parseIntegrityLevel,
} from './windowsIntegrityIacls';
export type { IcaclsResult, IcaclsRunner } from './windowsIntegrityIacls';
export {
  getCurrentIntegrityOwnerToken,
  getIntegrityJournalOwnerKey,
  readGrantJournal,
  readIntegrityJournal,
  resolveGrantJournalPath,
  type IntegrityGrantEntry,
  type IntegrityJournal,
  type IntegrityLevel,
} from './windowsIntegrityJournal';

const logger = getLogger('tools:bash:windows-sandbox');
const execFileAsync = promisify(execFile);

/** 授权前校验结果：失败项 + 每个目录应在释放时恢复到的级别 */
interface GrantPreflight {
  failures: WindowsBashGrantFailure[];
  /** 当前级别 High/System（降级后无法恢复）⇒ 跳过，不算失败 */
  skipped: Set<string>;
  /**
   * 被**本进程授权的祖先目录**覆盖的目录（2026-12-07，N2）。
   *
   * 祖先已被临时降为 Low ⇒ 子目录通过继承已可写，无需再打显式标签；
   * 释放时随祖先一起恢复，避免"每个嵌套目录各记一条台账、各自恢复"。
   */
  coveredByAncestor: Set<string>;
  /** key = `grantKey(dir)` ⇒ 授权前的生效级别（供 `grantOne` 复用，避免嵌套目录互相污染） */
  restoreLevels: Map<string, IntegrityLevel>;
}

/**
 * 授权前门禁（R-01）：控制面目录拒绝；目标/祖先已 Low 拒绝（本进程台账内的临时残留除外）。
 *
 * **必须在任何 `setintegritylevel Low` 之前一次性完成**：否则先给 cwd 打 Low，会让其子目录
 * （如 `cwd/output`）的"生效级别"从 Medium 变成 Low ⇒ 后者被记成 `restoreLevel=Low`，
 * 释放后永久留在 Low（这是本类事故的形态之一）。
 */
async function preflightGrants(
  dirs: string[],
  run: IcaclsRunner,
  journalPath: string,
  dataDir: string,
  pathExists: (path: string) => boolean
): Promise<GrantPreflight> {
  const failures: WindowsBashGrantFailure[] = [];
  const skipped = new Set<string>();
  const coveredByAncestor = new Set<string>();
  const restoreLevels = new Map<string, IntegrityLevel>();
  const memo = new Map<string, ResolvedIntegrityLevel>();
  const journalEntries = readGrantJournal(journalPath);

  const journalLevelOf = (dir: string): IntegrityLevel | undefined =>
    journalEntries.find((entry) => grantKey(entry.dir) === grantKey(dir))
      ?.restoreLevel;

  /**
   * 本进程已授权（可覆盖子孙）的根：台账里"仍待恢复"的条目 + 进程内活动授权。
   * 2026-12-07（N2）：子目录若已被祖先覆盖，不再重复打 Low、不再重复记台账。
   */
  const ownGrantRoots: string[] = [
    ...journalEntries
      .filter((entry) => entry.restoreLevel !== 'Low')
      .map((entry) => entry.dir),
    ...activeGrants.keys(),
  ];

  // 控制面目录必须先健康：它们污染时，任何叶子授权都没有意义（R-04 的授权侧落点）。
  // 2026-12-06：覆盖范围从「根 + data」扩到 sessions / memory / permissions ——
  // 事故里这几处同样处于 Low，Low 进程无需授权即可写它们。
  for (const target of controlPlaneTargets(dataDir)) {
    if (!pathExists(target.path)) continue;
    const resolvedControl = await resolveEffectiveLevelDetailed(
      target.path,
      run,
      memo
    );
    if (resolvedControl.unreadable) {
      failures.push({
        dir: target.path,
        kind: 'control-plane',
        error: `无法读取${target.label}的完整性标签（${resolvedControl.unreadable}）⇒ fail-closed 拒绝授权`,
      });
      continue;
    }
    if (resolvedControl.level === 'Low') {
      failures.push({
        dir: target.path,
        kind: 'integrity-low',
        error:
          `${target.label}处于 Low 完整性（${resolvedControl.source ?? target.path}）⇒ 拒绝任何沙箱写授权。` +
          `请先在 Medium/High 终端执行：icacls "${resolvedControl.source ?? target.path}" /setintegritylevel (OI)(CI)Medium` +
          describeLowAttribution({
            dir: target.path,
            kind: 'control-plane',
            journalPath,
            journalEntries,
          }),
      });
    }
  }
  if (failures.length > 0) {
    return { failures, skipped, coveredByAncestor, restoreLevels };
  }

  for (const dir of dirs) {
    const controlPlane = matchControlPlaneTarget(dir, dataDir);
    if (controlPlane) {
      failures.push({
        dir,
        kind: 'control-plane',
        error:
          `目标属${controlPlane.label}（${controlPlane.path}），禁止授予 Low 写权限；` +
          '如确需写入，请人工评估后改用受管落点（output/downloads/temp/attachments）。',
      });
      continue;
    }

    const journalLevel = journalLevelOf(dir);
    const resolved = await resolveEffectiveLevelDetailed(dir, run, memo);
    if (resolved.unreadable) {
      failures.push({
        dir,
        kind: 'icacls',
        error: `无法读取完整性标签（${resolved.unreadable}）⇒ fail-closed 拒绝授权`,
      });
      continue;
    }
    if (resolved.level !== 'Low') {
      if (resolved.level === 'High' || resolved.level === 'System') {
        skipped.add(grantKey(dir));
      } else {
        restoreLevels.set(grantKey(dir), resolved.level);
      }
      continue;
    }

    // 已处于 Low：只有"本进程台账记录的可恢复残留"才允许重新授权（崩溃兜底的重试路径）
    const source = resolved.source ?? dir;
    const isOwnResidue =
      grantKey(source) === grantKey(dir) &&
      journalLevel !== undefined &&
      journalLevel !== 'Low';
    if (isOwnResidue) {
      restoreLevels.set(grantKey(dir), journalLevel);
      continue;
    }
    // 受管落点已为 Low（无台账）⇒ 本就允许写入，直接跳过（消除自愈死锁）。
    if (journalLevel === undefined) {
      const landing = managedLandingPoints(dataDir).find((root) =>
        isSameOrInside(dir, root)
      );
      if (landing) {
        skipped.add(grantKey(dir));
        logger.info('bash: windows-grant-landing-already-low', {
          dir,
          landing,
        });
        continue;
      }
    }
    // 2026-12-07（N2）：Low 来自**祖先**且祖先是本进程授权的 ⇒ 子目录已被继承覆盖，
    // 无需重复降级/记账（释放时随祖先恢复）。仅当 Low 不是目录自身的显式标签时才走此分支，
    // 避免把"子目录自己的残留 Low"误判成可跳过。
    const lowIsOwnExplicit =
      source !== undefined && grantKey(source) === grantKey(dir);
    if (!lowIsOwnExplicit) {
      const covering = findCoveringGrantAncestor(dir, ownGrantRoots);
      if (covering) {
        coveredByAncestor.add(grantKey(dir));
        logger.info('bash: windows-grant-covered-by-ancestor', {
          dir,
          ancestor: covering,
        });
        continue;
      }
    }
    failures.push({
      dir,
      kind: 'integrity-low',
      error:
        `完整性标签为 Low（${source}）：低完整性进程可写该目录 ⇒ 拒绝授权。` +
        `请先在 Medium/High 终端执行：icacls "${source}" /setintegritylevel (OI)(CI)Medium` +
        describeLowAttribution({
          dir,
          kind: 'target',
          journalPath,
          journalEntries,
        }),
    });
  }

  return { failures, skipped, coveredByAncestor, restoreLevels };
}

/** 台账条目（崩溃兜底用；`restoreLevel` = 授权前的**显式**级别或生效级别） */
/** 进程内已授权目录（引用计数：并发命令共用同一目录时，最后一个释放才恢复） */
interface ActiveGrant {
  refs: number;
  restoreLevel: IntegrityLevel;
}

const activeGrants = new Map<string, ActiveGrant>();

/** 构造「临时授 WRITE_OWNER」的 argv（改完整性标签需要它；只作用于目录本身，不继承） */
export function buildWriteOwnerArgs(dir: string, sid: string): string[] {
  return [dir, '/grant', `*${sid}:(WO)`];
}

/** 构造「撤销临时 WRITE_OWNER」的 argv（只删显式 ACE，继承 ACE 不受影响） */
export function buildRemoveWriteOwnerArgs(dir: string, sid: string): string[] {
  return [dir, '/remove:g', `*${sid}`];
}

/**
 * Low 完整性级别的固定 SID（`S-1-16-4096`）。
 *
 * 旧版用 `/grant *S-1-16-4096:(OI)(CI)(M)` 降级时，会在 SACL 留下一条 Low 强制标签 ACE；
 * 之后 `/setintegritylevel Medium` 可能返回成功却**不移除**该 ACE（真机复现：Low + Medium 并存）。
 * `icacls <dir> /remove:g "*S-1-16-4096"` 可摘掉残留的 Low 标签 ACE（R-03 兜底恢复路径）。
 * **兜底是否生效仍以回读为准**，不假定命令成功即恢复。
 */
export const LOW_INTEGRITY_SID = 'S-1-16-4096';

/** 构造「摘掉显式 Low 强制标签」的 argv（兜底路径，仅目标为 Medium 时使用） */
export function buildRemoveLowLabelArgs(dir: string): string[] {
  return [dir, '/remove:g', `*${LOW_INTEGRITY_SID}`];
}

/**
 * 当前用户的 SID（`whoami /user`；缓存）。
 *
 * 用 SID 而不是账号名：`icacls /grant *S-1-5-…` 不受域名/本地账号/微软账号的命名差异影响。
 */
let cachedUserSid: string | null | undefined;

export type UserSidResolver = () => Promise<string | null>;

const defaultUserSidResolver: UserSidResolver = async () => {
  if (cachedUserSid !== undefined) return cachedUserSid;
  try {
    const { stdout } = await execFileAsync('whoami.exe', ['/user'], {
      windowsHide: true,
      timeout: 10_000,
    });
    const match = String(stdout).match(/S-1-5-[\d-]+/);
    cachedUserSid = match ? match[0] : null;
  } catch {
    // @ignore-catch 取不到 SID ⇒ 放弃 WRITE_OWNER 兜底（授权会以"权限不足"失败，可归因）
    cachedUserSid = null;
  }
  return cachedUserSid;
};

/**
 * 授权失败类型（2026-12-05，事故 `session_mxa7h10r0a91d1ba17`）。
 *
 * - `icacls`：普通 ACL/标签操作失败（可重试）；
 * - `control-plane`：目标是控制面目录（`~/.pyapp` 根 / data / sessions / memory / permissions）；
 * - `integrity-low`：目标或其生效祖先已处于 Low（非本进程台账内的临时残留）。
 *
 * `control-plane` / `integrity-low` 属**安全姿态拦截**：调用方即使 `failClosed=false` 也不得降级
 * 到 plain（否则等于把已失控的控制面交给无隔离进程）。
 */
export type GrantFailureKind =
  | 'icacls'
  | 'journal'
  | 'control-plane'
  | 'integrity-low'
  | 'oversized-root';

/**
 * #2763：授权目标是否过大/过宽（盘根、用户主目录、项目根的父目录/多仓库父目录）。
 * 对这些目录执行递归 icacls 会触发整树 ACL 传播（120s 超时）并扩大安全面 ⇒ 快速拒绝。
 */
export function detectBroadGrantRoot(
  dir: string,
  projectRoot: string = resolveProjectRoot()
): string | null {
  const resolved = resolve(dir);
  const root = parse(resolved).root;
  if (resolved.toLowerCase() === resolve(root).toLowerCase()) {
    return '盘根目录';
  }
  const home = resolve(homedir());
  if (
    resolved.toLowerCase() === home.toLowerCase() ||
    resolved.toLowerCase() === resolve(home, '..').toLowerCase()
  ) {
    return '用户主目录/用户目录';
  }
  if (resolved.toLowerCase() === resolve(tmpdir()).toLowerCase()) {
    return '系统临时根';
  }
  const project = resolve(projectRoot);
  if (resolved.toLowerCase() !== project.toLowerCase()) {
    const rel = relative(resolved, project);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return '项目根的祖先/多仓库父目录';
    }
  }
  return null;
}

/** 失败原因（目录 + 可读错误） */
export interface WindowsBashGrantFailure {
  dir: string;
  error: string;
  kind?: GrantFailureKind;
}

export interface WindowsBashGrantSession {
  /** 全部目录都授权成功（否则调用方按 `failClosed` 决定拒绝还是降级） */
  ok: boolean;
  granted: string[];
  failures: WindowsBashGrantFailure[];
  /**
   * 因"降级后无法恢复"被跳过的目录（当前级别 High/System；2026-11-27）。
   * 它们**不进** `failures`：沙箱仍可运行，只是这些目录在域内不可写（安全方向）。
   */
  skipped: string[];
  /**
   * 是否因**安全姿态**被拦截（控制面目录 / 目标或祖先已 Low）。
   *
   * `true` ⇒ 调用方不得按 `failClosed=false` 降级到 plain：控制面已经失控时，
   * 无隔离执行只会扩大可写面。
   */
  blocked: boolean;
  /** `finally` 里调用：逐个降引用，归零时恢复原标签并清台账 */
  release: () => Promise<void>;
}

export interface WindowsBashGrantDeps {
  runIcacls?: IcaclsRunner;
  journalPath?: string;
  pathExists?: (path: string) => boolean;
  /** 当前用户 SID（默认 `whoami /user`；测试注入） */
  resolveUserSid?: UserSidResolver;
  /** 控制面数据目录（默认 `resolveDataDir()`；测试可注入） */
  dataDir?: string;
}

/** 路径深度（用于"父目录先授权"的排序；不依赖平台分隔符） */
function pathDepth(dir: string): number {
  return resolve(dir)
    .split(/[\\/]+/)
    .filter(Boolean).length;
}

/** 去重 + 去不存在（不存在的目录**跳过**，不当作失败：如受管产物目录可能尚未创建） */
function normalizeDirs(
  dirs: string[],
  pathExists: (path: string) => boolean
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    const key = grantKey(dir);
    if (seen.has(key) || !pathExists(dir)) continue;
    seen.add(key);
    out.push(dir);
  }
  // 2026-12-07（N2）：父目录先授权 —— 同一次调用里的嵌套子目录随后会被祖先覆盖，
  // 不再各打一条 Low 标签 / 各记一条台账。
  out.sort((a, b) => pathDepth(a) - pathDepth(b));
  return out;
}

function failureOf(
  dir: string,
  out: IcaclsResult,
  fallback: string
): WindowsBashGrantFailure {
  return { dir, error: out.error ?? (out.stderr.trim() || fallback) };
}

/**
 * `grantOne` 的"跳过"哨兵（2026-11-27）。
 *
 * 用 **Symbol** 而不是字符串字面量：`lint:state-ratchet` 会把新增的字符串状态词当状态词汇，
 * 而这里只是一个内部返回值区分，并非状态（CS02 同理：状态判定不靠字符串）。
 */
const GRANT_UNRESTORABLE: unique symbol = Symbol();

/**
 * 把目录标签设为 Low；缺 `WRITE_OWNER` 时**补一次** ACE 并记台账（进程内复用）。
 *
 * 背景（真机取证）：改完整性标签需要对象的 `WRITE_OWNER`，而常见仓库目录只给
 * `Authenticated Users:(M)`（不含 WRITE_OWNER）⇒ 直接 `/setintegritylevel` 报 `Access is denied`。
 * 补/撤 `(WO)` 会触发整棵目录树的 ACL 传播（15 万文件 ≈ 8s）⇒ 只在**第一次**补，
 * 之后靠台账里已有的记录复用，命令结束**不撤**（见 `IntegrityJournal` 的说明）。
 */
async function setLowIntegrity(
  dir: string,
  run: IcaclsRunner,
  journalPath: string,
  sid: string | null
): Promise<
  | { ok: true; addedWriteOwner: boolean }
  | { ok: false; failure: WindowsBashGrantFailure }
> {
  const first = await run(buildIntegrityLevelArgs(dir, 'Low'));
  if (first.ok) return { ok: true, addedWriteOwner: false };

  const key = grantKey(dir);
  const journal = readIntegrityJournal(journalPath);
  const recordedAce = journal.writeOwners.some(
    (entry) => grantKey(entry) === key
  );
  let addedWriteOwner = false;

  const grantWriteOwner = async (ownerSid: string): Promise<IcaclsResult> => {
    // WAL：先记录临时 WO ACE，再真正授予；失败则回滚记录
    let addedRecord = false;
    const recorded = updateIntegrityJournal(journalPath, (latest) => {
      if (latest.writeOwners.some((entry) => grantKey(entry) === key)) {
        return latest;
      }
      addedRecord = true;
      return { ...latest, writeOwners: [...latest.writeOwners, dir] };
    });
    if (!recorded) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        error: '写入完整性授权台账失败（fail-closed）',
      };
    }
    const grant = await run(buildWriteOwnerArgs(dir, ownerSid));
    if (!grant.ok) {
      if (addedRecord) {
        updateIntegrityJournal(journalPath, (latest) => ({
          ...latest,
          writeOwners: latest.writeOwners.filter(
            (entry) => grantKey(entry) !== key
          ),
        }));
      }
      return grant;
    }
    addedWriteOwner = true;
    logger.info('bash: windows-grant-write-owner', { dir });
    return grant;
  };

  if (!recordedAce) {
    if (!sid) {
      return {
        ok: false,
        failure: failureOf(dir, first, 'icacls 设置完整性标签失败'),
      };
    }
    const grant = await grantWriteOwner(sid);
    if (!grant.ok) {
      return {
        ok: false,
        failure: failureOf(dir, grant, '无法临时授予 WRITE_OWNER'),
      };
    }
  }

  let retry = await run(buildIntegrityLevelArgs(dir, 'Low'));
  if (!retry.ok && recordedAce) {
    // 2026-12-21（真机 session_mxwgk0nxb19b04f959）：台账记有临时 WO ACE，但实际操作被拒
    // （多进程共享台账 / 启动清理已撤销 ACE / 台账漂移）⇒ 不能盲信台账跳过补授，
    // 校验性补授一次后重试（正常路径仍复用 ACE，不触发昂贵的 ACL 传播）。
    if (!sid) {
      return {
        ok: false,
        failure: failureOf(dir, retry, 'icacls 设置完整性标签失败'),
      };
    }
    const refreshed = await grantWriteOwner(sid);
    if (!refreshed.ok) {
      return {
        ok: false,
        failure: failureOf(dir, refreshed, '无法临时授予 WRITE_OWNER'),
      };
    }
    retry = await run(buildIntegrityLevelArgs(dir, 'Low'));
  }

  if (!retry.ok) {
    if (addedWriteOwner && sid) {
      // 补了权限仍失败 ⇒ 撤掉刚加的 ACE（错误路径，代价可接受）
      await run(buildRemoveWriteOwnerArgs(dir, sid));
      updateIntegrityJournal(journalPath, (after) => ({
        ...after,
        writeOwners: after.writeOwners.filter(
          (entry) => grantKey(entry) !== key
        ),
      }));
    }
    return {
      ok: false,
      failure: failureOf(dir, retry, 'icacls 设置完整性标签失败'),
    };
  }
  return { ok: true, addedWriteOwner };
}

/** 给单个目录打 Low 标签并记台账（失败返回原因，不抛错） */
async function grantOne(
  dir: string,
  run: IcaclsRunner,
  journalPath: string,
  sid: string | null,
  restoreLevelOverride?: IntegrityLevel
): Promise<WindowsBashGrantFailure | typeof GRANT_UNRESTORABLE | null> {
  const probe = await run([dir]);
  if (!probe.ok) {
    return failureOf(dir, probe, 'icacls 读取目录失败');
  }
  // 台账里**已有**该目录 ⇒ 说明上次释放没成功（残余 Low 标签）。
  // 必须沿用最原始的 restoreLevel，否则会把"恢复到 Low"当成目标，永久留下 Low。
  const previous = readGrantJournal(journalPath).find(
    (entry) => grantKey(entry.dir) === grantKey(dir)
  );
  const restoreLevel =
    restoreLevelOverride ??
    previous?.restoreLevel ??
    parseIntegrityLevel(probe.stdout) ??
    (await resolveEffectiveLevel(dirname(resolve(dir)), run));

  // fail-closed（2026-12-05）：绝不把 Low 当作"恢复目标"（否则释放后永久留在 Low）。
  // 正常情况下 `preflightGrants` 已拦截；这里再兜一层，防止调用方绕过预检。
  if (restoreLevel === 'Low') {
    logger.warn('bash: windows-grant-refused-restore-low', { dir });
    return {
      dir,
      kind: 'integrity-low',
      error:
        '授权前生效级别为 Low（或台账记录为 Low）⇒ 拒绝把 Low 作为恢复目标；' +
        '请先在 Medium/High 终端执行 icacls "<dir>" /setintegritylevel (OI)(CI)Medium',
    };
  }

  // fail-safe（2026-11-27）：**绝不降级一个自己恢复不了的级别**。
  // 把标签提升到 High/System 需要 `SeRelabelPrivilege`（普通用户没有）⇒ 一旦降为 Low 就
  // 永久留在 Low（真机事故：`C:\` 的 `(IO)` 继承标签被误当成 attachments 的级别）。
  // 该目录直接跳过：沙箱内不授予写权限（安全方向），并留 WARN 说明原因。
  if (restoreLevel === 'High' || restoreLevel === 'System') {
    logger.warn('bash: windows-grant-skipped-unrestorable', {
      dir,
      restoreLevel,
    });
    return GRANT_UNRESTORABLE;
  }

  // WAL：先把 restoreLevel + owner 写入台账，再改 ACL。
  // 崩溃/强杀窗口里只可能出现"有台账可恢复的 Low"，不会出现无主 Low。
  const ownerToken = getCurrentIntegrityOwnerToken();
  const journalReady = updateIntegrityJournal(journalPath, (current) =>
    addGrantOwner(current, dir, restoreLevel, ownerToken)
  );
  if (!journalReady) {
    return {
      dir,
      kind: 'journal',
      error: '无法写入完整性授权台账 ⇒ 拒绝授权（避免无记录 Low 残留）',
    };
  }

  const low = await setLowIntegrity(dir, run, journalPath, sid);
  if (!low.ok) {
    const actual = await readEffectiveLevel(dir, run);
    // 无论是否保留了恢复条目，都先移除本进程 owner 租约：
    // 失败调用不会进入 activeGrants/finally release，若保留存活 owner 会让启动清理
    // 误以为该 Low 仍被本进程使用而永久跳过。
    updateIntegrityJournal(journalPath, (current) =>
      removeGrantOwner(current, dir, ownerToken, {
        removeEntryIfNoOwners: actual !== 'Low' && actual !== null,
      })
    );
    return low.failure;
  }

  // R-11（2026-12-06）：`icacls` 返回 0 ≠ 标签真的生效（revoke 侧已踩过"命令成功、标签未变"）。
  // 授权同样回读生效级别；不是 Low ⇒ 判失败并回滚台账（fail-closed，AR-3）。
  const grantedLevel = await readEffectiveLevel(dir, run);
  if (grantedLevel !== 'Low') {
    logger.warn('bash: windows-grant-readback-failed', {
      dir,
      expected: 'Low',
      actual: grantedLevel,
    });
    updateIntegrityJournal(journalPath, (current) =>
      removeGrantOwner(current, dir, ownerToken, {
        // 回读不可读时保留条目（可能实际已 Low），交给启动清理按 Medium 恢复
        removeEntryIfNoOwners: grantedLevel !== null,
      })
    );
    return {
      dir,
      kind: 'icacls',
      error: `icacls 返回成功，但回读级别为 ${grantedLevel ?? '不可读'}（期望 Low）⇒ 拒绝授权`,
    };
  }

  activeGrants.set(grantKey(dir), { refs: 1, restoreLevel });
  logger.info('bash: windows-grant', {
    dir,
    restoreLevel,
    grantedLevel,
    addedWriteOwner: low.addedWriteOwner,
  });
  return null;
}

/** 读取**生效**级别（含继承；读失败 ⇒ null，由调用方按失败处理） */
async function readEffectiveLevel(
  dir: string,
  run: IcaclsRunner
): Promise<IntegrityLevel | null> {
  const resolved = await resolveEffectiveLevelDetailed(
    dir,
    run,
    new Map<string, ResolvedIntegrityLevel>()
  );
  if (resolved.unreadable) return null;
  return resolved.level;
}

/**
 * 撤销一个目录的**标签**（引用计数归零时调用）。
 *
 * 临时 `WRITE_OWNER` ACE **不在这里撤销**（进程内复用，见 `IntegrityJournal`）；
 * 它由下次启动的 `cleanupStaleWindowsBashGrants` 统一撤掉。
 *
 * 两步（R-02 + R-03，2026-12-05 事故整改）：
 *  ① `/setintegritylevel` 恢复后**按生效级别回读**（命令返回 0 不等于标签已恢复）；
 *  ② 失败时用 `/remove:g "*S-1-16-4096"` 摘掉显式 Low 标签（让对象回到父目录继承级别），
 *     再回读；仍不是目标级别 ⇒ 判失败、**保留台账条目**交下次启动重试。
 *
 * @returns 是否恢复成功（失败时标签条目保留，交给下次启动重试）
 */
async function revokeLabel(
  dir: string,
  restoreLevel: IntegrityLevel,
  run: IcaclsRunner,
  journalPath: string,
  pathExists: (path: string) => boolean = existsSync,
  sid?: string | null
): Promise<boolean> {
  // 2026-12-15（P0-5）：目标在命令执行期间被删除（如清理脚本删文件）⇒ 标签随对象消失，
  // 无需恢复；同时清掉台账条目与对应 WO 记录（否则每次启动都留着幽灵路径）。
  if (!pathExists(dir)) {
    const key = grantKey(dir);
    updateIntegrityJournal(journalPath, (journal) => {
      const owners = { ...journal.owners };
      delete owners[key];
      return {
        ...journal,
        entries: journal.entries.filter((entry) => grantKey(entry.dir) !== key),
        owners,
        writeOwners: journal.writeOwners.filter(
          (entry) => grantKey(entry) !== key
        ),
      };
    });
    logger.info('bash: windows-revoke-target-gone', { dir });
    return true;
  }
  const key = grantKey(dir);
  let addedWriteOwnerHere = false;
  let restore = await run(buildIntegrityLevelArgs(dir, restoreLevel));
  let restoreError = restore.ok
    ? undefined
    : (restore.error ?? restore.stderr.trim());
  let actual = await readEffectiveLevel(dir, run);
  let restored = actual === restoreLevel;
  let usedFallback = false;

  if (!restored) {
    // 恢复失败/超时后，保留（或补授）临时 WRITE_OWNER 再重试；否则 ACL 不含 WO 时
    // 直接 set Medium 会 Access denied，随后兜底 remove:g 也会失败，Low 永久残留。
    const wasRecorded = readIntegrityJournal(journalPath).writeOwners.some(
      (entry) => grantKey(entry) === key
    );
    if (sid) {
      // 即使台账记录过 WO，也以实际 ACL 为准重新校验补授（journal 与真实 ACE 可能漂移）
      const granted = await run(buildWriteOwnerArgs(dir, sid));
      if (granted.ok && !wasRecorded) {
        addedWriteOwnerHere = true;
        updateIntegrityJournal(journalPath, (journal) =>
          journal.writeOwners.some((entry) => grantKey(entry) === key)
            ? journal
            : { ...journal, writeOwners: [...journal.writeOwners, dir] }
        );
      }
    }
    restore = await run(buildIntegrityLevelArgs(dir, restoreLevel));
    restoreError = restore.ok
      ? restoreError
      : (restore.error ?? restore.stderr.trim());
    actual = await readEffectiveLevel(dir, run);
    restored = actual === restoreLevel;
  }

  if (!restored && restoreLevel === 'Medium') {
    // 兜底只在目标为 Medium 时尝试：摘掉 Low 标签后对象的继承级别就是父目录级别，
    // 若父目录不是 Medium，回读会如实判失败（不会把 Low 伪装成已恢复）。
    const fallback = await run(buildRemoveLowLabelArgs(dir));
    const afterFallback = await readEffectiveLevel(dir, run);
    if (afterFallback === restoreLevel) {
      restored = true;
      usedFallback = true;
      logger.info('bash: windows-revoke-fallback-remove-low', { dir });
    } else {
      logger.warn('bash: windows-revoke-failed', {
        dir,
        restoreLevel,
        actual: actual ?? '读取失败',
        fallbackActual: afterFallback ?? '读取失败',
        error:
          restoreError ??
          `回读标签不是目标级别（目标 ${restoreLevel}，实际 ${actual ?? '读取失败'}；` +
            `/remove:g 兜底后 ${afterFallback ?? '读取失败'}）`,
        fallbackError: fallback.ok
          ? undefined
          : (fallback.error ?? fallback.stderr.trim()),
      });
      return false;
    }
  }

  if (!restored) {
    logger.warn('bash: windows-revoke-failed', {
      dir,
      restoreLevel,
      actual: actual ?? '读取失败',
      error:
        restoreError ??
        `回读标签不是目标级别（目标 ${restoreLevel}，实际 ${actual ?? '读取失败'}）`,
    });
    return false;
  }

  if (addedWriteOwnerHere && sid) {
    // 恢复成功后才撤本次为恢复临时补的 WO；失败时保留给下次启动清理重试（见 writeOwners 台账）。
    const removed = await run(buildRemoveWriteOwnerArgs(dir, sid));
    if (removed.ok) {
      updateIntegrityJournal(journalPath, (journal) => ({
        ...journal,
        writeOwners: journal.writeOwners.filter(
          (entry) => grantKey(entry) !== key
        ),
      }));
    } else {
      logger.warn('bash: windows-revoke-wo-failed', {
        dir,
        error: removed.error ?? removed.stderr.trim(),
      });
    }
  }

  updateIntegrityJournal(journalPath, (journal) => {
    const owners = { ...journal.owners };
    const liveOwners = (owners[key] ?? []).filter(isOwnerTokenAlive);
    if (liveOwners.length > 0) owners[key] = liveOwners;
    else delete owners[key];
    return {
      ...journal,
      entries:
        liveOwners.length > 0
          ? journal.entries
          : journal.entries.filter((entry) => grantKey(entry.dir) !== key),
      owners,
    };
  });
  logger.info('bash: windows-revoke', {
    dir,
    restoreLevel,
    ...(usedFallback ? { fallback: 'remove-low-label' } : {}),
  });
  return true;
}

/** 从台账剪除"目录已消失"的条目（只删这些键，其余原样保留） */
function pruneVanishedGrantEntries(journalPath: string, dirs: string[]): void {
  if (dirs.length === 0) return;
  const gone = new Set(dirs.map((dir) => grantKey(dir)));
  updateIntegrityJournal(journalPath, (journal) => {
    const owners = { ...journal.owners };
    for (const key of gone) delete owners[key];
    return {
      ...journal,
      entries: journal.entries.filter(
        (entry) => !gone.has(grantKey(entry.dir))
      ),
      owners,
    };
  });
}

/** 释放一组目录：引用计数归零且无其他存活 owner 时恢复原标签 */
async function releaseGrants(
  dirs: string[],
  run: IcaclsRunner,
  journalPath: string,
  pathExists: (path: string) => boolean = existsSync,
  sid?: string | null
): Promise<void> {
  const ownerToken = getCurrentIntegrityOwnerToken();
  for (const dir of dirs) {
    const key = grantKey(dir);
    const active = activeGrants.get(key);
    if (!active) continue;
    active.refs -= 1;
    if (active.refs > 0) continue;

    activeGrants.delete(key);
    let otherLiveOwners = false;
    const updated = updateIntegrityJournal(journalPath, (journal) => {
      const remaining = (journal.owners[key] ?? []).filter(
        (token) => token !== ownerToken
      );
      const liveOthers = remaining.filter(isOwnerTokenAlive);
      otherLiveOwners = liveOthers.length > 0;
      const owners = { ...journal.owners };
      if (liveOthers.length > 0) owners[key] = liveOthers;
      else delete owners[key];
      return { ...journal, owners };
    });
    if (!updated) {
      logger.warn('bash: windows-revoke-owner-release-failed', { dir });
      // 台账不可写时保留条目交给启动清理，不能误恢复其他进程仍在用的目录
      continue;
    }
    if (otherLiveOwners) continue;
    await revokeLabel(
      dir,
      active.restoreLevel,
      run,
      journalPath,
      pathExists,
      sid
    );
  }
}

/**
 * 执行前授权：把可写目录**临时**降为 Low 完整性（其余写操作由 MIC 拒绝）。
 *
 * 调用方**必须**在 `finally` 里调用 `release()`。
 */
export async function beginWindowsBashGrants(
  dirs: string[],
  deps: WindowsBashGrantDeps = {}
): Promise<WindowsBashGrantSession> {
  const run = deps.runIcacls ?? defaultIcaclsRunner;
  const journalPath = deps.journalPath ?? resolveGrantJournalPath();
  const pathExists = deps.pathExists ?? existsSync;
  const dataDir = deps.dataDir ?? resolveDataDir();
  // SID 只在真需要（WRITE_OWNER 兜底）时才用到，但仍提前解析一次以便复用
  const sid = await (deps.resolveUserSid ?? defaultUserSidResolver)();

  const targets = normalizeDirs(dirs, pathExists);
  if (targets.length === 0) {
    return {
      ok: true,
      granted: [],
      failures: [],
      skipped: [],
      blocked: false,
      release: async () => {
        // 无目标 ⇒ 无需恢复
      },
    };
  }
  // #2763：超大/过宽授权目录快速失败（盘根/用户主目录/项目父目录），绝不进入递归 icacls
  const broadRootFailures: WindowsBashGrantFailure[] = [];
  for (const dir of targets) {
    const broadReason = detectBroadGrantRoot(dir);
    if (broadReason) {
      broadRootFailures.push({
        dir,
        kind: 'oversized-root',
        error:
          `${dir}: 授权目标范围过大（${broadReason}），拒绝递归 icacls 修改完整性标签；` +
          '请在会话绑定的工作区目录内执行，或拆分到具体子目录后重试',
      });
    }
  }
  if (broadRootFailures.length > 0) {
    return {
      ok: false,
      granted: [],
      failures: broadRootFailures,
      skipped: [],
      blocked: true,
      release: async () => {
        // 未改动任何标签
      },
    };
  }
  // R-01/R-04：**先预检全部目标，再动任何标签**（顺序不可颠倒，见 `preflightGrants` 注释）
  const preflight = await preflightGrants(
    targets,
    run,
    journalPath,
    dataDir,
    pathExists
  );
  const blocked = preflight.failures.some(
    (failure) =>
      failure.kind === 'control-plane' ||
      failure.kind === 'integrity-low' ||
      failure.kind === 'oversized-root'
  );
  if (preflight.failures.length > 0) {
    return {
      ok: false,
      granted: [],
      failures: preflight.failures,
      skipped: [],
      blocked,
      release: async () => {
        // 预检失败时未改动任何标签（`preflightGrants` 只读）
      },
    };
  }

  const granted: string[] = [];
  const failures: WindowsBashGrantFailure[] = [];
  const skipped: string[] = [];
  for (const dir of targets) {
    if (
      preflight.skipped.has(grantKey(dir)) ||
      preflight.coveredByAncestor.has(grantKey(dir))
    ) {
      skipped.push(dir);
      continue;
    }
    // 同一次调用内：父目录已先授权时，**只有 preflight 没有为该目录记录可恢复级别**才跳过。
    // 2026-12-07：既有子目录的生效标签不会随父目录下降（显式/继承标签的传播差异）⇒
    // `preflight.restoreLevels` 有值时必须显式授权，否则 `mkdir app/...` 仍被 MIC 拒绝。
    const covering = findCoveringGrantAncestor(dir, activeGrants.keys());
    if (covering && !preflight.restoreLevels.has(grantKey(dir))) {
      skipped.push(dir);
      logger.info('bash: windows-grant-covered-by-ancestor', {
        dir,
        ancestor: covering,
      });
      continue;
    }
    const active = activeGrants.get(grantKey(dir));
    if (active) {
      active.refs += 1;
      granted.push(dir);
      continue;
    }
    const outcome = await grantOne(
      dir,
      run,
      journalPath,
      sid,
      preflight.restoreLevels.get(grantKey(dir))
    );
    if (outcome === GRANT_UNRESTORABLE) skipped.push(dir);
    else if (outcome) failures.push(outcome);
    else granted.push(dir);
  }

  return {
    ok: failures.length === 0,
    granted,
    failures,
    skipped,
    blocked: failures.some(
      (failure) =>
        failure.kind === 'control-plane' ||
        failure.kind === 'integrity-low' ||
        failure.kind === 'oversized-root'
    ),
    release: () => releaseGrants(granted, run, journalPath, pathExists, sid),
  };
}

/** 测试用：清空进程内引用计数（不碰真实 ACL） */
export function resetWindowsBashGrantsForTest(): void {
  activeGrants.clear();
}

/**
 * 「Windows 写隔离执行」的**共用入口**（2026-11-07；`bash` 与 `powershell` 共用）。
 *
 * 固定序列：能力探测 → 临时降完整性标签（含 `WRITE_OWNER` 兜底）→ `win-sandbox-run.exe`
 * 执行 → `finally` 恢复标签。**不替调用方做 failClosed 决策**：helper 缺失 / 授权失败都以
 * `kind` 返回，由调用方按自己的工具名与 `sandbox.landlock.failClosed` 决定「拒绝」还是「降级 plain」。
 */
export type WindowsWriteIsolationOutcome =
  | { kind: 'ran'; result: WinSandboxRunResult }
  | { kind: 'helper-unavailable'; detail: string }
  | { kind: 'grant-failed'; detail: string }
  /**
   * 安全姿态拦截（控制面目录 / 目标或祖先已 Low）。
   *
   * 与 `grant-failed` 分开：调用方必须**无条件拒绝**（不受 `failClosed=false` 影响）。
   */
  | { kind: 'integrity-blocked'; detail: string };

export interface WindowsWriteIsolationInput {
  /** 目标程序（`pwsh` / `cmd.exe` …；helper 直接 CreateProcess 它，不经 shell） */
  program: string;
  args: string[];
  /** 执行期间允许写的目录（其余写操作由 MIC 拒绝） */
  writableDirs: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBufferChars: number;
  signal?: AbortSignal;
}

export interface WindowsWriteIsolationDeps extends WindowsBashGrantDeps {
  /** 能力探测（默认 `detectWindowsSandboxCapability`；测试可注入） */
  detect?: () => WindowsSandboxCapability;
  /** helper 执行器（默认 `runWithWinSandbox`；测试可注入） */
  run?: (input: WinSandboxRunInput) => Promise<WinSandboxRunResult>;
  /** #2791：超大授权目标判定（默认有界扫描；测试可注入） */
  isOversizedGrantDir?: (dir: string) => Promise<boolean>;
  /**
   * 控制面目录（data/sessions/memory/permissions）的授权策略。
   *
   * - `'fail'`（默认）：预检命中即拒绝，保持既有调用方语义；
   * - `'skip'`：不授予 Low 写权限，从可写清单剔除并告警，命令仍在 Low IL 下执行
   *   （用于 bash 在 data/logs 等目录做只读探测：无写授权 ⇒ MIC 仍拒绝写入）。
   */
  controlPlaneGrantPolicy?: 'fail' | 'skip';
}

/**
 * #2615：工作区后代 Low 自动自愈（仅 `cwd` 之下残留的显式 Low 标签）。
 *
 * 背景：沙箱命令在 Low IL 下新建的文件/目录会继承 Low 标签；父目录恢复 Medium 后
 * 这些后代仍是显式 Low ⇒ 下一次任何命令（含只读 node -e / Get-ChildItem）只要路径字面量
 * 命中它们就会被 preflight 整条拒绝（`sandbox_init_denied`），且代理侧被禁止执行 icacls，
 * 形成无法自愈的死锁。
 *
 * 边界（security：只收紧不放宽）：
 * - 只处理 `integrity-low` 失败项，且**提供显式 Low 标签的路径**必须是 `cwd` 自身或其后代
 *   （cwd 显式 Low 且祖先不是 Low ⇒ 允许恢复 Medium，解决 linked worktree 根 Low 死锁；
 *   祖先为 Low 仍按原 fail-closed 拒绝，避免替用户改工作区外标签）；
 * - 只做 Low → Medium（恢复该路径本级显式标签）；需要时按既有 `healWindowsIntegrityPosture`
 *   同法临时补 (WO) 再撤掉；
 * - 任一步失败即不自愈（调用方按原 integrity-blocked 拒绝）。
 */
async function healWorkspaceDescendantLowTargets(
  failures: readonly WindowsBashGrantFailure[],
  cwd: string | undefined,
  deps: WindowsBashGrantDeps
): Promise<string[]> {
  if (!cwd) return [];
  const cwdKey = normalizePathForCompare(cwd);
  const isWithinOrSelf = (path: string): boolean => {
    const key = normalizePathForCompare(path);
    return key === cwdKey || key.startsWith(`${cwdKey}\\`);
  };
  const isStrictDescendant = (path: string): boolean => {
    const key = normalizePathForCompare(path);
    return key !== cwdKey && key.startsWith(`${cwdKey}\\`);
  };
  const run = deps.runIcacls ?? defaultIcaclsRunner;
  const memo = new Map<string, ResolvedIntegrityLevel>();
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const failure of failures) {
    if (failure.kind !== 'integrity-low') continue;
    if (!isWithinOrSelf(failure.dir)) continue;
    // Low 可能来自祖先：只有**显式标签所在路径**为 cwd 自身或其后代才自愈；
    // cwd 的上级祖先为 Low ⇒ 保持原拒绝（不把工作区外祖先当恢复目标）。
    const resolved = await resolveEffectiveLevelDetailed(
      failure.dir,
      run,
      memo
    );
    if (resolved.level !== 'Low') continue;
    const source = resolved.source ?? failure.dir;
    const sourceKey = normalizePathForCompare(source);
    // 显式标签在 cwd 自身（sourceKey===cwdKey）或后代才恢复；祖先 Low 仍拒绝
    if (
      !isWithinOrSelf(source) ||
      (!isStrictDescendant(source) && sourceKey !== cwdKey)
    )
      continue;
    const key = sourceKey;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(source);
  }
  if (targets.length === 0) return [];
  const healed: string[] = [];
  for (const dir of targets) {
    let result = await run(buildIntegrityLevelArgs(dir, 'Medium'));
    if (!result.ok) {
      const sid = await (deps.resolveUserSid ?? defaultUserSidResolver)();
      if (sid) {
        const granted = await run(buildWriteOwnerArgs(dir, sid));
        if (granted.ok) {
          try {
            result = await run(buildIntegrityLevelArgs(dir, 'Medium'));
          } finally {
            await run(buildRemoveWriteOwnerArgs(dir, sid));
          }
        } else {
          result = granted;
        }
      }
    }
    if (result.ok) {
      healed.push(dir);
      logger.info('bash: workspace-low-auto-heal', {
        path: dir,
        scope:
          normalizePathForCompare(dir) === cwdKey ? 'cwd-root' : 'descendant',
      });
    } else {
      logger.warn('bash: workspace-low-auto-heal-failed', {
        path: dir,
        error: result.error ?? result.stderr.trim(),
      });
    }
  }
  return healed;
}

export async function runWithWindowsWriteIsolation(
  input: WindowsWriteIsolationInput,
  deps: WindowsWriteIsolationDeps = {}
): Promise<WindowsWriteIsolationOutcome> {
  const capability = (deps.detect ?? detectWindowsSandboxCapability)();
  if (!capability.available) {
    return {
      kind: 'helper-unavailable',
      detail: capability.reason ?? '未知原因',
    };
  }

  // #2975：控制面目录不进入授权清单（安全边界不变：宁可不授权，也不降其完整性标签）。
  // 调用方选择 'skip' 时命令继续在 Low IL 沙箱内执行，只是对这些目录没有写权限。
  let writableDirs = input.writableDirs;
  if (deps.controlPlaneGrantPolicy === 'skip') {
    const dataDir = deps.dataDir ?? resolveDataDir();
    const kept: string[] = [];
    const skippedControlPlane: Array<{
      dir: string;
      label: string;
      root: string;
    }> = [];
    for (const dir of writableDirs) {
      const controlPlane = matchControlPlaneTarget(dir, dataDir);
      if (controlPlane) {
        skippedControlPlane.push({
          dir,
          label: controlPlane.label,
          root: controlPlane.path,
        });
        continue;
      }
      kept.push(dir);
    }
    if (skippedControlPlane.length > 0) {
      logger.warn('bash: windows-grant-skip-control-plane', {
        targets: skippedControlPlane,
        policy: 'skip',
      });
    }
    writableDirs = kept;
  }

  // #2791：超大目录（如数十万文件的大仓库根）递归 icacls 会超时；不进入授权清单，
  // 仅保留命令推导的具体写目标 + 受管落点；未覆盖的写由 MIC 拒绝（fail-closed）。
  const grantTargets = await filterOversizedWindowsGrantTargets(writableDirs, {
    isOversized: deps.isOversizedGrantDir,
  });
  if (grantTargets.skipped.length > 0) {
    logger.info('bash: windows-grant-skip-oversized-targets', {
      cwd: input.cwd,
      skipped: grantTargets.skipped,
      keptCount: grantTargets.kept.length,
    });
  }
  let session = await beginWindowsBashGrants(grantTargets.kept, deps);
  // #2615：工作区后代遗留 Low ⇒ 先尝试恢复 Medium 后重试一次（仅限 cwd 严格后代）
  if (!session.ok && session.blocked) {
    const healed = await healWorkspaceDescendantLowTargets(
      session.failures,
      input.cwd,
      deps
    );
    if (healed.length > 0) {
      await session.release();
      session = await beginWindowsBashGrants(writableDirs, deps);
    }
  }
  if (!session.ok) {
    await session.release();
    const detail = session.failures
      .map((failure) => {
        // icacls 的 stderr 已自带 "<dir>: <原因>" 前缀，避免重复拼接路径
        const prefix = `${failure.dir}: `;
        return failure.error.toLowerCase().startsWith(prefix.toLowerCase())
          ? failure.error
          : `${failure.dir}: ${failure.error}`;
      })
      .join('; ');
    return {
      kind: session.blocked ? 'integrity-blocked' : 'grant-failed',
      detail,
    };
  }

  try {
    const result = await (deps.run ?? runWithWinSandbox)({
      program: input.program,
      args: input.args,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      env: input.env,
      timeoutMs: input.timeoutMs,
      maxBufferChars: input.maxBufferChars,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    return { kind: 'ran', result };
  } finally {
    // 关键：无论成功/失败/取消，都必须把完整性标签恢复回去
    await session.release();
  }
}

/**
 * 控制面完整性自检（R-04，2026-12-05）。
 *
 * 启动时对 `~/.pyapp`（控制面根）、data、sessions、memory、permissions、项目根各做一次
 * 生效级别解析：任一路径处于 Low ⇒ `ok=false`，由调用方显式播报并保持**沙箱写授权禁用**
 *（授权侧由 `preflightGrants` 的同一判据兜底）。
 */
export interface WindowsIntegrityPosture {
  ok: boolean;
  low: Array<{ path: string; source: string }>;
  unreadable: string[];
}

/** 后代完整性扫描的最大并发 icacls 数（保持结果顺序，降低 5000 路径串行耗时） */
const INTEGRITY_DESCENDANT_SCAN_CONCURRENCY = 64;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  };
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function inspectWindowsIntegrityPosture(
  deps: {
    runIcacls?: IcaclsRunner;
    dataDir?: string;
    projectRoot?: string;
    sessionCwd?: string;
    pathExists?: (path: string) => boolean;
    scanProjectDescendants?: boolean;
  } = {}
): Promise<WindowsIntegrityPosture> {
  const run = deps.runIcacls ?? defaultIcaclsRunner;
  const dataDir = deps.dataDir ?? resolveDataDir();
  const projectRoot = deps.projectRoot ?? resolveProjectRoot();
  const pathExists = deps.pathExists ?? existsSync;
  const memo = new Map<string, ResolvedIntegrityLevel>();
  const low: Array<{ path: string; source: string }> = [];
  const unreadable: string[] = [];

  const roots = collectSessionIntegrityRoots({
    projectRoot,
    ...(deps.sessionCwd ? { sessionCwd: deps.sessionCwd } : {}),
  });
  const scanRoots = [
    projectRoot,
    ...(deps.sessionCwd ? [deps.sessionCwd] : []),
  ].filter(
    (root, index, list) =>
      list.findIndex(
        (item) =>
          normalizePathForCompare(item) === normalizePathForCompare(root)
      ) === index
  );
  const paths = Array.from(
    new Map(
      [
        ...controlPlaneTargets(dataDir).map((target) => target.path),
        ...roots,
      ].map((path) => [normalizePathForCompare(path), path])
    ).values()
  );
  const inspectOne = async (path: string): Promise<void> => {
    if (!pathExists(path)) return;
    const resolved = await resolveEffectiveLevelDetailed(path, run, memo);
    if (resolved.unreadable) {
      unreadable.push(resolved.unreadable);
      return;
    }
    if (resolved.level === 'Low') {
      low.push({ path, source: resolved.source ?? path });
    }
  };
  for (const path of paths) await inspectOne(path);
  if (deps.scanProjectDescendants === true) {
    const seen = new Set<string>();
    const descendants: string[] = [];
    for (const root of scanRoots) {
      if (!pathExists(root)) continue;
      for (const childPath of collectProjectDescendantPaths(root)) {
        const key = normalizePathForCompare(childPath);
        if (seen.has(key)) continue;
        seen.add(key);
        descendants.push(childPath);
      }
    }
    // 生产默认使用单进程 Win32 批量读标签；注入式 runIcacls/非 Windows 回退逐路径。
    const fastScan =
      process.platform === 'win32' && !deps.runIcacls && descendants.length > 0
        ? await readWindowsIntegrityLabelsBatch(descendants)
        : null;
    const resolveOneChild = async (
      childPath: string
    ): Promise<{
      childPath: string;
      resolved: ResolvedIntegrityLevel;
    } | null> => {
      if (!pathExists(childPath)) return null;
      const resolved = await resolveEffectiveLevelDetailed(
        childPath,
        run,
        memo
      );
      return { childPath, resolved };
    };
    let childEntries: Array<{
      childPath: string;
      resolved: ResolvedIntegrityLevel;
    }> = [];
    if (fastScan) {
      const lowSet = new Set(
        fastScan.low.map((p) => normalizePathForCompare(p))
      );
      const unreadableSet = new Set(
        fastScan.unreadable.map((p) => normalizePathForCompare(p))
      );
      for (const childPath of descendants) {
        const key = normalizePathForCompare(childPath);
        if (unreadableSet.has(key)) {
          unreadable.push(childPath);
          continue;
        }
        if (!lowSet.has(key)) continue;
        // 仅对 Low 路径回查来源（通常为 0；避免对全部 Medium 路径逐个 icacls）
        const entry = await resolveOneChild(childPath);
        if (entry) childEntries.push(entry);
      }
    } else {
      const resolvedChildren = await mapWithConcurrency(
        descendants,
        INTEGRITY_DESCENDANT_SCAN_CONCURRENCY,
        resolveOneChild
      );
      childEntries = resolvedChildren.filter(
        (entry): entry is NonNullable<typeof entry> => entry !== null
      );
    }
    for (const entry of childEntries) {
      if (entry.resolved.unreadable) {
        unreadable.push(entry.resolved.unreadable);
        continue;
      }
      if (entry.resolved.level === 'Low') {
        low.push({
          path: entry.childPath,
          source: entry.resolved.source ?? entry.childPath,
        });
      }
    }
  }
  // fail-closed：Low 与「读不到标签」都算未通过（AR-3：检查器失效不得当成通过）
  return { ok: low.length === 0 && unreadable.length === 0, low, unreadable };
}

export interface StaleGrantCleanupResult {
  restored: string[];
  failures: WindowsBashGrantFailure[];
}

/** 沙箱姿态自愈结果（P0，2026-12-07） */
export interface WindowsIntegrityHealResult {
  /** 已恢复到 Medium 的路径 */
  repaired: string[];
  /** 非应用自有目录（如项目根），需用户自行处理 */
  skipped: string[];
  /** 自愈失败（保留原因；不阻断启动） */
  failures: Array<{ path: string; error: string }>;
  /** 自愈后重新巡检的姿态 */
  posture: WindowsIntegrityPosture;
}

/**
 * 沙箱姿态自愈（P0，2026-12-07）。
 *
 * 背景：控制面目录被误留在 Low 时，工具会拒绝所有写授权，并提示用户手工执行
 * `icacls`；助手侧不能执行 `icacls`（安全层拒绝）⇒ 形成死路。
 *
 * 边界（**默认只修应用自有控制面**）：
 * - `~/.pyapp` 根 / data / sessions / memory / permissions 处于 Low ⇒ 尝试恢复到 Medium；
 * - 项目根 Low **默认不自动修**（用户仓库的标签策略不属于应用控制面，跳过并如实返回）；
 *   仅在调用方显式传入 `includeProjectRoot: true`（用户确认的修复入口）时才允许修复
 *   项目根自身显式 Low，且 Low 来源必须是项目根自身（不会修改项目根之外的祖先）；
 * - 只处理 Low；High/System 需 `SeRelabelPrivilege`，不在自愈范围；
 * - 任一步失败只记结果，不抛错、不阻断启动。
 */
export async function healWindowsIntegrityPosture(
  deps: {
    runIcacls?: IcaclsRunner;
    dataDir?: string;
    projectRoot?: string;
    sessionCwd?: string;
    pathExists?: (path: string) => boolean;
    platform?: NodeJS.Platform;
    includeProjectRoot?: boolean;
    scanProjectDescendants?: boolean;
    resolveUserSid?: UserSidResolver;
  } = {}
): Promise<WindowsIntegrityHealResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      repaired: [],
      skipped: [],
      failures: [],
      posture: { ok: true, low: [], unreadable: [] },
    };
  }

  const run = deps.runIcacls ?? defaultIcaclsRunner;
  const dataDir = deps.dataDir ?? resolveDataDir();
  const pathExists = deps.pathExists ?? existsSync;
  const projectRoot = deps.projectRoot ?? resolveProjectRoot();
  const sessionCwd = deps.sessionCwd;
  const scanDescendants = deps.scanProjectDescendants === true;
  const posture = await inspectWindowsIntegrityPosture({
    runIcacls: run,
    dataDir,
    projectRoot,
    ...(sessionCwd ? { sessionCwd } : {}),
    pathExists,
    scanProjectDescendants: scanDescendants,
  });

  const controlPaths = controlPlaneTargets(dataDir).map(
    (target) => target.path
  );
  const controlRoot = dirname(resolve(dataDir));
  const repaired: string[] = [];
  const skipped: string[] = [];
  const failures: Array<{ path: string; error: string }> = [];
  const attemptedSources = new Set<string>();

  const sessionRoots = sessionCwd
    ? collectSessionIntegrityRoots({ projectRoot, sessionCwd }).filter(
        (root) =>
          normalizePathForCompare(root) !== normalizePathForCompare(projectRoot)
      )
    : [];
  const projectScopeRoots =
    deps.includeProjectRoot === true ? [resolve(projectRoot)] : [];
  const repairScopeRoots = [...projectScopeRoots, ...sessionRoots];

  for (const low of posture.low) {
    const isControlPlane = controlPaths.some(
      (path) =>
        normalizePathForCompare(path) === normalizePathForCompare(low.path)
    );
    if (!isControlPlane) {
      const matchedRoot = repairScopeRoots.find(
        (root) =>
          normalizePathForCompare(root) === normalizePathForCompare(low.path)
      );
      if (!matchedRoot) {
        const inScope = repairScopeRoots.some((root) =>
          isSameOrInside(low.path, root)
        );
        if (!inScope) {
          // 项目根等非应用自有目录：默认不替用户改标签策略
          skipped.push(low.path);
          continue;
        }
        if (
          !repairScopeRoots.some(
            (root) => root === low.source || isSameOrInside(low.source, root)
          )
        ) {
          failures.push({
            path: low.path,
            error: `子项 Low 来自作用域之外的祖先（${low.source}）⇒ 需用户手工修复`,
          });
          continue;
        }
        let childResult = await run(
          buildIntegrityLevelArgs(low.path, 'Medium')
        );
        if (!childResult.ok) {
          // 既有残留文件的 ACL 常不含 WRITE_OWNER ⇒ 直接改标签会 Access denied；
          // 临时补 (WO) 后重试，成功/失败都撤掉临时 ACE（#1852）。
          const sid = await (deps.resolveUserSid ?? defaultUserSidResolver)();
          if (sid) {
            const granted = await run(buildWriteOwnerArgs(low.path, sid));
            if (granted.ok) {
              try {
                childResult = await run(
                  buildIntegrityLevelArgs(low.path, 'Medium')
                );
              } finally {
                await run(buildRemoveWriteOwnerArgs(low.path, sid));
              }
            } else {
              childResult = granted;
            }
          }
        }
        if (!childResult.ok) {
          failures.push({
            path: low.path,
            error:
              childResult.error ??
              (childResult.stderr.trim() || 'icacls 恢复完整性标签失败'),
          });
          continue;
        }
        repaired.push(low.path);
        logger.info('bash: windows-integrity-heal', {
          path: low.path,
          scope: sessionRoots.some((root) => isSameOrInside(low.path, root))
            ? 'session-descendant'
            : 'project-descendant',
        });
        continue;
      }
      const rootSource = low.source;
      const rootSourceKey = normalizePathForCompare(rootSource);
      const sourceScopeRoot = repairScopeRoots.find(
        (root) =>
          normalizePathForCompare(root) === normalizePathForCompare(rootSource)
      );
      if (!sourceScopeRoot) {
        // 越界来源逐个上报（放在去重前，避免同源后续条目被静默跳过）
        failures.push({
          path: low.path,
          error: `根 Low 来自作用域之外的祖先（${rootSource}）⇒ 需用户在 Medium/High 终端修复`,
        });
        continue;
      }
      if (attemptedSources.has(rootSourceKey)) continue;
      attemptedSources.add(rootSourceKey);
      // 修复 Low 的真实来源（祖先显式标签），而不是只改被继承污染的 matchedRoot
      const repairTarget = sourceScopeRoot;
      let rootResult = await run(
        buildIntegrityLevelArgs(repairTarget, 'Medium')
      );
      if (!rootResult.ok) {
        // 显式 Low 文件常不含 WRITE_OWNER ⇒ 先临时补 (WO) 再重试；成功/失败都撤掉 ACE
        const sid = await (deps.resolveUserSid ?? defaultUserSidResolver)();
        if (sid) {
          const granted = await run(buildWriteOwnerArgs(repairTarget, sid));
          if (granted.ok) {
            try {
              rootResult = await run(
                buildIntegrityLevelArgs(repairTarget, 'Medium')
              );
            } finally {
              await run(buildRemoveWriteOwnerArgs(repairTarget, sid));
            }
          } else {
            rootResult = granted;
          }
        }
      }
      if (!rootResult.ok) {
        failures.push({
          path: repairTarget,
          error:
            rootResult.error ??
            (rootResult.stderr.trim() || 'icacls 恢复完整性标签失败'),
        });
        continue;
      }
      repaired.push(repairTarget);
      logger.info('bash: windows-integrity-heal', {
        path: repairTarget,
        scope: projectScopeRoots.includes(repairTarget)
          ? 'project-root'
          : 'session-root',
      });
      continue;
    }
    const source = low.source;
    const sourceKey = normalizePathForCompare(source);
    if (attemptedSources.has(sourceKey)) continue;
    attemptedSources.add(sourceKey);
    const sourceInsideApp = isSameOrInside(source, controlRoot);
    if (!sourceInsideApp) {
      failures.push({
        path: low.path,
        error: `Low 来自应用目录之外的祖先（${source}）⇒ 需用户在 Medium/High 终端修复`,
      });
      continue;
    }
    const result = await run(buildIntegrityLevelArgs(source, 'Medium'));
    if (!result.ok) {
      failures.push({
        path: source,
        error:
          result.error ?? (result.stderr.trim() || 'icacls 恢复完整性标签失败'),
      });
      continue;
    }
    repaired.push(source);
    logger.info('bash: windows-integrity-heal', { path: source });
  }

  const after = await inspectWindowsIntegrityPosture({
    runIcacls: run,
    dataDir,
    projectRoot,
    ...(sessionCwd ? { sessionCwd } : {}),
    pathExists,
    scanProjectDescendants: scanDescendants,
  });
  return { repaired, skipped, failures, posture: after };
}

/**
 * 启动时清掉上次进程的遗留：
 *  ① 先把还在 Low 的目录标签恢复（`finally` 没跑到：崩溃 / 强杀 / 断电）；
 *  ② 再撤掉为改标签而临时补的 `WRITE_OWNER` ACE（进程内缓存，见 `IntegrityJournal`）。
 *
 * 恢复/撤销失败的条目**保留在台账里**（下次启动重试），不静默丢弃；
 * 但**目录已消失**的条目直接剪除（2026-11-27 真机：临时工作区被删 ⇒ 条目永久残留，
 * 每次启动重复读、且"台账归零"巡检恒为假）。
 */
export async function cleanupStaleWindowsBashGrants(
  deps: WindowsBashGrantDeps & { platform?: NodeJS.Platform } = {}
): Promise<StaleGrantCleanupResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return { restored: [], failures: [] };

  const run = deps.runIcacls ?? defaultIcaclsRunner;
  const journalPath = deps.journalPath ?? resolveGrantJournalPath();
  const pathExists = deps.pathExists ?? existsSync;

  const journal = readIntegrityJournal(journalPath);
  if (journal.entries.length === 0 && journal.writeOwners.length === 0) {
    return { restored: [], failures: [] };
  }
  const sid = await (deps.resolveUserSid ?? defaultUserSidResolver)();

  const restored: string[] = [];
  const failures: WindowsBashGrantFailure[] = [];
  const vanished: string[] = [];
  const liveProtected = new Set<string>();
  const failedRestoreKeys = new Set<string>();
  for (const entry of journal.entries) {
    const key = grantKey(entry.dir);
    if (!pathExists(entry.dir)) {
      // 目录已不存在 ⇒ 没有可恢复的对象（临时工作区被删 / 用户清理）：条目剪除，不再重试
      vanished.push(entry.dir);
      logger.info('bash: windows-revoke-missing-dir', { dir: entry.dir });
      continue;
    }
    const owners = journal.owners[key] ?? [];
    const liveOwners = owners.filter(isOwnerTokenAlive);
    if (liveOwners.length > 0) {
      // 其他仍在运行的 Liri 进程持有该目录授权：不得恢复标签/撤 WO
      liveProtected.add(key);
      if (liveOwners.length !== owners.length) {
        updateIntegrityJournal(journalPath, (current) => ({
          ...current,
          owners: { ...current.owners, [key]: liveOwners },
        }));
      }
      logger.info('bash: windows-revoke-skipped-live-owner', {
        dir: entry.dir,
        owners: liveOwners.length,
      });
      continue;
    }
    // 再次核对台账，尽量缩小"清理开始时无 owner、随后另一进程重新授权"的窗口
    const latestOwners = readIntegrityJournal(journalPath).owners[key] ?? [];
    if (latestOwners.some(isOwnerTokenAlive)) {
      liveProtected.add(key);
      continue;
    }
    // 2026-11-27：旧台账可能记录了"降级后无法恢复"的 High/System（提升需 SeRelabelPrivilege）。
    // 2026-12-05：旧版本还会把 `Low` 写成 restoreLevel（嵌套目录互相污染）——恢复成 Low
    // 等于永远留在 Low。两类都改为恢复到 Medium（用户数据的常态级别；比留在 Low 更安全）。
    const restoreLevel: IntegrityLevel =
      entry.restoreLevel === 'High' ||
      entry.restoreLevel === 'System' ||
      entry.restoreLevel === 'Low'
        ? 'Medium'
        : entry.restoreLevel;
    if (restoreLevel !== entry.restoreLevel) {
      logger.warn('bash: windows-revoke-unrestorable-fallback-medium', {
        dir: entry.dir,
        from: entry.restoreLevel,
        to: restoreLevel,
      });
    }
    const ok = await revokeLabel(
      entry.dir,
      restoreLevel,
      run,
      journalPath,
      pathExists,
      sid
    );
    if (ok) {
      restored.push(entry.dir);
      logger.info('bash: windows-revoke-stale', {
        dir: entry.dir,
        restoreLevel,
      });
    } else {
      failedRestoreKeys.add(key);
      failures.push({
        dir: entry.dir,
        error: '恢复完整性标签失败（详见日志）',
      });
    }
  }

  // 目录已消失的条目剪除（失败条目仍保留；剪除只动这些键）
  pruneVanishedGrantEntries(journalPath, vanished);

  // ② 撤掉临时 WRITE_OWNER（标签已不在 Low 上，顺序不能反）
  if (!sid) return { restored, failures };
  const currentJournal = readIntegrityJournal(journalPath);
  const protectedKeys = new Set(liveProtected);
  // 恢复失败的条目必须保留临时 WO，否则下一轮清理无法恢复 Low（2026-12-31 事故）。
  for (const key of failedRestoreKeys) protectedKeys.add(key);
  for (const entry of currentJournal.entries) {
    const key = grantKey(entry.dir);
    if ((currentJournal.owners[key] ?? []).some(isOwnerTokenAlive)) {
      protectedKeys.add(key);
    }
  }
  const processedKeys = new Set<string>();
  const keepKeys = new Set<string>();
  const entryKeys = new Set(
    currentJournal.entries.map((entry) => grantKey(entry.dir))
  );
  for (const dir of currentJournal.writeOwners) {
    const key = grantKey(dir);
    if (protectedKeys.has(key)) continue;
    // 历史版本可能把系统 Temp 根/盘根等宽根写进 writeOwners：对它们执行 icacls 会
    // 递归整树并 120s 超时（每次启动阻塞清理）。宽根不再授权，直接剪除台账记录，
    // 不尝试撤销（不扩大 ACL 操作面）。
    const broadReason = detectBroadGrantRoot(dir);
    if (broadReason) {
      logger.warn('bash: windows-revoke-wo-skip-broad-root', {
        dir,
        reason: broadReason,
      });
      processedKeys.add(key);
      continue;
    }
    if (!pathExists(dir)) {
      // 目录已消失 ⇒ 无从撤销，随本次写回剪除
      logger.info('bash: windows-revoke-wo-missing-dir', { dir });
      processedKeys.add(key);
      continue;
    }
    // 旧版 WAL 缺口兜底：台账只有临时 WO 记录、没有 entries 条目，但目录已被打成 Low。
    // 必须先恢复 Medium 再撤 WO，否则撤掉 WO 后永远无法自愈。
    if (!entryKeys.has(key)) {
      const level = await readEffectiveLevel(dir, run);
      if (level === 'Low') {
        const restoredOrphan = await revokeLabel(
          dir,
          'Medium',
          run,
          journalPath,
          pathExists,
          sid
        );
        if (!restoredOrphan) {
          failures.push({
            dir,
            error: '旧版无主 Low 恢复失败（保留临时 WRITE_OWNER 以便下次重试）',
          });
          keepKeys.add(key);
          processedKeys.add(key);
          continue;
        }
        restored.push(dir);
        logger.info('bash: windows-revoke-orphan-write-owner-low', { dir });
      }
    }
    const removed = await run(buildRemoveWriteOwnerArgs(dir, sid));
    processedKeys.add(key);
    if (removed.ok) {
      logger.info('bash: windows-revoke-write-owner', { dir });
      continue;
    }
    logger.warn('bash: windows-revoke-wo-failed', {
      dir,
      error: removed.error ?? removed.stderr.trim(),
    });
    keepKeys.add(key);
  }
  updateIntegrityJournal(journalPath, (latest) => ({
    ...latest,
    writeOwners: latest.writeOwners.filter((dir) => {
      const key = grantKey(dir);
      return !processedKeys.has(key) || keepKeys.has(key);
    }),
  }));
  return { restored, failures };
}
export {
  WINDOWS_BASH_CMD_ENV,
  buildWindowsBashInvocation,
  expandWindowsEnvVars,
} from './bashWindowsInvocation';
export type { WindowsBashInvocation } from './bashWindowsInvocation';
export {
  isWindowsAccessDenied,
  isWriteDeniedWithZeroExit,
} from './bashWindowsDenial';
