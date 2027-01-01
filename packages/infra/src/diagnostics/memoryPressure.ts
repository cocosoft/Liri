/**
 * #2658：统一的运行时内存健康判据（DiagnosticsService / Doctor 共用）。
 * Bun 下 heapUsed 可能大于 heapTotal，禁止直接用 heapUsed/heapTotal 比例判警；
 * 告警以 RSS 阈值为主（与 RuntimeHealthProbe 的 1500/2000/3000MB 口径一致）。
 */
import {
  classifyMemoryPressure,
  MEMORY_RSS_WARNING_MB,
  type MemoryPressureProfile,
} from '@openliri/infra/common';

export {
  classifyMemoryPressure,
  MEMORY_RSS_WARNING_MB,
  type MemoryPressureProfile,
} from '@openliri/infra/common';

export interface MemoryHealthSnapshot {
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  externalMb: number;
  /** external / rss（0-1，展示/诊断用） */
  externalRatio: number;
  /** Bun 下 heapUsed > heapTotal 属异常口径，单列事实位 */
  heapOverTotal: boolean;
  /** #2889：内存压力分类，避免只报 RSS 掩盖 heap/external 异常 */
  profile: MemoryPressureProfile;
  pressureSignals: string[];
  /** 仅作展示参考：heapUsed / max(heapTotal, heapUsed)，不会因 Bun 口径 >1 */
  heapRatio: number;
  level: 'ok' | 'warning';
  highMemory: boolean;
}

export function assessMemoryHealth(mem: {
  rss: number;
  heapUsed: number;
  heapTotal: number;
  external?: number;
}): MemoryHealthSnapshot {
  const rssMb = Math.round(mem.rss / 1024 / 1024);
  const heapUsedMb = Math.round(mem.heapUsed / 1024 / 1024);
  const heapTotalMb = Math.round(mem.heapTotal / 1024 / 1024);
  const externalMb = Math.round((mem.external ?? 0) / 1024 / 1024);
  const denominator = Math.max(mem.heapTotal, mem.heapUsed, 1);
  const heapRatio = Number((mem.heapUsed / denominator).toFixed(4));
  const classification = classifyMemoryPressure({
    rssMb,
    heapUsedMb,
    heapTotalMb,
    externalMb,
  });
  const highMemory = rssMb >= MEMORY_RSS_WARNING_MB;
  return {
    rssMb,
    heapUsedMb,
    heapTotalMb,
    externalMb,
    externalRatio: classification.externalRatio,
    heapOverTotal: classification.heapOverTotal,
    profile: classification.profile,
    pressureSignals: classification.pressureSignals,
    heapRatio,
    level: highMemory ? 'warning' : 'ok',
    highMemory,
  };
}
