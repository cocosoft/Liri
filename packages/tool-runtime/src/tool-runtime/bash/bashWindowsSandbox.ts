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
import { dirname, join, resolve } from 'node:path';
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
import { collectProjectDescendantPaths } from './windowsIntegrityScan';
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

export interface IcaclsResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

/** `icacls` 执行器（**可注入**：离线测试不需要真的改 ACL） */
export type IcaclsRunner = (args: string[]) => Promise<IcaclsResult>;

/**
 * 把 `execFile` 的失败整理成**可诊断**文案（纯函数，便于单测）。
 *
 * `execFile` 超时时 `killed=true` 且 stderr 为空、message 只有 `Command failed: icacls.exe …`
 * —— 读的人无法区分「超时」「拒绝访问」「参数错」。真机教训（2026-11-07）：仓库根
 * `icacls <dir> /grant *SID:(WO)` 实测 **≈19.9s**（改 DACL 触发整树继承传播），而旧超时 15s
 * ⇒ 被当成"权限不足"并降级 plain。现超时 120s（见 `defaultIcaclsRunner`），且失败必须能归因。
 */
export function describeIcaclsFailure(error: {
  message?: string;
  stderr?: string;
  killed?: boolean;
  signal?: string;
}): string {
  const stderr = String(error.stderr ?? '').trim();
  if (error.killed) {
    return 'icacls 超时（120s；大仓库改 DACL 会触发整树继承传播，属已知耗时）';
  }
  if (error.signal) {
    return `icacls 被信号终止（${error.signal}）`;
  }
  if (stderr) return stderr;
  return error.message ?? 'icacls 调用失败（无 stderr）';
}

/** 无控制台子进程输出解码：按 UTF-8 严格解码，失败行按系统 OEM 码页（中文 GBK）兜底 */
function decodeIcaclsOutput(data: string | Buffer | undefined): string {
  if (data === undefined || data === null) return '';
  if (typeof data === 'string') return data;
  if (data.length === 0) return '';
  return decodeWindowsConsoleOutput(data);
}

/** 默认执行器：调用系统 `icacls.exe`（非 0 退出码不抛错，统一收敛成 `ok:false`） */
export const defaultIcaclsRunner: IcaclsRunner = async (args) => {
  return await new Promise<IcaclsResult>((resolve) => {
    execFile(
      'icacls.exe',
      args,
      {
        windowsHide: true,
        // 120s：见上方注释（仓库根补 (WO) 实测 ≈20s，且每个目录只付一次）
        timeout: 120_000,
        // 2026-12-21：icacls 在无控制台子进程里按系统 OEM 码页输出（中文 Windows 为 GBK），
        // 直接按 UTF-8 解码会把「拒绝访问」变成乱码 —— 取原始字节后按 UTF-8/GBK 逐行解码。
        encoding: 'buffer',
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdoutRaw, stderrRaw) => {
        const stdout = decodeIcaclsOutput(stdoutRaw);
        const stderr = decodeIcaclsOutput(stderrRaw);
        if (!error) {
          resolve({ ok: true, stdout, stderr });
          return;
        }
        const enriched = error as {
          message?: string;
          killed?: boolean;
          signal?: string;
        };
        resolve({
          ok: false,
          stdout,
          stderr,
          error: describeIcaclsFailure({
            message: enriched.message,
            stderr,
            killed: enriched.killed,
            signal: enriched.signal,
          }),
        });
      }
    );
  });
};

/** 构造「把目录（含子对象）完整性标签设为 level」的 argv（纯函数） */
export function buildIntegrityLevelArgs(
  dir: string,
  level: IntegrityLevel
): string[] {
  // 2026-12-15（P0-5）：目标可能是**既有文件**（工作区文件删除/移动链路）。
  // 文件不接受 `(OI)(CI)`（实测 icacls 返回 0 但标签未变）⇒ 必须用纯级别；
  // 目录保留 `(OI)(CI)` 继承语义。不存在路径按目录处理（保持既有 argv 兼容）。
  let isFile = false;
  try {
    isFile = existsSync(dir) && statSync(dir).isFile();
  } catch {
    // @ignore-catch 探测失败 ⇒ 按目录形态（既有行为）
  }
  return [dir, '/setintegritylevel', isFile ? level : `(OI)(CI)${level}`];
}

/**
 * 从 `icacls <dir>` 的输出里解析**显式**完整性标签（无显式标签 ⇒ `null`）。
 *
 * ⚠️ 这里必须做文本解析：`icacls` 是唯一"普通权限即可读标签"的通道
 * （读 SACL 需 `SeSecurityPrivilege`，而 `LABEL_SECURITY_INFORMATION` 不需要）；
 * 输出随系统语言变化 ⇒ 同时认中英文关键词（`CS02` 的例外：外部工具输出没有语言中立编码）。
 *
 * ⚠️ **`(IO)`（inherit-only）标签不算本对象的级别**（2026-11-27 真机根因）：
 * 本机 `C:\` 带 `Mandatory Label\High Mandatory Level:(OI)(NP)(IO)(NW)` —— 它只用于**向下继承**，
 * 对 `C:\` 自己**不生效**。旧实现把它当成"目录的真实级别"，导致 `~/.pyapp/attachments`
 * （自身无显式标签）被推算成 `High` ⇒ 降为 Low 后**无法恢复**（提升级别需 `SeRelabelPrivilege`），
 * 目录被永久留在 Low。现显式忽略含 `(IO)` 的标签行。
 */
export function parseIntegrityLevel(text: string): IntegrityLevel | null {
  let explicitFirst: IntegrityLevel | null = null;
  let explicitLow = false;
  let inheritedFirst: IntegrityLevel | null = null;
  let inheritedLow = false;
  for (const line of text.split(/\r?\n/)) {
    if (!/mandatory level|强制级别/i.test(line)) continue;
    // 继承专用（(IO)）⇒ 不作用于该对象本身
    if (/\(IO\)/i.test(line)) continue;
    let level: IntegrityLevel | null = null;
    if (/\blow\b|低/i.test(line)) level = 'Low';
    else if (/\bmedium\b|中/i.test(line)) level = 'Medium';
    else if (/\bhigh\b|高/i.test(line)) level = 'High';
    else if (/\bsystem\b|系统/i.test(line)) level = 'System';
    if (!level) continue;
    // 2026-12-07（真机 `mkdir app/...`）：`(I)` = 从父目录**继承**的标签。
    // 父目录被临时降 Low 时，子目录的 icacls 输出会同时出现「显式 Medium + 继承 Low」；
    // 旧实现"见 Low 即 Low" ⇒ 把显式 Medium 的子目录误判为 Low，进而以"祖先已覆盖"
    // 跳过授权，命令实际仍被 MIC 拒绝。改为**显式优先**：显式标签决定本对象级别，
    // 继承标签只在无显式标签时兜底。
    const inherited = /\(I\)/i.test(line);
    if (inherited) {
      if (level === 'Low') inheritedLow = true;
      else if (!inheritedFirst) inheritedFirst = level;
    } else {
      // 同一对象可能残留多条**显式**标签 ACE（旧版 `/grant` + 新 `/setintegritylevel`）：
      // 只要还存在显式 Low，就按 Low 判定（安全侧），不依赖输出顺序。
      if (level === 'Low') explicitLow = true;
      else if (!explicitFirst) explicitFirst = level;
    }
  }
  if (explicitLow) return 'Low';
  return explicitFirst ?? (inheritedLow ? 'Low' : inheritedFirst);
}

/** 沿父目录向上找**生效**的完整性级别（都没有显式标签 ⇒ NTFS 默认 Medium） */
async function resolveEffectiveLevel(
  startDir: string,
  run: IcaclsRunner
): Promise<IntegrityLevel> {
  let current = resolve(startDir);
  for (;;) {
    const out = await run([current]);
    if (!out.ok) return 'Medium';
    const level = parseIntegrityLevel(out.stdout);
    if (level) return level;
    const parent = dirname(current);
    if (parent === current) return 'Medium';
    current = parent;
  }
}

/** 生效级别解析结果（带来源路径，便于把"哪个祖先 Low"写进可操作错误） */
interface ResolvedIntegrityLevel {
  level: IntegrityLevel;
  /** 提供显式标签的路径（无显式标签 ⇒ undefined，表示继承默认 Medium） */
  source?: string;
  /** 读取失败的路径（fail-closed 依据） */
  unreadable?: string;
}

/**
 * 解析生效级别并记录来源（与 `resolveEffectiveLevel` 同口径：**首个显式标签**生效，
 * 因为显式标签会截断父目录的继承）。
 *
 * `memo`：同一次授权里多个目录会走过相同祖先链（cwd / output / temp 常在同一个父目录下），
 * 缓存避免每条命令重复对整条祖先链跑 `icacls`。
 */
async function resolveEffectiveLevelDetailed(
  startDir: string,
  run: IcaclsRunner,
  memo: Map<string, ResolvedIntegrityLevel>
): Promise<ResolvedIntegrityLevel> {
  let current = resolve(startDir);
  const visited: string[] = [];
  for (;;) {
    const key = grantKey(current);
    const cached = memo.get(key);
    if (cached) {
      for (const entry of visited) memo.set(entry, cached);
      return cached;
    }
    visited.push(key);
    const out = await run([current]);
    if (!out.ok) {
      const result: ResolvedIntegrityLevel = {
        level: 'Medium',
        unreadable: current,
      };
      for (const entry of visited) memo.set(entry, result);
      return result;
    }
    const level = parseIntegrityLevel(out.stdout);
    if (level) {
      const result: ResolvedIntegrityLevel = { level, source: current };
      for (const entry of visited) memo.set(entry, result);
      return result;
    }
    const parent = dirname(current);
    if (parent === current) {
      const result: ResolvedIntegrityLevel = { level: 'Medium' };
      for (const entry of visited) memo.set(entry, result);
      return result;
    }
    current = parent;
  }
}

/** 路径比较用规范化（Windows 大小写不敏感；统一分隔符，跨平台测试也能比对） */
function normalizePathForCompare(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+/g, '\\');
  const trimmed =
    normalized.length > 1 ? normalized.replace(/\\+$/, '') : normalized;
  return trimmed.toLowerCase();
}

/** `path` 与 `root` 相同，或位于 `root` 之下 */
function isSameOrInside(path: string, root: string): boolean {
  const child = normalizePathForCompare(path);
  const parent = normalizePathForCompare(root);
  return child === parent || child.startsWith(`${parent}\\`);
}

/**
 * 找到能覆盖 `dir` 的**本进程授权祖先**（严格祖先；返回最深的一个）。
 *
 * 2026-12-07（N2）：只认台账里"仍待恢复"的条目与进程内活动授权 —— 不把用户环境里
 * 来历不明的 Low 当成自己人（那仍应 fail-closed 拒绝）。
 */
function findCoveringGrantAncestor(
  dir: string,
  roots: Iterable<string>
): string | null {
  const target = normalizePathForCompare(dir);
  let best: string | null = null;
  for (const root of roots) {
    const normalized = normalizePathForCompare(root);
    if (normalized === target) continue;
    if (!isSameOrInside(dir, root)) continue;
    if (!best || normalized.length > normalizePathForCompare(best).length) {
      best = root;
    }
  }
  return best;
}

/**
 * 控制面目录（**禁止**作为 Low 写授权目标）。
 *
 * 背景（2026-12-05 事故）：`~/.pyapp` 整树 Low 时，Low 沙箱进程可写 `.env` / `credentials.json`
 * / `config.json` 等控制面文件；探针 40 直接把它们覆盖成 1 字节。授权面必须显式排除：
 * - 控制面**根**（`~/.pyapp`）只排除自身，不排除 output/downloads/temp/attachments（合法落点）；
 * - `data`（含 sessions/permissions 等）、`sessions`、`memory` 排除自身及全部子孙。
 */
function controlPlaneTargets(
  dataDir: string
): Array<{ path: string; label: string; includeChildren: boolean }> {
  const root = dirname(resolve(dataDir));
  return [
    { path: root, label: '控制面根（~/.pyapp）', includeChildren: false },
    { path: dataDir, label: '数据目录（data）', includeChildren: true },
    {
      path: join(root, 'sessions'),
      label: '会话目录（sessions）',
      includeChildren: true,
    },
    {
      path: join(root, 'memory'),
      label: '长期记忆目录（memory）',
      includeChildren: true,
    },
    {
      path: join(root, 'permissions'),
      label: '审批规则目录（permissions）',
      includeChildren: true,
    },
  ];
}

/**
 * 受管落点（`~/.pyapp/{output,downloads,temp,attachments}`）。
 *
 * 2026-12-07（会话取证）：这些目录本就是给低完整性沙箱写的合法落点。若某次沙箱
 * 异常退出把它们留在 Low，下一次授权**不应**要求用户先手工 `icacls` 修回 Medium
 * （修复手段本身需要写权限 ⇒ 自愈死锁）。已为 Low ⇒ 视为"本就该可写"，跳过授权
 * （不改标签、也不记恢复台账）。
 */
function managedLandingPoints(dataDir: string): string[] {
  const root = dirname(resolve(dataDir));
  return ['output', 'downloads', 'temp', 'attachments'].map((name) =>
    join(root, name)
  );
}

/**
 * Low 拒绝的**归因后缀**（2026-12-07 会话取证：原提示只说"怎么修"，不说"为什么"）。
 *
 * 只陈述可核对事实：台账是否有记录、台账位置、只读命令不受影响；不猜具体进程。
 */
function describeLowAttribution(params: {
  dir: string;
  kind: 'control-plane' | 'target';
  journalPath: string;
  journalEntries: IntegrityGrantEntry[];
}): string {
  const entry = params.journalEntries.find(
    (item) =>
      grantKey(item.dir) === grantKey(params.dir) ||
      isSameOrInside(params.dir, item.dir)
  );
  const origin = entry
    ? `本进程授权台账有记录（${entry.dir}，原级别 ${entry.restoreLevel}）⇒ 疑似上次释放失败，重启或重试可自愈`
    : '本进程授权台账无记录 ⇒ 可能是历史沙箱异常退出遗留，或由外部工具/安装器降级';
  const scope =
    params.kind === 'control-plane'
      ? '这是控制面目录，本进程不会为其授权'
      : '目标目录已为 Low';
  return `［归因：${scope}；${origin}；台账：${params.journalPath}；只读命令不受写隔离限制］`;
}

function matchControlPlaneTarget(
  dir: string,
  dataDir: string
): { path: string; label: string } | null {
  for (const target of controlPlaneTargets(dataDir)) {
    const hit = target.includeChildren
      ? isSameOrInside(dir, target.path)
      : normalizePathForCompare(dir) === normalizePathForCompare(target.path);
    if (hit) return { path: target.path, label: target.label };
  }
  return null;
}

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
  | 'integrity-low';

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
  pathExists: (path: string) => boolean = existsSync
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
  const restore = await run(buildIntegrityLevelArgs(dir, restoreLevel));
  const restoreError = restore.ok
    ? undefined
    : (restore.error ?? restore.stderr.trim());
  const actual = await readEffectiveLevel(dir, run);
  let restored = actual === restoreLevel;
  let usedFallback = false;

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

  const key = grantKey(dir);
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
  pathExists: (path: string) => boolean = existsSync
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
    await revokeLabel(dir, active.restoreLevel, run, journalPath, pathExists);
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
      failure.kind === 'control-plane' || failure.kind === 'integrity-low'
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
        failure.kind === 'control-plane' || failure.kind === 'integrity-low'
    ),
    release: () => releaseGrants(granted, run, journalPath, pathExists),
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
 * - 只处理 `integrity-low` 失败项，且**提供显式 Low 标签的路径**必须是 `cwd` 的严格后代
 *   （cwd 自身或工作区外祖先为 Low ⇒ 不自愈，仍按原 fail-closed 拒绝）；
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
    if (!isStrictDescendant(failure.dir)) continue;
    // Low 可能来自祖先：只有**显式标签所在路径**在工作区内才自愈；
    // cwd 本身或其上级为 Low ⇒ 保持原拒绝（不把 Low 当恢复目标）。
    const resolved = await resolveEffectiveLevelDetailed(
      failure.dir,
      run,
      memo
    );
    if (resolved.level !== 'Low') continue;
    const source = resolved.source ?? failure.dir;
    if (!isStrictDescendant(source)) continue;
    const key = normalizePathForCompare(source);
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
      logger.info('bash: workspace-low-auto-heal', { path: dir });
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

  let session = await beginWindowsBashGrants(input.writableDirs, deps);
  // #2615：工作区后代遗留 Low ⇒ 先尝试恢复 Medium 后重试一次（仅限 cwd 严格后代）
  if (!session.ok && session.blocked) {
    const healed = await healWorkspaceDescendantLowTargets(
      session.failures,
      input.cwd,
      deps
    );
    if (healed.length > 0) {
      await session.release();
      session = await beginWindowsBashGrants(input.writableDirs, deps);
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

export async function inspectWindowsIntegrityPosture(
  deps: {
    runIcacls?: IcaclsRunner;
    dataDir?: string;
    projectRoot?: string;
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

  const paths = [
    ...controlPlaneTargets(dataDir).map((target) => target.path),
    projectRoot,
  ];
  for (const path of paths) {
    if (!pathExists(path)) continue;
    const resolved = await resolveEffectiveLevelDetailed(path, run, memo);
    if (resolved.unreadable) {
      unreadable.push(resolved.unreadable);
      continue;
    }
    if (resolved.level === 'Low') {
      low.push({ path, source: resolved.source ?? path });
    }
  }
  if (deps.scanProjectDescendants === true && pathExists(projectRoot)) {
    for (const childPath of collectProjectDescendantPaths(projectRoot)) {
      const resolved = await resolveEffectiveLevelDetailed(
        childPath,
        run,
        memo
      );
      if (resolved.unreadable) {
        unreadable.push(resolved.unreadable);
        continue;
      }
      if (resolved.level === 'Low') {
        low.push({ path: childPath, source: resolved.source ?? childPath });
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
  const scanDescendants =
    deps.includeProjectRoot === true || deps.scanProjectDescendants === true;
  const posture = await inspectWindowsIntegrityPosture({
    runIcacls: run,
    dataDir,
    projectRoot,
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

  for (const low of posture.low) {
    const isControlPlane = controlPaths.some(
      (path) =>
        normalizePathForCompare(path) === normalizePathForCompare(low.path)
    );
    if (!isControlPlane) {
      const isProjectRoot =
        normalizePathForCompare(low.path) ===
        normalizePathForCompare(projectRoot);
      const isProjectDescendant =
        isSameOrInside(low.path, projectRoot) && !isProjectRoot;
      if (
        deps.includeProjectRoot !== true ||
        (!isProjectRoot && !isProjectDescendant)
      ) {
        // 项目根等非应用自有目录：默认不替用户改标签策略
        skipped.push(low.path);
        continue;
      }
      if (isProjectDescendant) {
        if (!isSameOrInside(low.source, projectRoot)) {
          failures.push({
            path: low.path,
            error: `子项 Low 来自项目根之外的祖先（${low.source}）⇒ 需用户手工修复`,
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
          scope: 'project-descendant',
        });
        continue;
      }
      const rootSource = low.source;
      const rootSourceKey = normalizePathForCompare(rootSource);
      if (attemptedSources.has(rootSourceKey)) continue;
      attemptedSources.add(rootSourceKey);
      if (rootSourceKey !== normalizePathForCompare(projectRoot)) {
        // Low 来自项目根之外的祖先：不能替用户改项目根之外的目录
        failures.push({
          path: low.path,
          error: `项目根 Low 来自项目根之外的祖先（${rootSource}）⇒ 需用户在 Medium/High 终端修复`,
        });
        continue;
      }
      const rootResult = await run(
        buildIntegrityLevelArgs(projectRoot, 'Medium')
      );
      if (!rootResult.ok) {
        failures.push({
          path: projectRoot,
          error:
            rootResult.error ??
            (rootResult.stderr.trim() || 'icacls 恢复完整性标签失败'),
        });
        continue;
      }
      repaired.push(projectRoot);
      logger.info('bash: windows-integrity-heal', {
        path: projectRoot,
        scope: 'project-root',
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
      pathExists
    );
    if (ok) {
      restored.push(entry.dir);
      logger.info('bash: windows-revoke-stale', {
        dir: entry.dir,
        restoreLevel,
      });
    } else {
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
          pathExists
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

/** 命令转交用的环境变量名（见 `buildWindowsBashInvocation` 的引号说明） */
export const WINDOWS_BASH_CMD_ENV = 'LIRI_BASH_CMD';

export interface WindowsBashInvocation {
  program: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * 按 `cmd` 的 `%NAME%` 语法展开环境变量（大小写不敏感；未定义的**原样保留**）。
 *
 * 为什么要自己做：命令文本经**环境变量**转交（见 `buildWindowsBashInvocation`），
 * cmd 对 `%LIRI_BASH_CMD%` 的展开是**单遍**的 ⇒ 值里的 `%TEMP%` 不会再展开。
 * 交给 `call` 做第二遍又会把重定向目标弄坏（真机实测 `call echo hi > %TEMP%\x` 报
 * "The system cannot find the path specified"）⇒ 先在 Node 侧展开能解析的，
 * 只把**动态变量**（`%CD%` / `%ERRORLEVEL%` 等不在 env 里的）留给 `call`。
 */
export function expandWindowsEnvVars(
  command: string,
  env: Record<string, string | undefined>
): string {
  const lowered = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    lowered.set(key.toLowerCase(), value);
  }
  return command.replace(/%([^%\s]+)%/g, (match, name: string) => {
    const value = lowered.get(name.toLowerCase());
    return value === undefined ? match : value;
  });
}

/**
 * 构造 `win-sandbox-run.exe -- cmd.exe …` 的**内层**程序/参数（纯函数）。
 *
 * ⚠️ **不能**把命令直接作为 argv 交给 helper：helper 的 `build_command_line` 会把含空格的参数
 * 整体加引号、并把内部的 `"` 转义成 `\"`，而 `cmd.exe` 不认反斜杠转义
 * ⇒ 真机实测 `echo "a b"` 输出 `\"a b\"`、`node -e "…"` 静默失败。
 * 因此改由**环境变量**转交命令文本（环境块是 UTF-16，且不经 argv 引号规则）：
 * - 先在 Node 侧展开 `%VAR%`（`expandWindowsEnvVars`，避免 `call` 弄坏重定向）；
 * - 仍有残留 `%`（动态变量如 `%ERRORLEVEL%`）⇒ `cmd /d /s /c call %LIRI_BASH_CMD%`（第二遍展开）；
 * - 无残留 ⇒ `cmd /d /s /c %LIRI_BASH_CMD%`（一遍展开，保真度最高）。
 */
export function buildWindowsBashInvocation(input: {
  command: string;
  env?: Record<string, string | undefined>;
  comspec?: string;
  /**
   * 转交命令文本用的环境变量名（缺省 `LIRI_BASH_CMD`）。
   *
   * 2026-11-27（SG-1）：REPL 的 `.cmd/.bat` 包裹（`repl/replSandboxSpawn.ts`）复用本函数，
   * 传入自己的变量名，避免两类工具的会话日志/环境里出现同名不同义的键。
   */
  envVarName?: string;
}): WindowsBashInvocation {
  const env = input.env ?? {};
  // `ComSpec` 走**传入的 child env**（不直接读 process.env，R05-012）
  const program = input.comspec?.trim() || env.ComSpec?.trim() || 'cmd.exe';
  const command = expandWindowsEnvVars(input.command, env);
  const envVarName = input.envVarName ?? WINDOWS_BASH_CMD_ENV;
  const placeholder = `%${envVarName}%`;
  const script = command.includes('%') ? `call ${placeholder}` : placeholder;
  return {
    program,
    args: ['/d', '/s', '/c', script],
    env: { [envVarName]: command },
  };
}

/**
 * 强证据：带路径 / 系统调用 / Errno 的拒绝报文 —— 与"是谁写的"无关，脚本内部写失败也能识别。
 */
const STRONG_ACCESS_DENIED_RE =
  /access to the path [^\r\n]* is denied|(?:EPERM|EACCES)\b[^\r\n]*(?:open|write|mkdir|rename|unlink|copy|access)|PermissionError:\s*\[Errno 13\]|UnauthorizedAccessException[^\r\n]*[A-Za-z]:[\\/]/i;

/** 弱证据：只出现「拒绝访问」措辞；测试日志/业务错误也可能包含，需结合命令文本判定 */
const WEAK_ACCESS_DENIED_RE = /access is denied|permission denied|拒绝访问/i;

/**
 * 命令自身是否含**写意图**（弱证据的上下文校验）。
 *
 * 真机（`session_mxa7h10r0a91d1ba17`）：`bun test tests/governance` 测试全部通过
 * （exit 0），但测试日志里出现了「拒绝访问」措辞 ⇒ 旧判据把**成功的测试**改判成
 * "写被沙箱拒绝"，模型收到假失败。
 */
const WRITE_INTENT_RE =
  /(?:^|[\s;&|(])(?:mkdir|md|rmdir|rd|del|erase|copy|xcopy|robocopy|move|ren|rename|new-item|set-content|add-content|out-file|remove-item|copy-item|move-item|rename-item|tee|touch|cp|mv|rm)\b|(?:^|[^0-9&])>{1,2}\s*(?!&|nul\b)|(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlinkSync|unlink|rmSync|rmdirSync|mkdirSync|write_text|write_bytes)\s*\(/i;

/**
 * 输出里是否出现「拒绝访问」类信号（写隔离确实生效时的典型报错）。
 *
 * 与 `tools/CodeRunner/WindowsSandboxRunner.classifyWinSandboxDenial` 同一组关键词；
 * 不直接复用是因为那个模块会连带 `CrossPlatformRunner`（bun RPC 栈）进 bash 执行路径。
 *
 * @param command 本次执行的命令文本（可选）。提供时，**弱证据**（裸「拒绝访问」措辞）
 *   必须同时满足"命令含写意图"；强证据（路径/EPERM/Errno 13）不受此限。
 *   未提供时保持旧行为（fail-safe），供未接线命令文本的调用方使用。
 */
export function isWindowsAccessDenied(
  text: string | undefined,
  command?: string
): boolean {
  if (!text) return false;
  if (STRONG_ACCESS_DENIED_RE.test(text)) return true;
  if (!WEAK_ACCESS_DENIED_RE.test(text)) return false;
  if (command === undefined) return true;
  return WRITE_INTENT_RE.test(command);
}

/**
 * 「**退出码为 0，但写操作被沙箱拒绝**」的判据（2026-11-28，bash / powershell **同源**）。
 *
 * 背景（11-26 盘点 §7.10）：写隔离的拒绝只体现在 **stderr**，而退出码由 shell / `pwsh` 的
 * **最后一条语句**决定 —— `mkdir <越界> 2>/dev/null; echo ok`、
 * `New-Item … | Out-Null; "ok"` 都会把失败洗成 `exitCode=0`。若不据此改判，
 * "越界写被拒"会被报成成功 ⇒ 模型/用户基于假事实继续（与 CS04 同类危害）。
 *
 * 只对**非只读**命令（`sandboxRequired`，与执行门控同源）生效：只读命令在 Windows 上
 * 也可能因普通权限打印 `Access is denied`，据此改判会误伤。
 */
export function isWriteDeniedWithZeroExit(input: {
  /** 与 `BashExecInput.sandboxRequired` / `PowerShellRunInput.sandboxRequired` 同源 */
  sandboxRequired: boolean;
  exitCode: number | null | undefined;
  stderr: string | undefined;
  /** 是否运行在 Windows Low IL 写隔离内 */
  windowsLowIl: boolean;
  /**
   * 本次执行的命令文本（可选）。提供时用于区分"命令自身写被拒"与
   * "命令输出里恰好包含拒绝访问措辞"（后者不得改判成功为失败）。
   */
  command?: string;
}): boolean {
  return (
    input.sandboxRequired &&
    input.exitCode === 0 &&
    input.windowsLowIl &&
    isWindowsAccessDenied(input.stderr, input.command)
  );
}
