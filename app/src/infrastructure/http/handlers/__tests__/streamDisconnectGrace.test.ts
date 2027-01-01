/**
 * streamDisconnectGrace 单测（Phase 0，#2826 修订）
 *
 * Phase 0 语义：
 * - `graceMs=0` 显式关闭后台继续 ⇒ 断开即中止（保持旧回滚路径）；
 * - 默认（`graceMs>0`）⇒ 断开只进入后台继续，**不再过期自动中止本轮**；
 * - 显式中止走 /stop-stream，不由传输断开决定。
 */
import { describe, expect, it } from 'bun:test';
import { CLIENT_DISCONNECT_GRACE_MS } from '@openliri/infra/constants';

import {
  createGracefulDetach,
  resolveDisconnectAction,
} from '../streamDisconnectGrace';

describe('resolveDisconnectAction', () => {
  it('默认配置启用后台继续（>0 ⇒ detach）；graceMs=0 可显式关闭（#2690）', () => {
    expect(CLIENT_DISCONNECT_GRACE_MS).toBeGreaterThan(0);
    expect(resolveDisconnectAction(CLIENT_DISCONNECT_GRACE_MS, false)).toEqual({
      kind: 'detach',
      graceMs: CLIENT_DISCONNECT_GRACE_MS,
    });
    expect(resolveDisconnectAction(0, false)).toEqual({ kind: 'abort' });
  });

  it('graceMs<0 视为关闭 ⇒ abort', () => {
    expect(resolveDisconnectAction(-1, false)).toEqual({ kind: 'abort' });
  });

  it('graceMs>0 ⇒ detach，并带上 graceMs', () => {
    expect(resolveDisconnectAction(60_000, false)).toEqual({
      kind: 'detach',
      graceMs: 60_000,
    });
  });

  it('已 detached ⇒ continue（重复触发的 close/loop 不得重复 detach）', () => {
    expect(resolveDisconnectAction(60_000, true)).toEqual({ kind: 'continue' });
    expect(resolveDisconnectAction(0, true)).toEqual({ kind: 'continue' });
  });
});

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

describe('createGracefulDetach（Phase 0：断线后后台继续，不再到期中止）', () => {
  it('grace=0 ⇒ tryDetach=false，不进入后台', () => {
    let detached = 0;
    const ctl = createGracefulDetach({
      graceMs: 0,
      sessionId: 's0',
      onDetach: () => detached++,
    });

    expect(ctl.tryDetach('close')).toBe(false);
    expect(ctl.isDetached()).toBe(false);
    expect(detached).toBe(0);
  });

  it('grace>0 ⇒ 进入后台一次（重复触发幂等），过了原宽限时间也不中止', async () => {
    let detached = 0;
    const ctl = createGracefulDetach({
      graceMs: 20,
      sessionId: 's1',
      onDetach: () => detached++,
    });

    expect(ctl.tryDetach('close')).toBe(true);
    expect(ctl.isDetached()).toBe(true);
    // 循环内重复发现 destroyed ⇒ 只算一次 detach
    expect(ctl.tryDetach('loop')).toBe(true);
    expect(detached).toBe(1);

    // Phase 0：超过原 30s/宽限窗口后仍保持后台继续（不再 onAbort）
    await sleep(45);
    expect(ctl.isDetached()).toBe(true);
    expect(ctl.tryDetach('loop')).toBe(true);
  });

  it('finish() 后 tryDetach 视为无需处理', () => {
    const ctl = createGracefulDetach({
      graceMs: 20,
      sessionId: 's3',
    });

    ctl.tryDetach('close');
    ctl.finish();
    // 已收尾后的 close 不得重新进入后台/中止
    expect(ctl.tryDetach('close')).toBe(true);
  });
});
