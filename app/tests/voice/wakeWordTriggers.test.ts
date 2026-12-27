/**
 * WakeWordEngine 触发词规范化回归（Issue #1573）
 */
import { describe, it, expect } from 'bun:test';
import { WakeWordEngine } from '@openliri/service/voice/WakeWordEngine';

describe('WakeWordEngine 触发词规范化', () => {
  it('构造时过滤空白触发词，且空白触发词不会匹配任意语音', () => {
    const engine = new WakeWordEngine({ triggers: ['', '   ', 'hi'] });
    expect(engine.triggerKeywords).toEqual(['hi']);

    const blankOnly = new WakeWordEngine({ triggers: ['', '  '] });
    expect(blankOnly.triggerKeywords).toEqual([]);
    const matcher = blankOnly as unknown as {
      matchWakeWord(text: string): { detected: boolean };
    };
    expect(matcher.matchWakeWord('totally unrelated speech').detected).toBe(
      false
    );
  });

  it('setTriggers 支持清空并过滤空白触发词', () => {
    const engine = new WakeWordEngine({ triggers: ['hi'] });
    engine.setTriggers([]);
    expect(engine.triggerKeywords).toEqual([]);

    engine.setTriggers(['  hello  ', '', 'world']);
    expect(engine.triggerKeywords).toEqual(['hello', 'world']);
  });
});
