/**
 * TTSPersonaManager 工作区上下文隔离回归（Issue #1555）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { TTSPersonaManager } from '@openliri/service/services/voice/services/ttsPersonaManager';

const workspaces: string[] = [];
const personaIds: string[] = [];

afterEach(() => {
  while (workspaces.length) TTSPersonaManager.removeContext(workspaces.pop()!);
  while (personaIds.length) {
    const id = personaIds.pop()!;
    if (TTSPersonaManager.get(id)) TTSPersonaManager.delete(id);
  }
});

describe('TTSPersonaManager 工作区上下文隔离', () => {
  it('getContext 返回副本，外部修改不污染内部上下文', () => {
    const ws = 'ws-ctx-ref';
    workspaces.push(ws);
    const ctx = TTSPersonaManager.getContext(ws);
    ctx.volume = 0;
    ctx.currentPersonaId = 'changed';

    const again = TTSPersonaManager.getContext(ws);
    expect(again.volume).toBe(1.0);
    expect(again.currentPersonaId).toBeNull();
  });

  it('setContext 存储副本，修改入参不污染内部上下文', () => {
    const ws = 'ws-ctx-set';
    workspaces.push(ws);
    const input = { currentPersonaId: null, volume: 1.0, rate: 1.0 };
    TTSPersonaManager.setContext(ws, input);
    input.volume = 0.1;

    expect(TTSPersonaManager.getContext(ws).volume).toBe(1.0);
  });

  it('delete 人设后清理工作区上下文中悬挂的 currentPersonaId', () => {
    const ws = 'ws-ctx-delete';
    workspaces.push(ws);
    const persona = TTSPersonaManager.create({
      name: 'ctx-test',
      provider: 'edge',
      voice: 'v1',
      language: 'zh',
      speed: 1.0,
    });
    personaIds.push(persona.id);
    TTSPersonaManager.setContext(ws, {
      currentPersonaId: persona.id,
      volume: 0.8,
      rate: 1.0,
    });

    expect(TTSPersonaManager.delete(persona.id)).toBe(true);

    const ctx = TTSPersonaManager.getContext(ws);
    expect(ctx.currentPersonaId).toBeNull();
    expect(ctx.volume).toBe(0.8);
  });
});
