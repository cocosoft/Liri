/**
 * #2658：统一的运行时内存健康判据（DiagnosticsService / Doctor 共用）。
 * Bun 下 heapUsed 可能大于 heapTotal，禁止直接用 heapUsed/heapTotal 比例判警；
 * 告警以 RSS 阈值为主（与 RuntimeHealthProbe 的 1500/2000/3000MB 口径一致）。
 */
export interface MemoryHealthSnapshot {
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  /** 仅作展示参考：heapUsed / max(heapTotal, heapUsed)，不会因 Bun 口径 >1 */
  heapRatio: number;
  level: 'ok' | 'warning';
  highMemory: boolean;
}

export const MEMORY_RSS_WARNING_MB = 1500;

export function assessMemoryHealth(mem: {
  rss: number;
  heapUsed: number;
  heapTotal: number;
}): MemoryHealthSnapshot {
  const rssMb = Math.round(mem.rss / 1024 / 1024);
  const heapUsedMb = Math.round(mem.heapUsed / 1024 / 1024);
  const heapTotalMb = Math.round(mem.heapTotal / 1024 / 1024);
  const denominator = Math.max(mem.heapTotal, mem.heapUsed, 1);
  const heapRatio = Number((mem.heapUsed / denominator).toFixed(4));
  const highMemory = rssMb >= MEMORY_RSS_WARNING_MB;
  return {
    rssMb,
    heapUsedMb,
    heapTotalMb,
    heapRatio,
    level: highMemory ? 'warning' : 'ok',
    highMemory,
  };
}
