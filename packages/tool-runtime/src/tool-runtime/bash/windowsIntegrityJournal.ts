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
 * Windows 写隔离的完整性授权台账（跨进程 WAL）。
 *
 * 设计要点（根治 `session_mxwgk0nxb19b04f959` 的"Low 残留但台账为空"）：
 *  - 写前记账（WAL）：在把目录降为 Low **之前**先把 restoreLevel + owner 落盘；
 *    崩溃/强杀只可能留下"有记录可恢复"的 Low，不会留下无主 Low；
 *  - 跨进程互斥：锁目录 + 过期锁回收 + 唯一临时文件 + rename，避免并发
 *    read-modify-write 丢更新；
 *  - owner 租约：每个进程用 `pid@startedAt@nonce` 登记持有者；启动清理只恢复
 *    没有存活 owner 的条目，同一目录多进程共享授权时最后一个 owner 释放才恢复。
 */
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveDataDir } from "@openliri/infra/environment";
import { getLogger } from "@openliri/infra/monitoring";

const logger = getLogger("tools:bash:windows-sandbox");

/** 完整性级别（`icacls /setintegritylevel` 的取值） */
export type IntegrityLevel = "Low" | "Medium" | "High" | "System";

/** 台账条目（崩溃兜底用；`restoreLevel` = 授权前的生效级别） */
export interface IntegrityGrantEntry {
  dir: string;
  restoreLevel: IntegrityLevel;
}

/**
 * 台账内容。
 *
 * - `entries`：需要恢复的标签（释放成功即清；崩溃时由启动清理补做）；
 * - `writeOwners`：为了改标签而临时补的 `WRITE_OWNER` ACE（下次启动统一撤掉）；
 * - `owners`：`grantKey(dir)` → 持有本次临时授权的 owner token 列表（跨进程租约）。
 */
export interface IntegrityJournal {
  entries: IntegrityGrantEntry[];
  writeOwners: string[];
  owners: Record<string, string[]>;
}

const JOURNAL_FILE_NAME = "bash-win-integrity-grants.json";
const JOURNAL_LOCK_STALE_MS = 30_000;
const JOURNAL_LOCK_TIMEOUT_MS = 5_000;
const PROCESS_STARTED_AT_MS = Math.round(Date.now() - process.uptime() * 1000);
const PROCESS_OWNER_TOKEN = `${process.pid}@${PROCESS_STARTED_AT_MS}@${Math.random()
  .toString(36)
  .slice(2, 10)}`;

/** 台账路径（`~/.pyapp/data/`；可被 `LIRI_DATA_DIR` 覆盖，统一走 environment） */
export function resolveGrantJournalPath(): string {
  return join(resolveDataDir(), JOURNAL_FILE_NAME);
}

/** 规范化目录键（Windows 路径大小写不敏感） */
export function grantKey(dir: string): string {
  return resolve(dir).toLowerCase();
}

/** 当前进程的授权 owner token（测试/诊断用） */
export function getCurrentIntegrityOwnerToken(): string {
  return PROCESS_OWNER_TOKEN;
}

/** 供测试/诊断使用的台账 owner key（与内部 grantKey 同源） */
export function getIntegrityJournalOwnerKey(dir: string): string {
  return grantKey(dir);
}

function parseOwnerToken(
  token: string,
): { pid: number; startedAt: number } | null {
  const [pidText, startedText] = token.split("@");
  const pid = Number(pidText);
  const startedAt = Number(startedText);
  if (
    !Number.isInteger(pid) ||
    pid <= 0 ||
    !Number.isFinite(startedAt) ||
    startedAt <= 0
  ) {
    return null;
  }
  return { pid, startedAt };
}

/**
 * owner 是否仍存活：同 pid 用进程启动时间戳防 PID 复用；其他 pid 用 signal 0 探测
 * （EPERM 视为存活，只有明确 ESRCH 才视为已退出）。
 */
export function isOwnerTokenAlive(token: string): boolean {
  const parsed = parseOwnerToken(token);
  if (!parsed) return false;
  if (parsed.pid === process.pid) {
    return Math.abs(parsed.startedAt - PROCESS_STARTED_AT_MS) <= 2000;
  }
  try {
    process.kill(parsed.pid, 0);
    return true;
  } catch (err) {
    // @ignore-catch 进程探测：仅把 ESRCH 视为已退出，其他错误按存活处理（保守）
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isGrantEntry(value: unknown): value is IntegrityGrantEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<IntegrityGrantEntry>;
  return (
    typeof entry.dir === "string" &&
    typeof entry.restoreLevel === "string" &&
    ["Low", "Medium", "High", "System"].includes(entry.restoreLevel)
  );
}

function normalizeOwnerMap(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: Record<string, string[]> = {};
  for (const [key, rawOwners] of Object.entries(
    value as Record<string, unknown>,
  )) {
    if (!Array.isArray(rawOwners)) continue;
    const owners = rawOwners.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    if (owners.length > 0) result[key] = [...new Set(owners)];
  }
  return result;
}

/** 读整份台账（不存在 / 损坏 ⇒ 空，不阻断启动） */
export function readIntegrityJournal(journalPath: string): IntegrityJournal {
  try {
    const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries?: unknown[];
      writeOwners?: unknown[];
      owners?: unknown;
    };
    return {
      entries: Array.isArray(parsed.entries)
        ? parsed.entries.filter(isGrantEntry)
        : [],
      writeOwners: Array.isArray(parsed.writeOwners)
        ? parsed.writeOwners.filter(
            (dir): dir is string => typeof dir === "string" && dir.length > 0,
          )
        : [],
      owners: normalizeOwnerMap(parsed.owners),
    };
  } catch {
    // @ignore-catch 台账缺失/损坏：视为空（损坏不应阻断启动，也不能凭它去改 ACL）
    return { entries: [], writeOwners: [], owners: {} };
  }
}

/** 只读"待恢复标签"条目（调用方/测试更常用） */
export function readGrantJournal(journalPath: string): IntegrityGrantEntry[] {
  return readIntegrityJournal(journalPath).entries;
}

function writeIntegrityJournalUnlocked(
  journalPath: string,
  journal: IntegrityJournal,
): boolean {
  try {
    mkdirSync(dirname(journalPath), { recursive: true });
    const tmp = `${journalPath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({ version: 2, ...journal }, null, 2),
      "utf8",
    );
    renameSync(tmp, journalPath);
    return true;
  } catch (error) {
    logger.warn("bash: windows-grant-journal-failed", {
      error: String(error),
    });
    return false;
  }
}

function sleepSync(ms: number): void {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

/** 跨进程互斥：基于目录锁 + 过期锁回收，避免台账 read-modify-write 丢更新 */
function withJournalLock<T>(journalPath: string, fn: () => T): T {
  const lockDir = `${journalPath}.lock`;
  mkdirSync(dirname(journalPath), { recursive: true });
  const deadline = Date.now() + JOURNAL_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const stat = statSync(lockDir);
        if (Date.now() - stat.mtimeMs > JOURNAL_LOCK_STALE_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // @ignore-catch 锁目录刚好被释放/删除，直接重试
      }
      if (Date.now() >= deadline) {
        throw new Error(`integrity journal lock timeout: ${lockDir}`);
      }
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // @ignore-catch 释放锁失败不覆盖主流程结果（过期锁会被回收）
    }
  }
}

/** 在锁内读取-修改-原子写回台账；失败返回 false（调用方按 fail-closed 处理） */
export function updateIntegrityJournal(
  journalPath: string,
  mutate: (current: IntegrityJournal) => IntegrityJournal,
): boolean {
  try {
    return withJournalLock(journalPath, () => {
      const current = readIntegrityJournal(journalPath);
      return writeIntegrityJournalUnlocked(journalPath, mutate(current));
    });
  } catch (error) {
    logger.warn("bash: windows-grant-journal-update-failed", {
      error: String(error),
    });
    return false;
  }
}

export function addGrantOwner(
  journal: IntegrityJournal,
  dir: string,
  restoreLevel: IntegrityLevel,
  ownerToken: string,
): IntegrityJournal {
  const key = grantKey(dir);
  const exists = journal.entries.some((entry) => grantKey(entry.dir) === key);
  const currentOwners = journal.owners[key] ?? [];
  return {
    ...journal,
    entries: exists
      ? journal.entries
      : [...journal.entries, { dir, restoreLevel }],
    owners: {
      ...journal.owners,
      [key]: currentOwners.includes(ownerToken)
        ? currentOwners
        : [...currentOwners, ownerToken],
    },
  };
}

export function removeGrantOwner(
  journal: IntegrityJournal,
  dir: string,
  ownerToken: string,
  options: { removeEntryIfNoOwners: boolean },
): IntegrityJournal {
  const key = grantKey(dir);
  const remaining = (journal.owners[key] ?? []).filter(
    (token) => token !== ownerToken,
  );
  const owners = { ...journal.owners };
  if (remaining.length > 0) owners[key] = remaining;
  else delete owners[key];
  if (options.removeEntryIfNoOwners && remaining.length === 0) {
    return {
      ...journal,
      entries: journal.entries.filter((entry) => grantKey(entry.dir) !== key),
      owners,
    };
  }
  return { ...journal, owners };
}
