/**
 * 阶段 P2/P3（2026-12-22）：旧执行链 ScopedStreamAppend 到新内核运行时的写入适配。
 *
 * - 保留既有执行代次校验语义：旧作用域提交返回 `STALE_EXECUTION_COMMIT` 且不落盘；
 * - 将 LiriEvent 映射为新内核 `SessionEventInput`（seq/sessionId 由内核分配）；
 * - 不变量/作用域/耐久屏障拒绝如实返回 ok:false 与原因。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { KernelSessionRuntime } from '@modules/session';
import {
  KERNEL_METRIC,
  kernelMetrics,
} from '@modules/session/kernel/SessionKernelMetrics';
import {
  assertScopeCurrent,
  getActiveExecutionScope,
  StaleExecutionScopeError,
  type ScopedStreamAppend,
  type ScopedStreamAppendOptions,
} from './sessionExecutionScope';

const logger = getLogger('chat:kernelStreamAppend');

export const KERNEL_DURABILITY_BARRIER_FAILED =
  'DURABILITY_BARRIER_FAILED' as const;

/**
 * 状态迁移边界事件：写成功不等于耐久，必须在继续执行前 flush 落盘。
 * 与 DSH「append best-effort，flush 才是 durability barrier」及
 * `criticalEventBarrier.ts` 的关键事件集合保持一致。
 */
const KERNEL_DURABLE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'turn/start',
  'turn/end',
  'session/suspension',
]);

type KernelEventInput = Parameters<KernelSessionRuntime['append']>[1];

/** 显式耐久屏障：把内核已 append 的事件 flush 到持久层（失败向上抛，由调用方 fail-closed） */
export async function flushKernelDurability(
  runtime: KernelSessionRuntime,
  sessionId: string
): Promise<void> {
  await runtime.flush(sessionId);
}

export interface CreateKernelStreamAppendOptions {
  routeOptions?:
    | { isNewSession?: boolean }
    | ((sessionId: string) => { isNewSession?: boolean });
}

export function createKernelStreamAppend(
  runtime: KernelSessionRuntime,
  options: CreateKernelStreamAppendOptions = {}
): ScopedStreamAppend {
  const append: ScopedStreamAppend = async (
    sessionId: string,
    event,
    appendOptions?: ScopedStreamAppendOptions
  ) => {
    const scope =
      appendOptions?.executionScope ?? getActiveExecutionScope(sessionId);
    if (scope) {
      try {
        assertScopeCurrent(scope);
      } catch (err) {
        if (err instanceof StaleExecutionScopeError) {
          return { ok: false, reason: 'STALE_EXECUTION_COMMIT', tailSeq: 0 };
        }
        throw err;
      }
    }

    const input = {
      type: event.type,
      time: event.time,
      data: event.data,
      ...(event.schemaVersion !== undefined
        ? { schemaVersion: event.schemaVersion }
        : {}),
      ...(event.sourceEventSeqs !== undefined
        ? { sourceEventSeqs: event.sourceEventSeqs }
        : {}),
    } as KernelEventInput;

    const result = await runtime.append(sessionId, input);
    if (!result.ok) {
      const failure = {
        ok: false,
        tailSeq: 0,
        ...(result.message ? { message: result.message } : {}),
        ...(result.violation ? { violation: result.violation } : {}),
      };
      // 新内核把「重复 turn/end」判为不变量违规；对调用方保持既有幂等语义
      // （duplicate-turn-end），同时保留结构化 violation 供诊断日志留痕。
      if (
        event.type === 'turn/end' &&
        result.code === 'SESSION_INVARIANT_VIOLATION' &&
        result.violation?.code === 'ILLEGAL_TRANSITION' &&
        result.violation.detail?.['reason'] === 'turn/end without open turn'
      ) {
        return { ...failure, reason: 'duplicate-turn-end' };
      }
      return { ...failure, reason: result.code };
    }
    if (KERNEL_DURABLE_EVENT_TYPES.has(event.type)) {
      try {
        await runtime.flush(sessionId);
      } catch (error) {
        kernelMetrics.inc(KERNEL_METRIC.durabilityFlushFailed);
        logger.warning('新内核关键事件持久化屏障失败', {
          sessionId,
          eventType: event.type,
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          ok: false,
          reason: KERNEL_DURABILITY_BARRIER_FAILED,
          tailSeq: 0,
        };
      }
    }
    return { ok: true, tailSeq: result.seq };
  };
  return append;
}
