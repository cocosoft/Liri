/**
 * #2889：内存压力分类（纯计算，供 diagnostics / runtimeHost 共用，避免 infra 层内环）。
 * Bun 下 heapUsed 可能大于 heapTotal，禁止直接用 heapUsed/heapTotal 比例判警。
 */
export type MemoryPressureProfile =
  | 'normal'
  | 'rss_high'
  | 'heap_over_total'
  | 'external_heavy';

export const MEMORY_RSS_WARNING_MB = 1500;

/** #2889：按 RSS / heap 口径 / external 占比统一分类内存压力 */
export function classifyMemoryPressure(input: {
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  externalMb?: number;
}): {
  profile: MemoryPressureProfile;
  pressureSignals: string[];
  externalRatio: number;
  heapOverTotal: boolean;
} {
  const externalMb = input.externalMb ?? 0;
  const externalRatio =
    input.rssMb > 0 ? Number((externalMb / input.rssMb).toFixed(4)) : 0;
  const heapOverTotal =
    input.heapUsedMb > 0 && input.heapUsedMb > input.heapTotalMb;
  const pressureSignals: string[] = [];
  if (input.rssMb >= MEMORY_RSS_WARNING_MB) pressureSignals.push('rss_high');
  if (heapOverTotal) pressureSignals.push('heap_over_total');
  if (externalRatio >= 0.35) pressureSignals.push('external_heavy');
  const profile: MemoryPressureProfile = pressureSignals.includes('rss_high')
    ? 'rss_high'
    : heapOverTotal
      ? 'heap_over_total'
      : pressureSignals.includes('external_heavy')
        ? 'external_heavy'
        : 'normal';
  return { profile, pressureSignals, externalRatio, heapOverTotal };
}
