// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * STTRegistry 故障转移：Provider 以 `result.error` 表达失败时必须继续尝试下一个 Provider
 * （LocalSTTProvider / SenseVoiceSTTProvider 均在内部 catch 后返回 error 字段而非抛错）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';
import type { STTProvider } from '@openliri/service/services/voice/services/sttProvider';

let restoreProviders: (() => void) | null = null;

afterEach(() => {
  restoreProviders?.();
  restoreProviders = null;
});

describe('STTRegistry failover on result.error', () => {
  it('首个 Provider 返回 error 结果 ⇒ 尝试下一个并返回成功文本', async () => {
    const original = STTRegistry.getAllProviders();
    restoreProviders = () => {
      for (const p of STTRegistry.getAllProviders())
        STTRegistry.unregister(p.id);
      for (const p of original) STTRegistry.register(p);
    };
    for (const p of original) STTRegistry.unregister(p.id);

    let fallbackCalled = false;
    let cloudCalled = false;
    const failing: STTProvider = {
      id: 'local',
      name: 'Local',
      type: 'local',
      isAvailable: async () => true,
      transcribe: async () => ({
        text: '',
        confidence: 0,
        isFinal: true,
        provider: 'local',
        error: { code: 'TRANSCRIBE_FAILED', message: 'worker unavailable' },
      }),
      transcribeStream: () => {
        throw new Error('unused');
      },
    } as unknown as STTProvider;
    const ok: STTProvider = {
      id: 'sensevoice',
      name: 'SenseVoice',
      type: 'local',
      isAvailable: async () => true,
      transcribe: async () => {
        fallbackCalled = true;
        return {
          text: '降级识别成功',
          confidence: 0.9,
          isFinal: true,
          provider: 'sensevoice',
        };
      },
      transcribeStream: () => {
        throw new Error('unused');
      },
    } as unknown as STTProvider;

    const cloud: STTProvider = {
      id: 'cloud',
      name: 'Cloud',
      type: 'cloud',
      isAvailable: async () => true,
      transcribe: async () => {
        cloudCalled = true;
        return {
          text: '云端识别',
          confidence: 0.9,
          isFinal: true,
          provider: 'cloud',
        };
      },
      transcribeStream: () => {
        throw new Error('unused');
      },
    } as unknown as STTProvider;

    STTRegistry.register(failing);
    STTRegistry.register(ok);
    STTRegistry.register(cloud);

    const result = await STTRegistry.transcribe(Buffer.alloc(2048), {
      skipCache: true,
    });
    expect(fallbackCalled).toBe(true);
    expect(cloudCalled).toBe(false);
    expect(result.text).toBe('降级识别成功');
    expect(result.provider).toBe('sensevoice');
  });
});
