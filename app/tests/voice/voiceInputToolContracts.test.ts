/**
 * VoiceInputTool 并发声明与语言透传回归（P1-08）
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import voiceService, { STTRegistry } from '@openliri/service/services/voice';
import { VoiceInputTool } from '@openliri/tool-media/VoiceInputTool/VoiceInputTool';

let restore: Array<() => void> = [];
let recognizeSpy: ReturnType<typeof spyOn>;
let startSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  recognizeSpy = spyOn(voiceService, 'recognize').mockResolvedValue({
    text: '识别结果',
    confidence: 0.9,
    isFinal: true,
    duration: 1,
    provider: 'local',
  });
  startSpy = spyOn(voiceService, 'startRecording').mockResolvedValue(
    true as never
  );
  const stopSpy = spyOn(voiceService, 'stopRecording').mockImplementation(
    () => {}
  );
  const providersSpy = spyOn(STTRegistry, 'getAllProviders').mockReturnValue([
    { id: 'local' },
  ] as never);
  const registerSpy = spyOn(STTRegistry, 'registerDefaults').mockResolvedValue(
    undefined
  );
  const availableSpy = spyOn(
    STTRegistry,
    'hasAvailableProvider'
  ).mockResolvedValue(true);
  restore = [
    () => recognizeSpy.mockRestore(),
    () => startSpy.mockRestore(),
    () => stopSpy.mockRestore(),
    () => providersSpy.mockRestore(),
    () => registerSpy.mockRestore(),
    () => availableSpy.mockRestore(),
  ];
});

afterEach(() => {
  for (const fn of restore.splice(0)) fn();
});

describe('VoiceInputTool contracts', () => {
  it('并发安全按 action 声明：录音相关 action 不安全', () => {
    const tool = new VoiceInputTool();
    expect(tool.isConcurrencySafe({ action: 'start' })).toBe(false);
    expect(tool.isConcurrencySafe({ action: 'stop' })).toBe(false);
    expect(tool.isConcurrencySafe({ action: 'partial' })).toBe(false);
    expect(tool.isConcurrencySafe({ action: 'transcribeFile' })).toBe(true);
    expect(tool.isConcurrencySafe({ action: 'check' })).toBe(true);
  });

  it('stop 将 start 指定的 language 透传给识别', async () => {
    const tool = new VoiceInputTool();
    await tool.execute({ action: 'start', language: 'en-US' });
    await tool.execute({ action: 'stop' });

    expect(recognizeSpy).toHaveBeenCalledWith(
      expect.any(Buffer),
      expect.objectContaining({ language: 'en-US' })
    );
  });

  it('超长录音按 MAX_RECORDING_BYTES 截断并标记 truncated', async () => {
    const { MAX_RECORDING_BYTES } = await import(
      '@openliri/tool-media/VoiceInputTool/VoiceInputTool'
    );
    let onData: ((chunk: Buffer) => void) | null = null;
    startSpy.mockImplementation(async (cb: (chunk: Buffer) => void) => {
      onData = cb;
      return true as never;
    });
    const tool = new VoiceInputTool();
    await tool.execute({ action: 'start' });
    onData!(Buffer.alloc(MAX_RECORDING_BYTES + 1024, 1));
    const result = await tool.execute({ action: 'stop' });

    expect(result.status).toBe('success');
    const audioArg = recognizeSpy.mock.calls[0]?.[0] as Buffer;
    expect(audioArg.length).toBe(MAX_RECORDING_BYTES);
    expect(result.data).toEqual(
      expect.objectContaining({ truncated: true })
    );
  });
});
