/**
 * STT Registry 可用性选路回归（P1-02/P1-03）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';

const registered: string[] = [];
let calls: string[] = [];

function register(id: string, available: boolean): void {
  const provider: STTProvider = {
    id,
    name: id,
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: true,
    isAvailable: async () => available,
    transcribe: async () => {
      calls.push(id);
      return {
        text: `text-${id}`,
        confidence: 0.9,
        isFinal: true,
        provider: id,
      };
    },
  };
  STTRegistry.register(provider, true);
  registered.push(id);
}

afterEach(() => {
  for (const id of registered.splice(0)) STTRegistry.unregister(id);
  calls = [];
});

describe('STTRegistry availability selection', () => {
  it('跳过 isAvailable=false 的 Provider，转用下一个可用 Provider', async () => {
    // 默认故障转移链顺序：local → sensevoice → cloud → stream
    register('local', false);
    register('sensevoice', true);

    const result = await STTRegistry.transcribe(
      Buffer.alloc(320, 2),
      { language: 'zh-CN', skipCache: true },
      undefined
    );

    expect(result.text).toBe('text-sensevoice');
    expect(calls).toEqual(['sensevoice']);
  });
});
