/**
 * #2890：记忆链路降级状态（凭证 401 / 缺少加密密钥等）。
 *
 * 进程内可观测状态：Dream / Embedding / 压缩摘要共享凭证失败后记录原因与时间，
 * 供健康检查/状态面板显式展示，避免“记忆无产出”只停留在日志里。
 */
export type MemoryDegradationSource =
  | 'dream'
  | 'embedding'
  | 'compaction'
  | 'oauth';

export interface MemoryDegradationEntry {
  source: MemoryDegradationSource;
  reason: string;
  at: number;
}

const states = new Map<MemoryDegradationSource, MemoryDegradationEntry>();

export function recordMemoryDegradation(
  source: MemoryDegradationSource,
  reason: string
): void {
  states.set(source, {
    source,
    reason: reason.slice(0, 500),
    at: Date.now(),
  });
}

export function clearMemoryDegradation(source: MemoryDegradationSource): void {
  states.delete(source);
}

export function getMemoryDegradation(): {
  degraded: boolean;
  reasons: MemoryDegradationEntry[];
} {
  const reasons = [...states.values()];
  return { degraded: reasons.length > 0, reasons };
}

export function resetMemoryDegradationForTest(): void {
  states.clear();
}
