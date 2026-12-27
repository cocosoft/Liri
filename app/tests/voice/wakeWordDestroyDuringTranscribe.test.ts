/**
 * WakeWordEngine destroy 与异步转录竞态回归（Issue #1490）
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

describe('WakeWordEngine destroy 竞态', () => {
  it('转录进行中 destroy 后，转录完成不会把状态改回 listening', async () => {
    let resolveTranscribe: (value: unknown) => void = () => {};
    const deferred = new Promise((resolve) => {
      resolveTranscribe = resolve;
    });
    const transcribeSpy = spyOn(STTRegistry, 'transcribe').mockImplementation(
      () => deferred as never
    );
    restoreFns.push(() => transcribeSpy.mockRestore());

    const engine = new WakeWordEngine({
      triggers: ['pyapp'],
      minSpeechDurationMs: 60,
    });
    await engine.initialize();
    const internals = engine as unknown as WakeInternals;
    internals.speechBuffer = new Float64Array(2000).fill(0.1);

    const flushing = internals.flushSpeechSegment();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(engine.status).toBe('processing');

    engine.destroy();
    expect(engine.status).toBe('destroyed');

    resolveTranscribe({
      text: 'pyapp open settings',
      confidence: 1,
      isFinal: true,
      provider: 'mock',
      duration: 1,
    });
    await flushing;

    expect(engine.status).toBe('destroyed');
  });
});
