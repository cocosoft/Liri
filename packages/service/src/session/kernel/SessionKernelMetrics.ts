/**
 * 阶段 W5：会话内核运行期指标（进程内轻量计数器，供 soak/放量观测与测试）。
 *
 * 计数均为单调递增，snapshot 返回副本；reset 仅供测试/显式重启统计周期使用。
 */
export const KERNEL_METRIC = {
  appendOk: "appendOk",
  appendRejected: "appendRejected",
  durabilityFlushFailed: "durabilityFlushFailed",
  writerPoisoned: "writerPoisoned",
  ownershipLost: "ownershipLost",
  policyDegraded: "policyDegraded",
  policyCorrupt: "policyCorrupt",
  snapshotHit: "snapshotHit",
  snapshotRebuild: "snapshotRebuild",
  snapshotWriteFailed: "snapshotWriteFailed",
  snapshotCorruptDiscarded: "snapshotCorruptDiscarded",
  compressionCompressed: "compressionCompressed",
  compressionFailures: "compressionFailures",
  compressionSkippedBusy: "compressionSkippedBusy",
  staleTempCleaned: "staleTempCleaned",
  tornTailTruncated: "tornTailTruncated",
  leaseConflict: "leaseConflict",
  recoveryClosers: "recoveryClosers",
  recoveryFailures: "recoveryFailures",
} as const;

export type KernelMetricKey =
  (typeof KERNEL_METRIC)[keyof typeof KERNEL_METRIC];

export type KernelMetricsSnapshot = Record<KernelMetricKey, number>;

function emptyCounters(): KernelMetricsSnapshot {
  return {
    appendOk: 0,
    appendRejected: 0,
    durabilityFlushFailed: 0,
    writerPoisoned: 0,
    ownershipLost: 0,
    policyDegraded: 0,
    policyCorrupt: 0,
    snapshotHit: 0,
    snapshotRebuild: 0,
    snapshotWriteFailed: 0,
    snapshotCorruptDiscarded: 0,
    compressionCompressed: 0,
    compressionFailures: 0,
    compressionSkippedBusy: 0,
    staleTempCleaned: 0,
    tornTailTruncated: 0,
    leaseConflict: 0,
    recoveryClosers: 0,
    recoveryFailures: 0,
  };
}

export class SessionKernelMetricsCollector {
  private counters: KernelMetricsSnapshot = emptyCounters();

  inc(key: KernelMetricKey, delta: number = 1): void {
    if (!Number.isFinite(delta) || delta <= 0) return;
    this.counters[key] += delta;
  }

  snapshot(): KernelMetricsSnapshot {
    return { ...this.counters };
  }

  reset(): void {
    this.counters = emptyCounters();
  }
}

export const kernelMetrics = new SessionKernelMetricsCollector();

/** 健康等级（0=正常，1=告警，2=故障；由调用方映射到具体展示词，避免重复状态词表）。 */
export const KERNEL_HEALTH_LEVEL = {
  ok: 0,
  warn: 1,
  fail: 2,
} as const;

export type KernelHealthLevel =
  (typeof KERNEL_HEALTH_LEVEL)[keyof typeof KERNEL_HEALTH_LEVEL];

/** 由运行期指标推导健康等级：耐久/恢复失败为 fail，拒绝/租约/torn-tail 为 warn。 */
export function evaluateKernelHealth(snapshot: KernelMetricsSnapshot): {
  level: KernelHealthLevel;
  metrics: KernelMetricsSnapshot;
} {
  const level: KernelHealthLevel =
    snapshot.durabilityFlushFailed > 0 ||
    snapshot.recoveryFailures > 0 ||
    snapshot.writerPoisoned > 0 ||
    snapshot.ownershipLost > 0 ||
    snapshot.policyCorrupt > 0
      ? KERNEL_HEALTH_LEVEL.fail
      : snapshot.appendRejected > 0 ||
          snapshot.policyDegraded > 0 ||
          snapshot.snapshotWriteFailed > 0 ||
          snapshot.snapshotCorruptDiscarded > 0 ||
          snapshot.compressionFailures > 0 ||
          snapshot.tornTailTruncated > 0 ||
          snapshot.leaseConflict > 0
        ? KERNEL_HEALTH_LEVEL.warn
        : KERNEL_HEALTH_LEVEL.ok;
  return { level, metrics: snapshot };
}
