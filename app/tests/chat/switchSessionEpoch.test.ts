// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话切换 epoch 语义：离开当前会话推进其 epoch（失效旧回调），
 * 进入目标会话不得推进目标 epoch（避免误伤目标会话仍在后台运行的流）。
 */
import { describe, expect, test } from 'bun:test';
import type { ChatSession } from '@modules/session/types/session';
import { DataSessionStatus } from '@openliri/kernel';
import type { SessionGateway } from '@modules/session/SessionGateway';
import type { SessionAccessFacade } from '../../src/chat/services/SessionAccessFacade';
import type { HookChainManager } from '../../src/hooks';
import type { MessageService } from '../../src/chat/services/MessageService';
import { SessionLifecycleManager } from '../../src/chat/services/SessionLifecycleManager';
import {
  __resetSessionExecutionScopeForTests,
  activateExecutionScope,
  createExecutionScope,
  getActiveExecutionScope,
  isScopeCurrent,
} from '../../src/chat/manager/sessionExecutionScope';

function makeSession(id: string): ChatSession {
  return {
    id,
    title: id,
    state: DataSessionStatus.ACTIVE,
    metadata: { title: id },
    messages: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as ChatSession;
}

describe('switchSession epoch 语义', () => {
  test('离开当前会话推进其 epoch；目标会话 epoch 保持不变', async () => {
    __resetSessionExecutionScopeForTests();
    const sessions = new Map<string, ChatSession>([
      ['s-a', makeSession('s-a')],
      ['s-b', makeSession('s-b')],
    ]);
    let current: string | null = 's-a';
    const lifecycle = new SessionLifecycleManager({
      chatSessions: sessions,
      currentSessionIdRef: {
        get: () => current,
        set: (id) => {
          current = id;
        },
      },
      sessionLeaveTimes: new Map(),
      sessionMutexes: new Map(),
      sessionAbortControllers: new Map(),
      sessionGateway: {} as unknown as SessionGateway,
      sessionAccess: {} as unknown as SessionAccessFacade,
      hookChainManager: {} as unknown as HookChainManager,
      messageService: {} as unknown as MessageService,
    });

    const leavingScope = createExecutionScope('s-a', 1);
    const targetScope = createExecutionScope('s-b', 1);
    activateExecutionScope(leavingScope);
    activateExecutionScope(targetScope);

    await lifecycle.switchSession('s-b');

    expect(isScopeCurrent(leavingScope)).toBe(false);
    expect(isScopeCurrent(targetScope)).toBe(true);
    expect(getActiveExecutionScope('s-b')).toBe(targetScope);
    __resetSessionExecutionScopeForTests();
  });

  test('#2701：离开有活跃流的当前会话 ⇒ 保留后台流继续执行，不中止且不推进 epoch', async () => {
    __resetSessionExecutionScopeForTests();
    const sessions = new Map<string, ChatSession>([
      ['s-a', makeSession('s-a')],
      ['s-b', makeSession('s-b')],
    ]);
    let current: string | null = 's-a';
    const abortController = new AbortController();
    const abortControllers = new Map<string, AbortController>([
      ['s-a', abortController],
    ]);
    const lifecycle = new SessionLifecycleManager({
      chatSessions: sessions,
      currentSessionIdRef: {
        get: () => current,
        set: (id) => {
          current = id;
        },
      },
      sessionLeaveTimes: new Map(),
      sessionMutexes: new Map(),
      sessionAbortControllers: abortControllers,
      sessionGateway: {} as unknown as SessionGateway,
      sessionAccess: {} as unknown as SessionAccessFacade,
      hookChainManager: {} as unknown as HookChainManager,
      messageService: {} as unknown as MessageService,
    });
    const leavingScope = createExecutionScope('s-a', 1);
    activateExecutionScope(leavingScope);
    // 模拟流在 abort 后需短暂时间才退出 active scope
    const deactivate = (
      await import('../../src/chat/manager/sessionExecutionScope')
    ).deactivateExecutionScope;
    setTimeout(() => deactivate(leavingScope), 20);

    await lifecycle.switchSession('s-b');

    // #2701：切换会话不中止后台流，作用域保持有效以便后台续跑继续提交事件
    expect(abortController.signal.aborted).toBe(false);
    expect(isScopeCurrent(leavingScope)).toBe(true);
    expect(current).toBe('s-b');
    deactivate(leavingScope);
    __resetSessionExecutionScopeForTests();
  });

  test('目标会话加载失败 ⇒ 当前会话不变且其 epoch 不被提前推进', async () => {
    __resetSessionExecutionScopeForTests();
    let current: string | null = 's-a';
    const sessions = new Map<string, ChatSession>([
      ['s-a', makeSession('s-a')],
    ]);
    const lifecycle = new SessionLifecycleManager({
      chatSessions: sessions,
      currentSessionIdRef: {
        get: () => current,
        set: (id) => {
          current = id;
        },
      },
      sessionLeaveTimes: new Map(),
      sessionMutexes: new Map(),
      sessionAbortControllers: new Map(),
      sessionGateway: {
        getSession: async () => null,
        createSession: async () => {
          throw new Error('should not create in switch');
        },
      } as unknown as SessionGateway,
      sessionAccess: {} as unknown as SessionAccessFacade,
      hookChainManager: {} as unknown as HookChainManager,
      messageService: {} as unknown as MessageService,
    });
    const currentScope = createExecutionScope('s-a', 1);
    activateExecutionScope(currentScope);

    await expect(lifecycle.switchSession('s-missing')).rejects.toThrow();

    expect(current).toBe('s-a');
    expect(isScopeCurrent(currentScope)).toBe(true);
    __resetSessionExecutionScopeForTests();
  });
});
