/**
 * 记忆可观测指标（GitHub #356，对标 Codex memory observability）。
 * 纯内存计数，snapshot 返回深拷贝；进程重启归零（不承载审计持久化语义）。
 */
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
    this.state = {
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
  }
}
