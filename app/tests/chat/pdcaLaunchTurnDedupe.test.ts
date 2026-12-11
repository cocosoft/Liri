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
 */
import { describe, it, expect } from 'bun:test';
import {
  PdcaLaunchCoordinator,
  lastUserMessageId,
} from '../../src/chat/manager/pdcaLaunch.js';
import type { ChatSession } from '@modules/session/types/session.js';

function makeCoordinator(onEscalate: () => void): PdcaLaunchCoordinator {
  const coordinator = new PdcaLaunchCoordinator({
    launchingSessions: new Set<string>(),
    getPdcaLauncher: () => null,
    shouldUsePlanDrivenLoop: () => true,
    shouldUseCodeMode: () => false,
    appendStreamEvent: async () => undefined,
    persistSessionMetadata: async () => {},
    recentUserText: () => '把这次复核做完',
  });
  // 只验证"是否真的再次接管"：真实建项目/启动链路替换为计数
  (
    coordinator as unknown as {
      escalateViaBareSession: () => Promise<void>;
    }
  ).escalateViaBareSession = async () => {
    onEscalate();
  };
  return coordinator;
}

function makeSession(): ChatSession {
  return {
    id: 'sess-pdca-dedupe',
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
    let escalated = 0;
    const coordinator = makeCoordinator(() => {
      escalated += 1;
    });
    const session = makeSession();

    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 4,
    });

    expect(escalated).toBe(1);
  });

  it('用户发出新请求 ⇒ 新请求仍可被接管', async () => {
    let escalated = 0;
    const coordinator = makeCoordinator(() => {
      escalated += 1;
    });
    const session = makeSession();

    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 4,
      consumedTurns: 3,
    });
    session.messages.push({
      id: 'u-2',
      role: 'user',
      content: '继续把剩下的两步做完',
    } as never);
    await coordinator.onLongTaskSignal(session, {
      pendingTodoCount: 2,
      consumedTurns: 5,
    });

    expect(escalated).toBe(2);
  });
});
