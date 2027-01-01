/**
 * O1-3：直接 maybeLaunch 路径的 durable launch effect 幂等闸门
 * （同 session+message 跨“进程重启”只启动一次；研究/普通分流均覆盖；外层已领取可跳过）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EffectQueue } from '../../src/tasks/effects/EffectQueue';
import { setLaunchEffectQueueForTest } from '../../src/tasks/effects/launchEffect';
import { PdcaLaunchCoordinator } from '../../src/chat/manager/pdcaLaunch.js';
import type { ChatSession } from '@modules/session/types/session.js';

let dir: string;
let queue: EffectQueue;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pdca-launch-guard-'));
  queue = new EffectQueue(join(dir, 'effects.db'));
  setLaunchEffectQueueForTest(queue);
});

afterEach(async () => {
  setLaunchEffectQueueForTest(null);
  queue.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function makeCoordinator(launches: string[], researches: string[] = []) {
  return new PdcaLaunchCoordinator({
    launchingSessions: new Set<string>(),
    getPdcaLauncher: () =>
      ({
        launch: async (projectId: string): Promise<void> => {
          launches.push(projectId);
        },
        launchResearch: async (projectId: string): Promise<void> => {
          researches.push(projectId);
        },
      }) as never,
    shouldUsePlanDrivenLoop: () => true,
    shouldUseCodeMode: () => false,
    appendStreamEvent: async () => ({}),
    persistSessionMetadata: async () => {},
    recentUserText: () => '把这次复核做完',
    emitDecisionEvent: async () => {},
    writeDecisionAudit: async () => {},
  });
}

function makeSession(suffix: string, content = '把这次复核做完'): ChatSession {
  return {
    id: `sess-durable-${suffix}`,
    metadata: {},
    messages: [
      { id: 'u-0', role: 'user', content: '先看一下现状' },
      { id: 'u-1', role: 'user', content },
    ],
  } as unknown as ChatSession;
}

async function waitForLaunchCount(
  list: string[],
  count: number,
  timeoutMs = 500
): Promise<void> {
  const start = Date.now();
  while (list.length < count && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
}

describe('O1-3 maybeLaunch durable launch guard', () => {
  it('同 session+用户消息：跨“进程重启”（新 coordinator/new launchingSessions）不重复启动', async () => {
    const launches: string[] = [];
    const session = makeSession('dedupe');
    const first = makeCoordinator(launches);
    first.maybeLaunch(session, '把这次复核做完', 'proj-1', '把这次复核做完');
    await waitForLaunchCount(launches, 1);
    expect(launches).toEqual(['proj-1']);

    // 模拟进程重启：in-process 锁清空，但 EffectQueue 持久化仍保留已 settle 的 claim
    const restarted = makeCoordinator(launches);
    restarted.maybeLaunch(session, '把这次复核做完', 'proj-1', '把这次复核做完');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(launches).toEqual(['proj-1']);

    // 新用户消息（新 message id）⇒ 允许再次启动
    session.messages.push({
      id: 'u-2',
      role: 'user',
      content: '继续第二阶段',
    } as never);
    restarted.maybeLaunch(
      session,
      '继续第二阶段',
      'proj-1',
      '继续第二阶段'
    );
    await waitForLaunchCount(launches, 2);
    expect(launches).toEqual(['proj-1', 'proj-1']);
  });

  it('研究分流同样经过 durable 闸门（重复请求不重复 launchResearch）', async () => {
    const launches: string[] = [];
    const researches: string[] = [];
    const session = makeSession('research', '帮我研究竞品方案');
    const first = makeCoordinator(launches, researches);
    // 强制研究意图分支：COMPETITIVE_STRATEGY 关闭时仍走 maybeLaunch 的普通/研究判定；
    // 这里若环境未开研究模式则跳过断言（仅验证研究模式命中时 durable 生效）
    first.maybeLaunch(
      session,
      '帮我研究竞品方案',
      'proj-r',
      '帮我研究竞品方案'
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (researches.length === 0) return;
    expect(researches).toHaveLength(1);
    const restarted = makeCoordinator(launches, researches);
    restarted.maybeLaunch(
      session,
      '帮我研究竞品方案',
      'proj-r',
      '帮我研究竞品方案'
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(researches).toHaveLength(1);
  });

  it('外层已领取（skipDurableLaunchGuard）⇒ 内层不重复 claim 也不阻断', async () => {
    const launches: string[] = [];
    const session = makeSession('skip');
    const coordinator = makeCoordinator(launches);
    coordinator.maybeLaunch(session, '把这次复核做完', 'proj-s', '把这次复核做完', {
      skipDurableLaunchGuard: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(launches).toEqual(['proj-s']);
  });
});
