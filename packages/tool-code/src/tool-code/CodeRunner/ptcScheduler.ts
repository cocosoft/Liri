/**
 * PTC 子调用并发调度（Phase 1）。
 *
 * 规则（方案 §4.5）：
 * - `concurrencySafe` 工具可并行，最多 `maxParallel`；
 * - 非并发安全工具**独占**（等活跃 safe 清空；期间新 safe 排队），彼此串行。
 */
export class PtcSubcallScheduler {
  private activeSafe = 0;
  private exclusiveActive = false;
  private readonly safeWaiters: Array<() => void> = [];
  private readonly exclusiveWaiters: Array<() => void> = [];

  constructor(private readonly maxParallel: number = 10) {
    this.maxParallel = Math.max(1, Math.floor(maxParallel));
  }

  async run<T>(concurrencySafe: boolean, fn: () => Promise<T>): Promise<T> {
    if (concurrencySafe) {
      await this.acquireSafe();
      try {
        return await fn();
      } finally {
        this.activeSafe -= 1;
        this.dispatch();
      }
    }
    await this.acquireExclusive();
    try {
      return await fn();
    } finally {
      this.exclusiveActive = false;
      this.dispatch();
    }
  }

  private acquireSafe(): Promise<void> {
    if (
      !this.exclusiveActive &&
      this.exclusiveWaiters.length === 0 &&
      this.activeSafe < this.maxParallel
    ) {
      this.activeSafe += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.safeWaiters.push(() => {
        this.activeSafe += 1;
        resolve();
      });
    });
  }

  private acquireExclusive(): Promise<void> {
    if (!this.exclusiveActive && this.activeSafe === 0) {
      this.exclusiveActive = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.exclusiveWaiters.push(() => {
        this.exclusiveActive = true;
        resolve();
      });
    });
  }

  private dispatch(): void {
    if (
      !this.exclusiveActive &&
      this.activeSafe === 0 &&
      this.exclusiveWaiters.length > 0
    ) {
      const next = this.exclusiveWaiters.shift();
      next?.();
      return;
    }
    while (
      !this.exclusiveActive &&
      this.exclusiveWaiters.length === 0 &&
      this.activeSafe < this.maxParallel &&
      this.safeWaiters.length > 0
    ) {
      const next = this.safeWaiters.shift();
      next?.();
    }
  }
}
