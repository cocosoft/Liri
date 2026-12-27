/**
 * STT Registry 缓存键/skipCache/副本隔离回归（P1-02）
 */
import { describe, it, expect, afterEach } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';

const calls: string[] = [];
const registered: string[] = [];

function registerProvider(id: string): void {
  const provider: STTProvider = {
    id,
    name: id,
    type: 'local',
    supportsStreaming: false,
    supportsKeyterms: true,
    isAvailable: () => true,
    transcribe: async () => {
      calls.push(id);
      return {
        text: `text-${id}`,
        confidence: 0.9,
        isFinal: true,
        provider: id,
        segments: [{ text: `seg-${id}`, start: 0, end: 1, confidence: 0.9 }],
      };
    },
  };
  STTRegistry.register(provider, true);
  registered.push(id);
}

afterEach(() => {
  for (const id of registered.splice(0)) {
    STTRegistry.unregister(id);
  }
  calls.length = 0;
});

let seq = 0;
function uniqueAudio(): Buffer {
  // 250 bytes > minAudioSize(256)? use 300 bytes, unique per test
  const buf = Buffer.alloc(300, 0);
  buf.writeUInt32LE(++seq, 0);
  return buf;
}

describe('STTRegistry cache', () => {
  it('缓存键包含 providerId，跨 Provider 不命中', async () => {
    registerProvider('cache-a');
    registerProvider('cache-b');
    const audio = uniqueAudio();

    const first = await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN' },
      'cache-a'
    );
    const second = await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN' },
      'cache-b'
    );
    const third = await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN' },
      'cache-a'
    );

    expect(first.text).toBe('text-cache-a');
    expect(second.text).toBe('text-cache-b');
    expect(third.text).toBe('text-cache-a');
    expect(calls).toEqual(['cache-a', 'cache-b']);
  });

  it('缓存键包含 keyterms/model/punctuation，参数变化不命中', async () => {
    registerProvider('cache-params');
    const audio = uniqueAudio();

    await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN', keyterms: ['alpha'] },
      'cache-params'
    );
    await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN', keyterms: ['beta'] },
      'cache-params'
    );
    await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN', keyterms: ['alpha'], model: 'other-model' },
      'cache-params'
    );
    await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN', keyterms: ['alpha'], punctuation: false },
      'cache-params'
    );

    expect(calls).toEqual([
      'cache-params',
      'cache-params',
      'cache-params',
      'cache-params',
    ]);
  });

  it('skipCache 不读也不写缓存', async () => {
    registerProvider('cache-skip');
    const audio = uniqueAudio();

    await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN', skipCache: true },
      'cache-skip'
    );
    await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN', skipCache: true },
      'cache-skip'
    );
    await STTRegistry.transcribe(audio, { language: 'zh-CN' }, 'cache-skip');

    expect(calls).toHaveLength(3);
  });

  it('全局 setSkipCache(true) 期间不写缓存，恢复后同一音频仍重新调用 Provider', async () => {
    registerProvider('cache-global-skip');
    const audio = uniqueAudio();

    STTRegistry.setSkipCache(true);
    try {
      await STTRegistry.transcribe(
        audio,
        { language: 'zh-CN' },
        'cache-global-skip'
      );
      await STTRegistry.transcribe(
        audio,
        { language: 'zh-CN' },
        'cache-global-skip'
      );
    } finally {
      STTRegistry.setSkipCache(false);
    }

    await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN' },
      'cache-global-skip'
    );

    expect(calls).toHaveLength(3);
  });

  it('缓存命中返回副本，调用方修改不影响缓存内容', async () => {
    registerProvider('cache-clone');
    const audio = uniqueAudio();

    const first = await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN' },
      'cache-clone'
    );
    first.text = 'mutated';
    first.segments![0]!.text = 'mutated-seg';

    const second = await STTRegistry.transcribe(
      audio,
      { language: 'zh-CN' },
      'cache-clone'
    );
    expect(second.text).toBe('text-cache-clone');
    expect(second.segments?.[0]?.text).toBe('seg-cache-clone');
    expect(calls).toHaveLength(1);
  });
});
