/**
 * P1-5：按 moduleType 精确注销会话级 TAOR/PlanDriven/pending/loopDetector 缓存。
 */
import { describe, expect, it } from 'bun:test';
import { unregisterSessionScopedCaches } from '../../src/chat/manager/sessionScopedCleanup';

function makeRegistry(ids: string[]) {
  const live = new Set(ids);
  return {
    sessions: () => [...live],
    dispose: (id: string) => {
      live.delete(id);
    },
    disposeAll: () => {
      live.clear();
    },
  };
}

describe('unregisterSessionScopedCaches', () => {
  it('指定 moduleType 时只注销该模块会话，不误伤其他模块的缓存', () => {
    const taor = makeRegistry(['s-chat', 's-proj']);
    const plan = makeRegistry(['s-chat', 's-proj']);
    const pending = makeRegistry(['s-chat', 's-proj']);
    const detector = makeRegistry(['s-chat', 's-proj']);
    const unregistered: string[] = [];
    const byId = new Map([
      ['s-chat', { metadata: { moduleType: 'chat' } }],
      ['s-proj', { metadata: { moduleType: 'project' } }],
    ]);
    // 使用独立记录器验证各注册表 dispose 调用
    const disposed: Record<string, string[]> = {};
    for (const [name, reg] of [
      ['taor', taor],
      ['plan', plan],
      ['pending', pending],
      ['detector', detector],
    ] as const) {
      const orig = reg.dispose;
      reg.dispose = (id: string) => {
        (disposed[name] ??= []).push(id);
        orig(id);
      };
    }

    unregisterSessionScopedCaches(
      {
        taorLoops: taor,
        planDrivenLoops: plan,
        pendingInteractions: pending,
        loopDetectors: detector,
        chatSessions: byId,
        unregister: (id) => unregistered.push(id),
      },
      'chat'
    );

    expect(unregistered).toEqual(['s-chat']);
    expect(disposed).toEqual({
      taor: ['s-chat'],
      plan: ['s-chat'],
      pending: ['s-chat'],
      detector: ['s-chat'],
    });
    expect(taor.sessions()).toEqual(['s-proj']);
  });

  it('未指定 moduleType 时注销全部会话缓存', () => {
    const taor = makeRegistry(['s-a', 's-b']);
    const plan = makeRegistry(['s-a', 's-b']);
    const pending = makeRegistry(['s-a', 's-b']);
    const detector = makeRegistry(['s-a', 's-b']);
    const unregistered: string[] = [];
    unregisterSessionScopedCaches({
      taorLoops: taor,
      planDrivenLoops: plan,
      pendingInteractions: pending,
      loopDetectors: detector,
      chatSessions: new Map(),
      unregister: (id) => unregistered.push(id),
    });
    expect(unregistered.sort()).toEqual(['s-a', 's-b']);
    expect(taor.sessions()).toEqual([]);
    expect(plan.sessions()).toEqual([]);
  });
});
