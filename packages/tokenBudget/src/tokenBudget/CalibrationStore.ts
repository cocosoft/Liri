/**
 * 校准因子持久化（2026-08-14 排查补充落地）
 *
 * 按模型持久化 token 估算校准因子（~/.pyapp/data/calibration.json）：
 * 重启后无需从默认 1.2 重新学习（EMA 收敛需多次采样，浪费样本；实测
 * deepseek 从 1.2 → 2.5 需 20+ 次调用）。
 *
 * 设计说明：DB（model_registry）是模型注册数据的事实来源，但校准因子是
 * 运行时学习参数（非模型注册字段），用独立 JSON 文件持久化，避免污染 DB。
 */

import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';

const CALIBRATION_FILE = 'calibration.json';

/**
 * 2026-12-27（Phase 38）：校准文件格式版本。
 * v1 为纯 `{ model: factor }` map；旧估算器漏算 assistant tool_calls，导致因子把工具参数
 * 开销吸收为乘性比例并污染到 1.9~2.13，打开/继续会话时误触发压缩。
 * v2 改为 `{ version: 2, factors: {...} }`，加载时忽略 v1 旧值，启动回落默认 1.2，
 * 避免一次性受污染因子跨重启继续生效。
 */
const CALIBRATION_FORMAT_VERSION = 2;

/** 内存缓存（避免每次读盘） */
let cached: Record<string, number> | null = null;

function filePath(): string {
  return join(resolveDataDir(), CALIBRATION_FILE);
}

/** 测试隔离：清空内存缓存与待落盘队列 */
export function resetCalibrationStoreCacheForTest(): void {
  cached = null;
  pendingWrites.clear();
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
}

function loadAll(): Record<string, number> {
  if (cached) return cached;
  try {
    const p = filePath();
    if (existsSync(p)) {
      const parsed = JSON.parse(readFileSync(p, 'utf8')) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (parsed as { version?: unknown }).version ===
          CALIBRATION_FORMAT_VERSION &&
        (parsed as { factors?: unknown }).factors &&
        typeof (parsed as { factors?: unknown }).factors === 'object' &&
        !Array.isArray((parsed as { factors?: unknown }).factors)
      ) {
        cached = {
          ...((parsed as { factors: Record<string, number> }).factors ?? {}),
        };
      }
    }
  } catch {
    // @ignore-catch: 文件损坏/不可读 → 空缓存，不影响运行时（重新学习）
  }
  cached ??= {};
  return cached;
}

/** 获取某模型的持久化校准因子（无则 undefined → 使用默认值） */
export function getCalibrationFactor(model: string): number | undefined {
  if (!model) return undefined;
  const all = loadAll();
  const f = all[model];
  return typeof f === 'number' && isFinite(f) && f > 0 ? f : undefined;
}

/** 待落盘的更新（防抖合并） */
const pendingWrites = new Map<string, number>();
let writeTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 持久化某模型校准因子（防抖 500ms 写盘）：
 * recordPostRequest 高频更新不反复落盘，合并后一次性写入。
 */
export function persistCalibrationFactor(model: string, factor: number): void {
  if (!model || !isFinite(factor) || factor <= 0) return;
  pendingWrites.set(model, factor);
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    try {
      const all = loadAll();
      for (const [m, f] of pendingWrites) all[m] = f;
      pendingWrites.clear();
      const dir = resolveDataDir();
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        filePath(),
        JSON.stringify(
          { version: CALIBRATION_FORMAT_VERSION, factors: all },
          null,
          2
        ),
        'utf8'
      );
    } catch {
      // @ignore-catch: 持久化失败不影响运行时（下次仍可学习）
    }
  }, 500);
}
