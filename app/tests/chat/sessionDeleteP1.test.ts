/**
 * SESS-09（2026-12-20）：deleteSession 先删持久化、再清内存 / 运行时资源。
 *
 * 锁定：
 *  ① 磁盘删除失败 ⇒ 错误上抛，内存会话 / 当前 id / 活跃流 / 互斥锁 / 离开时间原样保留；
 *  ② 删除成功 ⇒ 清理 leaveTimes、abort、mutex、挂起快照与 turn/end 登记（ID 复用不串状态）。
 */
import { describe, expect, test } from 'bun:test';
import { DataSessionStatus, type SimpleMutex } from '@openliri/kernel';
import type { ChatSession } from '@modules/session/types/session';
import type { SessionGateway } from '@modules/session/SessionGateway';
import type { SessionAccessFacade } from '../../src/chat/services/SessionAccessFacade';
import type { HookChainManager } from '../../src/hooks';
import type { MessageService } from '../../src/chat/services/MessageService';
import { SessionLifecycleManager } from '../../src/chat/services/SessionLifecycleManager';
import { getSessionSuspensionRegistry } from '../../src/chat/services/SessionSuspensionRegistry';
import {
  clearSessionResuming,
  clearTurnSuspended,
  findSuspendedTurn,
  isSessionResuming,
  markSessionResuming,
  markTurnSuspended,
} from '../../src/chat/turnEndRegistry';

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

function setup(opts: { failDelete?: boolean; id?: string } = {}) {
  const id = opts.id ?? 'sess-delete-p1';
  const memory = new Map<string, ChatSession>([[id, makeSession(id)]]);
  const leaveTimes = new Map<string, number>([[id, Date.now()]]);
  const mutexes = new Map<string, SimpleMutex>([[id, {} as SimpleMutex]]);
  const controllers = new Map<string, AbortController>();
  const controller = new AbortController();
  controllers.set(id, controller);
  let currentId: string | null = id;
  const lifecycle = new SessionLifecycleManager({
    chatSessions: memory,
    currentSessionIdRef: {
      get: () => currentId,
      set: (v) => {
        currentId = v;
      },
    },
    sessionLeaveTimes: leaveTimes,
    sessionMutexes: mutexes,
    sessionAbortControllers: controllers,
    sessionGateway: {
      deleteSession: async () => {
        if (opts.failDelete) throw new Error('disk boom');
      },
    } as unknown as SessionGateway,
    sessionAccess: {
      trackActivityEnd: () => {},
    } as unknown as SessionAccessFacade,
    hookChainManager: {
      execute: () => {},
    } as unknown as HookChainManager,
    messageService: {} as MessageService,
  });
  return {
    id,
    lifecycle,
    memory,
    leaveTimes,
    mutexes,
    controllers,
    controller,
    getCurrentId: () => currentId,
  };
}

describe('SESS-09：deleteSession 删除顺序与资源清理', () => {
  test('磁盘删除失败 ⇒ 内存会话 / 流 / 互斥锁 / 离开时间均保留，错误上抛', async () => {
    const f = setup({ failDelete: true });
    getSessionSuspensionRegistry().recordSuspendSeq(f.id, 12);
    markTurnSuspended(f.id, 3);
    markSessionResuming(f.id);

    await expect(f.lifecycle.deleteSession(f.id)).rejects.toThrow('disk boom');

    expect(f.memory.has(f.id)).toBe(true);
    expect(f.getCurrentId()).toBe(f.id);
    expect(f.controller.signal.aborted).toBe(false);
    expect(f.controllers.has(f.id)).toBe(true);
    expect(f.mutexes.has(f.id)).toBe(true);
    expect(f.leaveTimes.has(f.id)).toBe(true);
    expect(getSessionSuspensionRegistry().takeSuspendSeq(f.id)).toBe(12);
    expect(findSuspendedTurn(f.id)).toBe(3);
    expect(isSessionResuming(f.id)).toBe(true);

    // 清理全局登记，避免影响其它用例
    getSessionSuspensionRegistry().clear(f.id);
    clearTurnSuspended(f.id, 3);
    clearSessionResuming(f.id);
  });

  test('磁盘删除成功 ⇒ 内存与 per-session 进程内登记一并清理', async () => {
    const f = setup();
    getSessionSuspensionRegistry().recordSuspendSeq(f.id, 7);
    markTurnSuspended(f.id, 2);
    markSessionResuming(f.id);

    await f.lifecycle.deleteSession(f.id);

    expect(f.memory.has(f.id)).toBe(false);
    expect(f.getCurrentId()).toBeNull();
    expect(f.controller.signal.aborted).toBe(true);
    expect(f.controllers.has(f.id)).toBe(false);
    expect(f.mutexes.has(f.id)).toBe(false);
    expect(f.leaveTimes.has(f.id)).toBe(false);
    expect(getSessionSuspensionRegistry().peek(f.id)).toBeUndefined();
    expect(getSessionSuspensionRegistry().takeSuspendSeq(f.id)).toBeUndefined();
    expect(findSuspendedTurn(f.id)).toBeNull();
    expect(isSessionResuming(f.id)).toBe(false);
  });
});
