// MIT License
// Copyright (c) 2026 190615273@qq.com

import { homedir } from 'os';
import {
  join,
  parse as parsePath,
  relative,
  isAbsolute,
  resolve as resolvePath,
} from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';

/**
 * 搜索类工具（`grep` / `glob`）共享的"重目录"跳过清单 —— **单一事实来源**（2026-09-22 归一化）。
 *
 * 归一化背景（CS01）：原清单内联在 `GrepTool/grep.ts`（模块私有，仅 grep 单侧生效），
 * **glob 侧完全没有跳过逻辑** ⇒ 从项目根执行双星前缀递归模式时，会连同
 * `app/node_modules` 与 `client/node_modules` 一起遍历（本仓 6.5 万+ 文件）。
 *
 * 实测（2026-09-22，本仓根目录）：`globAsync` 查找单个 `ToolManagerUtils.ts`
 * 耗时 **7960ms**，而命中仅 1 个文件；会话真机日志
 * （`chat-export-1790038432335.md`，2026-09-21T23:22:33Z）中同批 4 个 glob
 * 占满 **55 秒**工具窗口，期间无任何日志输出。
 *
 * 与 `grep.ts` 原有语义保持一致（无条件按目录名跳过），仅额外提供
 * {@link resolveSkipDirs} 供 glob 在**模式显式点名**该目录时豁免（见该函数注释）。
 */

/**
 * 全项目扫描时跳过的构建产物 / 备份 / 缓存目录（2026-09-01 P1 建档，2026-09-22 归一化）。
 *
 * 模型常以 `path: "."` 扫项目根，`target`（Rust 产物）、`node_modules`、`dist` 等
 * 目录文件多且多为二进制或生成物，遍历成本极高且结果无意义。
 */
export const SKIP_DIRS: ReadonlySet<string> = new Set([
  'target',
  'dist',
  'build',
  'out',
  'coverage',
  '_migration_backup',
  'backup',
  'backups',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  'cache',
  '.cache',
  'tmp',
  'temp',
  'logs',
  'node_modules',
  '.trash',
]);

/**
 * U-03a（2026-10-17）：仅在**搜索根为 home 或盘符根**时追加的系统/浏览器数据目录。
 *
 * 起因：从 `~` 或 `C:\` 执行 `grep`/`glob` 会深入 `AppData`（浏览器缓存/系统数据）
 * 等巨型目录，导致数分钟级遍历与 EBUSY/EACCES 刷屏；项目根内不追加，
 * 避免误跳项目内合法的同名目录（如 `Library`）。
 */
export const ROOT_SCOPE_SKIP_DIRS: ReadonlySet<string> = new Set([
  ...SKIP_DIRS,
  'Windows',
  'Program Files',
  'Program Files (x86)',
  'ProgramData',
  '$Recycle.Bin',
  'System Volume Information',
  'AppData',
  'Application Data',
  'Local Settings',
  '.Trash',
  'Library',
]);

/**
 * #2805：`.pyapp` 应用数据根专用跳过清单。
 *
 * 真机（turn 24）：`grep` 从 `C:\Users\csdnc\.pyapp` 搜索走遍 29,122 个文件耗时
 * 25.97s（报告另有一轮 99.98s）；其内部 `data` 8.7GB/2 万文件、`knowledge` 1.5 万文件、
 * `eval-sandbox`/`dream`/`sessions` 等均为运行期数据而非源码。`SKIP_DIRS` 已含
 * backups/temp/logs/cache，但 `.pyapp` 是普通子目录，原 `getSkipDirsForRoot` 只在
 * home/盘符根追加，故这些内部数据根仍被全量递归。
 *
 * 语义边界：只在搜索根**等于 `.pyapp` 根**（用于跳过整个 data/knowledge 等内部根）
 * 或**位于 `.pyapp/data` 内**（用于跳过 data 内部巨型子目录）时生效；
 * `.pyapp/workspaces/**` 等用户项目工作区保持普通 SKIP_DIRS，避免误跳项目同名目录。
 */
export const PYAPP_HOME_SKIP_DIRS: ReadonlySet<string> = new Set([
  ...SKIP_DIRS,
  'data',
  'knowledge',
  'models',
  'attachments',
  'output',
  'media',
  'workspaces',
  'sessions',
  'eval-sandbox',
  'traces',
  'semantic-index',
  'migrations',
  'checkpoints',
  'snapshots',
  'fts-index',
  'transcripts',
  'session-kernel',
  'tool-results',
  'otel-traces',
  'dream',
]);

/** `.pyapp/data` 内部高体量运行期目录（按用户明确搜索 data 子目录时排除） */
export const PYAPP_DATA_SKIP_DIRS: ReadonlySet<string> = new Set([
  ...SKIP_DIRS,
  'sessions',
  'eval-sandbox',
  'traces',
  'semantic-index',
  'migrations',
  'checkpoints',
  'snapshots',
  'fts-index',
  'transcripts',
  'session-kernel',
  'tool-results',
  'otel-traces',
  'dream',
  'artifacts',
  'security',
  'analytics',
  'background',
]);

/** 判断搜索根是否为 home 或文件系统根（大小写不敏感，兼容 Windows）。 */
function isRootScope(searchRoot: string): boolean {
  const normalized = resolvePath(searchRoot).toLowerCase();
  const home = resolvePath(homedir()).toLowerCase();
  if (normalized === home) return true;
  return normalized === parsePath(normalized).root.toLowerCase();
}

function isSameOrWithin(target: string, base: string): boolean {
  const rel = relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function getPyappScope(searchRoot: string): 'home' | 'data' | null {
  let pyappHome: string;
  try {
    pyappHome = resolvePath(resolvePyappHome());
  } catch {
    // @ignore-catch — 环境根解析失败时退回普通搜索根语义
    return null;
  }
  const root = resolvePath(searchRoot);
  if (root.toLowerCase() === pyappHome.toLowerCase()) return 'home';
  if (!isSameOrWithin(root.toLowerCase(), pyappHome.toLowerCase())) {
    return null;
  }
  const dataRoot = join(pyappHome, 'data').toLowerCase();
  if (root.toLowerCase() === dataRoot) return 'data';
  if (isSameOrWithin(root.toLowerCase(), dataRoot)) return 'data';
  return null;
}

/**
 * 按搜索根返回实际生效的跳过集合。
 *
 * - 项目内/普通子目录：只跳过构建/缓存目录（{@link SKIP_DIRS}）；
 * - home / 盘符根：额外跳过系统与浏览器数据目录（{@link ROOT_SCOPE_SKIP_DIRS}）；
 * - `.pyapp` 根：跳过 data/knowledge/models 等应用内部数据根（{@link PYAPP_HOME_SKIP_DIRS}）；
 * - `.pyapp/data` 根：跳过 sessions/eval-sandbox/dream 等巨型运行期目录
 *   （{@link PYAPP_DATA_SKIP_DIRS}）。
 */
export function getSkipDirsForRoot(searchRoot?: string): ReadonlySet<string> {
  if (!searchRoot) return SKIP_DIRS;
  if (isRootScope(searchRoot)) return ROOT_SCOPE_SKIP_DIRS;
  const pyappScope = getPyappScope(searchRoot);
  if (pyappScope === 'home') return PYAPP_HOME_SKIP_DIRS;
  if (pyappScope === 'data') return PYAPP_DATA_SKIP_DIRS;
  return SKIP_DIRS;
}

/**
 * 按 glob 模式解析实际生效的跳过集合。
 *
 * 语义：**模式显式点名**的目录不跳过 —— 否则"去 node_modules 里找文件"这类
 * 合法诉求会永远返回空结果，属于用性能优化制造功能回归。
 *
 * @param pattern glob 模式（反斜杠会先归一为斜杠）
 * @param searchRoot 搜索根（用于决定是否追加系统目录；缺省沿用旧行为）
 * @returns 需要跳过的目录名集合；模式未点名任何目录时直接返回基础集合（零分配）
 */
export function resolveSkipDirs(
  pattern: string,
  searchRoot?: string
): ReadonlySet<string> {
  const base = getSkipDirsForRoot(searchRoot);
  const normalized = pattern.replace(/\\/g, '/');
  let exempted: string[] | undefined;
  for (const dir of base) {
    if (normalized.includes(dir)) (exempted ??= []).push(dir);
  }
  if (!exempted) return base;
  const effective = new Set<string>();
  const exemptSet = new Set(exempted);
  for (const dir of base) {
    if (!exemptSet.has(dir)) effective.add(dir);
  }
  return effective;
}
