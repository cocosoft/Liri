/**
 * P2 切片 1（issue #79 / #1334）：架构健康度趋势门禁核心判定测试。
 *
 * 覆盖：报告 → 指标映射、基线生成结构校验、当前值 == 基线通过、指标上升阻断、
 * 指标下降给提示、基线过期/字段非法/JSON 损坏 fail-closed。
 */
import { describe, expect, it } from 'bun:test';
import {
  compareHealthMetrics,
  createHealthBaseline,
  HEALTH_METRIC_KEYS,
  metricsFromReport,
  parseHealthBaseline,
  type HealthBaseline,
  type HealthMetrics,
  type HealthReportLike,
} from '../../../scripts/lib/healthTrendCore';

const report: HealthReportLike = {
  oversized: { unregistered: 86 },
  fragments: { count: 624 },
  zombies: { count: 74 },
  barrels: { count: 47, overflowCount: 0 },
};

const baseline = (overrides: Partial<HealthBaseline> = {}): HealthBaseline => ({
  version: 1,
  note: 'test',
  generatedAt: '2026-12-27T00:00:00.000Z',
  reason: 'test baseline',
  expiresAt: '2099-12-31',
  metrics: metricsFromReport(report),
  ...overrides,
});

describe('健康度趋势核心', () => {
  it('metricsFromReport 抽取五项指标', () => {
    expect(metricsFromReport(report)).toEqual({
      oversizedUnregistered: 86,
      fragments: 624,
      zombies: 74,
      barrelOverflow: 0,
      barrelCount: 47,
    });
    expect([...HEALTH_METRIC_KEYS].sort()).toEqual(
      [
        'barrelCount',
        'barrelOverflow',
        'fragments',
        'oversizedUnregistered',
        'zombies',
      ].sort()
    );
  });

  it('createHealthBaseline 要求 reason 与合法 expiresAt', () => {
    const b = createHealthBaseline(
      report,
      '  P2 baseline  ',
      '2027-03-31',
      '2026-12-27T00:00:00.000Z'
    );
    expect(b.reason).toBe('P2 baseline');
    expect(b.expiresAt).toBe('2027-03-31');
    expect(b.metrics.fragments).toBe(624);
    expect(() => createHealthBaseline(report, '   ', '2027-03-31')).toThrow(
      '--reason'
    );
    expect(() => createHealthBaseline(report, 'why', '2027/03/31')).toThrow(
      'YYYY-MM-DD'
    );
  });

  it('当前指标 == 基线 ⇒ 通过；低于基线 ⇒ 提示可下调', () => {
    const actual = metricsFromReport(report);
    const eq = compareHealthMetrics(actual, baseline(), '2026-12-27');
    expect(eq.violations).toEqual([]);
    expect(eq.hints).toEqual([]);

    const lower: HealthMetrics = {
      ...actual,
      fragments: actual.fragments - 10,
    };
    const r = compareHealthMetrics(lower, baseline(), '2026-12-27');
    expect(r.violations).toEqual([]);
    expect(r.hints.some((h) => h.includes('fragments'))).toBe(true);
  });

  it('任一指标上升 ⇒ violation（只降不升）', () => {
    const actual = metricsFromReport(report);
    const r = compareHealthMetrics(
      {
        ...actual,
        zombies: actual.zombies + 1,
        barrelCount: actual.barrelCount + 2,
      },
      baseline(),
      '2026-12-27'
    );
    expect(r.violations.some((v) => v.includes('zombies'))).toBe(true);
    expect(r.violations.some((v) => v.includes('barrelCount'))).toBe(true);
  });

  it('基线过期 / 当前指标非法 ⇒ fail-closed', () => {
    const actual = metricsFromReport(report);
    const expired = compareHealthMetrics(
      actual,
      baseline({ expiresAt: '2026-01-01' }),
      '2026-12-27'
    );
    expect(expired.violations.some((v) => v.includes('已过期'))).toBe(true);

    const badActual = compareHealthMetrics(
      { ...actual, fragments: Number.NaN },
      baseline(),
      '2026-12-27'
    );
    expect(badActual.violations.some((v) => v.includes('fragments'))).toBe(
      true
    );
  });

  it('parseHealthBaseline：合法通过；JSON 损坏 / 缺字段 / 非数字 ⇒ fail-closed', () => {
    const ok = parseHealthBaseline(JSON.stringify(baseline()));
    expect(ok.error).toBeNull();
    expect(ok.baseline?.metrics.oversizedUnregistered).toBe(86);

    expect(parseHealthBaseline('{ not json').error).toContain('解析失败');
    expect(parseHealthBaseline('[]').error).toContain('结构非法');

    const missing = baseline() as unknown as Record<string, unknown>;
    delete (missing['metrics'] as Record<string, unknown>)['zombies'];
    expect(parseHealthBaseline(JSON.stringify(missing)).error).toContain(
      'metrics.zombies'
    );

    const wrongVersion = { ...baseline(), version: 2 };
    expect(parseHealthBaseline(JSON.stringify(wrongVersion)).error).toContain(
      'version'
    );

    const badReason = { ...baseline(), reason: '   ' };
    expect(parseHealthBaseline(JSON.stringify(badReason)).error).toContain(
      'reason'
    );
  });
});
