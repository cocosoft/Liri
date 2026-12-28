/**
 * 消融评测报告只读查询（P2-1 / #1821 报告面）
 *
 * 读取仓库 `dev_docs/evals/`（含子目录，如 `ablation-runs/`）中由 `bun run eval` /
 * `--compare-ablation` 落盘的报告，聚合为前端「评测与消融」页所需 DTO。
 *
 * 约束：
 * - 只读：不写文件、不触发评测、不修改任何 `settings.*` 默认值；
 * - 口径：单次报告必须带 `ablation.schema === 'liri-eval-ablation/v1'`；矩阵报告必须为
 *   `liri-eval-ablation-matrix/v1`；普通评测报告不收（避免把整份任务轨迹暴露给前端）；
 * - 容错：损坏/非法 JSON 跳过并记日志，不使接口整体失败；目录不存在返回空集合（不造数据）；
 * - 输出路径统一为相对 `dev_docs/evals/` 的 POSIX `/` 路径；
 * - 分层：本文件在 infrastructure 层，**不得** import `@modules/evals/*`（R00-001），
 *   因此 DTO 类型本地声明、仓库根由模块相对路径解析（与 evals CLI 的默认 --out 同口径）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import type http from 'http';
import { resolveProjectRoot } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { sendJsonPayload } from './jsonResponse';
import { sendApiError } from './handler-utils';

const logger = getLogger('http:evals-report');

const EVAL_REPORT_DIR_LABEL = 'dev_docs/evals';
const MAX_WALK_DEPTH = 3;
const MAX_REPORTS = 100;
const MAX_MATRICES = 20;

export interface AblationEvalReportEntry {
  file: string;
  model: string;
  k: number;
  startedAt?: string;
  finishedAt?: string;
  taskSetHash?: string;
  ablation: {
    schema: 'liri-eval-ablation/v1';
    variantId: string;
    config: Record<string, unknown>;
    pricing?: Record<string, unknown>;
    metrics: Record<string, unknown> & { taskSuccessRate?: number };
  };
}

export interface AblationEvalMatrixEntry {
  file: string;
  report: {
    schema: 'liri-eval-ablation-matrix/v1';
    variants: unknown[];
    deltas: unknown[];
    baselineVariantId?: string;
    [key: string]: unknown;
  };
}

export interface AblationEvalOverview {
  source: string;
  reports: AblationEvalReportEntry[];
  matrices: AblationEvalMatrixEntry[];
}

type JsonRecord = Record<string, unknown>;

interface ScannedFile {
  path: string;
  mtimeMs: number;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

/**
 * 解析仓库根下 `dev_docs/evals`：
 * 模块相对优先（本文件位于 `<root>/app/src/infrastructure/http/handlers/` ⇒ 上溯 5 层为仓库根），
 * 避免 cwd / LIRI_PROJECT_DIR 漂移；布局不成立时回退 infra 的 `resolveProjectRoot()`。
 */
function resolveEvalReportBaseDir(): string {
  const moduleRelative = resolve(import.meta.dir, '../../../../..');
  const root = existsSync(join(moduleRelative, 'app', 'package.json'))
    ? moduleRelative
    : resolveProjectRoot();
  return join(root, 'dev_docs', 'evals');
}

function collectJsonFiles(
  dir: string,
  depth: number,
  out: ScannedFile[]
): void {
  if (depth > MAX_WALK_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    logger.warn('evals_report_dir_unreadable', {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.') && entry.name !== 'node_modules') {
        collectJsonFiles(full, depth + 1, out);
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    if (
      !entry.name.startsWith('eval-') &&
      !entry.name.startsWith('ablation-matrix-')
    ) {
      continue;
    }
    try {
      out.push({ path: full, mtimeMs: statSync(full).mtimeMs });
    } catch (err) {
      logger.warn('evals_report_stat_failed', {
        file: full,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function readJsonObject(path: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) return null;
    return parsed;
  } catch (err) {
    logger.warn('evals_report_parse_skipped', {
      file: path,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function toReportEntry(
  file: string,
  raw: JsonRecord
): AblationEvalReportEntry | null {
  const ablation = raw.ablation;
  if (!isRecord(ablation)) return null;
  if (ablation.schema !== 'liri-eval-ablation/v1') return null;
  if (
    typeof ablation.variantId !== 'string' ||
    !isRecord(ablation.config) ||
    !isRecord(ablation.metrics)
  ) {
    return null;
  }
  return {
    file,
    model: typeof raw.model === 'string' ? raw.model : '',
    k: typeof raw.k === 'number' && Number.isFinite(raw.k) ? raw.k : 0,
    ...(typeof raw.startedAt === 'string' ? { startedAt: raw.startedAt } : {}),
    ...(typeof raw.finishedAt === 'string'
      ? { finishedAt: raw.finishedAt }
      : {}),
    ...(typeof raw.taskSetHash === 'string'
      ? { taskSetHash: raw.taskSetHash }
      : {}),
    ablation: ablation as unknown as AblationEvalReportEntry['ablation'],
  };
}

function toMatrixEntry(
  file: string,
  raw: JsonRecord
): AblationEvalMatrixEntry | null {
  if (raw.schema !== 'liri-eval-ablation-matrix/v1') return null;
  if (!Array.isArray(raw.variants) || !Array.isArray(raw.deltas)) return null;
  return {
    file,
    report: raw as unknown as AblationEvalMatrixEntry['report'],
  };
}

/**
 * 扫描 `baseDir` 并聚合消融评测报告（纯本地文件读取，无网络/无写入）。
 * 测试可注入临时目录；HTTP 入口使用 `resolveEvalReportBaseDir()`。
 */
export function collectAblationEvalOverview(
  baseDir: string,
  sourceLabel: string = EVAL_REPORT_DIR_LABEL
): AblationEvalOverview {
  const empty: AblationEvalOverview = {
    source: sourceLabel,
    reports: [],
    matrices: [],
  };
  if (!existsSync(baseDir)) return empty;

  const files: ScannedFile[] = [];
  collectJsonFiles(baseDir, 0, files);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const reports: AblationEvalReportEntry[] = [];
  for (const file of files) {
    if (reports.length >= MAX_REPORTS) break;
    if (!basename(file.path).startsWith('eval-')) continue;
    const raw = readJsonObject(file.path);
    if (!raw) continue;
    const entry = toReportEntry(toPosix(relative(baseDir, file.path)), raw);
    if (entry) reports.push(entry);
  }

  const matrices: AblationEvalMatrixEntry[] = [];
  for (const file of files) {
    if (matrices.length >= MAX_MATRICES) break;
    if (!basename(file.path).startsWith('ablation-matrix-')) continue;
    const raw = readJsonObject(file.path);
    if (!raw) continue;
    const entry = toMatrixEntry(toPosix(relative(baseDir, file.path)), raw);
    if (entry) matrices.push(entry);
  }

  return { source: sourceLabel, reports, matrices };
}

/** GET /v1/evals/ablation —— 只读返回消融报告概览 */
export async function handleGetAblationEvalReports(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const baseDir = resolveEvalReportBaseDir();
    sendJsonPayload(req, res, collectAblationEvalOverview(baseDir));
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    logger.warn('ablation_eval_overview_failed', { error: error.message });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: 'Failed to collect ablation eval reports',
      module: 'infrastructure:http:handlers:evals-report',
      action: 'collect',
      cause: error,
    });
  }
}
