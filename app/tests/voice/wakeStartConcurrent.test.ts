/**
 * VoiceWakeManager 并发启动单飞回归（Issue #1758）
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { WakeWordEngine } from '@openliri/service/voice/WakeWordEngine';
import {
  isWakeListening,
  resetWakeManager,
  startWakeListening,
  stopWakeListening,
} from '@openliri/service/voice/VoiceWakeManager';

let restore: (() => void) | null = null;

afterEach(async () => {
  await stopWakeListening();
  resetWakeManager();
  restore?.();
  restore = null;
});

describe('VoiceWakeManager 并发启动', () => {
  it('并发 startWakeListening 只初始化一次引擎，停止后可再次启动', async () => {
    const initSpy = spyOn(
      WakeWordEngine.prototype,
      'initialize'
    ).mockResolvedValue(undefined);
    restore = () => initSpy.mockRestore();

    await Promise.all([startWakeListening(['hi']), startWakeListening(['hi'])]);

    expect(initSpy).toHaveBeenCalledTimes(1);
    expect(isWakeListening()).toBe(true);

    await stopWakeListening();
    expect(isWakeListening()).toBe(false);

    await startWakeListening(['hi2']);
    expect(initSpy).toHaveBeenCalledTimes(2);
    expect(isWakeListening()).toBe(true);
  });
});
