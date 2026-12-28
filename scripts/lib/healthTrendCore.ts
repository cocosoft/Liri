/**
 * 架构健康度趋势门禁核心判定（P2 切片 1，issue #79 建议 1）。
 *
 * 纯函数，便于单测；扫描报告由 `scripts/architecture-health.ts` 生成。
 * 指标只降不升：当前值 > 基线 ⇒ violation；< 基线 ⇒ hint（可下调基线）；
 * 基线缺失/结构非法/过期一律 fail-closed。
 */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type HealthMetricKey =
  | 'oversizedUnregistered'
  | 'fragments'
  | 'zombies'
  | 'barrelOverflow'
  | 'barrelCount';

export const HEALTH_METRIC_KEYS: readonly HealthMetricKey[] = [
  'oversizedUnregistered',
  'fragments',
  'zombies',
  'barrelOverflow',
  'barrelCount',
];

export type HealthMetrics = Record<HealthMetricKey, number>;

export interface HealthBaseline {
  version: 1;
  note: string;
  generatedAt: string;
  reason: string;
  expiresAt: string;
  metrics: HealthMetrics;
}

/** 与 `scripts/architecture-health.ts` 报告对应字段的结构子集 */
export interface HealthReportLike {
  oversized: { unregistered: number };
  fragments: { count: number };
  zombies: { count: number };
  barrels: { count: number; overflowCount: number };
}

export function metricsFromReport(report: HealthReportLike): HealthMetrics {
  return {
    oversizedUnregistered: report.oversized.unregistered,
    fragments: report.fragments.count,
    zombies: report.zombies.count,
    barrelOverflow: report.barrels.overflowCount,
    barrelCount: report.barrels.count,
  };
}

export function createHealthBaseline(
  report: HealthReportLike,
  reason: string,
  expiresAt: string,
  generatedAt: string = new Date().toISOString()
): HealthBaseline {
  const trimmedReason = reason.trim();
  if (!trimmedReason) {
    throw new Error('生成健康度基线必须提供 --reason "<理由>"');
  }
  if (!ISO_DATE_RE.test(expiresAt)) {
    throw new Error(`--expires 格式必须为 YYYY-MM-DD，收到：${expiresAt}`);
  }
  return {
    version: 1,
    note: '架构健康度趋势基线（issue #79）：oversized>800 / fragments / zombies / barrels 只降不升；基线带到期日，过期 fail-closed。',
    generatedAt,
    reason: trimmedReason,
    expiresAt,
    metrics: metricsFromReport(report),
  };
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * 从原始 JSON 解析基线并校验结构（fail-closed）。
 */
export function parseHealthBaseline(raw: string): {
  baseline: HealthBaseline | null;
  error: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { baseline: null, error: '健康度基线 JSON 解析失败（fail-closed）' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { baseline: null, error: '健康度基线结构非法（fail-closed）' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['version'] !== 1) {
    return {
      baseline: null,
      error: `健康度基线 version 必须为 1，收到：${String(obj['version'])}`,
    };
  }
  if (
    typeof obj['reason'] !== 'string' ||
    !obj['reason'].trim() ||
    typeof obj['generatedAt'] !== 'string' ||
    typeof obj['expiresAt'] !== 'string'
  ) {
    return {
      baseline: null,
      error: '健康度基线缺少 reason/generatedAt/expiresAt（fail-closed）',
    };
  }
  const rawMetrics = obj['metrics'];
  if (!rawMetrics || typeof rawMetrics !== 'object') {
    return { baseline: null, error: '健康度基线缺少 metrics（fail-closed）' };
  }
  const metricsObj = rawMetrics as Record<string, unknown>;
  const metrics = {} as HealthMetrics;
  for (const key of HEALTH_METRIC_KEYS) {
    const value = metricsObj[key];
    if (!isFiniteNonNegativeNumber(value)) {
      return {
        baseline: null,
        error: `健康度基线 metrics.${key} 非法（需为非负有限数字，fail-closed）`,
      };
    }
    metrics[key] = value;
  }
  return {
    baseline: {
      version: 1,
      note: typeof obj['note'] === 'string' ? obj['note'] : '',
      generatedAt: obj['generatedAt'],
      reason: obj['reason'],
      expiresAt: obj['expiresAt'],
      metrics,
    },
    error: null,
  };
}

export interface HealthTrendComparison {
  violations: string[];
  hints: string[];
}

/**
 * 比较当前指标与基线：只降不升 + 到期 fail-closed。
 */
export function compareHealthMetrics(
  actual: HealthMetrics,
  baseline: HealthBaseline,
  today: string
): HealthTrendComparison {
  const violations: string[] = [];
  const hints: string[] = [];

  if (!ISO_DATE_RE.test(baseline.expiresAt)) {
    violations.push(
      '健康度趋势基线缺少合法 expiresAt（YYYY-MM-DD，fail-closed）'
    );
  } else if (baseline.expiresAt < today) {
    violations.push(
      `健康度趋势基线已过期 (${baseline.expiresAt} < ${today})：需继续清偿或重新评审`
    );
  }

  for (const key of HEALTH_METRIC_KEYS) {
    const expected = baseline.metrics[key];
    const current = actual[key];
    if (!isFiniteNonNegativeNumber(current)) {
      violations.push(`当前健康度指标 metrics.${key} 非法：${String(current)}`);
      continue;
    }
    if (!isFiniteNonNegativeNumber(expected)) {
      violations.push(
        `基线健康度指标 metrics.${key} 非法：${String(expected)}`
      );
      continue;
    }
    if (current > expected) {
      violations.push(
        `健康度指标 ${key} 上升：${expected} → ${current}（只降不升，新增 ${current - expected}）`
      );
    } else if (current < expected) {
      hints.push(
        `健康度指标 ${key} 已下降：${expected} → ${current}，可下调基线`
      );
    }
  }

  return { violations, hints };
}
