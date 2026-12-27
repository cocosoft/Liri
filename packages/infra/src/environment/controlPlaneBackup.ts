// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R-09（2026-12-05，事故 `session_mxa7h10r0a91d1ba17`）：**控制面文件版本化快照**。
 *
 * 事故中 `~/.pyapp` 顶层 8 个文件被探针脚本覆盖为 1 字节，而当时：
 * - `.env` / `credentials.json` / `history.json` 没有可用备份；
 * - 只有 `config.json` 有历史备份。
 *
 * 本模块对控制面文件做**去重快照**（内容不变不复制），并提供按快照恢复的 API：
 * - 启动时抓一次（`reason='startup'`）；
 * - 每次**写能力**的 bash / PowerShell 命令执行前抓一次（`reason='pre-shell'`）；
 * - 保留最近 N 份（默认 10），按时间排序，旧份自动清理。
 *
 * 边界：快照失败**不阻断**主流程（记日志）；安全兜底仍由沙箱授权门禁与脚本内容门负责。
 * 快照写入 `~/.pyapp/backups/control-plane/`（与既有 `backups/` 同级，避免污染根目录）。
 */

import { createHash } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { resolvePyappHome } from './paths.js';

// 说明：本模块**不**依赖 monitoring 日志器 —— environment → monitoring 的静态导入会
// 形成 infra 层内环（`lint:infra` R7）。结果通过返回值交给调用方记录（spiWiring/tools 已记录）。

/** 需要版本化快照的控制面文件（与事故受损清单一致；只备份存在的） */
export const CONTROL_PLANE_FILE_NAMES = [
  '.env',
  'config.json',
  'credentials.json',
  'workspaces.json',
  'history.json',
  'SOUL.md',
  'USER.md',
] as const;

export type ControlPlaneFileName = (typeof CONTROL_PLANE_FILE_NAMES)[number];

/** 每个文件保留的快照份数 */
export const DEFAULT_CONTROL_PLANE_RETENTION = 10;

export interface ControlPlaneSnapshotOptions {
  /** 数据根（默认 `resolvePyappHome()`；测试注入） */
  home?: string;
  /** 快照目录（默认 `<home>/backups/control-plane`；测试注入） */
  backupsDir?: string;
  /** 每个文件保留份数（默认 10） */
  retention?: number;
}

export interface ControlPlaneSnapshotRecord {
  file: ControlPlaneFileName;
  /** 快照文件绝对路径 */
  path: string;
  bytes: number;
  sha256: string;
}

export interface ControlPlaneSnapshotResult {
  captured: ControlPlaneSnapshotRecord[];
  /** 内容与最近一次快照一致 ⇒ 不重复复制 */
  unchanged: ControlPlaneFileName[];
  /** 文件不存在 ⇒ 跳过 */
  missing: ControlPlaneFileName[];
  failures: Array<{ file: ControlPlaneFileName; error: string }>;
}

/** 最近一次快照内容 hash（进程内缓存；跨进程去重由 `readLatestSnapshotHash` 兜底） */
const lastSnapshotHash = new Map<string, string>();

/**
 * 读取该文件**最新一份快照**的内容 hash（跨进程去重）。
 *
 * 进程内缓存会在重启后清空；若只靠它，每次启动都会为所有文件新增一份快照，
 * 保留 10 份 ⇒ 10 次重启就把更早的恢复点挤掉。这里以磁盘上的最新快照为准。
 */
async function readLatestSnapshotHash(
  backupsDir: string,
  file: ControlPlaneFileName
): Promise<string | null> {
  try {
    const entries = await readdir(backupsDir);
    const latest = entries
      .filter((name) => name.startsWith(`${file}.`) && name.endsWith('.bak'))
      .sort()
      .at(-1);
    if (!latest) return null;
    return sha256(await readFile(join(backupsDir, latest)));
  } catch {
    // @ignore-catch 备份目录不存在 / 读失败 ⇒ 视为无历史快照
    return null;
  }
}

function resolveBackupsDir(options: ControlPlaneSnapshotOptions): string {
  return (
    options.backupsDir ??
    join(options.home ?? resolvePyappHome(), 'backups', 'control-plane')
  );
}

/** 可排序的时间戳（快照文件名前缀；`20261205T160530123Z`） */
function snapshotTimestamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:.]/g, '');
}

/**
 * 写入一份快照，返回实际路径。
 *
 * **独占创建**（`flag: 'wx'`）：同毫秒内的第二份快照不得覆盖第一份 ——
 * 否则「恢复前抓当前文件」会把待恢复的旧快照顶掉，恢复出来仍是坏内容
 * （2026-12-13 ubuntu CI 实测：`restoreControlPlaneSnapshot` 读到的是被覆盖后的当前内容）。
 * 冲突时时间戳顺延 1ms 重试，文件名仍保持「字典序 = 时间序」。
 */
async function writeSnapshotFile(
  backupsDir: string,
  file: ControlPlaneFileName,
  content: Buffer,
  baseMs: number
): Promise<string> {
  for (let bump = 0; bump < 1000; bump++) {
    const snapshotPath = join(
      backupsDir,
      `${file}.${snapshotTimestamp(baseMs + bump)}.bak`
    );
    try {
      await writeFile(snapshotPath, content, { mode: 0o600, flag: 'wx' });
      return snapshotPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`快照文件名冲突过多（>1000 次）：${file}`);
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** 只保留最近 `retention` 份（文件名前缀 `<file>.`，按名称倒序 = 按时间倒序） */
async function pruneSnapshots(
  backupsDir: string,
  file: ControlPlaneFileName,
  retention: number
): Promise<void> {
  const entries = await readdir(backupsDir);
  const prefix = `${file}.`;
  const snapshots = entries
    .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
    .sort()
    .reverse();
  for (const stale of snapshots.slice(Math.max(retention, 1))) {
    // 清理失败不影响主流程（下一轮会再次尝试）；失败不伪装成成功，但无需阻断快照
    await unlink(join(backupsDir, stale)).catch(() => undefined);
  }
}

/**
 * 抓取控制面文件快照（去重 + 保留 N 份）。
 *
 * 同一文件内容与**上次快照**相同 ⇒ 记入 `unchanged`，不产生新文件。
 */
export async function snapshotControlPlaneFiles(
  options: ControlPlaneSnapshotOptions = {}
): Promise<ControlPlaneSnapshotResult> {
  const home = options.home ?? resolvePyappHome();
  const backupsDir = resolveBackupsDir({ ...options, home });
  const retention = Math.max(
    1,
    Math.floor(options.retention ?? DEFAULT_CONTROL_PLANE_RETENTION)
  );
  const now = Date.now();

  const result: ControlPlaneSnapshotResult = {
    captured: [],
    unchanged: [],
    missing: [],
    failures: [],
  };

  for (const file of CONTROL_PLANE_FILE_NAMES) {
    const source = join(home, file);
    try {
      const info = await stat(source);
      if (!info.isFile()) {
        result.missing.push(file);
        continue;
      }
      const content = await readFile(source);
      const digest = sha256(content);
      if (lastSnapshotHash.get(source) === digest) {
        result.unchanged.push(file);
        continue;
      }
      // 跨进程去重：磁盘上最新快照同内容 ⇒ 不重复复制（避免重启耗尽保留份数）
      if ((await readLatestSnapshotHash(backupsDir, file)) === digest) {
        lastSnapshotHash.set(source, digest);
        result.unchanged.push(file);
        continue;
      }

      await mkdir(backupsDir, { recursive: true });
      const snapshotPath = await writeSnapshotFile(
        backupsDir,
        file,
        content,
        now
      );
      lastSnapshotHash.set(source, digest);
      result.captured.push({
        file,
        path: snapshotPath,
        bytes: content.length,
        sha256: digest,
      });
      await pruneSnapshots(backupsDir, file, retention);
    } catch (error) {
      // 文件不存在与读失败都按"跳过/失败"记录，绝不阻断主流程
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        result.missing.push(file);
      } else {
        result.failures.push({ file, error: String(error) });
      }
    }
  }

  return result;
}

/** 列出每个文件可用快照（按时间倒序） */
export async function listControlPlaneSnapshots(
  options: ControlPlaneSnapshotOptions = {}
): Promise<Array<{ file: ControlPlaneFileName; snapshots: string[] }>> {
  const backupsDir = resolveBackupsDir(options);
  let entries: string[] = [];
  try {
    entries = await readdir(backupsDir);
  } catch {
    // @ignore-catch 备份目录不存在 ⇒ 无快照
    return CONTROL_PLANE_FILE_NAMES.map((file) => ({ file, snapshots: [] }));
  }
  return CONTROL_PLANE_FILE_NAMES.map((file) => ({
    file,
    snapshots: entries
      .filter((name) => name.startsWith(`${file}.`) && name.endsWith('.bak'))
      .sort()
      .reverse()
      .map((name) => join(backupsDir, name)),
  }));
}

/**
 * 按快照恢复控制面文件。
 *
 * 恢复前会先抓一次当前文件快照（可回滚）；快照路径必须在备份目录内，
 * 防止任意路径读写。
 */
export async function restoreControlPlaneSnapshot(
  file: ControlPlaneFileName,
  snapshotPath: string,
  options: ControlPlaneSnapshotOptions = {}
): Promise<{ ok: boolean; error?: string; preRestoreSnapshot?: string }> {
  if (!CONTROL_PLANE_FILE_NAMES.includes(file)) {
    return { ok: false, error: `不允许恢复非控制面文件：${file}` };
  }
  const home = options.home ?? resolvePyappHome();
  const backupsDir = resolveBackupsDir({ ...options, home });
  const target = resolve(join(home, file));
  const source = resolve(snapshotPath);
  const backupsRoot = resolve(backupsDir);
  if (
    !source.startsWith(
      `${backupsRoot}${process.platform === 'win32' ? '\\' : '/'}`
    ) &&
    source !== backupsRoot
  ) {
    return { ok: false, error: `快照路径不在备份目录内：${snapshotPath}` };
  }
  if (!basename(source).startsWith(`${file}.`)) {
    return {
      ok: false,
      error: `快照文件名与控制面文件不匹配：${basename(source)}`,
    };
  }

  try {
    const before = await snapshotControlPlaneFiles({ ...options, home });
    const preRestoreSnapshot = before.captured.find(
      (item) => item.file === file
    )?.path;
    const content = await readFile(source);
    await writeFile(target, content, { mode: 0o600 });
    return { ok: true, ...(preRestoreSnapshot ? { preRestoreSnapshot } : {}) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}
