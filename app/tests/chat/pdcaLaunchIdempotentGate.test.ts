// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-11（S1，`.trae/specs/pdca-orchestration-contract-convergence.md` §S1）：
 * **编排启动的唯一门** —— 并发锁 + 请求幂等。
 *
 * 现场（`session_mxhtsz9ea02caf5fca`）：同一提问被自动接管 4 次，同一 `planId` 写入 4 份
 * 步骤清单与 4 条快照 ⇒ 同一提问下多出多张任务卡与多串输出。
 *
 * 本文件锁定四件事：
 *  1. `maybeLaunch`：同一会话同一用户消息第二次 ⇒ 不再启动；
 *  2. `maybeLaunch`：用户发出新消息 ⇒ 仍可启动；
 *  3. `resumePlan`：同一 planId 可**重复**续跑（审批后 / 崩溃恢复本来就要多次续跑，不做请求幂等）；
 *  4. 并发锁：上一轮启动在途时，另一请求不得并发启动。
 */
import { describe, expect, it } from 'bun:test';
import {
  PdcaLaunchCoordinator,
  type PdcaLaunchDeps,
} from '../../src/chat/manager/pdcaLaunch';
import type { PdcaLauncher } from '../../src/chat/launchers/PdcaLauncher';
import type { ChatSession } from '@modules/session/types/session.js';

let sessionSeq = 0;
function makeSession(): ChatSession {
  return {
    id: `sess-gate-${++sessionSeq}`,
    metadata: {},
    messages: [{ id: 'u-1', role: 'user', content: '把这次复核做完' }],
  } as unknown as ChatSession;
}

/** `launch` 计数 + 可选"挂起不返回"（并发锁用例） */
function makeLauncher(
  calls: string[],
  opts?: { hang?: boolean }
): PdcaLauncher {
  return {
    launch: async (projectId: string, description: string): Promise<void> => {
      calls.push(`${projectId}:${description.slice(0, 4)}`);
      if (opts?.hang) await new Promise(() => {});
    },
    launchResearch: async (): Promise<void> => {},
  } as unknown as PdcaLauncher;
}

function makeDeps(calls: string[], opts?: { hang?: boolean }): PdcaLaunchDeps {
  return {
    launchingSessions: new Set<string>(),
    getPdcaLauncher: () => makeLauncher(calls, opts),
    shouldUsePlanDrivenLoop: () => true,
    shouldUseCodeMode: () => false,
    appendStreamEvent: async () => ({}),
    persistSessionMetadata: async () => {},
    recentUserText: () => '把这次复核做完',
    // 决策轨迹旁路：不触真实广播 / 审计库
    emitDecisionEvent: async () => {},
    writeDecisionAudit: async () => {},
  };
}

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

async function waitForCalls(calls: string[], n: number): Promise<void> {
  const start = Date.now();
  while (calls.length < n && Date.now() - start < 500) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
}

describe('maybeLaunch：同一请求只放行一次（S1 唯一门）', () => {
  it('同一用户消息重复启动 ⇒ 第二次被拦（不产生第二张卡/第二份项目）', async () => {
    const calls: string[] = [];
    const coordinator = new PdcaLaunchCoordinator(makeDeps(calls));
    const session = makeSession();

    coordinator.maybeLaunch(session, '复核结论', 'proj-1', '把这次复核做完');
    await waitForCalls(calls, 1);
    coordinator.maybeLaunch(session, '复核结论', 'proj-1', '把这次复核做完');
    await flush();

    expect(calls).toHaveLength(1);
  });

  it('用户发出新消息 ⇒ 新请求仍可启动', async () => {
    const calls: string[] = [];
    const coordinator = new PdcaLaunchCoordinator(makeDeps(calls));
    const session = makeSession();

    coordinator.maybeLaunch(session, '复核结论', 'proj-1', '把这次复核做完');
    await waitForCalls(calls, 1);
    session.messages.push({
      id: 'u-2',
      role: 'user',
      content: '继续把剩下的两步做完',
    } as never);
    coordinator.maybeLaunch(
      session,
      '复核结论',
      'proj-1',
      '继续把剩下的两步做完'
    );
    await waitForCalls(calls, 2);

    expect(calls).toHaveLength(2);
  });

  it('上一轮启动在途 ⇒ 另一请求不得并发启动（并发锁）', async () => {
    const calls: string[] = [];
    const coordinator = new PdcaLaunchCoordinator(
      makeDeps(calls, { hang: true })
    );
    const session = makeSession();

    coordinator.maybeLaunch(session, '复核结论', 'proj-1', '把这次复核做完');
    session.messages.push({
      id: 'u-2',
      role: 'user',
      content: '另一个请求',
    } as never);
    coordinator.maybeLaunch(session, '复核结论', 'proj-1', '另一个请求');
    await waitForCalls(calls, 1);

    expect(calls).toHaveLength(1);
  });
});

describe('resumePlan：审批后/恢复可重复续跑（不做请求幂等）', () => {
  it('同一 planId 连续两次续跑 ⇒ 都放行', async () => {
    const calls: string[] = [];
    const coordinator = new PdcaLaunchCoordinator(makeDeps(calls));

    expect(
      coordinator.resumePlan({
        sessionId: 'sess-gate',
        planId: 'plan-1',
        description: '复核结论',
      })
    ).toBe(true);
    await flush();
    expect(
      coordinator.resumePlan({
        sessionId: 'sess-gate',
        planId: 'plan-1',
        description: '复核结论',
      })
    ).toBe(true);
    await flush();

    expect(calls).toHaveLength(2);
  });
});
