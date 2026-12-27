/**
 * TTSPersonaManager 人设对象引用隔离回归（Issue #1558）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { TTSPersonaManager } from '@openliri/service/services/voice/services/ttsPersonaManager';

const personaIds: string[] = [];

afterEach(() => {
  while (personaIds.length) {
    const id = personaIds.pop()!;
    if (TTSPersonaManager.get(id)) TTSPersonaManager.delete(id);
  }
  TTSPersonaManager.setDefault(null);
});

describe('TTSPersonaManager 人设对象引用隔离', () => {
  it('get/list/getDefault/getPersonaForAgent 返回副本，修改不污染内部配置', () => {
    const created = TTSPersonaManager.create({
      name: 'persona-iso',
      provider: 'edge',
      voice: 'v1',
      language: 'zh',
      speed: 1.0,
    });
    personaIds.push(created.id);

    const got = TTSPersonaManager.get(created.id)!;
    got.voice = 'hacked';
    expect(TTSPersonaManager.get(created.id)!.voice).toBe('v1');

    const listed = TTSPersonaManager.list().find((p) => p.id === created.id)!;
    listed.name = 'hacked-name';
    expect(TTSPersonaManager.get(created.id)!.name).toBe('persona-iso');

    expect(TTSPersonaManager.setDefault(created.id)).toBe(true);
    const def = TTSPersonaManager.getDefault()!;
    def.voice = 'hacked-default';
    expect(TTSPersonaManager.get(created.id)!.voice).toBe('v1');

    expect(TTSPersonaManager.bindToAgent('agent-persona-iso', created.id)).toBe(
      true
    );
    const bound = TTSPersonaManager.getPersonaForAgent('agent-persona-iso')!;
    bound.language = 'en';
    expect(TTSPersonaManager.get(created.id)!.language).toBe('zh');
  });
});
