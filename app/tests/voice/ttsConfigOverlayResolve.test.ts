/**
 * TTSConfigOverlay.resolveSpeakOptions 字段保留回归（Issue #1411）
 */
import { describe, it, expect } from 'bun:test';
import { TTSConfigOverlay } from '@openliri/service/services/voice/services/ttsConfigOverlay';
import { TTSQueuePriority } from '@openliri/service/services/voice/services/ttsTypes';

describe('TTSConfigOverlay.resolveSpeakOptions', () => {
  it('保留 format/priority/signal，同时应用 voice/speed/language 覆盖', () => {
    const overlay = new TTSConfigOverlay({
      defaultLanguage: 'zh-CN',
      defaultSpeed: 1.0,
    });
    overlay.setProviderDefaults('edge', { voice: 'provider-voice' });

    const controller = new AbortController();
    const resolved = overlay.resolveSpeakOptions(
      {
        text: 'hello',
        format: 'mp3',
        priority: TTSQueuePriority.IMMEDIATE,
        signal: controller.signal,
      },
      'edge'
    );

    expect(resolved.text).toBe('hello');
    expect(resolved.voice).toBe('provider-voice');
    expect(resolved.speed).toBe(1.0);
    expect(resolved.language).toBe('zh-CN');
    expect(resolved.format).toBe('mp3');
    expect(resolved.priority).toBe(TTSQueuePriority.IMMEDIATE);
    expect(resolved.signal).toBe(controller.signal);
  });

  it('getProviderDefaults 返回副本，修改返回值不污染内部默认配置', () => {
    const overlay = new TTSConfigOverlay();
    overlay.setProviderDefaults('edge', { voice: 'v1', speed: 1.0 });

    const defaults = overlay.getProviderDefaults('edge')!;
    defaults.voice = 'hacked';
    defaults.speed = 9;

    expect(overlay.getProviderDefaults('edge')).toEqual({
      voice: 'v1',
      speed: 1.0,
    });
    const resolved = overlay.resolveSpeakOptions({ text: 'hello' }, 'edge');
    expect(resolved.voice).toBe('v1');
    expect(resolved.speed).toBe(1.0);
  });
});
