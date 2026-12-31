// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话互斥锁获取（流式/中止重试共用，issue #2745）。
 *
 * 背景：中止后旧流的 finalize 可能仍在写 `request/end` / `turn/end`，此时直接
 * `mutex.acquire()` 会等满 `SimpleMutex` 默认 30s 才抛底层超时。这里做**有界等待**：
 * - 短时间（默认 1s）内等旧 finalize 释放锁，让“中止后立即重试”快速成功；
 * - 仍未释放 ⇒ 立即抛与非流式 P17 同口径的可读提示，不等 30s。
 *
 * 单一文案来源：非流式 `chatOrchestratorSendBase` 与流式 `stepAttempt` 共用本模块。
 */
import type { SimpleMutex } from '@openliri/kernel';
import {
  STREAM_MUTEX_POLL_MS,
  STREAM_MUTEX_WAIT_MS,
} from '@openliri/infra/constants';
import { observeSessionMutexWaitMs } from '@openliri/infra/monitoring';

export { STREAM_MUTEX_WAIT_MS };

/** 与非流式 P17 同口径的“上一条回复仍在生成中”可读错误 */
export function buildSessionBusyError(
  mutex: Pick<SimpleMutex, 'getHeldDurationMs'>
): Error {
  const heldMs =
    typeof mutex.getHeldDurationMs === 'function'
      ? mutex.getHeldDurationMs()
      : 0;
  const heldSec = Math.round(heldMs / 1000);
  return new Error(
    `上一条回复仍在生成中（已执行约 ${heldSec} 秒，可能是长任务或工具调用）。请等待其完成，或点击"停止"后再发送新消息。`
  );
}

function isMutexLocked(mutex: SimpleMutex): boolean {
  return typeof mutex.isLocked === 'function' && mutex.isLocked();
}

function isSimpleMutexTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.startsWith('SimpleMutex: acquire timeout')
  );
}

/**
 * 有界获取会话互斥锁；被占用超时后抛出可读错误（不抛底层 SimpleMutex 文案）。
 */
export async function acquireSessionMutexBounded(
  mutex: SimpleMutex,
  waitMs: number = STREAM_MUTEX_WAIT_MS
): Promise<void> {
  const startedAt = Date.now();
  try {
    const deadline = startedAt + waitMs;
    while (isMutexLocked(mutex) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, STREAM_MUTEX_POLL_MS));
    }
    if (isMutexLocked(mutex)) {
      throw buildSessionBusyError(mutex);
    }
    try {
      await mutex.acquire(Math.max(1, deadline - Date.now()));
    } catch (err) {
      if (isSimpleMutexTimeout(err)) {
        throw buildSessionBusyError(mutex);
      }
      throw err;
    }
  } finally {
    try {
      observeSessionMutexWaitMs(Date.now() - startedAt);
    } catch {
      // @ignore-catch — 观测失败不阻断会话锁获取
    }
  }
}
