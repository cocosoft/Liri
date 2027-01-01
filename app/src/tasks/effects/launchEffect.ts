/**
 * O1-3：launch effect 幂等闸门（长任务自动升级 / 重启后同请求不重复启动）。
 *
 * 语义与 EffectQueue 其他类别一致：先落盘后执行；同 `(kind='launch', key)` 已存在
 * （任意状态：pending/attempting/settled/failed）⇒ 不重复启动（at-most-once）。
 * 队列不可用（DB 异常）时 fail-open 回落既有进程内闸门，避免因观测/队列故障阻断编排。
 */
import { getLogger } from '@openliri/infra/monitoring';

import { EffectQueue } from './EffectQueue';
import type { ClaimedEffect } from './types';
import { EFFECT_OUTCOME_DONE } from './types';

const logger = getLogger('effects:launch');

export const LAUNCH_EFFECT_KIND = 'launch' as const;

let queue: EffectQueue | null = null;

function getQueue(): EffectQueue {
  queue ??= new EffectQueue();
  return queue;
}

/** 测试用：注入队列 / 复位单例 */
export function setLaunchEffectQueueForTest(injected: EffectQueue | null): void {
  queue = injected;
}

export interface LaunchEffectClaim {
  key: string;
  claimed: boolean;
  /** 0 = 队列不可用（fail-open，跳过落盘闸门） */
  generation: number;
}

/**
 * 尝试领取一次 launch effect。已存在同 key 记录（任意状态）⇒ `claimed:false`。
 * 队列失败 ⇒ fail-open (`claimed:true, generation:0`)。
 */
export async function claimLaunchEffect(input: {
  sessionId: string;
  requestKey: string;
  payload?: Record<string, unknown>;
  now?: number;
}): Promise<LaunchEffectClaim> {
  const key = `${input.sessionId}:${input.requestKey}`;
  try {
    const q = getQueue();
    const now = input.now ?? Date.now();
    const res = await q.enqueueIdempotent(
      LAUNCH_EFFECT_KIND,
      key,
      input.payload ?? {},
      { now }
    );
    if (!res.created) {
      return { key, claimed: false, generation: res.generation };
    }
    const claim = await q.claimOne(LAUNCH_EFFECT_KIND, key, now);
    return {
      key,
      claimed: claim.claimed,
      generation: claim.generation ?? res.generation,
    };
  } catch (err) {
    logger.warn('launch:effect_claim_failed', {
      sessionId: input.sessionId,
      error: String(err),
    });
    return { key, claimed: true, generation: 0 };
  }
}

/** 结算一次已领取 launch effect（尝试已发起 ⇒ done；不自动重投避免重复启动） */
export async function settleLaunchEffect(
  claim: LaunchEffectClaim,
  now: number = Date.now()
): Promise<void> {
  if (!claim.claimed || claim.generation <= 0) return;
  try {
    await getQueue().settle(
      LAUNCH_EFFECT_KIND,
      claim.key,
      claim.generation,
      { kind: EFFECT_OUTCOME_DONE },
      now
    );
  } catch (err) {
    logger.warn('launch:effect_settle_failed', {
      key: claim.key,
      error: String(err),
    });
  }
}

/** 供测试断言（返回 pending/attempting/settled/failed 条目） */
export async function getLaunchEffect(
  sessionId: string,
  requestKey: string
): Promise<ClaimedEffect | undefined> {
  try {
    const entry = await getQueue().get(
      LAUNCH_EFFECT_KIND,
      `${sessionId}:${requestKey}`
    );
    return entry as ClaimedEffect | undefined;
  } catch {
    // @ignore-catch — 测试/审计读取失败不抛出
    return undefined;
  }
}
