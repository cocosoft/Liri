/**
 * 记忆可观测指标（GitHub #356，对标 Codex memory observability）。
 * snapshot 返回深拷贝；支持 #430 持久化（维护期落盘、启动加载）。
 */
import { existsSync, readFileSync } from 'fs';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('memory:observability');
export interface MemoryObservabilitySnapshot {
  reads: {
    total: number;
    hits: number;
    misses: number;
  };
  writes: {
    attempted: number;
    succeeded: number;
    rejectedSecrets: number;
    rejectedDuplicates: number;
  };
  searches: {
    total: number;
    withResults: number;
    empty: number;
  };
  access: {
    recorded: number;
  };
}

export interface MemoryObservabilityAlert {
  code:
    | 'SECRET_REJECTIONS'
    | 'HIGH_DUPLICATE_RATE'
    | 'HIGH_SEARCH_EMPTY_RATE'
    | 'HIGH_READ_MISS_RATE';
  severity: 'warning' | 'critical';
  message: string;
  count?: number;
}

/** GitHub #414：基于原始计数器生成健康告警（阈值语义固定、可测试） */
export function buildMemoryObservabilityAlerts(
  snapshot: MemoryObservabilitySnapshot
): MemoryObservabilityAlert[] {
  const alerts: MemoryObservabilityAlert[] = [];
  if (snapshot.writes.rejectedSecrets > 0) {
    alerts.push({
      code: 'SECRET_REJECTIONS',
      severity: 'critical',
      message: `检测到 ${snapshot.writes.rejectedSecrets} 次写入因密钥扫描被拒绝`,
      count: snapshot.writes.rejectedSecrets,
    });
  }
  if (
    snapshot.writes.attempted >= 5 &&
    snapshot.writes.rejectedDuplicates / snapshot.writes.attempted >= 0.5
  ) {
    alerts.push({
      code: 'HIGH_DUPLICATE_RATE',
      severity: 'warning',
      message: `写入精确去重率过高（${snapshot.writes.rejectedDuplicates}/${snapshot.writes.attempted}）`,
      count: snapshot.writes.rejectedDuplicates,
    });
  }
  if (
    snapshot.searches.total >= 5 &&
    snapshot.searches.empty / snapshot.searches.total >= 0.8
  ) {
    alerts.push({
      code: 'HIGH_SEARCH_EMPTY_RATE',
      severity: 'warning',
      message: `记忆检索空结果率过高（${snapshot.searches.empty}/${snapshot.searches.total}）`,
      count: snapshot.searches.empty,
    });
  }
  if (
    snapshot.reads.total >= 5 &&
    snapshot.reads.misses / snapshot.reads.total >= 0.5
  ) {
    alerts.push({
      code: 'HIGH_READ_MISS_RATE',
      severity: 'warning',
      message: `记忆读取未命中率过高（${snapshot.reads.misses}/${snapshot.reads.total}）`,
      count: snapshot.reads.misses,
    });
  }
  return alerts;
}

export type MemoryObservabilityAlertSink = (
  alerts: MemoryObservabilityAlert[],
  snapshot: MemoryObservabilitySnapshot
) => void | Promise<void>;

/** GitHub #451：告警外部通知（无 sink 回退结构化日志；sink 失败不阻断主流程） */
export async function dispatchMemoryObservabilityAlerts(
  alerts: MemoryObservabilityAlert[],
  snapshot: MemoryObservabilitySnapshot,
  sink?: MemoryObservabilityAlertSink | null
): Promise<void> {
  if (alerts.length === 0) return;
  if (sink) {
    try {
      await sink(alerts, snapshot);
      return;
    } catch (err) {
      logger.warn('记忆健康告警 sink 执行失败，回退日志', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  logger.warn('记忆健康告警', {
    count: alerts.length,
    alerts: alerts.map((a) => ({
      code: a.code,
      severity: a.severity,
      message: a.message,
      count: a.count,
    })),
  });
}

function normalizeCount(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

export function normalizeObservabilitySnapshot(
  data: unknown
): MemoryObservabilitySnapshot {
  const raw =
    data && typeof data === 'object'
      ? (data as Record<string, Record<string, unknown>>)
      : {};
  const reads = raw.reads ?? {};
  const writes = raw.writes ?? {};
  const searches = raw.searches ?? {};
  const access = raw.access ?? {};
  return {
    reads: {
      total: normalizeCount(reads.total),
      hits: normalizeCount(reads.hits),
      misses: normalizeCount(reads.misses),
    },
    writes: {
      attempted: normalizeCount(writes.attempted),
      succeeded: normalizeCount(writes.succeeded),
      rejectedSecrets: normalizeCount(writes.rejectedSecrets),
      rejectedDuplicates: normalizeCount(writes.rejectedDuplicates),
    },
    searches: {
      total: normalizeCount(searches.total),
      withResults: normalizeCount(searches.withResults),
      empty: normalizeCount(searches.empty),
    },
    access: { recorded: normalizeCount(access.recorded) },
  };
}

export class MemoryObservabilityTracker {
  private state: MemoryObservabilitySnapshot = {
    reads: { total: 0, hits: 0, misses: 0 },
    writes: {
      attempted: 0,
      succeeded: 0,
      rejectedSecrets: 0,
      rejectedDuplicates: 0,
    },
    searches: { total: 0, withResults: 0, empty: 0 },
    access: { recorded: 0 },
  };

  recordRead(hit: boolean): void {
    this.state.reads.total += 1;
    if (hit) this.state.reads.hits += 1;
    else this.state.reads.misses += 1;
  }

  recordWriteAttempt(): void {
    this.state.writes.attempted += 1;
  }

  recordWriteSucceeded(): void {
    this.state.writes.succeeded += 1;
  }

  recordRejectedSecret(): void {
    this.state.writes.rejectedSecrets += 1;
  }

  recordRejectedDuplicate(): void {
    this.state.writes.rejectedDuplicates += 1;
  }

  recordSearch(resultCount: number): void {
    this.state.searches.total += 1;
    if (resultCount > 0) this.state.searches.withResults += 1;
    else this.state.searches.empty += 1;
  }

  recordAccess(count: number): void {
    if (count > 0) this.state.access.recorded += count;
  }

  snapshot(): MemoryObservabilitySnapshot {
    return {
      reads: { ...this.state.reads },
      writes: { ...this.state.writes },
      searches: { ...this.state.searches },
      access: { ...this.state.access },
    };
  }

  reset(): void {
    this.state = normalizeObservabilitySnapshot(null);
  }

  /** 从持久化数据恢复计数（null/损坏数据归一为全 0，不抛错） */
  restore(data: unknown): void {
    this.state = normalizeObservabilitySnapshot(data);
  }
}

/** 同步加载持久化 snapshot（不存在/损坏 ⇒ null，不阻断构造） */
export function loadMemoryObservabilitySnapshot(
  filePath: string
): MemoryObservabilitySnapshot | null {
  try {
    if (!existsSync(filePath)) return null;
    return normalizeObservabilitySnapshot(
      JSON.parse(readFileSync(filePath, 'utf-8'))
    );
  } catch (err) {
    logger.warn('记忆可观测快照读取失败，使用零值', {
      filePath,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 原子保存 snapshot（失败只 warn，不影响维护主流程） */
export async function saveMemoryObservabilitySnapshot(
  filePath: string,
  snapshot: MemoryObservabilitySnapshot,
  alertSink?: MemoryObservabilityAlertSink | null
): Promise<void> {
  try {
    await writeFileAtomic(
      filePath,
      JSON.stringify(snapshot, null, 2) + '\n'
    );
  } catch (err) {
    logger.warn('记忆可观测快照保存失败', {
      filePath,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const alerts = buildMemoryObservabilityAlerts(snapshot);
  if (alerts.length > 0) {
    await dispatchMemoryObservabilityAlerts(alerts, snapshot, alertSink);
  }
}
