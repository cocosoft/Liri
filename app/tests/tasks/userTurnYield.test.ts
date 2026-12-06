// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P0-A 残留（2026-12-07，会话 `session_mxbt7dyl9a56812e89`）：
 * 计划批次边界**让位用户回合**。
 *
 * 真机：计划在回合结束后自主执行，用户发新消息时仍在跑并抢同一会话上下文。
 * 现口径：同会话有用户回合在飞时，计划在批次/步骤边界等待（不中止、不改计划状态），
 * 回合结束后自动继续；任务中止则立即停止等待。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import {
  setSessionTurnPort,
  yieldBatchToUserTurn,
} from '../../src/tasks/lro/executeRoundGuards';

afterEach(() => {
  setSessionTurnPort(undefined);
});

describe('yieldBatchToUserTurn', () => {
  it('未注册端口 ⇒ 不让位（no-op）', async () => {
    expect(await yieldBatchToUserTurn(() => false, 's1')).toBe(false);
  });

  it('无会话 id ⇒ 不让位', async () => {
    setSessionTurnPort({ isTurnActive: () => true });
    expect(await yieldBatchToUserTurn(() => false, null)).toBe(false);
  });

  it('没有用户回合 ⇒ 立即继续', async () => {
    setSessionTurnPort({ isTurnActive: () => false });
    expect(await yieldBatchToUserTurn(() => false, 's1')).toBe(false);
  });

  it('用户回合结束后自动继续（等待期间不中止）', async () => {
    let active = true;
    let checks = 0;
    setSessionTurnPort({
      isTurnActive: () => {
        checks += 1;
        return active;
      },
    });
    const pending = yieldBatchToUserTurn(() => false, 's1', {
      pollMs: 1,
      maxWaitMs: 50,
    });
    // 模拟用户回合在若干次轮询后结束
    setTimeout(() => {
      active = false;
    }, 5);
    expect(await pending).toBe(false);
    expect(checks).toBeGreaterThan(1);
  });

  it('等待期间任务中止 ⇒ 立即返回 true（调用方停止）', async () => {
    let aborted = false;
    setSessionTurnPort({ isTurnActive: () => true });
    const pending = yieldBatchToUserTurn(() => aborted, 's1', {
      pollMs: 1,
      maxWaitMs: 100,
    });
    setTimeout(() => {
      aborted = true;
    }, 5);
    expect(await pending).toBe(true);
  });

  it('让位超时 ⇒ 恢复推进（避免任务永久阻塞）', async () => {
    setSessionTurnPort({ isTurnActive: () => true });
    expect(
      await yieldBatchToUserTurn(() => false, 's1', {
        pollMs: 2,
        maxWaitMs: 10,
      })
    ).toBe(false);
  });

  it('进入前已中止 ⇒ 不等待', async () => {
    let checks = 0;
    setSessionTurnPort({
      isTurnActive: () => {
        checks += 1;
        return true;
      },
    });
    expect(await yieldBatchToUserTurn(() => true, 's1')).toBe(true);
    expect(checks).toBe(0);
  });
});
