/**
 * 消息归属判定与有界等待（纯函数），2026-12-01（packages 独立化 P2）
 *
 * 迁移自 `packages/service/src/execution/ownership.ts`：`packages/channels` 的 Router 需要
 * 判定与等待逻辑，而 service 已依赖 channels。两者都是**纯逻辑**（只读 `lease.isCurrent()` /
 * `lease.release()`），下沉 `shared/` 后不引入任何运行时状态或上游依赖；service 侧再导出，
 * 消费者零改动。
 */

import type {
  MainLoopAction,
  OwnershipDecision,
  OwnershipInput,
  OwnershipReason,
  SessionOwnerKind,
} from './types/ownership';

/**
 * 判定（**纯函数**、唯一实现）。
 *
 * | occupied | ownerKind  | action | reason |
 * |----------|------------|--------|--------|
 * | false    | *          | accept | session_free |
 * | true     | autonomous | queue  | owner_autonomous |
 * | true     | manual     | queue  | owner_manual |
 * | true     | none       | queue  | occupied_unknown（外部/前进程执行，不可归属） |
 */
export function resolveMessageOwnership(
  input: OwnershipInput
): OwnershipDecision {
  if (!input.occupied) return { action: 'accept', reason: 'session_free' };
  if (input.ownerKind === 'autonomous') {
    return { action: 'queue', reason: 'owner_autonomous' };
  }
  if (input.ownerKind === 'manual') {
    return { action: 'queue', reason: 'owner_manual' };
  }
  return { action: 'queue', reason: 'occupied_unknown' };
}

/** 默认等待上限（ms）：与渠道准入等待同量级 —— 超过即如实拒绝，不无限挂起 */
export const OWNERSHIP_WAIT_MS = 30_000;
/** 默认轮询间隔（ms） */
export const OWNERSHIP_POLL_MS = 100;

/** 等待所需的最小租约面（service 的 `ExecutionLease` 直接满足） */
export interface OwnershipLeaseLike {
  isCurrent(): boolean;
  release(): void;
}

export interface OwnershipWaitOptions {
  /** 总等待上限（ms；≤0 ⇒ 只尝试一次） */
  waitMs: number;
  /** 轮询间隔（ms；≤0 按 1 处理） */
  pollMs: number;
  /** 等待函数（测试注入；缺省 `setTimeout`） */
  sleep?: (ms: number) => Promise<void>;
}

export interface OwnershipWaitResult<
  L extends OwnershipLeaseLike = OwnershipLeaseLike,
> {
  /** 最终租约（`admitted=false` 时调用方应先 `release()` 再拒绝） */
  lease: L;
  /** 是否拿到所有权（true ⇒ 可以启动本轮执行） */
  admitted: boolean;
  /** 轮询次数（0 = 首次即拿到 / 首次就被别的执行持有且不等待） */
  attempts: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * **queue 判定的落地**（唯一实现）：有界等待会话所有权。
 *
 * 语义（与渠道 `EXECUTION_TWO_PHASE_CANCEL` 的准入等待**同一口径**，复用同一组参数）：
 * - 首次 `acquire()` 即 `isCurrent()` ⇒ 立即 `admitted=true`（无持有者时零开销）；
 * - 否则按 `pollMs` 轮询：每轮先 `release()` 掉排队尝试（避免堆积记录），再重新 `acquire()`；
 * - 超时仍拿不到 ⇒ `admitted=false`（调用方按既有 `SESSION_BUSY` 路径**可见地**拒绝，不静默并发）。
 *
 * @param acquire 取得租约的工厂（调用方决定 messageId / workItemId / workspaceDir）
 * @param options 等待参数（`waitMs ≤ 0` ⇒ 只尝试一次）
 * @param initial 已取得的租约（调用方通常先 `acquire()` 做判定，再交给本函数继续等待）
 */
export async function waitForOwnership<L extends OwnershipLeaseLike>(
  acquire: () => L,
  options: OwnershipWaitOptions,
  initial?: L
): Promise<OwnershipWaitResult<L>> {
  const sleep = options.sleep ?? defaultSleep;
  const pollMs = options.pollMs > 0 ? options.pollMs : 1;
  let lease = initial ?? acquire();
  if (lease.isCurrent()) return { lease, admitted: true, attempts: 0 };

  const deadline = Date.now() + Math.max(0, options.waitMs);
  let attempts = 0;
  while (Date.now() < deadline) {
    lease.release(); // 释放本次 QUEUED 尝试（避免记录堆积）
    await sleep(pollMs);
    lease = acquire();
    attempts += 1;
    if (lease.isCurrent()) return { lease, admitted: true, attempts };
  }
  return { lease, admitted: false, attempts };
}

/** 词汇表再导出（供只想从 shared 取一处的地方使用；类型仍以 `types/ownership` 为准） */
export type { MainLoopAction, OwnershipReason, SessionOwnerKind };
