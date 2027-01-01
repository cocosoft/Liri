// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-11（真机 `session_mxhtsz9ea02caf5fca`）：**同一用户请求只自动接管一次**。
 *
 * 现场：同一条提问在 4 分钟内被长任务信号自动接管 4 次 —— 同一个 `planId` 先后写入 4 份
 * 不同步骤清单、4 条 `assistant/pdca_workflow` 快照 ⇒ 聊天流里同一提问下多出多张
 * 「任务分解」卡与多串输出，用户读作"AI 返回了两个"。
 *
 * 本文件锁定：
 *  1. `lastUserMessageId`：幂等键取**持久化消息 id**（不依赖用户可见文案）；
 *  2. `onLongTaskSignal`：同一用户消息第二次信号 ⇒ 不再接管；新用户消息 ⇒ 允许再接管。
 *
 * 记账点在唯一门 `_acquireLaunch`（S1），本文件按真实链路驱动到 `maybeLaunch`；
 * 只把文件系统副作用（自动建项目）替换为固定项目 id。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { configManager } from '@openliri/infra/config';
import {
  PdcaLaunchCoordinator,
  lastUserMessageId,
} from '../../src/chat/manager/pdcaLaunch.js';
import { LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY } from '../../src/chat/longTaskEscalation.js';
import type { ChatSession } from '@modules/session/types/session.js';

function makeCoordinator(launches: string[]): PdcaLaunchCoordinator {
  const coordinator = new PdcaLaunchCoordinator({
    launchingSessions: new Set<string>(),
    getPdcaLauncher: () =>
      ({
        launch: async (projectId: string): Promise<void> => {
          launches.push(projectId);
        },
        launchResearch: async (): Promise<void> => {},
      }) as never,
    shouldUsePlanDrivenLoop: () => true,
    shouldUseCodeMode: () => false,
    appendStreamEvent: async () => ({}),
    persistSessionMetadata: async () => {},
    recentUserText: () => '把这次复核做完',
    emitDecisionEvent: async () => {},
    writeDecisionAudit: async () => {},
  });
  // 只替换文件系统副作用：建项目是真实目录操作，与"是否接管"无关
  (
    coordinator as unknown as {
      autoCreateProject: () => Promise<string>;
    }
  ).autoCreateProject = async () => 'proj-test';
  return coordinator;
}

const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

let sessionSeq = 0;

function makeSession(): ChatSession {
  return {
    id: `sess-pdca-dedupe-${++sessionSeq}`,
    metadata: {},
    messages: [
      // 轮次闸要求 ≥2 条用户消息（首条消息不自动接管）
      { id: 'u-0', role: 'user', content: '先看一下现状' },
      { id: 'u-1', role: 'user', content: '把这次复核做完' },
    ],
  } as unknown as ChatSession;
}

describe('lastUserMessageId：幂等键取持久化消息 id', () => {
  it('取最后一条用户消息的 id；非用户消息与缺 id 时如实返回 undefined', () => {
    const session = makeSession();
    expect(lastUserMessageId(session)).toBe('u-1');

    session.messages.push({
      id: 'a-1',
      role: 'assistant',
      content: '好',
    } as never);
    expect(lastUserMessageId(session)).toBe('u-1');

    expect(
      lastUserMessageId({
        id: 's',
        metadata: {},
        messages: [
          { role: 'user', content: '无 id 的存量消息' },
          { id: 'a', role: 'assistant', content: 'x' },
        ],
      } as unknown as ChatSession)
    ).toBeUndefined();
  });
});

describe('onLongTaskSignal：同一用户请求只接管一次', () => {
  it('同一用户消息重复触发长任务信号 ⇒ 只接管第一次', async () => {
    const launches: string[] = [];
    const coordinator = makeCoordinator(launches);
    const session = makeSession();

    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await flush();
    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 4,
    });
    await flush();

    expect(launches).toHaveLength(1);
  });

  it('用户发出新请求 ⇒ 新请求仍可被接管', async () => {
    const launches: string[] = [];
    const coordinator = makeCoordinator(launches);
    const session = makeSession();

    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await flush();
    session.messages.push({
      id: 'u-2',
      role: 'user',
      content: '继续把剩下的两步做完',
    } as never);
    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 2,
      consumedTurns: 5,
    });
    await flush();

    expect(launches).toHaveLength(2);
  });

  it('项目归属会话：允许接管并复用既有项目（同 turn 只接管一次、不重复建项目）', async () => {
    const launches: string[] = [];
    const coordinator = makeCoordinator(launches);
    const createCalls: string[] = [];
    (
      coordinator as unknown as {
        autoCreateProject: () => Promise<string>;
      }
    ).autoCreateProject = async () => {
      createCalls.push('call');
      return 'proj-existing';
    };
    const session = makeSession();
    session.metadata = { projectId: 'proj-existing' } as never;

    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await flush();
    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 4,
    });
    await flush();

    expect(createCalls).toHaveLength(1);
    expect(launches).toEqual(['proj-existing']);
    expect((session.metadata as { projectId?: string }).projectId).toBe(
      'proj-existing'
    );
  });
});

describe('onLongTaskSignal：自动接管 opt-out（会话级 / 设置级）', () => {
  afterEach(() => {
    configManager.setConfigValue(
      LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY,
      undefined
    );
  });

  it('设置级关闭 ⇒ 不启动接管', async () => {
    const launches: string[] = [];
    const coordinator = makeCoordinator(launches);
    configManager.setConfigValue(
      LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY,
      false
    );
    await coordinator.onLongTaskSignal(makeSession(), {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await flush();
    expect(launches).toHaveLength(0);
  });

  it('会话级关闭 ⇒ 不启动接管', async () => {
    const launches: string[] = [];
    const coordinator = makeCoordinator(launches);
    const session = makeSession();
    session.metadata = { longTaskAutoEscalation: false } as never;
    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await flush();
    expect(launches).toHaveLength(0);
  });

  it('会话级开启可覆盖设置级关闭', async () => {
    const launches: string[] = [];
    const coordinator = makeCoordinator(launches);
    configManager.setConfigValue(
      LONG_TASK_AUTO_ESCALATION_SETTINGS_KEY,
      false
    );
    const session = makeSession();
    session.metadata = { longTaskAutoEscalation: true } as never;
    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await flush();
    expect(launches).toHaveLength(1);
  });

  it('O1-3 跨重启 durable launch 闸门：新 coordinator 同 session+消息 id 不重复启动', async () => {
    const launches: string[] = [];
    const session = makeSession();
    const first = makeCoordinator(launches);
    await first.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await flush();
    expect(launches).toHaveLength(1);

    // 新进程/新 coordinator：进程内 _launchedRequests 为空，但 EffectQueue 记录仍在
    const restarted = makeCoordinator(launches);
    await restarted.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await flush();
    expect(launches).toHaveLength(1);
  });
});
