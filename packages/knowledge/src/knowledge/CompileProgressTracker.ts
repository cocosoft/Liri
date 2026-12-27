/**
 * CompileProgressTracker — 编译进度追踪器 (Phase 3 W9)
 *
 * 轻量级模块级单例，用于 KnowledgeCompiler 报告进度，
 * HTTP 端点查询当前状态。
 * v1.1: 接入 SSE 实时推送，每次进度更新广播到前端。
 * v1.2: 状态落盘（R08-001 跨重启持久化），重启后不残留 compiling。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'fs';
import { dirname, join } from 'path';
import { getKnowledgeRuntime } from './runtime';
import { PROGRESS_BROADCAST_MIN_INTERVAL_MS } from './defaults';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('knowledge:compileProgress');

export interface CompileProgress {
  /** 当前状态：idle / compiling / done */
  status: 'idle' | 'compiling' | 'done';
  /** 当前已编译/跳过的文件数 */
  current: number;
  /** 总文件数 */
  total: number;
  /** 开始时间戳 */
  startedAt: number;
  /** 最近一次错误信息 */
  lastError: string | null;
  /**
   * 编译结果摘要（done 后返回，供前端展示）
   * KB-COMPILE-ASYNC（2026-08-28）
   */
  result: {
    compiled: number;
    skipped: number;
    errors: number;
  } | null;
}

function idleProgress(): CompileProgress {
  return {
    status: 'idle',
    current: 0,
    total: 0,
    startedAt: 0,
    lastError: null,
    result: null,
  };
}

let currentProgress: CompileProgress = idleProgress();
let hydrated = false;
let hydratedPath: string | null = null;

function getProgressStatePath(): string {
  return join(resolveDataSubDir(''), 'knowledge-compile-progress.json');
}

function parseProgress(raw: unknown): CompileProgress | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const status =
    obj.status === 'compiling' || obj.status === 'done' || obj.status === 'idle'
      ? obj.status
      : 'idle';
  const resultRaw = obj.result;
  let result: CompileProgress['result'] = null;
  if (resultRaw && typeof resultRaw === 'object' && !Array.isArray(resultRaw)) {
    const r = resultRaw as Record<string, unknown>;
    if (
      typeof r.compiled === 'number' &&
      typeof r.skipped === 'number' &&
      typeof r.errors === 'number'
    ) {
      result = { compiled: r.compiled, skipped: r.skipped, errors: r.errors };
    }
  }
  return {
    status,
    current: typeof obj.current === 'number' ? obj.current : 0,
    total: typeof obj.total === 'number' ? obj.total : 0,
    startedAt: typeof obj.startedAt === 'number' ? obj.startedAt : 0,
    lastError: typeof obj.lastError === 'string' ? obj.lastError : null,
    result,
  };
}

/** 读取持久化状态；若上次进程停在 compiling，降级为 done 并标注中断 */
function hydrateProgress(): void {
  const statePath = getProgressStatePath();
  if (hydrated && hydratedPath === statePath) return;
  hydrated = true;
  hydratedPath = statePath;
  if (!existsSync(statePath)) return;
  try {
    const parsed = parseProgress(JSON.parse(readFileSync(statePath, 'utf-8')));
    if (!parsed) return;
    currentProgress = parsed;
    if (currentProgress.status === 'compiling') {
      currentProgress.status = 'done';
      currentProgress.lastError = '编译在应用重启前中断（状态已保留）';
      persistProgress();
    }
  } catch (err) {
    logger.debug('读取编译进度状态失败，使用 idle', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 同步原子写进度状态（失败不阻断编译） */
function persistProgress(): void {
  const statePath = getProgressStatePath();
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(currentProgress), 'utf-8');
    renameSync(tmpPath, statePath);
  } catch (err) {
    logger.debug('写入编译进度状态失败', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * K8（2026-11-26）：进度 SSE 广播按 `PROGRESS_BROADCAST_MIN_INTERVAL_MS` 节流。
 * 节流只降低**广播**频率：内存里的 `current` 仍然每次都更新。
 */

/** 上次广播时间戳（`startCompileProgress` 重置；跨轮不继承） */
let lastBroadcastAt = 0;

/**
 * 是否应把本次进度广播出去（纯函数，便于单测）。
 */
export function shouldBroadcastProgress(args: {
  current: number;
  total: number;
  lastBroadcastAt: number;
  now: number;
  hasError: boolean;
  minIntervalMs?: number;
}): boolean {
  if (args.hasError) return true;
  if (args.total > 0 && args.current >= args.total) return true;
  const interval = args.minIntervalMs ?? PROGRESS_BROADCAST_MIN_INTERVAL_MS;
  return args.now - args.lastBroadcastAt >= interval;
}

function safeNonNegativeInt(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

/** 开始新一轮编译 */
export function startCompileProgress(total: number): void {
  hydrated = true;
  hydratedPath = getProgressStatePath();
  currentProgress = {
    status: 'compiling',
    current: 0,
    total: safeNonNegativeInt(total),
    startedAt: Date.now(),
    lastError: null,
    result: null,
  };
  lastBroadcastAt = 0;
  persistProgress();
  try {
    getKnowledgeRuntime().broadcastEvent('knowledge:compile:started', {
      total,
    });
  } catch {
    /* SSE 不可用，不影响编译 */
  }
}

/** 更新进度 */
export function updateCompileProgress(current: number, error?: string): void {
  hydrateProgress();
  const safeCurrent = safeNonNegativeInt(current);
  currentProgress.current = safeCurrent;
  if (error) currentProgress.lastError = error;

  const now = Date.now();
  const shouldBroadcast = shouldBroadcastProgress({
    current: safeCurrent,
    total: currentProgress.total,
    lastBroadcastAt,
    now,
    hasError: Boolean(error),
  });
  if (!shouldBroadcast) return;
  lastBroadcastAt = now;
  persistProgress();

  try {
    getKnowledgeRuntime().broadcastEvent('knowledge:compile:progress', {
      current: safeCurrent,
      total: currentProgress.total,
      error: error ?? null,
    });
  } catch {
    /* SSE 不可用 */
  }
}

/** 编译完成 */
export function finishCompileProgress(result?: {
  compiled: number;
  skipped: number;
  errors: number;
}): void {
  hydrateProgress();
  currentProgress.status = 'done';
  currentProgress.result = result ?? null;
  persistProgress();
  try {
    getKnowledgeRuntime().broadcastEvent('knowledge:compile:completed', {
      total: currentProgress.total,
      result,
      durationMs: Date.now() - currentProgress.startedAt,
    });
  } catch {
    /* SSE 不可用 */
  }
  // 60 秒后重置为 idle（前端轮询完成/超时后恢复，避免过早重置导致结果丢失）
  const resetTimer = setTimeout(() => {
    if (currentProgress.status === 'done') {
      currentProgress = idleProgress();
      persistProgress();
    }
  }, 60000);
  (resetTimer as unknown as { unref?: () => void }).unref?.();
}

/** 编译异常中止 */
export function abortCompileProgress(error: string): void {
  hydrateProgress();
  currentProgress.status = 'done';
  currentProgress.lastError = error;
  persistProgress();
  try {
    getKnowledgeRuntime().broadcastEvent('knowledge:compile:aborted', {
      error,
    });
  } catch {
    /* SSE 不可用 */
  }
}

/** 获取当前进度（供 HTTP 端点使用） */
export function getCompileProgress(): CompileProgress {
  hydrateProgress();
  return { ...currentProgress };
}
