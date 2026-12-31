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
 * Windows 完整性标签 / icacls 低层辅助（从 `bashWindowsSandbox.ts` 拆出守 R04-001）。
 *
 * 行为与导出保持不变：`bashWindowsSandbox.ts` 仍 re-export 公开符号供既有调用方使用。
 */

import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { decodeWindowsConsoleOutput } from "@openliri/sandbox";
import {
  grantKey,
  type IntegrityGrantEntry,
  type IntegrityLevel,
} from "./windowsIntegrityJournal";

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
  const stderr = String(error.stderr ?? "").trim();
  if (error.killed) {
    return "icacls 超时（120s；大仓库改 DACL 会触发整树继承传播，属已知耗时）";
  }
  if (error.signal) {
    return `icacls 被信号终止（${error.signal}）`;
  }
  if (stderr) return stderr;
  return error.message ?? "icacls 调用失败（无 stderr）";
}

/** 无控制台子进程输出解码：按 UTF-8 严格解码，失败行按系统 OEM 码页（中文 GBK）兜底 */
function decodeIcaclsOutput(data: string | Buffer | undefined): string {
  if (data === undefined || data === null) return "";
  if (typeof data === "string") return data;
  if (data.length === 0) return "";
  return decodeWindowsConsoleOutput(data);
}

/** 默认执行器：调用系统 `icacls.exe`（非 0 退出码不抛错，统一收敛成 `ok:false`） */
export const defaultIcaclsRunner: IcaclsRunner = async (args) => {
  return await new Promise<IcaclsResult>((resolve) => {
    execFile(
      "icacls.exe",
      args,
      {
        windowsHide: true,
        // 120s：见上方注释（仓库根补 (WO) 实测 ≈20s，且每个目录只付一次）
        timeout: 120_000,
        // 2026-12-21：icacls 在无控制台子进程里按系统 OEM 码页输出（中文 Windows 为 GBK），
        // 直接按 UTF-8 解码会把「拒绝访问」变成乱码 —— 取原始字节后按 UTF-8/GBK 逐行解码。
        encoding: "buffer",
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
      },
    );
  });
};

/** 构造「把目录（含子对象）完整性标签设为 level」的 argv（纯函数） */
export function buildIntegrityLevelArgs(
  dir: string,
  level: IntegrityLevel,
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
  return [dir, "/setintegritylevel", isFile ? level : `(OI)(CI)${level}`];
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
    if (/\blow\b|低/i.test(line)) level = "Low";
    else if (/\bmedium\b|中/i.test(line)) level = "Medium";
    else if (/\bhigh\b|高/i.test(line)) level = "High";
    else if (/\bsystem\b|系统/i.test(line)) level = "System";
    if (!level) continue;
    // 2026-12-07（真机 `mkdir app/...`）：`(I)` = 从父目录**继承**的标签。
    // 父目录被临时降 Low 时，子目录的 icacls 输出会同时出现「显式 Medium + 继承 Low」；
    // 旧实现"见 Low 即 Low" ⇒ 把显式 Medium 的子目录误判为 Low，进而以"祖先已覆盖"
    // 跳过授权，命令实际仍被 MIC 拒绝。改为**显式优先**：显式标签决定本对象级别，
    // 继承标签只在无显式标签时兜底。
    const inherited = /\(I\)/i.test(line);
    if (inherited) {
      if (level === "Low") inheritedLow = true;
      else if (!inheritedFirst) inheritedFirst = level;
    } else {
      // 同一对象可能残留多条**显式**标签 ACE（旧版 `/grant` + 新 `/setintegritylevel`）：
      // 只要还存在显式 Low，就按 Low 判定（安全侧），不依赖输出顺序。
      if (level === "Low") explicitLow = true;
      else if (!explicitFirst) explicitFirst = level;
    }
  }
  if (explicitLow) return "Low";
  return explicitFirst ?? (inheritedLow ? "Low" : inheritedFirst);
}

/** 沿父目录向上找**生效**的完整性级别（都没有显式标签 ⇒ NTFS 默认 Medium） */
export async function resolveEffectiveLevel(
  startDir: string,
  run: IcaclsRunner,
): Promise<IntegrityLevel> {
  let current = resolve(startDir);
  for (;;) {
    const out = await run([current]);
    if (!out.ok) return "Medium";
    const level = parseIntegrityLevel(out.stdout);
    if (level) return level;
    const parent = dirname(current);
    if (parent === current) return "Medium";
    current = parent;
  }
}

/** 生效级别解析结果（带来源路径，便于把"哪个祖先 Low"写进可操作错误） */
export interface ResolvedIntegrityLevel {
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
export async function resolveEffectiveLevelDetailed(
  startDir: string,
  run: IcaclsRunner,
  memo: Map<string, ResolvedIntegrityLevel>,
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
        level: "Medium",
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
      const result: ResolvedIntegrityLevel = { level: "Medium" };
      for (const entry of visited) memo.set(entry, result);
      return result;
    }
    current = parent;
  }
}

/** 路径比较用规范化（Windows 大小写不敏感；统一分隔符，跨平台测试也能比对） */
export function normalizePathForCompare(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+/g, "\\");
  const trimmed =
    normalized.length > 1 ? normalized.replace(/\\+$/, "") : normalized;
  return trimmed.toLowerCase();
}

/** `path` 与 `root` 相同，或位于 `root` 之下 */
export function isSameOrInside(path: string, root: string): boolean {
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
export function findCoveringGrantAncestor(
  dir: string,
  roots: Iterable<string>,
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
export function controlPlaneTargets(
  dataDir: string,
): Array<{ path: string; label: string; includeChildren: boolean }> {
  const root = dirname(resolve(dataDir));
  return [
    { path: root, label: "控制面根（~/.pyapp）", includeChildren: false },
    { path: dataDir, label: "数据目录（data）", includeChildren: true },
    {
      path: join(root, "sessions"),
      label: "会话目录（sessions）",
      includeChildren: true,
    },
    {
      path: join(root, "memory"),
      label: "长期记忆目录（memory）",
      includeChildren: true,
    },
    {
      path: join(root, "permissions"),
      label: "审批规则目录（permissions）",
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
export function managedLandingPoints(dataDir: string): string[] {
  const root = dirname(resolve(dataDir));
  return ["output", "downloads", "temp", "attachments"].map((name) =>
    join(root, name),
  );
}

/**
 * Low 拒绝的**归因后缀**（2026-12-07 会话取证：原提示只说"怎么修"，不说"为什么"）。
 *
 * 只陈述可核对事实：台账是否有记录、台账位置、只读命令不受影响；不猜具体进程。
 */
export function describeLowAttribution(params: {
  dir: string;
  kind: "control-plane" | "target";
  journalPath: string;
  journalEntries: IntegrityGrantEntry[];
}): string {
  const entry = params.journalEntries.find(
    (item) =>
      grantKey(item.dir) === grantKey(params.dir) ||
      isSameOrInside(params.dir, item.dir),
  );
  const origin = entry
    ? `本进程授权台账有记录（${entry.dir}，原级别 ${entry.restoreLevel}）⇒ 疑似上次释放失败，重启或重试可自愈`
    : "本进程授权台账无记录 ⇒ 可能是历史沙箱异常退出遗留，或由外部工具/安装器降级";
  const scope =
    params.kind === "control-plane"
      ? "这是控制面目录，本进程不会为其授权"
      : "目标目录已为 Low";
  return `［归因：${scope}；${origin}；台账：${params.journalPath}；只读命令不受写隔离限制］`;
}

export function matchControlPlaneTarget(
  dir: string,
  dataDir: string,
): { path: string; label: string } | null {
  for (const target of controlPlaneTargets(dataDir)) {
    const hit = target.includeChildren
      ? isSameOrInside(dir, target.path)
      : normalizePathForCompare(dir) === normalizePathForCompare(target.path);
    if (hit) return { path: target.path, label: target.label };
  }
  return null;
}
