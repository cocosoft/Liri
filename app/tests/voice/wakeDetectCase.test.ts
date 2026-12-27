/**
 * detectWakeWord 触发词大小写/空白回归（Issue #1593）
 */
import { describe, it, expect } from 'bun:test';
import { detectWakeWord } from '@openliri/service/voice/VoiceWakeManager';

describe('detectWakeWord 触发词规范化', () => {
  it('大小写混合触发词可匹配小写转录并保留原始触发词', async () => {
    const result = await detectWakeWord('hi liri open settings', ['Hi Liri']);
    expect(result.detected).toBe(true);
    expect(result.matchedTrigger).toBe('Hi Liri');
    expect(result.remainingText).toBe('open settings');
  });

  it('空/空白触发词不会匹配任意文本', async () => {
    const result = await detectWakeWord('anything at all', ['', '   ']);
    expect(result.detected).toBe(false);
    expect(result.matchedTrigger).toBeNull();
  });
});
