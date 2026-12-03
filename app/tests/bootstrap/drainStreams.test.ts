// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 优雅退出前的在飞回复排空（2026-12-03）。
 *
 * 锁定：复用统一的有界等待语义 —— 一开始空闲直接返回、忙则轮询到空闲、
 * 到上界仍未空闲返回 timeout（调用方继续退出，不得无限挂起）、上界 0 关闭排空。
 */
import { describe, expect, it } from 'bun:test';

import { waitForStreamsIdle } from '../../src/bootstrap/drainStreams';

describe('waitForStreamsIdle', () => {
  it('上界 <= 0 ⇒ disabled（旧行为，不等待）', async () => {
    expect(await waitForStreamsIdle(() => true, { timeoutMs: 0 })).toBe(
      'disabled'
    );
    expect(await waitForStreamsIdle(() => true, { timeoutMs: -1 })).toBe(
      'disabled'
    );
  });

  it('一开始就空闲 ⇒ settled，不发生等待', async () => {
    const sleeps: number[] = [];
    const outcome = await waitForStreamsIdle(() => false, {
      timeoutMs: 1000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(outcome).toBe('settled');
    expect(sleeps).toEqual([]);
  });

  it('忙 → 空闲 ⇒ settled，按间隔轮询', async () => {
    let busyChecks = 0;
    let t = 0;
    const outcome = await waitForStreamsIdle(
      () => {
        busyChecks += 1;
        return busyChecks <= 2; // 首次 + 第一次轮询仍忙，第二次轮询转空闲
      },
      {
        timeoutMs: 1000,
        intervalMs: 250,
        sleep: async (ms) => {
          t += ms;
        },
        now: () => t,
      }
    );
    expect(outcome).toBe('settled');
    expect(busyChecks).toBe(3);
    expect(t).toBe(500);
  });

  it('一直忙 ⇒ 到上界返回 timeout（有界，不挂起）', async () => {
    let t = 0;
    const sleeps: number[] = [];
    const outcome = await waitForStreamsIdle(() => true, {
      timeoutMs: 1000,
      intervalMs: 250,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
      now: () => t,
    });
    expect(outcome).toBe('timeout');
    expect(sleeps).toEqual([250, 250, 250, 250]);
    expect(t).toBe(1000);
  });

  it('非法间隔收敛到至少 1ms（不空转）', async () => {
    let calls = 0;
    let t = 0;
    const outcome = await waitForStreamsIdle(() => true, {
      timeoutMs: 3,
      intervalMs: 0,
      sleep: async (ms) => {
        calls += 1;
        t += ms;
      },
      now: () => t,
    });
    expect(outcome).toBe('timeout');
    expect(calls).toBe(3);
  });
});
