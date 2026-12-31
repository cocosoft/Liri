/**
 * attach 回放更新的批处理调度器（#2785 / Task 5）。
 *
 * 背景：`attachStreamImpl` 此前对每个回放 chunk 同步 `set({ messages })`；
 * 高频回放（数千帧）与 React 订阅更新叠加会触发
 * `Maximum update depth exceeded`。这里把 chunk 聚合成小批次，每 16ms 最多刷新一次；
 * `flushNow` 保证错误/完成/早退前已到达内容先落界面。
 */
export interface ReplayUpdateBatcherOptions {
  /** 合并窗口（默认 16ms，约一帧） */
  flushIntervalMs?: number;
  /** 可注入定时器（单测用）；返回取消函数 */
  schedule?: (cb: () => void, ms: number) => () => void;
}

export const REPLAY_UPDATE_FLUSH_INTERVAL_MS = 16;

type CancelScheduled = () => void;

export class ReplayUpdateBatcher<T> {
  private queue: T[] = [];
  private cancelScheduled: CancelScheduled | null = null;
  private disposed = false;
  private readonly flushIntervalMs: number;
  private readonly schedule: (
    cb: () => void,
    ms: number,
  ) => CancelScheduled;

  constructor(
    private readonly flush: (items: T[]) => void,
    options: ReplayUpdateBatcherOptions = {},
  ) {
    this.flushIntervalMs = Math.max(
      1,
      options.flushIntervalMs ?? REPLAY_UPDATE_FLUSH_INTERVAL_MS,
    );
    this.schedule =
      options.schedule ??
      ((cb, ms) => {
        const timer = setTimeout(cb, ms);
        return () => clearTimeout(timer);
      });
  }

  push(item: T): void {
    if (this.disposed) return;
    this.queue.push(item);
    if (this.cancelScheduled) return;
    this.cancelScheduled = this.schedule(() => {
      this.cancelScheduled = null;
      this.flushPending();
    }, this.flushIntervalMs);
  }

  flushNow(): void {
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = null;
    }
    this.flushPending();
  }

  dispose(): void {
    this.disposed = true;
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = null;
    }
    this.queue.length = 0;
  }

  private flushPending(): void {
    if (this.queue.length === 0) return;
    const items = this.queue;
    this.queue = [];
    this.flush(items);
  }
}
