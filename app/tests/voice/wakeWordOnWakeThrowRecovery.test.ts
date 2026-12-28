/**
 * WakeWordEngine onWake 回调异常恢复回归（Issue #1748）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { WakeWordEngine } from '@openliri/service/voice/WakeWordEngine';
import { STTRegistry } from '@openliri/service/services/voice/services/sttRegistry';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

interface WakeInternals {
  speechBuffer: Float64Array;
  flushSpeechSegment(): Promise<void>;
}

describe('WakeWordEngine onWake 回调异常恢复', () => {
  it('回调抛错后仍恢复 listening 并清空语音缓冲', async () => {
    const transcribeSpy = spyOn(STTRegistry, 'transcribe').mockResolvedValue({
      text: 'pyapp hello',
      confidence: 1,
      isFinal: true,
      provider: 'mock',
      duration: 1,
    } as never);
    restoreFns.push(() => transcribeSpy.mockRestore());

    const engine = new WakeWordEngine({
      triggers: ['pyapp'],
      minSpeechDurationMs: 60,
    });
    await engine.initialize();
    const internals = engine as unknown as WakeInternals;
    internals.speechBuffer = new Float64Array(2000).fill(0.1);
    engine.onWake = () => {
      throw new Error('callback boom');
    };

    await expect(internals.flushSpeechSegment()).resolves.toBeUndefined();
    expect(engine.status).toBe('listening');
    expect(internals.speechBuffer.length).toBe(0);
  });
});
