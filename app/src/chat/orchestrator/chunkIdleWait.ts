/**
 * chunk 之间的**心跳式**等待（N-12 后续，2026-11-06）
 *
 * 背景：`streamMessageFlow` 原先把 chunk 间的空闲保护写成一次 `sleep(120s)` 的静默竞速
 * ——真机停滞时这段时间既无日志也无提示，排查只能看到"什么都没发生"。
 *
 * 口径：把总预算切成 `heartbeatMs`（默认 10s）的片，每片留一条心跳（已等待/剩余），
 * 到点仍无数据则以调用方给定的文案抛错。**纯等待逻辑**（无 I/O、无日志依赖）⇒ 可单测。
 */
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { MS_PER_SECOND } from '@openliri/infra/constants';

/** 心跳间隔（10s；与 TTFB 阶段心跳同口径。用秒常量表达，避免裸数字默认值） */
export const CHUNK_IDLE_HEARTBEAT_MS = MS_PER_SECOND * 10;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export interface ChunkIdleWaitParams<T> {
  /** 正在等待的下一次读取（如 `gen.next()`） */
  next: Promise<T>;
  /** 总无数据预算（ms） */
  timeoutMs: number;
  /** 超时错误文案（错误码固定 `STREAM_IDLE_TIMEOUT`） */
  timeoutMessage: string;
  /** 每个切片的留痕回调（已等待/剩余） */
  onHeartbeat: (info: { waitedMs: number; remainingMs: number }) => void;
  /** 心跳间隔（默认 {@link CHUNK_IDLE_HEARTBEAT_MS}，单测可注入） */
  heartbeatMs?: number;
}

/**
 * 等待 `next` 完成；期间每 `heartbeatMs` 回调一次心跳，超过 `timeoutMs` 抛
 * `STREAM_IDLE_TIMEOUT`。
 */
export async function awaitNextChunkWithHeartbeat<T>(
  params: ChunkIdleWaitParams<T>
): Promise<T> {
  const { next, timeoutMs, timeoutMessage, onHeartbeat } = params;
  const heartbeatMs = params.heartbeatMs ?? CHUNK_IDLE_HEARTBEAT_MS;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      // 丢弃挂起的 next（孤儿 rejection 防护），由调用方的中断 catch 收尾
      void next.catch(() => {});
      throw new AppError(
        timeoutMessage,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'STREAM_IDLE_TIMEOUT'
      );
    }
    const raced = await Promise.race([
      next.then((value) => ({ settled: true as const, value })),
      sleep(Math.min(heartbeatMs, remainingMs)).then(() => ({
        settled: false as const,
        value: null,
      })),
    ]);
    if (raced.settled) return raced.value;
    onHeartbeat({
      waitedMs: Date.now() - startedAt,
      remainingMs: Math.max(0, deadline - Date.now()),
    });
  }
}

export interface FirstChunkWaitParams<TChunk, T> {
  /** 正在等待的**首块**读取（如 `gen.next()`） */
  next: Promise<T>;
  /** 首块总预算（ms） */
  timeoutMs: number;
  /** 每个切片要**下发**的心跳（返回值即被 yield 的 chunk；载荷由调用方决定） */
  onHeartbeat: (info: {
    elapsedMs: number;
    remainingMs: number;
    heartbeatCount: number;
  }) => TChunk;
  /** 超时错误构造（调用方可在其中留痕；返回值被抛出） */
  onTimeout: (info: { elapsedMs: number; heartbeatCount: number }) => Error;
  /** 心跳间隔（默认 {@link CHUNK_IDLE_HEARTBEAT_MS}，单测可注入） */
  heartbeatMs?: number;
  /** 计时起点（缺省为调用时刻；调用方传**请求起点**以与 TTFT 共用同一基准） */
  startedAt?: number;
}

/**
 * 等待**首块（TTFB）**；期间每 `heartbeatMs` 产出一条心跳 chunk，超过 `timeoutMs` 抛错。
 *
 * S3（2026-12-11）：原为 `streamMessageFlow` 内联的 `while (true)` 竞速 —— 与下面的
 * `awaitNextChunkWithHeartbeat` 同属「等一块 + 保活」，抽成一处后循环主函数只剩 turn 边界
 * 与 step 两个结构循环。**语义逐字未变**：仍是"每片 10s、到点先判超时、超时前落日志再抛"。
 *
 * 与 `awaitNextChunkWithHeartbeat` 的差别：本函数的心跳要**下发给前端**（chunk），
 * 因此是 async generator；chunk 载荷由 `onHeartbeat` 决定（本层不依赖会话类型）。
 */
export async function* awaitFirstChunkWithHeartbeat<TChunk, T>(
  params: FirstChunkWaitParams<TChunk, T>
): AsyncGenerator<
  TChunk,
  { result: T; elapsedMs: number; heartbeatCount: number },
  unknown
> {
  const { next, timeoutMs, onHeartbeat, onTimeout } = params;
  const heartbeatMs = params.heartbeatMs ?? CHUNK_IDLE_HEARTBEAT_MS;
  const startedAt = params.startedAt ?? Date.now();
  let heartbeatCount = 0;

  for (;;) {
    const elapsedMs = Date.now() - startedAt;
    const remainingMs = timeoutMs - elapsedMs;
    if (remainingMs < 0) {
      // 丢弃挂起的 next（孤儿 rejection 防护），由调用方的中断 catch 收尾
      void next.catch(() => {});
      throw onTimeout({ elapsedMs, heartbeatCount });
    }
    const raced = await Promise.race([
      next.then((value) => ({ settled: true as const, value })),
      sleep(heartbeatMs).then(() => ({ settled: false as const, value: null })),
    ]);
    if (raced.settled) {
      return {
        result: raced.value,
        elapsedMs: Date.now() - startedAt,
        heartbeatCount,
      };
    }
    heartbeatCount++;
    yield onHeartbeat({ elapsedMs, remainingMs, heartbeatCount });
  }
}
