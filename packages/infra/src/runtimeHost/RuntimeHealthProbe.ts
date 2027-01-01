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
 * RuntimeHealthProbe — 进程运行时健康探针
 *
 * **为什么需要（真机实证，2026-11-08）**：daemon 反复「静默退出」——app.log 无
 * fatal/uncaught、`last-exit.json` 不更新（仍是旧记录），残留锁被下次启动记为
 * `last-abnormal.json`。这类退出**不触发任何 JS 退出事件**（外部强杀 / OOM /
 * 原生崩溃），`ExitRecorder` 无从记录 ⇒ 只能靠**退出前的心跳**推断。
 *
 * 本探针周期性采样内存与事件循环延迟，覆盖式落盘 `runtime-health.json`：
 * - **被外部强杀**：心跳时间戳停在死亡前一刻，且下次启动无 last-exit ⇒ 可区分；
 * - **事件循环卡死**：心跳仍在写，但 `eventLoopLagMs` 飙升 ⇒ 可区分；
 * - **内存泄漏型退出**：`rssMb` 斜率可回溯（启动即 ~1GB、逐轮上涨）。
 *
 * 每次启动把上一次进程的末次心跳**追加**到 `runtime-health-prev.jsonl`（一进程一行），
 * 重启风暴下可回看「每一轮活到几点 / 死前 RSS 多少」而**不丢历史** —— 覆盖式单文件
 * 会在下一次启动时把上一次的证据抹掉（真实事故：2026-11-08 pid 1976 的末次心跳就因此丢失）。
 */

import fs from 'fs';
import path from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { outboundFetch } from '@openliri/infra/utils/outboundFetch';
import { getLogger } from '@openliri/kernel/loggerFacade';
import { RUNTIME_MEMORY_WARN_THRESHOLDS_MB } from './defaults';
import {
  classifyMemoryPressure,
  type MemoryPressureProfile,
} from '@openliri/infra/diagnostics/memoryPressure';

import {
  RUNTIME_HEALTH_LAG_WARN_COOLDOWN_MS,
  RUNTIME_HEALTH_LAG_WARN_MS,
  RUNTIME_HEALTH_PROBE_INTERVAL_MS,
} from './defaults';
import {
  resolveBuildIdentity,
  resolveDiskBuildInfo,
  evaluateRuntimeVersionDrift,
  type BuildCommitSource,
  type BuildIdentity,
  type DiskBuildInfo,
  type RuntimeVersionDrift,
} from './buildIdentity';

export type {
  BuildCommitSource,
  BuildIdentity,
  DiskBuildInfo,
  RuntimeVersionDrift,
};
export {
  resolveBuildIdentity,
  resolveDiskBuildInfo,
  evaluateRuntimeVersionDrift,
};

const logger = getLogger('infra:runtime-health');

/** 2026-12-26：健康快照新鲜度契约版本 */
export const RUNTIME_HEALTH_SCHEMA_VERSION = 2;
/** 未显式配置时的默认新鲜度上限（3 个探针周期，且不少于 60s） */
const DEFAULT_STALE_AFTER_MS = 60_000;

/** 单次采样快照 */
export interface RuntimeHealthSnapshot {
  /** 2026-12-26：快照契约版本（旧快照缺该字段 ⇒ 读取端按 stale 处理） */
  schemaVersion: number;
  /** 采样时间（ISO） */
  at: string;
  /** 采样时间戳（ms），避免读取端重复解析 */
  sampledAtMs: number;
  /** 超过该年龄（ms）视为过期，读取端不得当现值 */
  staleAfterMs: number;
  pid: number;
  /** 探针启动时间（≈进程启动时刻） */
  startedAt: string;
  /** 进程启动时间戳（ms），供与磁盘构建时间比较 */
  startedAtMs: number;
  /** 运行中的应用版本（#2661） */
  appVersion: string;
  /** 运行中的构建 commit（短哈希或 `n/a`；#2661） */
  buildCommit: string;
  buildCommitSource: BuildCommitSource;
  uptimeMs: number;
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  externalMb: number;
  /** #2889：内存压力分类与信号，避免只报 RSS 掩盖 heap/external 异常 */
  externalRatio: number;
  heapOverTotal: boolean;
  memoryPressure: 'normal' | 'rss_high' | 'heap_over_total' | 'external_heavy';
  pressureSignals: string[];
  /** 比标称周期多出的延迟（ms）——事件循环阻塞程度的近似值 */
  eventLoopLagMs: number;
}

export interface RuntimeHealthProbeOptions {
  /** 采样间隔（ms），默认 15s */
  intervalMs?: number;
  /** 快照新鲜度上限（ms），缺省 Math.max(intervalMs * 3, 60_000) */
  staleAfterMs?: number;
  /** 心跳落盘目录，默认 `resolveDataDir()`（测试可注入） */
  dataDir?: string;
  /** 运行构建身份（默认 `resolveBuildIdentity()`；测试可注入） */
  buildIdentity?: BuildIdentity;
}

export interface RuntimeHealthReport {
  snapshot: RuntimeHealthSnapshot | null;
  ageMs: number | null;
  stale: boolean;
  error?: 'missing' | 'invalid';
}

/** 内存告警阈值（MB）：跨过新阈值才告警，避免每轮刷屏 */
const RSS_WARN_THRESHOLDS_MB = RUNTIME_MEMORY_WARN_THRESHOLDS_MB;

let timer: ReturnType<typeof setInterval> | null = null;
let latest: RuntimeHealthSnapshot | null = null;
let startedAt = new Date().toISOString();
let startedAtMs = Date.now();
let runtimeBuild: BuildIdentity | null = null;
let intervalMs = RUNTIME_HEALTH_PROBE_INTERVAL_MS;
let staleAfterMs = DEFAULT_STALE_AFTER_MS;
let dataDir: string | null = null;
let lastTickAt = 0;
let warnedRssThresholdMb = 0;
let lastLagWarnAt = 0;

function toMb(bytes: number): number {
  return Math.round((bytes / 1024 / 1024) * 10) / 10;
}

function healthFile(dir: string): string {
  return path.join(dir, 'runtime-health.json');
}

/** 上一次进程末次心跳的落点（JSONL：一进程一行，只追加） */
function previousHeartbeatFile(dir: string): string {
  return path.join(dir, 'runtime-health-prev.jsonl');
}

/**
 * 把上一次进程的末次心跳**追加**到 prev（同进程重启探针则不追加）。
 *
 * 2026-11-08（pid 1976 取证）：此前是**覆盖写**单文件 ⇒ 09:11 启动转存了 1976 的末次心跳，
 * 09:18 再启动即被 22744 覆盖，事故证据只存在 7 分钟。改为追加后每次启动各留一行。
 *
 * 心跳文件本身是**缩进 JSON**（多行），故这里 parse 后重新压成单行再追加，
 * 保证 JSONL「一行一条」不被打散。
 */
function preservePreviousHeartbeat(dir: string): void {
  const current = healthFile(dir);
  try {
    if (!fs.existsSync(current)) return;
    const raw = fs.readFileSync(current, 'utf-8');
    const parsed = JSON.parse(raw) as { pid?: number };
    if (parsed.pid === process.pid) return;
    fs.appendFileSync(
      previousHeartbeatFile(dir),
      `${JSON.stringify(parsed)}\n`
    );
  } catch (err) {
    // @ignore-catch — 转存失败只影响事后取证，不阻断探针
    logger.warn('转存上次运行时心跳失败', { error: String(err) });
  }
}

/** 采样一次（同时作为事件循环延迟的测量点） */
function sample(): RuntimeHealthSnapshot {
  const now = Date.now();
  const lag = lastTickAt > 0 ? Math.max(0, now - lastTickAt - intervalMs) : 0;
  lastTickAt = now;
  const usage = process.memoryUsage();
  const build = runtimeBuild ?? (runtimeBuild = resolveBuildIdentity());
  const rssMb = toMb(usage.rss);
  const heapUsedMb = toMb(usage.heapUsed);
  const heapTotalMb = toMb(usage.heapTotal);
  const externalMb = toMb(usage.external);
  const memoryClassification = classifyMemoryPressure({
    rssMb,
    heapUsedMb,
    heapTotalMb,
    externalMb,
  });
  const snapshot: RuntimeHealthSnapshot = {
    schemaVersion: RUNTIME_HEALTH_SCHEMA_VERSION,
    at: new Date(now).toISOString(),
    sampledAtMs: now,
    staleAfterMs,
    pid: process.pid,
    startedAt,
    startedAtMs,
    appVersion: build.appVersion,
    buildCommit: build.buildCommit,
    buildCommitSource: build.source,
    uptimeMs: Math.round(process.uptime() * 1000),
    rssMb,
    heapUsedMb,
    heapTotalMb,
    externalMb,
    externalRatio: memoryClassification.externalRatio,
    heapOverTotal: memoryClassification.heapOverTotal,
    memoryPressure: memoryClassification.profile,
    pressureSignals: memoryClassification.pressureSignals,
    eventLoopLagMs: Math.round(lag),
  };
  latest = snapshot;
  return snapshot;
}

function persist(dir: string, snapshot: RuntimeHealthSnapshot): void {
  // @ignore-catch — 心跳写盘失败不影响主流程（观测数据，非业务状态）
  writeFileAtomic(healthFile(dir), JSON.stringify(snapshot, null, 2)).catch(
    (err: unknown) => {
      logger.warn('写入运行时心跳失败', { error: String(err) });
    }
  );
}

function warnIfNeeded(snapshot: RuntimeHealthSnapshot): void {
  const crossed = RSS_WARN_THRESHOLDS_MB.filter((t) => snapshot.rssMb >= t);
  const highest = crossed.length > 0 ? crossed[crossed.length - 1] : 0;
  if (highest > warnedRssThresholdMb) {
    warnedRssThresholdMb = highest;
    logger.warn('运行时内存超过阈值', {
      pid: snapshot.pid,
      thresholdMb: highest,
      rssMb: snapshot.rssMb,
      heapUsedMb: snapshot.heapUsedMb,
      heapTotalMb: snapshot.heapTotalMb,
      externalMb: snapshot.externalMb,
      externalRatio: snapshot.externalRatio,
      heapOverTotal: snapshot.heapOverTotal,
      memoryPressure: snapshot.memoryPressure,
      pressureSignals: snapshot.pressureSignals,
      uptimeMs: snapshot.uptimeMs,
    });
  }

  if (snapshot.eventLoopLagMs >= RUNTIME_HEALTH_LAG_WARN_MS) {
    const now = Date.now();
    if (now - lastLagWarnAt >= RUNTIME_HEALTH_LAG_WARN_COOLDOWN_MS) {
      lastLagWarnAt = now;
      logger.warn('事件循环阻塞', {
        pid: snapshot.pid,
        eventLoopLagMs: snapshot.eventLoopLagMs,
        rssMb: snapshot.rssMb,
      });
    }
  }
}

/**
 * 启动运行时健康探针（幂等）。
 *
 * 定时器 `unref()`：不阻止 CLI 等短生命周期模式自然退出。
 */
export function startRuntimeHealthProbe(
  options: RuntimeHealthProbeOptions = {}
): void {
  if (timer) return;
  intervalMs = options.intervalMs ?? RUNTIME_HEALTH_PROBE_INTERVAL_MS;
  staleAfterMs =
    typeof options.staleAfterMs === 'number' && options.staleAfterMs > 0
      ? options.staleAfterMs
      : Math.max(intervalMs * 3, DEFAULT_STALE_AFTER_MS);
  dataDir = options.dataDir ?? resolveDataDir();
  startedAt = new Date().toISOString();
  startedAtMs = Date.parse(startedAt);
  lastTickAt = 0;
  // 先转存上一次心跳（同步读），再做可能阻塞的构建身份解析（git spawn），避免在飞异步写抢先覆盖
  preservePreviousHeartbeat(dataDir);
  runtimeBuild = options.buildIdentity ?? resolveBuildIdentity();

  const tick = (): void => {
    const snapshot = sample();
    persist(dataDir as string, snapshot);
    warnIfNeeded(snapshot);
  };
  tick();
  timer = setInterval(tick, intervalMs);
  (timer as { unref?: () => void }).unref?.();

  logger.info('运行时健康探针已启动', {
    pid: process.pid,
    intervalMs,
    healthFile: healthFile(dataDir),
    appVersion: runtimeBuild.appVersion,
    buildCommit: runtimeBuild.buildCommit,
    buildCommitSource: runtimeBuild.source,
    startedAt,
  });
}

/**
 * 检查运行进程与磁盘代码/构建是否漂移（#2661）。
 *
 * `running` 缺省取当前探针进程启动时的身份；`disk` 缺省按 `projectRoot`
 * 读取 `build-info.json` 或 `git rev-parse --short HEAD`。纯读取，不修改任何状态。
 */
export function inspectRuntimeVersionDrift(
  options: {
    running?: {
      appVersion: string;
      buildCommit: string;
      startedAt?: string;
      startedAtMs?: number;
    };
    disk?: DiskBuildInfo;
    projectRoot?: string;
  } = {}
): RuntimeVersionDrift {
  const build =
    runtimeBuild ??
    resolveBuildIdentity(
      options.projectRoot ? { projectRoot: options.projectRoot } : {}
    );
  const running = options.running ?? {
    appVersion: build.appVersion,
    buildCommit: build.buildCommit,
    startedAt,
    startedAtMs,
  };
  const disk =
    options.disk ??
    resolveDiskBuildInfo(
      options.projectRoot ? { projectRoot: options.projectRoot } : {}
    );
  return evaluateRuntimeVersionDrift({
    running,
    disk,
    ...(disk.builtAt ? { diskBuiltAt: disk.builtAt } : {}),
  });
}

/** 停止探针（测试/优雅退出用） */
export function stopRuntimeHealthProbe(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  latest = null;
  dataDir = null;
  runtimeBuild = null;
  lastTickAt = 0;
  warnedRssThresholdMb = 0;
  lastLagWarnAt = 0;
}

/** 读取最近一次采样；探针未启动时按需采样（不落盘） */
export function getRuntimeHealthSnapshot(): RuntimeHealthSnapshot {
  return latest ?? sample();
}

/**
 * 2026-12-26（根因修复）：读取健康快照并强制判定新鲜度。
 *
 * 旧实现只写 `at` 且无消费端 stale 判定，模型/排障者把 46 天前的快照当现值。
 * 新契约：读取端必须返回 `stale`（缺 `staleAfterMs`/`at` 或损坏一律 stale=true），
 * 调用方不能把 stale 快照当作当前运行状态。
 */
export function readRuntimeHealthReport(
  dir: string = resolveDataDir(),
  now: number = Date.now()
): RuntimeHealthReport {
  const file = healthFile(dir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    // @ignore-catch — 文件缺失/不可读按「无新鲜快照」返回，由调用方降级
    const code = (err as NodeJS.ErrnoException).code;
    logger.debug('读取运行时健康快照失败', { file, code });
    return {
      snapshot: null,
      ageMs: null,
      stale: true,
      error: code === 'ENOENT' ? 'missing' : 'invalid',
    };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<RuntimeHealthSnapshot>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.at !== 'string' ||
      Number.isNaN(Date.parse(parsed.at))
    ) {
      return { snapshot: null, ageMs: null, stale: true, error: 'invalid' };
    }
    const atMs =
      typeof parsed.sampledAtMs === 'number' &&
      Number.isFinite(parsed.sampledAtMs)
        ? parsed.sampledAtMs
        : Date.parse(parsed.at);
    const ageMs = Math.max(0, now - atMs);
    const hasFreshnessContract =
      parsed.schemaVersion === RUNTIME_HEALTH_SCHEMA_VERSION &&
      typeof parsed.staleAfterMs === 'number' &&
      parsed.staleAfterMs > 0;
    const stale = !hasFreshnessContract || ageMs > parsed.staleAfterMs!;
    return {
      snapshot: parsed as RuntimeHealthSnapshot,
      ageMs,
      stale,
    };
  } catch (err) {
    // @ignore-catch — 损坏 JSON 按 invalid 返回 stale=true
    logger.debug('运行时健康快照解析失败', { file, error: String(err) });
    return { snapshot: null, ageMs: null, stale: true, error: 'invalid' };
  }
}

export interface HealthProbeResult {
  ok: boolean;
  attempts: number;
  elapsedMs: number;
  httpStatus?: number;
  error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 自身 /health 就绪探测（指数退避）。
 *
 * 用于 daemon 启动/重启窗口：`listen` 成功 ≠ 业务路由可用（`_appReady`、路由注册），
 * 以退避重试确认真正可用，避免外部只看到 ECONNREFUSED 而错过就绪时刻。
 */
export async function probeHealthWithBackoff(
  baseUrl: string,
  options: {
    maxAttempts?: number;
    initialDelayMs?: number;
    maxDelayMs?: number;
    timeoutMs?: number;
  } = {}
): Promise<HealthProbeResult> {
  const maxAttempts = options.maxAttempts ?? 6;
  const maxDelayMs = options.maxDelayMs ?? 3_200;
  const timeoutMs = options.timeoutMs ?? 2_000;
  const url = `${baseUrl.replace(/\/+$/, '')}/health`;
  const startedAtMs = Date.now();
  let delay = options.initialDelayMs ?? 200;
  let lastError = '';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(delay);
    delay = Math.min(delay * 2, maxDelayMs);

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await outboundFetch(url, { signal: controller.signal });
      if (res.ok) {
        return {
          ok: true,
          attempts: attempt,
          elapsedMs: Date.now() - startedAtMs,
          httpStatus: res.status,
        };
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  return {
    ok: false,
    attempts: maxAttempts,
    elapsedMs: Date.now() - startedAtMs,
    error: lastError,
  };
}
