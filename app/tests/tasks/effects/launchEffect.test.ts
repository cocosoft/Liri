/**
 * O1-3：launch effect 幂等闸门（长任务自动升级 / 重启恢复同请求不重复启动）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EffectQueue } from '../../../src/tasks/effects/EffectQueue';
import {
  LAUNCH_EFFECT_KIND,
  claimLaunchEffect,
  getLaunchEffect,
  setLaunchEffectQueueForTest,
  settleLaunchEffect,
} from '../../../src/tasks/effects/launchEffect';
import { EFFECT_STATUS_SETTLED } from '../../../src/tasks/effects/types';

let dir: string;
let queue: EffectQueue;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'launch-effect-'));
  queue = new EffectQueue(join(dir, 'effects.db'));
  setLaunchEffectQueueForTest(queue);
});

afterEach(async () => {
  setLaunchEffectQueueForTest(null);
  queue.close();
  // Windows sqlite 关闭为异步回调 ⇒ 等一拍再删目录（避免偶发 EBUSY）
  await new Promise((resolve) => setTimeout(resolve, 50));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('O1-3 launch effect 幂等闸门', () => {
  it('同 session+requestKey 只允许一次；结算后重复请求仍被拒绝', async () => {
    const first = await claimLaunchEffect({
      sessionId: 'sess-1',
      requestKey: 'msg-1',
      payload: { source: 'long_task' },
    });
    expect(first.claimed).toBe(true);
    expect(first.generation).toBeGreaterThan(0);

    await settleLaunchEffect(first, 1_000);
    const entry = await getLaunchEffect('sess-1', 'msg-1');
    expect(entry?.status).toBe(EFFECT_STATUS_SETTLED);
    expect(entry?.kind).toBe(LAUNCH_EFFECT_KIND);

    // 模拟跨重启/重复触发：同 key 已存在（settled）⇒ 不再放行
    const duplicate = await claimLaunchEffect({
      sessionId: 'sess-1',
      requestKey: 'msg-1',
      payload: { source: 'long_task' },
    });
    expect(duplicate.claimed).toBe(false);
    expect(duplicate.generation).toBe(first.generation);
  });

  it('不同 session / 不同消息互不阻塞', async () => {
    const a = await claimLaunchEffect({
      sessionId: 'sess-a',
      requestKey: 'msg-1',
    });
    const b = await claimLaunchEffect({
      sessionId: 'sess-a',
      requestKey: 'msg-2',
    });
    const c = await claimLaunchEffect({
      sessionId: 'sess-b',
      requestKey: 'msg-1',
    });
    expect(a.claimed).toBe(true);
    expect(b.claimed).toBe(true);
    expect(c.claimed).toBe(true);
  });

  it('未结算（进程崩溃遗留 pending/attempting）⇒ 重复请求仍被拒绝（at-most-once）', async () => {
    const first = await claimLaunchEffect({
      sessionId: 'sess-crash',
      requestKey: 'msg-1',
    });
    expect(first.claimed).toBe(true);
    // 不调用 settleLaunchEffect，模拟崩溃
    const again = await claimLaunchEffect({
      sessionId: 'sess-crash',
      requestKey: 'msg-1',
    });
    expect(again.claimed).toBe(false);
  });

  it('EffectQueue 不可用 ⇒ fail-open（claimed:true, generation:0，不阻断编排）', async () => {
    const broken = {
      enqueueIdempotent: async () => {
        throw new Error('db down');
      },
    } as unknown as EffectQueue;
    setLaunchEffectQueueForTest(broken);
    const res = await claimLaunchEffect({
      sessionId: 'sess-broken',
      requestKey: 'msg-1',
    });
    expect(res).toEqual({
      key: 'sess-broken:msg-1',
      claimed: true,
      generation: 0,
    });
  });
});
