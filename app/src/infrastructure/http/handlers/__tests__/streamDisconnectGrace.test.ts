/**
 * streamDisconnectGrace 单测（2026-11-18，Spec `.trae/specs/stream-attach-grace.md` §9）
 *
 * 这段判定决定"本轮还活不活"，必须锁死两个方向：
 * ① `graceMs=0` 显式关闭 ⇒ 断开即中止；默认配置（>0）⇒ 进入 detach/后台继续（#2690）；
 * ② 宽限到期 ⇒ **只有无人接管**才中止（有人看着不得误杀）。
 */
import { describe, expect, it } from 'bun:test';
import { CLIENT_DISCONNECT_GRACE_MS } from '@openliri/infra/constants';

import {
  clearGraceDeadlineOnAttach,
  createGracefulDetach,
  getGraceRemainingMs,
  resolveDisconnectAction,
  shouldAbortWhenGraceExpires,
} from '../streamDisconnectGrace';

describe('resolveDisconnectAction', () => {
  it('默认配置启用有限宽限（>0 ⇒ detach）；graceMs=0 可显式关闭（#2690）', () => {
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

  it('graceMs>0 ⇒ detach，并带上宽限期', () => {
    expect(resolveDisconnectAction(60_000, false)).toEqual({
      kind: 'detach',
      graceMs: 60_000,
    });
  });

  it('已 detached ⇒ continue（重复触发的 close/loop 不得重复 arm）', () => {
    expect(resolveDisconnectAction(60_000, true)).toEqual({ kind: 'continue' });
    expect(resolveDisconnectAction(0, true)).toEqual({ kind: 'continue' });
  });
});

describe('shouldAbortWhenGraceExpires', () => {
  it('无人接管 ⇒ 中止（不留孤儿运行）', () => {
    expect(shouldAbortWhenGraceExpires(false)).toBe(true);
  });

  it('已有订阅者 ⇒ 不中止（有人在看，按正常流式处理）', () => {
    expect(shouldAbortWhenGraceExpires(true)).toBe(false);
  });
});

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

describe('createGracefulDetach（主链路与续跑流共用的控制器）', () => {
  it('grace=0 ⇒ tryDetach=false，不进入后台、不 arm 定时器', async () => {
    let detached = 0;
    let aborted = 0;
    const ctl = createGracefulDetach({
      graceMs: 0,
      sessionId: 's0',
      onDetach: () => detached++,
      onAbort: () => aborted++,
      hasSubscribers: () => false,
    });

    expect(ctl.tryDetach('close')).toBe(false);
    expect(ctl.isDetached()).toBe(false);
    await sleep(20);
    expect(detached).toBe(0);
    expect(aborted).toBe(0);
  });

  it('grace>0 ⇒ 进入后台一次（重复触发幂等），到期无人接入 ⇒ onAbort', async () => {
    let detached = 0;
    let aborted = 0;
    const ctl = createGracefulDetach({
      graceMs: 20,
      sessionId: 's1',
      onDetach: () => detached++,
      onAbort: () => aborted++,
      hasSubscribers: () => false,
    });

    expect(ctl.tryDetach('close')).toBe(true);
    expect(ctl.isDetached()).toBe(true);
    // 循环内重复发现 destroyed ⇒ 只算一次 detach、不重复 arm
    expect(ctl.tryDetach('loop')).toBe(true);
    expect(detached).toBe(1);

    await sleep(45);
    expect(aborted).toBe(1);
  });

  it('到期前有 attach 订阅者 ⇒ 不中止本轮', async () => {
    let aborted = 0;
    const ctl = createGracefulDetach({
      graceMs: 20,
      sessionId: 's2',
      onAbort: () => aborted++,
      hasSubscribers: () => true,
    });

    ctl.tryDetach('close');
    await sleep(45);
    expect(aborted).toBe(0);
    expect(ctl.isDetached()).toBe(true);
  });

  it('finish() ⇒ 清定时器（不再中止），且之后的 tryDetach 视为无需处理', async () => {
    let aborted = 0;
    const ctl = createGracefulDetach({
      graceMs: 20,
      sessionId: 's3',
      onAbort: () => aborted++,
      hasSubscribers: () => false,
    });

    ctl.tryDetach('close');
    ctl.finish();
    await sleep(45);
    expect(aborted).toBe(0);
    // 已收尾后的 close 不得 arm 宽限
    expect(ctl.tryDetach('close')).toBe(true);
  });
});

describe('getGraceRemainingMs（#2748 建议 2：宽限期倒计时数据）', () => {
  it('detach 后可见剩余毫秒；finish() 清除登记', () => {
    const ctl = createGracefulDetach({
      graceMs: 30_000,
      sessionId: 's-deadline-1',
      onAbort: () => {},
      hasSubscribers: () => false,
    });
    expect(getGraceRemainingMs('s-deadline-1')).toBeUndefined();
    ctl.tryDetach('close');
    const remaining = getGraceRemainingMs('s-deadline-1') ?? 0;
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(30_000);
    ctl.finish();
    expect(getGraceRemainingMs('s-deadline-1')).toBeUndefined();
  });

  it('到期无人接入 ⇒ 中止并清除登记', async () => {
    const ctl = createGracefulDetach({
      graceMs: 20,
      sessionId: 's-deadline-2',
      onAbort: () => {},
      hasSubscribers: () => false,
    });
    ctl.tryDetach('close');
    expect(getGraceRemainingMs('s-deadline-2')).toBeGreaterThan(0);
    await sleep(45);
    expect(getGraceRemainingMs('s-deadline-2')).toBeUndefined();
  });

  it('到期前有订阅者接管 ⇒ 不中止且清除登记', async () => {
    const ctl = createGracefulDetach({
      graceMs: 20,
      sessionId: 's-deadline-3',
      onAbort: () => {},
      hasSubscribers: () => true,
    });
    ctl.tryDetach('close');
    expect(getGraceRemainingMs('s-deadline-3')).toBeGreaterThan(0);
    await sleep(45);
    expect(getGraceRemainingMs('s-deadline-3')).toBeUndefined();
  });

  it('attach 成功接入 ⇒ 立即清除宽限倒计时登记（状态与订阅同源）', () => {
    const ctl = createGracefulDetach({
      graceMs: 30_000,
      sessionId: 's-deadline-attach',
      onAbort: () => {},
      hasSubscribers: () => true,
    });
    ctl.tryDetach('close');
    expect(getGraceRemainingMs('s-deadline-attach')).toBeGreaterThan(0);
    clearGraceDeadlineOnAttach('s-deadline-attach');
    expect(getGraceRemainingMs('s-deadline-attach')).toBeUndefined();
    ctl.finish();
  });

  it('attach 后订阅者离开 ⇒ 取消旧定时器，重新进入后台时获得新的宽限窗口', async () => {
    let subscribers = true;
    let aborted = 0;
    const ctl = createGracefulDetach({
      graceMs: 200,
      sessionId: 's-attach-cycle',
      onAbort: () => aborted++,
      hasSubscribers: () => subscribers,
    });
    ctl.tryDetach('close');
    clearGraceDeadlineOnAttach('s-attach-cycle');
    subscribers = false;
    // 原定时器若未取消会在 t=200ms 提前 abort；新窗口应从本次 tryDetach 起重新计 200ms
    await sleep(50);
    ctl.tryDetach('loop');
    await sleep(170); // t≈220ms：旧定时器已过期，新窗口尚未过期（t≈250ms）
    expect(aborted).toBe(0);
    await sleep(60); // t≈280ms：新窗口过期
    expect(aborted).toBe(1);
    ctl.finish();
  });
});
